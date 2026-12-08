/** Builds an app instance from environment configuration. */
import { randomBytes } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
import { GoogleGenAI } from '@google/genai';
import { createApp } from './app.js';
import { googleVerifier } from './auth.js';
import { createGemini } from './gemini.js';
import { createHuggingFace, withFallback } from './huggingface.js';
import { firestoreStore, memoryStore } from './store.js';

export function configuredApp(env = process.env) {
  const deployed = Boolean(env.K_SERVICE || env.VERCEL);
  if (deployed && !env.SESSION_SECRET) {
    throw new Error('SESSION_SECRET must be set in a deployed environment.');
  }

  // Vertex AI uses application default credentials; the Gemini Developer API
  // reads GEMINI_API_KEY from the environment.
  const client = new GoogleGenAI({ httpOptions: { timeout: 45_000 } });
  const gemini = createGemini(client, env.GEMINI_MODEL || 'gemini-3.8-flash');
  const ai = env.HF_TOKEN
    ? withFallback(createHuggingFace(env.HF_TOKEN, env.HF_MODEL || 'Qwen/Qwen3-VL-8B-Instruct'), gemini)
    : gemini;
  const useFirestore = env.K_SERVICE || env.USE_FIRESTORE === 'true';
  const credentials = env.GOOGLE_SERVICE_ACCOUNT_JSON
    ? JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON)
    : undefined;
  const store = useFirestore
    ? firestoreStore(new Firestore({
      ignoreUndefinedProperties: true,
      credentials,
      projectId: env.GOOGLE_CLOUD_PROJECT || credentials?.project_id,
    }))
    : memoryStore();

  return {
    app: createApp({
      store,
      ai,
      sessionSecret: env.SESSION_SECRET || randomBytes(32).toString('hex'),
      googleClientId: env.GOOGLE_CLIENT_ID || '',
      verifyGoogle: googleVerifier(env.GOOGLE_CLIENT_ID),
      allowGuest: env.ALLOW_GUEST !== 'false',
      secureCookies: deployed,
    }),
    storeName: useFirestore ? 'firestore' : 'memory',
  };
}
