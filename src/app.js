/** HTTP layer: security middleware, routes and error handling. */
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { createAgents } from './agents.js';
import { createSessions } from './auth.js';
import { HttpError } from './errors.js';
import * as validate from './validate.js';
import { canSeeImage, dashboard } from './views.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const GSI = 'https://accounts.google.com/gsi/';

/** Structured logs are picked up by Google Cloud Logging. */
export const log = (severity, message, extra) => console.log(JSON.stringify({ severity, message, ...extra }));

const securityHeaders = helmet({
  contentSecurityPolicy: {
    directives: {
      scriptSrc: ["'self'", `${GSI}client`],
      styleSrc: ["'self'", 'https://fonts.googleapis.com', `${GSI}style`],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'", GSI],
      frameSrc: [GSI],
    },
  },
  // Both are required for the Google Sign-In popup to work.
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
});

const limit = (max, options) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many requests. Please wait a few minutes.' },
    ...options,
  });

export function createApp({ store, ai, sessionSecret, googleClientId = '', verifyGoogle, allowGuest = true, secureCookies = true }) {
  const app = express();
  const sessions = createSessions(sessionSecret, { secure: secureCookies });
  const agents = createAgents({ store, ai });

  app.set('trust proxy', 1); // Cloud Run terminates TLS in front of the app
  app.use(securityHeaders, compression());
  app.use(express.static(PUBLIC_DIR, { maxAge: '5m' }));
  app.get('/health', (req, res) => res.json({ ok: true }));

  const api = express.Router();
  api.use(limit(600), express.json({ limit: '1mb' }), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    req.body ??= {};
    next();
  });

  api.get('/session', (req, res) => {
    res.json({ user: sessions.read(req), googleClientId, allowGuest });
  });

  api.post('/session', limit(30), async (req, res) => {
    const { credential, name } = req.body;
    let user;
    if (credential && googleClientId) {
      user = await verifyGoogle(String(credential)).catch(() => {
        throw new HttpError(401, 'Google sign-in failed.');
      });
    } else if (allowGuest) {
      user = { id: `guest:${randomUUID()}`, name: validate.text(name, 'Name', 2, 40) };
    } else {
      throw new HttpError(401, 'Please sign in with Google.');
    }
    sessions.start(res, user);
    res.status(201).json({ user });
  });

  api.delete('/session', (req, res) => {
    sessions.end(res);
    res.status(204).end();
  });

  // Every route below requires a signed-in user.
  api.use((req, res, next) => {
    req.user = sessions.read(req);
    if (!req.user) throw new HttpError(401, 'Please sign in.');
    next();
  });
  const aiLimit = limit(30, { keyGenerator: (req) => req.user.id });

  api.get('/dashboard', async (req, res) => {
    res.json(await dashboard(store, req.user.id));
  });

  api.post('/reports', aiLimit, async (req, res) => {
    const { item, trace } = await agents.submit(validate.report(req.body), req.user);
    log('INFO', 'report submitted', { itemId: item.id, type: item.type });
    res.status(201).json({ id: item.id, trace });
  });

  api.get('/reports/:id/image', async (req, res) => {
    const allowed = await canSeeImage(store, req.params.id, req.user.id);
    const image = allowed && (await store.get('images', req.params.id));
    if (!image) throw new HttpError(404, 'Photo not found.');
    res.set('Cache-Control', 'private, max-age=3600').type(image.mimeType).send(Buffer.from(image.data, 'base64'));
  });

  api.post('/matches/:id/questions', aiLimit, async (req, res) => {
    res.json({ questions: await agents.questions(req.params.id, req.user) });
  });

  api.post('/matches/:id/answers', aiLimit, async (req, res) => {
    const { answers } = req.body;
    if (!Array.isArray(answers) || answers.length !== 3) throw new HttpError(400, 'Answer all three questions.');
    const clean = answers.map((value) => validate.text(value, 'Each answer', 1, 300));
    res.json(await agents.answer(req.params.id, clean, req.user));
  });

  api.post('/matches/:id/handover', async (req, res) => {
    await agents.handover(req.params.id, validate.text(req.body.code, 'Code', 6, 6), req.user);
    res.status(204).end();
  });

  api.post('/notifications/read', async (req, res) => {
    const unread = (await store.find('notifications', 'userId', req.user.id)).filter((n) => !n.read);
    await Promise.all(unread.map((n) => store.set('notifications', n.id, { ...n, read: true })));
    res.status(204).end();
  });

  app.use('/api', api);

  // Express recognises an error handler by its four parameters.
  app.use((error, req, res, next) => {
    const status = error.status ?? 500;
    if (status >= 500) log('ERROR', error.message, { path: req.path, stack: error.stack });
    const expected = error instanceof HttpError || error.expose;
    res.status(status).json({ error: expected ? error.message : 'Something went wrong. Please try again.' });
  });

  return app;
}
