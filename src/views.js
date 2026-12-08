/**
 * What each person is allowed to see. A possible owner learns nothing that would
 * help them pass verification until they have passed it.
 */
import { LIMITS } from './agents.js';

const reportView = ({ id, type, title, location, eventAt, status, hasImage }) =>
  ({ id, type, title, location, eventAt, status, hasImage });

async function matchView(store, match, userId, item) {
  const [lost, found] = await Promise.all([item(match.lostId), item(match.foundId)]);
  const role = match.seekerId === userId ? 'seeker' : 'finder';
  const released = match.status === 'verified' || match.status === 'returned';
  const closed = match.status === 'pending' && (lost.status !== 'open' || found.status !== 'open');
  const view = {
    id: match.id,
    role,
    score: match.score,
    breakdown: match.breakdown,
    status: closed ? 'closed' : match.status,
    title: role === 'seeker' ? lost.title : found.title,
    category: found.attributes.category,
    location: found.location,
    foundAt: found.eventAt,
  };
  if (role === 'finder') return { ...view, claimant: released ? lost.ownerName : undefined };

  const claim = await store.get('claims', `${userId}_${found.id}`);
  view.attemptsLeft = LIMITS.claimAttempts - (claim?.used ?? 0);
  if (!released) return view;
  return {
    ...view,
    reason: match.reason,
    handoverCode: match.handoverCode,
    found: {
      id: found.id,
      title: found.title,
      description: found.description,
      pickup: found.pickup,
      finder: found.ownerName,
      hasImage: found.hasImage,
    },
  };
}

/** Everything the signed-in user's screen needs, in a single request. */
export async function dashboard(store, userId) {
  const [reports, asSeeker, asFinder, notifications] = await Promise.all([
    store.find('items', 'ownerId', userId),
    store.find('matches', 'seekerId', userId),
    store.find('matches', 'finderId', userId),
    store.find('notifications', 'userId', userId),
  ]);

  const cache = new Map(reports.map((report) => [report.id, report]));
  const item = (id) => {
    if (!cache.has(id)) cache.set(id, store.get('items', id));
    return cache.get(id);
  };
  const newestFirst = (a, b) => b.createdAt - a.createdAt;
  const matches = [...asSeeker, ...asFinder].sort(newestFirst);

  return {
    reports: reports.sort(newestFirst).map(reportView),
    matches: await Promise.all(matches.map((match) => matchView(store, match, userId, item))),
    notifications: notifications
      .sort(newestFirst)
      .slice(0, 20)
      .map(({ id, message, read, createdAt }) => ({ id, message, read, createdAt })),
  };
}

/** A photo is visible to its owner, or to a claimant who has been verified. */
export async function canSeeImage(store, itemId, userId) {
  const item = await store.get('items', itemId);
  if (!item) return false;
  if (item.ownerId === userId) return true;
  const matches = await store.find('matches', 'seekerId', userId);
  return matches.some((m) => m.foundId === itemId && (m.status === 'verified' || m.status === 'returned'));
}
