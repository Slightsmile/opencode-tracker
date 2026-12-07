import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandPath, getPaths } from './paths.mjs';

const DEFAULTS = {
  openai: { baseURL: 'https://api.openai.com/v1', npm: '@opencode/ai/providers/openai', env: ['OPENAI_API_KEY'] },
  anthropic: { baseURL: 'https://api.anthropic.com/v1', npm: '@opencode/ai/providers/anthropic', env: ['ANTHROPIC_API_KEY'] },
  google: { baseURL: 'https://generativelanguage.googleapis.com/v1beta', npm: '@opencode/ai/providers/google', env: ['GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'] },
  openrouter: { baseURL: 'https://openrouter.ai/api/v1', npm: '@opencode/ai/providers/openrouter', env: ['OPENROUTER_API_KEY'] },
  xai: { baseURL: 'https://api.x.ai/v1', npm: '@opencode/ai/providers/xai', env: ['XAI_API_KEY'] },
  deepseek: { baseURL: 'https://api.deepseek.com/v1', npm: '@opencode/ai/providers/openai-compatible', env: ['DEEPSEEK_API_KEY'] },
  groq: { baseURL: 'https://api.groq.com/openai/v1', npm: '@ai-sdk/groq', env: ['GROQ_API_KEY'] },
  mistral: { baseURL: 'https://api.mistral.ai/v1', npm: '@ai-sdk/mistral', env: ['MISTRAL_API_KEY'] },
  ollama: { baseURL: 'http://127.0.0.1:11434/v1', npm: '@opencode/ai/providers/openai-compatible', keyOptional: true },
  lmstudio: { baseURL: 'http://127.0.0.1:1234/v1', npm: '@opencode/ai/providers/openai-compatible', keyOptional: true },
  vllm: { baseURL: 'http://127.0.0.1:8000/v1', npm: '@opencode/ai/providers/openai-compatible', keyOptional: true },
};

/**
 * Strip JSONC comments and trailing commas so we can read opencode.jsonc too.
 * String-aware, so URLs like https://... survive.
 */
function stripJsonc(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];

    if (inLine) {
      if (c === '\n') {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === '/' && next === '/') {
      inLine = true;
      i++;
      continue;
    }
    if (c === '/' && next === '*') {
      inBlock = true;
      i++;
      continue;
    }
    out += c;
  }
  let clean = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (!inString && c === ',' && /^\s*[}\]]/.test(out.slice(i + 1))) continue;
    clean += c;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
  }
  return clean.replace(/^\uFEFF/, '');
}

function merge(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    result[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? merge(base?.[key] && typeof base[key] === 'object' ? base[key] : {}, value) : value;
  }
  return result;
}

async function substitute(value, dir, paths, env) {
  if (typeof value === 'string') {
    let result = '';
    let offset = 0;
    for (const match of value.matchAll(/\{(env|file):([^}]+)\}/g)) {
      result += value.slice(offset, match.index);
      if (match[1] === 'env') result += env[match[2]] || '';
      else {
        const file = path.resolve(dir, expandPath(match[2].trim(), paths.home));
        try { result += (await fs.readFile(file, 'utf8')).trim(); }
        catch (err) {
          if (err.code !== 'ENOENT') throw new Error(`Cannot read config reference file: ${file}`);
        }
      }
      offset = match.index + match[0].length;
    }
    return result + value.slice(offset);
  }
  if (Array.isArray(value)) return Promise.all(value.map(v => substitute(v, dir, paths, env)));
  if (value && typeof value === 'object') {
    return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, v]) => [key, await substitute(v, dir, paths, env)])));
  }
  return value;
}

async function readCredentials(paths) {
  const credentials = new Map();
  try {
    const legacy = JSON.parse(await fs.readFile(paths.authPath, 'utf8'));
    for (const [id, value] of Object.entries(legacy)) credentials.set(id, value);
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Cannot read OpenCode credentials: ${paths.authPath}`);
  }
  let db;
  try {
    await fs.access(paths.dbPath);
    db = new DatabaseSync(paths.dbPath, { readOnly: true });
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get();
    if (table) {
      const rows = db.prepare('SELECT integration_id, value FROM credential WHERE active = 1 ORDER BY time_updated').all();
      for (const row of rows) credentials.set(row.integration_id, JSON.parse(row.value));
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Cannot read OpenCode credentials from database: ${paths.dbPath}`);
  } finally {
    db?.close();
  }
  return credentials;
}

function normalizeModel(id, m) {
  return {
    id,
    modelID: m?.modelID || m?.id || id,
    name: m?.name || id,
    context: m?.limit?.context ?? null,
    output: m?.limit?.output ?? null,
    releaseDate: m?.releaseDate || m?.release_date || null,
  };
}

