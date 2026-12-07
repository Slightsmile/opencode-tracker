import assert from 'node:assert/strict';
import test from 'node:test';
import { checkProvider, probeModel } from '../lib/check.mjs';
import { modelsUrl, chatUrl, authHeaders } from '../lib/config.mjs';

const provider = { id: 'example', baseURL: 'https://example.invalid/v1', npm: '@ai-sdk/openai-compatible' };

test('probe TPS uses reported completion tokens, including reasoning, over the whole request', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => { const value = now; now += 2000; return value; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://example.invalid/v1/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.max_tokens, 16);
    assert.equal(body.stream, false);
    return Response.json({ choices: [{ message: { content: 'OK' } }], usage: {
      prompt_tokens: 10, completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 80 },
    } });
  });
  const result = await probeModel(provider, 'fake-test-key', 'model');
  assert.equal(result.ok, true);
  assert.equal(result.inputTokens, 10);
  assert.equal(result.outputTokens, 100);
  assert.equal(result.e2eTps, 50);
  assert.equal(result.reply, 'OK');
});

test('Anthropic probes read Anthropic token fields', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => { const value = now; now += 2000; return value; });
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://example.invalid/v1/messages');
    return Response.json({ content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 12, output_tokens: 50 } });
  });
  const result = await probeModel({ ...provider, npm: '@ai-sdk/anthropic' }, 'fake-test-key', 'model');
  assert.equal(result.inputTokens, 12);
  assert.equal(result.outputTokens, 50);
  assert.equal(result.e2eTps, 25);
});

test('missing token usage and zero-duration probes do not create a speed estimate', async (t) => {
  t.mock.method(Date, 'now', () => 1000);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'OK' } }] }));
  const missing = await probeModel(provider, 'fake-test-key', 'model');
  assert.equal(missing.outputTokens, null);
  assert.equal(missing.e2eTps, null);
  globalThis.fetch.mock.mockImplementation(async () => Response.json({ usage: { completion_tokens: 20 } }));
  const instant = await probeModel(provider, 'fake-test-key', 'model');
  assert.equal(instant.e2eTps, null);
});

test('failed probes retain the provider error and do not report TPS', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Insufficient balance' } }, { status: 403 }));
  const result = await probeModel(provider, 'fake-test-key', 'model');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Insufficient balance');
  assert.equal(result.e2eTps, undefined);
});

test('Responses probes use model aliases and native usage fields', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => { const value = now; now += 2000; return value; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://example.invalid/v1/responses');
    const body = JSON.parse(options.body);
    assert.equal(body.input, 'Reply with exactly: OK');
    assert.equal(body.model, 'remote-coder');
    assert.equal(body.max_output_tokens, 16);
    assert.equal(body.messages, undefined);
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 8, output_tokens: 30 } });
  });
  const result = await probeModel({ ...provider, npm: '@opencode/ai/providers/openai/responses', catalogModels: [{ id: 'alias', modelID: 'remote-coder' }] }, 'test-key', 'alias');
  assert.equal(result.reply, 'OK');
  assert.equal(result.inputTokens, 8);
  assert.equal(result.outputTokens, 30);
  assert.equal(result.e2eTps, 15);
});

test('Gemini probes and model lists use Gemini URLs, authentication and token metadata', async (t) => {
  const google = { ...provider, baseURL: 'https://example.invalid/v1beta', npm: '@opencode/ai/providers/google' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers['x-goog-api-key'], 'test-key');
    assert.equal(options.headers.Authorization, undefined);
    if (options.method === 'GET') {
      assert.equal(url, 'https://example.invalid/v1beta/models');
      return Response.json({ models: [{ name: 'models/gemini-test' }] });
    }
    assert.equal(url, 'https://example.invalid/v1beta/models/gemini-test:generateContent');
    assert.equal(JSON.parse(options.body).generationConfig.maxOutputTokens, 16);
    return Response.json({ candidates: [{ content: { parts: [{ text: 'OK' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 20 } });
  });
  const check = await checkProvider(google, 'test-key');
  assert.deepEqual(check.models, ['gemini-test']);
  const probe = await probeModel(google, 'test-key', 'models/gemini-test');
  assert.equal(probe.reply, 'OK');
  assert.equal(probe.inputTokens, 10);
  assert.equal(probe.outputTokens, 25);
});

test('local keyless servers and custom header credentials can be checked', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(options.headers.Authorization, undefined);
    return Response.json(options.method === 'GET' ? { data: [{ id: 'local-model' }] } : { choices: [{ message: { content: 'OK' } }] });
  });
  const local = { ...provider, keyOptional: true };
  assert.equal((await checkProvider(local, null)).ok, true);
  assert.equal((await probeModel(local, null, 'local-model')).ok, true);
  assert.equal((await checkProvider({ ...provider, headers: { 'x-api-key': 'header-key' } }, null)).ok, true);
  assert.equal(calls, 3);
});

test('unsupported credentials, packages and invalid endpoints do not send requests', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('must not call'); });
  assert.equal((await checkProvider({ ...provider, authType: 'oauth' }, null)).status, 'unsupported');
  assert.equal((await probeModel({ ...provider, npm: '@opencode/ai/providers/amazon-bedrock' }, 'key', 'model')).status, 'unsupported');
  assert.equal((await checkProvider({ ...provider, baseURL: 'file:///secret' }, 'key')).status, 'error');
  assert.equal((await checkProvider(provider, null)).status, 'no-key');
  assert.equal(calls, 0);
});

test('auth fallback preserves provider headers and versioned URLs', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push(url);
    assert.equal(options.headers['X-Team'], 'team');
    return options.headers.Authorization ? Response.json({ error: 'Use x-api-key' }, { status: 401 }) : Response.json({ data: [{ id: 'model' }] });
  });
  assert.equal((await checkProvider({ ...provider, headers: { 'X-Team': 'team' } }, 'key')).ok, true);
  assert.deepEqual(urls, ['https://example.invalid/v1/models', 'https://example.invalid/v1/models']);
  assert.equal(modelsUrl({ ...provider, baseURL: 'https://example.invalid/v1beta1/' }), 'https://example.invalid/v1beta1/models');
  assert.equal(chatUrl({ ...provider, npm: '@opencode/ai/providers/anthropic-compatible' }), 'https://example.invalid/v1/messages');
  assert.equal(authHeaders({ ...provider, npm: '@opencode/ai/providers/anthropic' }, 'key')['x-api-key'], 'key');
  assert.equal(chatUrl({ ...provider, npm: '@ai-sdk/openai' }), 'https://example.invalid/v1/chat/completions');
  const customAuth = authHeaders({ ...provider, headers: { authorization: 'Bearer custom-key' } }, 'default-key');
  assert.equal(new Headers(customAuth).get('authorization'), 'Bearer custom-key');
});
