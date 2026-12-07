import { chatUrl, modelsUrl, protocol, authHeaders } from './config.mjs';

const CHECK_TIMEOUT = 20_000;
const PROBE_TIMEOUT = 45_000;

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function stripTags(text) {
  return String(text || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractError(parsed, text) {
  if (parsed) {
    const e = parsed.error;
    const msg =
      (typeof e === 'string' ? e : e?.message) ||
      parsed.message ||
      parsed.detail ||
      parsed.code ||
      (typeof e === 'object' && e ? e.code : null);
    if (msg) return String(msg).slice(0, 300);
  }
  const clean = stripTags(text);
  return (clean || 'Request failed').slice(0, 300);
}

function extractModels(parsed, provider) {
  const arr =
    (Array.isArray(parsed?.data) && parsed.data) ||
    (Array.isArray(parsed?.models) && parsed.models) ||
    (Array.isArray(parsed?.data?.models) && parsed.data.models) ||
    null;
  if (!arr) return [];
  return arr
    .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || m?.model))
    .map((id) => protocol(provider) === 'google' && typeof id === 'string' ? id.replace(/^models\//, '') : id)
    .filter((x) => typeof x === 'string' && x.length > 0);
}

function classify(status) {
  if (status === 401) return 'denied';
  if (status === 403) return 'blocked';
  if (status === 404) return 'no-models';
  if (status === 429) return 'limited';
  if (status >= 500) return 'down';
  return 'error';
}

const INFO = { live: 100, denied: 6, blocked: 6, limited: 5, 'no-models': 4, error: 3, down: 2, timeout: 1, offline: 0 };

function unavailable(provider, key) {
  if (!protocol(provider) || !provider.baseURL) return { status: 'unsupported', error: 'API checks require a supported HTTP provider and endpoint; recorded usage is still available' };
  try {
    if (!['http:', 'https:'].includes(new URL(provider.baseURL).protocol)) throw new Error();
  } catch {
    return { status: 'error', error: 'Provider baseURL must be a valid HTTP or HTTPS URL' };
  }
  const headerAuth = Object.entries(provider.headers || {}).some(([name, value]) => /^(authorization|x-api-key|api-key|x-goog-api-key)$/i.test(name) && value);
  if (!key && !headerAuth && !provider.keyOptional) {
    return provider.authType === 'oauth'
      ? { status: 'unsupported', error: 'OAuth account: API checks require a separate API key; recorded usage is still available' }
      : { status: 'no-key', error: 'No API key available in config, environment, or OpenCode accounts' };
  }
  return null;
}

/**
 * List models from a provider to find out if its key/endpoint is actually alive.
 */
export async function checkProvider(provider, key, { timeout = CHECK_TIMEOUT } = {}) {
  const checkedAt = new Date().toISOString();
  const started = Date.now();
  const problem = unavailable(provider, key);
  const url = provider.baseURL ? modelsUrl(provider) : null;

  if (problem) {
    return {
      id: provider.id,
      status: problem.status,
      ok: false,
      httpStatus: null,
      latencyMs: null,
      models: [],
      count: 0,
      checkedAt,
      url,
      error: problem.error,
    };
  }

  // Most OpenAI-compatible gateways want Bearer auth; a few proxies want x-api-key.
  // Try both when the first one is rejected with 401/403.
  const headerSets = [authHeaders(provider, key)];
  if (key && ['chat', 'responses'].includes(protocol(provider)) && !Object.keys(provider.headers || {}).some(name => /^(authorization|x-api-key|api-key)$/i.test(name))) {
    headerSets.push({ 'x-api-key': key, ...provider.headers });
  }

  let best = null;

  for (const headers of headerSets) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json, text/plain;q=0.9, */*;q=0.8', ...headers },
        signal: AbortSignal.timeout(timeout),
      });
      const body = await res.text();
      const latencyMs = Date.now() - started;
      const parsed = tryJson(body);

      if (res.ok) {
        const models = extractModels(parsed, provider);
        return {
          id: provider.id,
          status: 'live',
          ok: true,
          httpStatus: res.status,
          latencyMs,
          models,
          count: models.length,
          checkedAt,
          url,
          error: null,
          warning: models.length === 0 ? 'Endpoint responded but returned no model list' : null,
        };
      }

      const candidate = {
        id: provider.id,
        status: classify(res.status),
        ok: false,
        httpStatus: res.status,
        latencyMs,
        models: [],
        count: 0,
        checkedAt,
        url,
        error: extractError(parsed, body),
      };
      if (!best || (INFO[candidate.status] ?? 0) > (INFO[best.status] ?? 0)) best = candidate;
      // A 401/403 is worth retrying with the other auth header style. Anything
      // else is a real answer from a live endpoint.
      if (res.status !== 401 && res.status !== 403) break;
    } catch (err) {
      const latencyMs = Date.now() - started;
      const status = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'offline';
      const candidate = {
        id: provider.id,
        status,
        ok: false,
        httpStatus: null,
        latencyMs,
        models: [],
        count: 0,
        checkedAt,
        url,
        error: err?.message ? String(err.message) : String(err),
      };
      if (!best || (INFO[candidate.status] ?? 0) > (INFO[best.status] ?? 0)) best = candidate;
    }
  }

  return best;
}

/**
 * Send a small completion to prove a specific model can actually generate.
 */
export async function probeModel(provider, key, model, { timeout = PROBE_TIMEOUT } = {}) {
  const at = new Date().toISOString();
  const started = Date.now();

  const problem = unavailable(provider, key);
  if (problem) {
    return { ok: false, ...problem, latencyMs: null, at };
  }

  const type = protocol(provider);
  const configured = provider.catalogModels?.find(m => m.id === model);
  const modelID = configured?.modelID || model;
  const url = chatUrl(provider, modelID);
  const payload = type === 'anthropic'
    ? { model: modelID, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with exactly: OK' }] }
    : type === 'responses'
      ? { model: modelID, input: 'Reply with exactly: OK', max_output_tokens: 16, stream: false }
    : type === 'google'
      ? { contents: [{ role: 'user', parts: [{ text: 'Reply with exactly: OK' }] }], generationConfig: { maxOutputTokens: 16 } }
    : {
        model: modelID,
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        max_tokens: 16,
        temperature: 0,
        stream: false,
      };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...authHeaders(provider, key),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });
    const body = await res.text();
    const parsed = tryJson(body);
    const latencyMs = Date.now() - started;

    if (!res.ok) {
      return {
        ok: false,
        status: classify(res.status),
        httpStatus: res.status,
        latencyMs,
        at,
        error: extractError(parsed, body),
      };
    }

    const reply = type === 'anthropic'
      ? (parsed?.content || []).map((c) => c?.text).filter(Boolean).join(' ')
      : type === 'responses'
        ? (parsed?.output || []).flatMap(o => o.content || []).map(c => c?.text).filter(Boolean).join(' ')
      : type === 'google'
        ? (parsed?.candidates?.[0]?.content?.parts || []).map(p => p?.text).filter(Boolean).join(' ')
      : parsed?.choices?.[0]?.message?.content ?? parsed?.choices?.[0]?.text ?? '';
    const usage = parsed?.usage || parsed?.usageMetadata || null;
    const count = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
    const inputTokens = count(type === 'google' ? usage?.promptTokenCount : usage?.input_tokens ?? usage?.prompt_tokens);
    const outputTokens = type === 'google'
      ? (count(usage?.candidatesTokenCount) == null ? null : usage.candidatesTokenCount + (count(usage?.thoughtsTokenCount) || 0))
      : count(usage?.output_tokens ?? usage?.completion_tokens);

    return {
      ok: true,
      status: 'live',
      httpStatus: res.status,
      latencyMs,
      at,
      reply: String(reply || '').trim().slice(0, 240),
      usage,
      inputTokens,
      outputTokens,
      e2eTps: outputTokens != null && latencyMs > 0 ? outputTokens * 1000 / latencyMs : null,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const status = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'offline';
    return {
      ok: false,
      status,
      httpStatus: null,
      latencyMs,
      at,
      error: err?.message ? String(err.message) : String(err),
    };
  }
}
