import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createHuggingFace, withFallback } from '../src/huggingface.js';

it('sends image and structured prompt to Hugging Face', async () => {
  let sent;
  const ai = createHuggingFace('test-token', 'test-vision-model', async (_url, options) => {
    sent = JSON.parse(options.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"category":"wallet","color":"black","brand":"","features":[]}' } }] }) };
  });
  const result = await ai.analyze({ title: 'Wallet' }, { mimeType: 'image/jpeg', data: 'abc' });
  assert.equal(result.category, 'wallet');
  assert.equal(sent.model, 'test-vision-model');
  assert.equal(sent.messages[1].content.at(-1).image_url.url, 'data:image/jpeg;base64,abc');
});

it('falls back to Gemini when Hugging Face fails', async () => {
  const ai = withFallback({ analyze: async () => { throw new Error('unavailable'); } }, { analyze: async () => ({ category: 'bag' }) });
  assert.deepEqual(await ai.analyze({ title: 'Bag' }), { category: 'bag' });
});
