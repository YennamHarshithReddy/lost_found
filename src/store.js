/**
 * Persistence with one small interface, backed by Firestore in production and
 * by memory for local development and tests.
 *
 * get(collection, id)            -> document or null
 * set(collection, id, data)      -> writes a whole document
 * find(collection, field, value) -> documents where field equals value
 * update(collection, id, change) -> atomic read-modify-write; change(current)
 *                                   returns the next document, or throws to abort
 */
import { Firestore } from '@google-cloud/firestore';

const MAX_RESULTS = 200;

export function firestoreStore(db = new Firestore({ ignoreUndefinedProperties: true })) {
  const ref = (collection, id) => db.collection(collection).doc(id);
  return {
    async get(collection, id) {
      return (await ref(collection, id).get()).data() ?? null;
    },
    async set(collection, id, data) {
      await ref(collection, id).set(data);
    },
    async find(collection, field, value) {
      const snapshot = await db.collection(collection).where(field, '==', value).limit(MAX_RESULTS).get();
      return snapshot.docs.map((doc) => doc.data());
    },
    update(collection, id, change) {
      return db.runTransaction(async (transaction) => {
        const next = change((await transaction.get(ref(collection, id))).data() ?? null);
        transaction.set(ref(collection, id), next);
        return next;
      });
    },
  };
}

export function memoryStore() {
  const collections = new Map();
  const table = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  };
  const copy = (value) => (value ? structuredClone(value) : null);
  return {
    async get(collection, id) {
      return copy(table(collection).get(id));
    },
    async set(collection, id, data) {
      table(collection).set(id, copy(data));
    },
    async find(collection, field, value) {
      return [...table(collection).values()]
        .filter((doc) => doc[field] === value)
        .slice(0, MAX_RESULTS)
        .map(copy);
    },
    // Atomic because nothing is awaited between the read and the write.
    async update(collection, id, change) {
      const next = change(copy(table(collection).get(id)));
      table(collection).set(id, copy(next));
      return next;
    },
  };
}
