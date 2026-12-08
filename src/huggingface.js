import { createGemini } from './gemini.js';

/** Adapts Hugging Face's OpenAI-compatible vision chat API to our prompts. */
export function createHuggingFace(token, model = 'Qwen/Qwen3-VL-8B-Instruct', fetcher = fetch) {
  const client = { models: { async generateContent(request) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40_000);
    try {
      const content = request.contents[0].parts.map((part) => part.inlineData
        ? { type: 'image_url', image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` } }
        : { type: 'text', text: part.text });
      const response = await fetcher('https://router.huggingface.co/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: request.model,
          messages: [
            { role: 'system', content: `${request.config.systemInstruction} Return only valid JSON matching this schema: ${JSON.stringify(request.config.responseJsonSchema)}` },
            { role: 'user', content },
          ],
          response_format: { type: 'json_object' },
          max_tokens: 800,
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Hugging Face returned ${response.status}`);
      const result = await response.json();
      const text = result.choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new Error('Hugging Face returned an empty response');
      return { text };
    } finally {
      clearTimeout(timer);
    }
  } } };
  return createGemini(client, model);
}

export function withFallback(primary, fallback) {
  return Object.fromEntries(['analyze', 'judge', 'questions', 'grade'].map((method) => [method, async (...args) => {
    try {
      return await primary[method](...args);
    } catch (error) {
      console.warn(JSON.stringify({ severity: 'WARNING', message: 'Primary AI provider failed; using Gemini', method, error: error.message }));
      return fallback[method](...args);
    }
  }]));
}
