/** Stateless, HMAC-signed session cookies and Google Sign-In verification. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';

const COOKIE = 'session';
const MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/** Constant-time string comparison. */
export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createSessions(secret, { secure = true } = {}) {
  const sign = (payload) => createHmac('sha256', secret).update(payload).digest('base64url');
  const cookie = (value, maxAge) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

  return {
    start(res, user) {
      const expires = Date.now() + MAX_AGE_SECONDS * 1000;
      const payload = Buffer.from(JSON.stringify({ ...user, expires })).toString('base64url');
      res.setHeader('Set-Cookie', cookie(`${payload}.${sign(payload)}`, MAX_AGE_SECONDS));
    },
    end(res) {
      res.setHeader('Set-Cookie', cookie('', 0));
    },
    /** Returns { id, name } for a valid, unexpired cookie, otherwise null. */
    read(req) {
      const value = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1];
      const [payload, signature] = value?.split('.') ?? [];
      if (!payload || !signature || !safeEqual(signature, sign(payload))) return null;
      const { id, name, expires } = JSON.parse(Buffer.from(payload, 'base64url').toString());
      return expires > Date.now() ? { id, name } : null;
    },
  };
}

/** Returns a function that turns a Google ID token into a user. */
export function googleVerifier(clientId, client = new OAuth2Client()) {
  return async (idToken) => {
    const ticket = await client.verifyIdToken({ idToken, audience: clientId });
    const { sub, name, email } = ticket.getPayload();
    return { id: `google:${sub}`, name: name || email };
  };
}
