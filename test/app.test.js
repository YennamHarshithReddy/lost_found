/** Integration tests: the whole agentic workflow over real HTTP, with Gemini faked. */
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it, mock } from 'node:test';
import { createApp } from '../src/app.js';
import { memoryStore } from '../src/store.js';

const PHOTO = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString('base64')}`;

function fakeAi() {
  return {
    analyze: async () => ({ category: 'wallet', color: 'black', brand: '', features: [] }),
    judge: async (subject, candidates) =>
      candidates.map(({ item }) => ({ id: item.id, itemScore: 92, locationScore: 80, reason: 'Same wallet.' })),
    questions: async () => ['What is inside?', 'Any marks?', 'Which brand?'],
    grade: async ({ answers }) => (answers[0] === 'correct' ? 95 : 10),
  };
}

mock.method(console, 'log', () => {}); // keep structured app logs out of test output

const servers = [];
after(() => servers.forEach((server) => server.close()));

async function start(options = {}) {
  const ai = options.ai ?? fakeAi();
  const app = createApp({ store: memoryStore(), sessionSecret: 'test-secret', secureCookies: false, ...options, ai });
  const server = app.listen(0);
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://localhost:${server.address().port}`;

  /** A browser-like client that keeps its own session cookie. */
  function client() {
    let cookie = '';
    return async (path, { method = 'GET', body } = {}) => {
      const response = await fetch(base + path, {
        method,
        headers: { cookie, ...(body && { 'content-type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      const type = response.headers.get('content-type') ?? '';
      const data = type.includes('json') ? await response.json() : await response.arrayBuffer();
      return { status: response.status, headers: response.headers, data };
    };
  }

  async function signedIn(name) {
    const request = client();
    await request('/api/session', { method: 'POST', body: { name } });
    return request;
  }
  return { base, client, signedIn };
}

const report = (type, extra = {}) => ({
  type,
  title: 'Black wallet',
  description: 'Black leather wallet with a student card',
  location: 'Central library',
  eventAt: new Date().toISOString(),
  pickup: 'Security desk',
  image: type === 'found' ? PHOTO : '',
  ...extra,
});

const post = (body) => ({ method: 'POST', body });
const dashboard = async (request) => (await request('/api/dashboard')).data;

describe('recovery workflow', () => {
  let app;
  let finder;
  let owner;
  let matchId;
  let foundId;

  beforeEach(async () => {
    app = await start();
    finder = await app.signedIn('Finder');
    owner = await app.signedIn('Owner');
    foundId = (await finder('/api/reports', post(report('found')))).data.id;
    const lost = await owner('/api/reports', post(report('lost')));
    assert.equal(lost.status, 201);
    assert.deepEqual(lost.data.trace.map((step) => step.agent), ['Intake', 'Matching', 'Notification']);
    matchId = (await dashboard(owner)).matches[0].id;
  });

  const answer = (request, first) =>
    request(`/api/matches/${matchId}/answers`, post({ answers: [first, 'b', 'c'] }));
  const ask = () => owner(`/api/matches/${matchId}/questions`, post());

  it('notifies both people without leaking the finder’s details', async () => {
    const seen = await dashboard(owner);
    assert.equal(seen.matches[0].status, 'pending');
    assert.equal(seen.notifications.length, 1);
    assert.equal((await dashboard(finder)).notifications.length, 1);
    for (const secret of ['found', 'reason', 'handoverCode']) assert.equal(seen.matches[0][secret], undefined);
    assert.equal((await owner(`/api/reports/${foundId}/image`)).status, 404);
  });

  it('verifies the owner, releases details and closes the case with the code', async () => {
    assert.equal((await ask()).data.questions.length, 3);
    assert.deepEqual((await answer(owner, 'correct')).data, { verified: true });

    const [match] = (await dashboard(owner)).matches;
    assert.equal(match.found.pickup, 'Security desk');
    assert.match(match.handoverCode, /^\d{6}$/);
    assert.equal((await owner(`/api/reports/${foundId}/image`)).status, 200);

    const [finderView] = (await dashboard(finder)).matches;
    assert.equal(finderView.handoverCode, undefined);
    assert.equal(finderView.claimant, 'Owner');

    const handover = (code) => finder(`/api/matches/${matchId}/handover`, post({ code }));
    const wrong = match.handoverCode === '000000' ? '111111' : '000000';
    assert.equal((await handover(wrong)).status, 400);
    assert.equal((await handover(match.handoverCode)).status, 204);
    assert.equal((await dashboard(owner)).reports[0].status, 'returned');
  });

  it('locks out a claimant after two wrong attempts, even via a new report', async () => {
    await ask();
    assert.deepEqual((await answer(owner, 'wrong')).data, { verified: false, attemptsLeft: 1 });
    assert.deepEqual((await answer(owner, 'wrong')).data, { verified: false, attemptsLeft: 0 });
    assert.equal((await answer(owner, 'correct')).status, 409);

    await owner('/api/reports', post(report('lost')));
    const second = (await dashboard(owner)).matches.find((m) => m.status === 'pending');
    await owner(`/api/matches/${second.id}/questions`, post());
    matchId = second.id;
    assert.equal((await answer(owner, 'correct')).status, 429);
  });

  it('gives an item to only one claimant', async () => {
    const other = await app.signedIn('Other');
    await other('/api/reports', post(report('lost')));
    const rival = (await dashboard(other)).matches[0];
    await other(`/api/matches/${rival.id}/questions`, post());
    await ask();
    await answer(owner, 'correct');

    const late = await other(`/api/matches/${rival.id}/answers`, post({ answers: ['correct', 'b', 'c'] }));
    assert.equal(late.status, 409);
    assert.equal((await dashboard(other)).matches[0].status, 'closed');
  });

  it('stops strangers and wrong roles from acting on a match', async () => {
    const stranger = await app.signedIn('Stranger');
    assert.equal((await stranger(`/api/matches/${matchId}/questions`, post())).status, 404);
    assert.equal((await finder(`/api/matches/${matchId}/questions`, post())).status, 404);
    assert.equal((await owner(`/api/matches/${matchId}/handover`, post({ code: '123456' }))).status, 404);
    assert.equal((await answer(owner, 'correct')).status, 409); // questions not requested yet
  });

  it('marks alerts as read', async () => {
    assert.equal((await owner('/api/notifications/read', post())).status, 204);
    assert.equal((await dashboard(owner)).notifications[0].read, true);
  });
});

describe('security and errors', () => {
  it('requires a session and rejects a forged cookie', async () => {
    const { base, client } = await start();
    assert.equal((await client()('/api/dashboard')).status, 401);
    const forged = Buffer.from(JSON.stringify({ id: 'x', name: 'x', expires: Date.now() + 1e6 })).toString('base64url');
    const response = await fetch(`${base}/api/dashboard`, { headers: { cookie: `session=${forged}.bad` } });
    assert.equal(response.status, 401);
  });

  it('sends security headers and serves the interface', async () => {
    const { client } = await start();
    const page = await client()('/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  });

  it('validates input and signs out', async () => {
    const { signedIn } = await start();
    const user = await signedIn('Sam');
    assert.equal((await user('/api/reports', post(report('lost', { title: '' })))).status, 400);
    assert.equal((await user('/api/matches/x/answers', post({ answers: ['one'] }))).status, 400);
    assert.equal((await user('/api/session', { method: 'DELETE' })).status, 204);
    assert.equal((await user('/api/dashboard')).status, 401);
  });

  it('supports Google Sign-In and can disable guests', async () => {
    const { client } = await start({
      googleClientId: 'client-id',
      allowGuest: false,
      verifyGoogle: async (token) => {
        if (token !== 'good') throw new Error('bad token');
        return { id: 'google:1', name: 'Gita' };
      },
    });
    const request = client();
    assert.equal((await request('/api/session', post({ name: 'Guest' }))).status, 401);
    assert.equal((await request('/api/session', post({ credential: 'forged' }))).status, 401);
    assert.equal((await request('/api/session', post({ credential: 'good' }))).data.user.name, 'Gita');
  });

  it('hides internal errors, saves nothing and refunds the attempt when Gemini fails', async () => {
    const ai = fakeAi();
    const { signedIn } = await start({ ai });
    const finder = await signedIn('Finder');
    const owner = await signedIn('Owner');
    await finder('/api/reports', post(report('found')));
    await owner('/api/reports', post(report('lost')));
    const [match] = (await dashboard(owner)).matches;
    await owner(`/api/matches/${match.id}/questions`, post());

    const outage = async () => {
      throw new Error('secret upstream detail');
    };
    ai.grade = outage;
    const failed = await owner(`/api/matches/${match.id}/answers`, post({ answers: ['a', 'b', 'c'] }));
    assert.equal(failed.status, 500);
    assert.doesNotMatch(failed.data.error, /secret/);
    assert.equal((await dashboard(owner)).matches[0].attemptsLeft, 2);

    ai.analyze = outage;
    await owner('/api/reports', post(report('lost')));
    assert.equal((await dashboard(owner)).reports.length, 1);
  });
});
