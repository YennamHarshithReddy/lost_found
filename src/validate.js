/** Validation of everything that arrives from the browser. */
import { HttpError } from './errors.js';

const MAX_IMAGE_BYTES = 700 * 1024; // stays under Firestore's 1 MiB document limit
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const MAGIC_BYTES = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 4).toString('hex') === '89504e47',
  'image/webp': (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
};

/** Returns the trimmed string, or throws if its length is out of range. */
export function text(value, label, min, max) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (clean.length < min || clean.length > max) {
    throw new HttpError(400, `${label} must be ${min} to ${max} characters.`);
  }
  return clean;
}

/** Parses a base64 data URL and confirms the bytes match the declared type. */
export function image(dataUrl) {
  if (!dataUrl) return null;
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(dataUrl);
  if (!match) throw new HttpError(400, 'Photo must be a JPEG, PNG or WebP image.');
  const [, mimeType, data] = match;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) throw new HttpError(400, 'Photo is too large.');
  if (!MAGIC_BYTES[mimeType](bytes)) throw new HttpError(400, 'Photo content does not match its type.');
  return { mimeType, data };
}

/** Validates a lost or found report. */
export function report(body = {}, now = Date.now()) {
  const { type } = body;
  if (type !== 'lost' && type !== 'found') throw new HttpError(400, 'Report type must be lost or found.');
  const time = Date.parse(body.eventAt);
  if (!(time <= now + CLOCK_SKEW_MS && time >= now - YEAR_MS)) {
    throw new HttpError(400, 'Date and time must be within the past year.');
  }
  return {
    type,
    title: text(body.title, 'Item name', 3, 80),
    description: text(body.description, 'Description', 10, 1000),
    location: text(body.location, 'Location', 2, 120),
    eventAt: new Date(time).toISOString(),
    pickup: type === 'found' ? text(body.pickup, 'Collection point', 3, 200) : '',
    image: image(body.image),
  };
}
