/**
 * The agentic workflow. A coordinator hands each case between five agents:
 * Intake -> Matching -> Notification -> Verification -> Recovery.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { HttpError } from './errors.js';
import { safeEqual } from './auth.js';
import { percent } from './gemini.js';

export const LIMITS = { claimAttempts: 2, codeAttempts: 5 };
const CANDIDATES_PER_REPORT = 5;
const MIN_ITEM_SCORE = 50;
const MIN_MATCH_SCORE = 60;
const PASS_SCORE = 70;
const HOUR_MS = 60 * 60 * 1000;

/**
 * How consistent the two timestamps are, from 0 to 100. Returns null when the
 * item was "found" more than a day before it was lost, which rules it out.
 */
export function timeScore(lostAt, foundAt) {
  const hours = (Date.parse(foundAt) - Date.parse(lostAt)) / HOUR_MS;
  if (hours < -24) return null;
  if (hours <= 24) return 100;
  return Math.max(20, Math.round(100 - ((hours - 24) / (13 * 24)) * 80));
}

const words = (item) =>
  new Set(`${item.title} ${item.description} ${item.location}`.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));

/** Cheap pre-filter so that only plausible candidates are sent to Gemini. */
export function shortlist(item, others) {
  const own = words(item);
  const overlap = (other) => [...words(other)].filter((word) => own.has(word)).length;
  const sameCategory = (other) => (other.attributes.category === item.attributes.category ? 5 : 0);
  return others
    .filter((other) => other.ownerId !== item.ownerId)
    .map((other) => {
      const [lost, found] = item.type === 'lost' ? [item, other] : [other, item];
      return { other, time: timeScore(lost.eventAt, found.eventAt), rank: overlap(other) + sameCategory(other) };
    })
    .filter(({ time }) => time !== null)
    .sort((a, b) => b.rank - a.rank)
    .slice(0, CANDIDATES_PER_REPORT);
}

