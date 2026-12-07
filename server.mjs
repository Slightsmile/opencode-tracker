import http from 'node:http';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadProviders } from './lib/config.mjs';
import { checkProvider, probeModel } from './lib/check.mjs';
import { loadUsage, summarize } from './lib/usage.mjs';
import { Store } from './lib/store.mjs';
import { expandPath, getPaths } from './lib/paths.mjs';
import { openBrowser } from './lib/browser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 4310);
const HOST = process.env.HOST || '127.0.0.1';
const browserHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
const browserUrl = port => `http://${browserHost.includes(':') ? `[${browserHost}]` : browserHost}:${port}`;
const shouldOpenBrowser = process.argv.includes('--open');
const opencodePaths = getPaths();
const DB_PATH = opencodePaths.dbPath;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const store = new Store(process.env.TOKENDECK_DATA_DIR ? path.resolve(expandPath(process.env.TOKENDECK_DATA_DIR)) : path.join(__dirname, 'data'));
await store.load();

const cfgCache = { value: null, at: 0 };
async function getCfg(force = false) {
  if (!force && cfgCache.value && Date.now() - cfgCache.at < 15_000) return cfgCache.value;
  cfgCache.value = await loadProviders();
  cfgCache.at = Date.now();
  return cfgCache.value;
}

const usageCache = { value: null, at: 0, mtime: 0 };
function getUsage() {
  const now = Date.now();
  if (usageCache.value && now - usageCache.at < 3_000) return usageCache.value;

  const mtime = [DB_PATH, `${DB_PATH}-wal`].map((file) => {
    try {
      const stat = fss.statSync(file);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return 'missing';
    }
  }).join('|');
  if (usageCache.value && usageCache.mtime === mtime) {
    usageCache.at = now;
    return usageCache.value;
  }

  usageCache.value = loadUsage(DB_PATH);
  usageCache.mtime = mtime;
  usageCache.at = now;
  return usageCache.value;
}

function sinceFor(range) {
  if (!range || range === 'all') return null;
  const m = /^(\d+)d$/.exec(range);
  if (!m) return null;
  return Date.now() - Number(m[1]) * 86_400_000;
}

function keyFor(p) {
  return store.keyFor(p.id) || p.apiKey || null;
}