export async function loadProviders({ paths = getPaths(), env = process.env } = {}) {
  let config = {};
  const configPaths = [];
  for (const file of [...paths.configFiles, paths.configOverride].filter(Boolean)) {
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT' && file !== paths.configOverride) continue;
      throw new Error(`Cannot read OpenCode config: ${file}`);
    }
    let parsed;
    try { parsed = JSON.parse(stripJsonc(raw)); }
    catch { throw new Error(`Invalid JSON/JSONC in OpenCode config: ${file}`); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Expected a config object in ${file}`);
    const providers = await substitute(merge(parsed.provider || {}, parsed.providers || {}), path.dirname(file), paths, env);
    config = merge(config, {
      ...parsed,
      ...(parsed.model != null ? { model: await substitute(parsed.model, path.dirname(file), paths, env) } : {}),
      providers,
    });
    configPaths.push(file);
  }

  let catalog = {};
  try { catalog = JSON.parse(await fs.readFile(paths.modelsPath, 'utf8')); }
  catch { /* A cached catalog is optional; configured and discovered models still work. */ }
  const credentials = await readCredentials(paths);
  const configured = config.providers || {};
  const ids = new Set([...Object.keys(configured), ...credentials.keys()]);
  if (typeof config.model === 'string' && config.model.includes('/')) ids.add(config.model.split('/')[0]);
  for (const [id, p] of Object.entries({ ...DEFAULTS, ...catalog })) {
    if ((p.env || DEFAULTS[id]?.env || []).some(name => env[name])) ids.add(id);
  }

  const providers = [];
  for (const id of ids) {
    if ((config.disabled_providers || []).includes(id) || (config.enabled_providers && !config.enabled_providers.includes(id))) continue;
    const p = configured[id] || {};
    if (p.disabled) continue;
    const canonical = p.canonical || id;
    const defaults = DEFAULTS[canonical] || {};
    const known = catalog[canonical] || {};
    const options = merge(p.options || {}, p.settings || {});
    const baseURL = typeof options.baseURL === 'string' ? options.baseURL.trim() : known.api || defaults.baseURL || '';
    const credential = credentials.get(id);
    const savedKey = ['api', 'key'].includes(credential?.type) && typeof credential.key === 'string' ? credential.key.trim() : '';
    const envNames = p.env || known.env || defaults.env || [];
    const envKey = envNames.map(name => env[name]?.trim()).find(Boolean) || '';
    const configuredKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
    const apiKey = configuredKey || savedKey || envKey;
    const models = merge(known.models || {}, p.models || {});
    if (typeof config.model === 'string' && config.model.startsWith(`${id}/`)) {
      const model = config.model.slice(id.length + 1);
      if (model && !Object.hasOwn(models, model)) models[model] = {};
    }
    const catalogModels = Object.entries(models)
      .filter(([, m]) => !m?.disabled).map(([mid, m]) => normalizeModel(mid, m));

    providers.push({
      id,
      name: p.name || known.name || id,
      npm: p.package || p.npm || defaults.npm || known.npm || '@opencode/ai/providers/openai-compatible',
      baseURL,
      apiKey,
      keySource: configuredKey ? 'config' : savedKey ? 'opencode' : envKey ? 'environment' : null,
      keyOptional: Boolean(defaults.keyOptional || (baseURL && ['localhost', '127.0.0.1', '[::1]'].includes(safeHostname(baseURL)))),
      authType: credential?.type || null,
      headers: { ...(options.headers || {}), ...(p.headers || {}) },
      discovery: Boolean(options.modelsDiscovery?.enabled),
      endpoint: options.modelsDiscovery?.endpoint || null,
      catalogModels,
    });
  }

  providers.sort((a, b) => a.name.localeCompare(b.name));

  return {
    configPath: configPaths.at(-1) || null,
    configPaths,
    defaultModel: config.model || null,
    providers,
    providerCount: providers.length,
    catalogCount: providers.reduce((sum, p) => sum + p.catalogModels.length, 0),
  };
}

function safeHostname(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

export function protocol(p) {
  const npm = p.npm || '';
  if (['@ai-sdk/anthropic', '@opencode/ai/providers/anthropic', '@opencode/ai/providers/anthropic-compatible'].includes(npm)) return 'anthropic';
  if (['@ai-sdk/google', '@opencode/ai/providers/google'].includes(npm)) return 'google';
  if (['@opencode/ai/providers/openai', '@opencode/ai/providers/openai/responses', '@opencode/ai/providers/openai-compatible/responses'].includes(npm)) return 'responses';
  if (['@ai-sdk/openai', '@ai-sdk/openai-compatible', '@opencode/ai/providers/openai-compatible', '@opencode/ai/providers/openai/chat', '@openrouter/ai-sdk-provider', '@opencode/ai/providers/openrouter', '@ai-sdk/xai', '@opencode/ai/providers/xai', '@ai-sdk/groq', '@ai-sdk/mistral'].includes(npm)) return 'chat';
  return null;
}

export function isAnthropic(p) {
  return protocol(p) === 'anthropic';
}

function apiRoot(p) {
  const base = p.baseURL.replace(/\/+$/, '');
  return /\/v\d+(beta\d*)?$/i.test(base) || /\/gonka$/i.test(base) ? base : `${base}/${protocol(p) === 'google' ? 'v1beta' : 'v1'}`;
}

/** URL used to list models for a provider. */
export function modelsUrl(p) {
  if (p.endpoint) {
    try {
      return new URL(p.endpoint, p.baseURL).toString();
    } catch {
      /* fall through */
    }
  }
  return `${apiRoot(p)}/models`;
}

/** URL used for a 1-shot chat probe. */
export function chatUrl(p, model) {
  const root = apiRoot(p);
  if (protocol(p) === 'google') return `${root}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`;
  if (protocol(p) === 'responses') return `${root}/responses`;
  return isAnthropic(p) ? `${root}/messages` : `${root}/chat/completions`;
}

export function authHeaders(p, key) {
  const headers = isAnthropic(p) ? { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) }
    : protocol(p) === 'google' ? (key ? { 'x-goog-api-key': key } : {})
    : key ? { Authorization: `Bearer ${key}` } : {};
  for (const [name, value] of Object.entries(p.headers || {})) {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
    }
    headers[name] = value;
  }
  return headers;
}