export function createAgents({ store, ai }) {
  const loadImage = (item) => (item.hasImage ? store.get('images', item.id) : null);

  /** Notification agent. */
  async function notify(userId, matchId, message) {
    const id = randomUUID();
    await store.set('notifications', id, { id, userId, matchId, message, read: false, createdAt: Date.now() });
  }

  /** Matching agent: shortlist, let Gemini compare, then blend the signals. */
  async function findMatches(item, image) {
    const opposite = item.type === 'lost' ? 'found' : 'lost';
    const reports = await store.find('items', 'type', opposite);
    const candidates = shortlist(item, reports.filter((other) => other.status === 'open'));
    if (!candidates.length) return { compared: 0, matches: [] };

    const withImages = await Promise.all(
      candidates.map(async ({ other }) => ({ item: other, image: await loadImage(other) })),
    );
    const verdicts = await ai.judge({ item, image }, withImages);

    const matches = candidates.flatMap(({ other, time }) => {
      const verdict = verdicts.find((v) => v.id === other.id);
      if (!verdict) return [];
      const breakdown = { item: percent(verdict.itemScore), location: percent(verdict.locationScore), time };
      const total = Math.round(breakdown.item * 0.7 + breakdown.location * 0.15 + time * 0.15);
      if (breakdown.item < MIN_ITEM_SCORE || total < MIN_MATCH_SCORE) return [];
      const [lost, found] = item.type === 'lost' ? [item, other] : [other, item];
      return [{
        id: `${lost.id}_${found.id}`,
        lostId: lost.id,
        foundId: found.id,
        seekerId: lost.ownerId,
        finderId: found.ownerId,
        score: total,
        breakdown,
        reason: String(verdict.reason).slice(0, 300),
        status: 'pending',
        questions: [],
        createdAt: Date.now(),
      }];
    });
    return { compared: candidates.length, matches };
  }

  /** Coordinator for a new report. Nothing is saved if an AI step fails. */
  async function submit(report, user) {
    const { image, ...details } = report;
    const item = {
      ...details,
      id: randomUUID(),
      ownerId: user.id,
      ownerName: user.name,
      status: 'open',
      hasImage: Boolean(image),
      createdAt: Date.now(),
    };
    item.attributes = await ai.analyze(item, image);
    const { compared, matches } = await findMatches(item, image);

    if (image) await store.set('images', item.id, image);
    await store.set('items', item.id, item);
    await Promise.all(
      matches.map(async (match) => {
        await store.set('matches', match.id, match);
        await Promise.all([
          notify(match.seekerId, match.id, `Possible match (${match.score}%). Verify that it is yours.`),
          notify(match.finderId, match.id, `Possible owner located (${match.score}%). Waiting for verification.`),
        ]);
      }),
    );

    const { category, color } = item.attributes;
    return {
      item,
      trace: [
        { agent: 'Intake', summary: `Catalogued as ${category}${color ? `, ${color}` : ''}${image ? ' using your photo' : ''}.` },
        { agent: 'Matching', summary: `Compared ${compared} open report(s) and found ${matches.length} likely match(es).` },
        {
          agent: 'Notification',
          summary: matches.length ? 'Alerted both people involved.' : 'Will alert you when a match is reported.',
        },
      ],
    };
  }

  /** Loads a match and both reports, checking the caller plays the given role. */
  async function openCase(matchId, user, role) {
    const match = await store.get('matches', matchId);
    if (!match || match[`${role}Id`] !== user.id) throw new HttpError(404, 'Match not found.');
    const [lost, found] = await Promise.all([store.get('items', match.lostId), store.get('items', match.foundId)]);
    return { match, lost, found };
  }

  function assertClaimable({ match, lost, found }) {
    if (match.status !== 'pending' || lost.status !== 'open' || found.status !== 'open') {
      throw new HttpError(409, 'This match is no longer open for verification.');
    }
  }

  /** Verification agent, step 1: ask questions only the owner can answer. */
  async function questions(matchId, user) {
    const file = await openCase(matchId, user, 'seeker');
    assertClaimable(file);
    if (file.match.questions.length) return file.match.questions;
    const asked = await ai.questions(file.found, await loadImage(file.found));
    const saved = await store.update('matches', matchId, (current) =>
      current.questions.length ? current : { ...current, questions: asked },
    );
    return saved.questions;
  }

  /**
   * Verification agent, step 2. Attempts are counted per person and found item,
   * so filing another lost report does not buy more guesses.
   */
  async function answer(matchId, answers, user) {
    const file = await openCase(matchId, user, 'seeker');
    assertClaimable(file);
    const { match, lost, found } = file;
    if (!match.questions.length) throw new HttpError(409, 'Request the questions first.');

    const claimId = `${user.id}_${found.id}`;
    const claim = await store.update('claims', claimId, (current) => {
      const used = current?.used ?? 0;
      if (used >= LIMITS.claimAttempts) throw new HttpError(429, 'No verification attempts left for this item.');
      return { used: used + 1 };
    });

    let result;
    try {
      const image = await loadImage(found);
      result = await ai.grade({ found, lost, questions: match.questions, answers, image });
    } catch (error) {
      await store.update('claims', claimId, (current) => ({ used: current.used - 1 }));
      throw error;
    }

    if (result < PASS_SCORE) {
      const attemptsLeft = LIMITS.claimAttempts - claim.used;
      if (!attemptsLeft) await store.set('matches', matchId, { ...match, status: 'rejected' });
      return { verified: false, attemptsLeft };
    }
    await release(match);
    return { verified: true };
  }

  /** Recovery agent: reserve the item and issue a one-time handover code. */
  async function release(match) {
    // Atomic, so two claimants can never both be granted the same item.
    await store.update('items', match.foundId, (item) => {
      if (item.status !== 'open') throw new HttpError(409, 'Someone else has already claimed this item.');
      return { ...item, status: 'claimed' };
    });
    await store.update('items', match.lostId, (item) => ({ ...item, status: 'claimed' }));
    const handoverCode = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await store.update('matches', match.id, (current) => ({
      ...current,
      status: 'verified',
      handoverCode,
      codeAttempts: 0,
    }));
    await Promise.all([
      notify(match.seekerId, match.id, 'Ownership verified. Collect your item and show your handover code.'),
      notify(match.finderId, match.id, 'Owner verified. Ask for their handover code when you meet.'),
    ]);
  }

  /** Recovery agent: the finder confirms the handover with the owner's code. */
  async function handover(matchId, code, user) {
    await openCase(matchId, user, 'finder');
    const match = await store.update('matches', matchId, (current) => {
      if (current.status !== 'verified') throw new HttpError(409, 'This item is not awaiting handover.');
      if (current.codeAttempts >= LIMITS.codeAttempts) throw new HttpError(429, 'Too many incorrect codes.');
      return safeEqual(code, current.handoverCode)
        ? { ...current, status: 'returned' }
        : { ...current, codeAttempts: current.codeAttempts + 1 };
    });
    if (match.status !== 'returned') throw new HttpError(400, 'That code is not correct.');
    await Promise.all(
      [match.lostId, match.foundId].map((id) =>
        store.update('items', id, (item) => ({ ...item, status: 'returned' })),
      ),
    );
    await notify(match.seekerId, match.id, 'Return confirmed. Case closed.');
  }

  return { submit, questions, answer, handover };
}
