import assert from 'node:assert/strict';
import test from 'node:test';
import { createAi } from '../src/ai.js';

const friendly = { style: 'friendly', greeting: 'hi', closing: 'best' };

function ollama(content, message = {}) {
  return Response.json({ done: true, done_reason: 'stop', message: { content, ...message } });
}

test('Ollama requests bounded structured choices on loopback and labels a valid result', async () => {
  const ai = createAi({ provider: 'ollama', model: 'test-model', fetchImpl: async (url, request) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, undefined);
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'test-model');
    assert.equal(body.stream, false);
    assert.equal(body.tools, undefined);
    assert.ok(body.options.num_predict < 200);
    assert.equal(body.format.additionalProperties, false);
    assert.deepEqual(body.format.properties.route.enum, ['order', 'draft', 'unsupported']);
    assert.deepEqual(body.format.properties.style.enum, ['friendly']);
    assert.deepEqual(JSON.parse(body.messages[1].content), { question: 'Draft a friendly reply for [order].', style: 'friendly' });
    return ollama(JSON.stringify({ route: 'draft', ...friendly }));
  } });

  const picked = await ai.route({ question: 'Draft a friendly reply for [order].', style: 'friendly', choices: ['order', 'draft', 'unsupported'], fallbackRoute: 'order' });
  assert.deepEqual(picked, {
    route: 'draft', style: 'friendly', greeting: 'Hi there,', closing: 'All the best,',
    ai: { status: 'model', provider: 'ollama', model: 'test-model', label: 'Ollama assisted' },
  });
});

test('malformed, oversized or disallowed model output yields a neutral draft', async () => {
  const invalidResponses = [
    ollama('not JSON'),
    ollama(JSON.stringify({ ...friendly, message: 'Refund issued.' })),
    ollama(JSON.stringify({ ...friendly, style: 'casual' })),
    ollama(JSON.stringify({ ...friendly, greeting: 'not an approved option' })),
    ollama(JSON.stringify(friendly), { tool_calls: [{ function: { name: 'refund' } }] }),
    ollama(' '.repeat(600) + JSON.stringify(friendly)),
    ollama('x'.repeat(17 * 1024)),
  ];
  for (const response of invalidResponses) {
    const ai = createAi({ provider: 'ollama', fetchImpl: async () => response });
    const picked = await ai.draft('friendly');
    assert.equal(picked.route, 'draft');
    assert.equal(picked.style, 'neutral');
    assert.equal(picked.greeting, 'Hello,');
    assert.deepEqual(picked.ai, { status: 'fallback', provider: 'ollama', label: 'Neutral fallback', reason: 'invalid_output' });
  }
});

test('out-of-scope routing falls back to the deterministic route', async () => {
  const ai = createAi({ provider: 'ollama', fetchImpl: async () => ollama(JSON.stringify({ route: 'returns', ...friendly })) });
  const picked = await ai.route({ question: 'Draft for [order].', style: 'friendly', choices: ['order', 'draft', 'unsupported'], fallbackRoute: 'draft' });
  assert.equal(picked.route, 'draft');
  assert.equal(picked.ai.reason, 'invalid_output');
});

test('model timeout aborts transport and returns a neutral fallback', async () => {
  let signal;
  const ai = createAi({ provider: 'ollama', timeoutMs: 20, fetchImpl: (url, request) => {
    signal = request.signal;
    return new Promise(() => {});
  } });
  const picked = await ai.draft('friendly');
  assert.equal(signal.aborted, true);
  assert.equal(picked.style, 'neutral');
  assert.deepEqual(picked.ai, { status: 'fallback', provider: 'ollama', label: 'Neutral fallback', reason: 'timeout' });
});

test('hosted transport is opt-in and uses the full HTTPS endpoint with the server key', async () => {
  const chatUrl = 'https://models.example.test/vendor/v1/chat/completions';
  const apiKey = 'synthetic-api-key';
  let calls = 0;
  const fetchImpl = async (url, request) => {
    calls++;
    assert.equal(url, chatUrl);
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, `Bearer ${apiKey}`);
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'hosted-test-model');
    assert.equal(body.stream, false);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.ok(body.max_completion_tokens < 200);
    assert.equal(body.tools, undefined);
    assert.deepEqual(JSON.parse(body.messages[1].content), { style: 'friendly' });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(friendly) } }] });
  };
  const options = { model: 'hosted-test-model', chatUrl, apiKey, fetchImpl };
  assert.equal((await createAi(options).draft('friendly')).ai.label, 'Rules');
  assert.equal(calls, 0);
  assert.throws(() => createAi({ ...options, provider: 'hosted', chatUrl: 'http://models.example.test/v1/chat/completions' }), /full HTTPS/);
  assert.throws(() => createAi({ ...options, provider: 'hosted', chatUrl: 'https://models.example.test/v1' }), /full HTTPS/);
  assert.throws(() => createAi({ ...options, provider: 'hosted', apiKey: '' }), /AI_MODEL and AI_API_KEY/);
  const picked = await createAi({ ...options, provider: 'hosted' }).draft('friendly');
  assert.deepEqual(picked.ai, { status: 'model', provider: 'hosted', model: 'hosted-test-model', label: 'Hosted AI assisted' });
  assert.equal(calls, 1);
});
