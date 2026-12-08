/** Unit tests for scoring, validation, sessions and the Gemini and Firestore adapters. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { shortlist, timeScore } from '../src/agents.js';
import { createSessions, googleVerifier } from '../src/auth.js';
import { createGemini, percent } from '../src/gemini.js';
import { firestoreStore } from '../src/store.js';
import * as validate from '../src/validate.js';

const at = (hours) => new Date(Date.UTC(2026, 0, 10) + hours * 3_600_000).toISOString();

describe('matching signals', () => {
  it('scores timestamps and rules out impossible order', () => {
    assert.equal(timeScore(at(0), at(2)), 100);
    assert.equal(timeScore(at(0), at(-48)), null);
    assert.ok(timeScore(at(0), at(100)) < 100);
    assert.equal(timeScore(at(0), at(10_000)), 20);
  });

  it('shortlists the closest plausible reports from other people', () => {
    const make = (id, ownerId, title, hours) => ({
      id, ownerId, title, description: '', location: 'library', eventAt: at(hours), type: 'found',
      attributes: { category: 'bag' },
    });
    const lost = { ...make('l', 'me', 'blue backpack', 0), type: 'lost' };
    const result = shortlist(lost, [
      make('mine', 'me', 'blue backpack', 1),
      make('early', 'a', 'blue backpack', -72),
      make('weak', 'b', 'umbrella', 1),
      make('strong', 'c', 'blue backpack', 1),
    ]);
    assert.deepEqual(result.map(({ other }) => other.id), ['strong', 'weak']);
  });
});

describe('validation', () => {
  const base = {
    type: 'lost', title: 'Keys', description: 'Three keys on a red ring', location: 'Gym',
    eventAt: new Date().toISOString(),
  };

  it('accepts a good report and trims text', () => {
    assert.equal(validate.report({ ...base, title: '  Keys  ' }).title, 'Keys');
  });

  it('rejects bad types, future dates and missing collection points', () => {
    assert.throws(() => validate.report({ ...base, type: 'stolen' }), /lost or found/);
    assert.throws(() => validate.report({ ...base, eventAt: '2999-01-01' }), /past year/);
    assert.throws(() => validate.report({ ...base, type: 'found' }), /Collection point/);
  });

  it('rejects disguised, unsupported and oversized images', () => {
    const url = (type, bytes) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
    assert.throws(() => validate.image(url('image/png', 'not a png')), /does not match/);
    assert.throws(() => validate.image(url('image/svg+xml', '<svg/>')), /JPEG, PNG or WebP/);
    assert.throws(() => validate.image(url('image/jpeg', Buffer.alloc(800 * 1024))), /too large/);
    assert.equal(validate.image(url('image/webp', 'RIFF0000WEBP')).mimeType, 'image/webp');
  });
});

describe('authentication', () => {
  const issue = (sessions) => {
    let cookie;
    sessions.start({ setHeader: (_, value) => (cookie = value) }, { id: '1', name: 'A' });
    return cookie;
  };

  it('issues hardened cookies that only the same secret accepts', () => {
    const cookie = issue(createSessions('one'));
    assert.match(cookie, /HttpOnly; SameSite=Strict.*Secure/);
    const req = { headers: { cookie: cookie.split(';')[0] } };
    assert.deepEqual(createSessions('one').read(req), { id: '1', name: 'A' });
    assert.equal(createSessions('two').read(req), null);
  });

  it('maps a verified Google token to a user', async () => {
    const client = { verifyIdToken: async () => ({ getPayload: () => ({ sub: '7', email: 'a@b.c' }) }) };
    assert.deepEqual(await googleVerifier('id', client)('token'), { id: 'google:7', name: 'a@b.c' });
  });
});

describe('Gemini adapter', () => {
  const requests = [];
  const reply = { questions: ['a', 'b', 'c'], results: [], score: 140, category: 'bag' };
  const gemini = createGemini(
    { models: { generateContent: async (request) => (requests.push(request), { text: JSON.stringify(reply) }) } },
    'test-model',
  );
  const item = { id: '1', title: 'Bag' };
  const image = { mimeType: 'image/jpeg', data: 'abc' };

  it('sends photos with a guarded, schema-constrained request', async () => {
    await gemini.analyze(item, image);
    const [request] = requests;
    assert.equal(request.model, 'test-model');
    assert.match(request.config.systemInstruction, /untrusted/);
    assert.equal(request.config.responseMimeType, 'application/json');
    assert.deepEqual(request.contents[0].parts.at(-1), { inlineData: image });
  });

  it('returns parsed results and clamps scores', async () => {
    assert.deepEqual(await gemini.judge({ item }, [{ item, image }]), []);
    assert.equal((await gemini.questions(item, null)).length, 3);
    const graded = await gemini.grade({ found: item, lost: item, questions: ['q'], answers: ['a'] });
    assert.equal(graded, 100);
    assert.equal(percent('nonsense'), 0);
  });
});

describe('Firestore adapter', () => {
  it('maps the store interface onto Firestore calls', async () => {
    const docs = new Map();
    const doc = (key) => ({ key, get: async () => ({ data: () => docs.get(key) }), set: async (v) => docs.set(key, v) });
    const db = {
      collection: (name) => ({
        doc: (id) => doc(`${name}/${id}`),
        where: (field, _, value) => ({
          limit: () => ({
            get: async () => ({
              docs: [...docs.values()].filter((d) => d[field] === value).map((d) => ({ data: () => d })),
            }),
          }),
        }),
      }),
      runTransaction: (work) =>
        work({ get: (ref) => ref.get(), set: (ref, value) => docs.set(ref.key, value) }),
    };
    const store = firestoreStore(db);
    assert.equal(await store.get('items', '1'), null);
    await store.set('items', '1', { owner: 'a', n: 1 });
    await store.update('items', '1', (current) => ({ ...current, n: current.n + 1 }));
    assert.deepEqual(await store.find('items', 'owner', 'a'), [{ owner: 'a', n: 2 }]);
  });
});