function mask(key) {
  if (!key) return null;
  if (key.length <= 8) return '••••';
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function text(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

async function readBody(req, limit = 1_000_000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8').trim();
  return body ? JSON.parse(body) : {};
}

function buildProviderList(cfg) {
  return cfg.providers.map((p) => {
    const key = keyFor(p);
    const last = store.getCheck(p.id);
    return {
      id: p.id,
      name: p.name,
      npm: p.npm,
      baseURL: p.baseURL,
      host: safeHost(p.baseURL),
      hasKey: Boolean(key),
      keyHint: key ? mask(key) : null,
      keySource: store.keyFor(p.id) ? 'override' : p.keySource,
      keyOptional: p.keyOptional,
      discovery: p.discovery,
      catalogCount: p.catalogModels.length,
      last: last
        ? {
            status: last.status,
            ok: last.ok,
            httpStatus: last.httpStatus,
            latencyMs: last.latencyMs,
            count: last.count,
            error: last.error,
            warning: last.warning || null,
            checkedAt: last.checkedAt,
            url: last.url,
          }
        : null,
      history: (last?.history || []).slice(-24),
    };
  });
}

function buildModels(cfg) {
  const rows = [];
  const usage = new Map(summarize(getUsage(), null, { sessions: false }).byModel
    .map((m) => [JSON.stringify([m.provider, m.model]), m]));
  for (const p of cfg.providers) {
    const last = store.getCheck(p.id);
    const listed = new Set(last?.models || []);
    const byId = new Map();

    for (const m of p.catalogModels) {
      byId.set(m.id, {
        id: m.id,
        modelID: m.modelID,
        name: m.name,
        context: m.context,
        output: m.output,
        releaseDate: m.releaseDate,
        source: listed.has(m.modelID || m.id) ? 'both' : 'catalog',
      });
    }
    for (const id of listed) {
      if (byId.has(id)) byId.get(id).source = 'both';
      else byId.set(id, { id, name: id, context: null, output: null, releaseDate: null, source: 'discovered' });
    }

    for (const m of byId.values()) {
      rows.push({
        ...m,
        providerId: p.id,
        providerName: p.name,
        listed: listed.has(m.modelID || m.id),
        providerStatus: last?.status || 'untested',
        providerCheckedAt: last?.checkedAt || null,
        probe: store.state.probes[`${p.id}::${m.id}`] || null,
        usage: usage.get(JSON.stringify([p.id, m.id])) || null,
      });
    }
  }
  return rows.sort((a, b) => a.providerName.localeCompare(b.providerName) || a.id.localeCompare(b.id));
}

function buildMeta(cfg) {
  const usage = getUsage();
  return {
    configPath: cfg.configPath,
    configPaths: cfg.configPaths,
    dbPath: DB_PATH,
    dbFound: usage.ok,
    dbError: usage.ok ? null : usage.error,
    providerCount: cfg.providerCount,
    catalogCount: cfg.catalogCount,
    defaultModel: cfg.defaultModel,
    generatedAt: new Date().toISOString(),
  };
}

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/state') {
    const cfg = await getCfg(url.searchParams.get('reload') === '1');
    const usage = getUsage();
    return json(res, 200, {
      meta: buildMeta(cfg),
      providers: buildProviderList(cfg),
      usage: {
        ok: usage.ok,
        error: usage.ok ? null : usage.error,
        all: summarize(usage, null, { sessions: false }),
        '30d': summarize(usage, sinceFor('30d'), { sessions: false }),
        '7d': summarize(usage, sinceFor('7d'), { sessions: false }),
      },
    });
  }

  if (method === 'GET' && pathname === '/api/models') {
    const cfg = await getCfg();
    return json(res, 200, { models: buildModels(cfg), generatedAt: new Date().toISOString() });
  }

  if (method === 'GET' && pathname === '/api/usage') {
    const usage = getUsage();
    const range = url.searchParams.get('range') || '30d';
    const summary = summarize(usage, sinceFor(range), { sessions: true });
    return json(res, 200, {
      ...summary,
      range,
      ok: usage.ok,
      error: usage.ok ? null : usage.error,
      dbPath: DB_PATH,
    });
  }

  if (method === 'POST' && pathname === '/api/check') {
    const { id } = await readBody(req);
    const cfg = await getCfg();
    const provider = cfg.providers.find((p) => p.id === id);
    if (!provider) return json(res, 404, { error: `Unknown provider: ${id}` });
    const result = await checkProvider(provider, keyFor(provider));
    const saved = store.setCheck(provider.id, result);
    return json(res, 200, { ...saved, history: saved.history.slice(-24) });
  }

  if (method === 'POST' && pathname === '/api/check-all') {
    const cfg = await getCfg();
    const queue = [...cfg.providers];

    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });

    const write = (obj) => {
      if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`);
    };

    write({ type: 'start', total: queue.length });
    const total = queue.length;
    let done = 0;

    const worker = async () => {
      while (queue.length) {
        if (res.destroyed || res.writableEnded) return;
        const provider = queue.shift();
        write({ type: 'begin', id: provider.id, done, total });
        let result;
        try {
          result = await checkProvider(provider, keyFor(provider));
        } catch (err) {
          result = {
            id: provider.id,
            status: 'error',
            ok: false,
            error: String(err?.message || err),
            checkedAt: new Date().toISOString(),
            latencyMs: null,
            count: 0,
            models: [],
          };
        }
        store.setCheck(provider.id, result);
        done += 1;
        write({
          type: 'result',
          id: provider.id,
          done,
          total,
          result: { ...result, history: (store.getCheck(provider.id)?.history || []).slice(-24) },
        });
      }
    };

    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    write({ type: 'done', total });
    res.end();
    return;
  }

  if (method === 'POST' && pathname === '/api/probe') {
    const { id, model } = await readBody(req);
    const cfg = await getCfg();
    const provider = cfg.providers.find((p) => p.id === id);
    if (!provider) return json(res, 404, { error: `Unknown provider: ${id}` });
    if (!model) return json(res, 400, { error: 'Missing model' });
    const result = await probeModel(provider, keyFor(provider), model);
    store.setProbe(provider.id, model, result);
    return json(res, 200, result);
  }

  if (method === 'POST' && pathname === '/api/keys') {
    const { id, key } = await readBody(req);
    if (!id) return json(res, 400, { error: 'Missing provider id' });
    store.setKey(String(id), typeof key === 'string' ? key.trim() : '');
    json(res, 200, { ok: true, id, hasKey: Boolean(store.keyFor(String(id))) });
    return;
  }

  if (method === 'DELETE' && pathname.startsWith('/api/keys/')) {
    const id = decodeURIComponent(pathname.slice('/api/keys/'.length));
    store.setKey(id, '');
    return json(res, 200, { ok: true, id });
  }

  if (method === 'POST' && pathname === '/api/reload') {
    const cfg = await getCfg(true);
    return json(res, 200, { ok: true, providerCount: cfg.providerCount, configPath: cfg.configPath });
  }

  if (method === 'GET' && pathname === '/api/export') {
    const usage = getUsage();
    const summary = summarize(usage, null, { sessions: false });
    const header = 'provider,model,input,output,reasoning,cache_read,cache_write,total,cost,messages,tps,e2e_tps,avg_ttft_ms,avg_latency_ms,p95_latency_ms,cache_hit_rate,avg_cost,timed_messages,generation_messages,ttft_messages';
    const lines = summary.byModel.map((m) =>
      [m.provider || '', m.model || '', m.input, m.output, m.reasoning, m.cacheRead, m.cacheWrite, m.total, m.cost, m.messages,
        m.tps, m.e2eTps, m.avgTtftMs, m.avgLatencyMs, m.p95LatencyMs, m.cacheHitRate, m.avgCost,
        m.timedMessages, m.generationMessages, m.ttftMessages]
        .map((v) => {
          const s = String(v ?? '');
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(','),
    );
    const csv = [header, ...lines].join('\n');
    res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="tokendeck-usage.csv"',
      'cache-control': 'no-store',
    });
    res.end(csv);
    return;
  }

  if (method === 'GET' && pathname === '/api/health') {
    return json(res, 200, { ok: true, name: 'tokendeck', uptime: process.uptime(), port: server.address().port, db: DB_PATH });
  }

  return json(res, 404, { error: `No route for ${method} ${pathname}` });
}

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';

  const safe = path.normalize(rel).replace(/^([\\/])+/, '');
  const file = path.join(PUBLIC_DIR, safe);
  if (!file.startsWith(PUBLIC_DIR)) return text(res, 403, 'Forbidden');

  try {
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch {
    text(res, 404, 'Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else await serveStatic(req, res, url);
  } catch (err) {
    console.error(`[${req.method}] ${url.pathname} failed:`, err);
    if (!res.headersSent) json(res, 500, { error: String(err?.message || err) });
    else if (!res.writableEnded) res.end();
  }
});

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    (async () => {
      let already = false;
      try {
        const res = await fetch(`${browserUrl(PORT)}/api/health`, { signal: AbortSignal.timeout(2500) });
        const body = await res.json().catch(() => ({}));
        already = res.ok && body?.name === 'tokendeck';
      } catch {
        already = false;
      }
      console.log('');
      if (already) {
        console.log(`  TokenDeck is already running at ${browserUrl(PORT)}`);
        if (shouldOpenBrowser) openBrowser(browserUrl(PORT));
        else console.log('  Open it in your browser — no second instance needed.');
      } else {
        console.error(`  Port ${PORT} is already in use by another process.`);
        console.error('  Stop that process, or use another port, e.g.  PORT=4311 npm start');
      }
      console.log('');
      process.exitCode = already ? 0 : 1;
    })();
    return;
  }
  console.error('Server error:', err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  TokenDeck  —  usage + model availability');
  console.log(`  → http://${HOST}:${server.address().port}`);
  console.log(`  config: ${opencodePaths.configOverride || opencodePaths.configDir}`);
  console.log(`  usage db: ${DB_PATH}`);
  console.log('');
  if (shouldOpenBrowser) openBrowser(browserUrl(server.address().port));
});
