import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const DAY = 86_400_000;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function normalize(id, sessionId, time, tokens, cost, model, timing) {
  const t = tokens || {};
  const input = num(t.input);
  const output = num(t.output);
  const reasoning = num(t.reasoning);
  const cacheRead = num(t.cache?.read);
  const cacheWrite = num(t.cache?.write);
  const created = num(timing?.created) || num(time);
  const completed = num(timing?.completed);
  const firstToken = num(timing?.firstToken);
  const streamed = timing?.streamed == null ? completed : num(timing.streamed);
  const durationMs = created > 0 && completed > created ? completed - created : null;
  const validFirstToken = durationMs != null && firstToken >= created && firstToken <= completed;
  return {
    id,
    sessionId,
    time: Number(time) || 0,
    provider: model?.providerID || null,
    model: model?.id || null,
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: input + output + reasoning + cacheRead + cacheWrite,
    cost: num(cost),
    durationMs,
    ttftMs: validFirstToken ? firstToken - created : null,
    generationMs: validFirstToken && streamed > firstToken && streamed <= completed ? streamed - firstToken : null,
  };
}

/** Read assistant-message token usage straight from OpenCode's SQLite DB. */
export function loadUsage(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: false, error: `OpenCode usage database not found at ${dbPath}`, messages: [], sessions: [] };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    return { ok: false, error: `Cannot open usage database: ${err.message}`, messages: [], sessions: [] };
  }

  const messages = [];
  const seen = new Set();
  const sessions = new Map();
  const sessionsWithTotals = new Set();

  const push = (m) => {
    if (!m || seen.has(m.id)) return;
    if (!m.total && !m.cost) return;
    seen.add(m.id);
    messages.push(m);
  };

  try {
    try {
      const rows = db.prepare("SELECT id, session_id, time_created, data FROM session_message WHERE type = 'assistant'").all();
      for (const r of rows) {
        let d;
        try {
          d = JSON.parse(r.data);
        } catch {
          continue;
        }
        push(normalize(r.id, r.session_id, r.time_created, d.tokens, d.cost, d.model, d.time));
      }
    } catch {
      /* older schema */
    }

    try {
      const rows = db.prepare('SELECT id, session_id, time_created, data FROM message').all();
      for (const r of rows) {
        let d;
        try {
          d = JSON.parse(r.data);
        } catch {
          continue;
        }
        if (d.role !== 'assistant') continue;
        push(normalize(r.id, r.session_id, r.time_created, d.tokens, d.cost, { id: d.modelID, providerID: d.providerID }, d.time));
      }
    } catch {
      /* table may not exist */
    }

    for (const table of ['session', 'session_v2']) {
      try {
        const rows = db.prepare(`SELECT * FROM ${table}`).all();
        for (const r of rows) {
          if (sessions.has(r.id) && (sessionsWithTotals.has(r.id) || r.tokens_input == null)) continue;
          let model = null;
          try {
            model = JSON.parse(r.model || 'null');
          } catch {
            /* ignore */
          }
          sessions.set(r.id, {
            id: r.id,
            title: r.title || 'Untitled session',
            model: model?.id || null,
            provider: model?.providerID || null,
            cost: num(r.cost),
            input: num(r.tokens_input),
            output: num(r.tokens_output),
            reasoning: num(r.tokens_reasoning),
            cacheRead: num(r.tokens_cache_read),
            cacheWrite: num(r.tokens_cache_write),
            created: Number(r.time_created) || 0,
            updated: Number(r.time_updated) || 0,
          });
          if (r.tokens_input != null) sessionsWithTotals.add(r.id);
        }
      } catch {
        /* table may not exist */
      }
    }
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  messages.sort((a, b) => a.time - b.time);
  for (const m of messages) {
    if (!sessions.has(m.sessionId)) {
      sessions.set(m.sessionId, {
        id: m.sessionId, title: 'Untitled session', model: null, provider: null,
        input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0,
        created: m.time, updated: m.time,
      });
    }
    const session = sessions.get(m.sessionId);
    if (!sessionsWithTotals.has(m.sessionId)) {
      for (const field of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'cost']) session[field] += m[field];
      session.model = m.model;
      session.provider = m.provider;
      session.updated = Math.max(session.updated, m.time);
    }
  }
  return { ok: true, messages, sessions: [...sessions.values()] };
}

function empty() {
  return {
    input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, messages: 0,
    timedMessages: 0, durationMs: 0, timedTokens: 0,
    generationMessages: 0, generationMs: 0, generationTokens: 0,
    ttftMessages: 0, ttftMs: 0, latencies: [],
  };
}

function add(target, m) {
  target.input += m.input;
  target.output += m.output;
  target.reasoning += m.reasoning;
  target.cacheRead += m.cacheRead;
  target.cacheWrite += m.cacheWrite;
  target.total += m.total;
  target.cost += m.cost;
  target.messages += 1;
  if (m.durationMs > 0) {
    target.timedMessages += 1;
    target.durationMs += m.durationMs;
    target.timedTokens += m.output + m.reasoning;
    target.latencies.push(m.durationMs);
  }
  if (m.generationMs > 0) {
    target.generationMessages += 1;
    target.generationMs += m.generationMs;
    target.generationTokens += m.output + m.reasoning;
  }
  if (m.ttftMs != null && Number.isFinite(m.ttftMs) && m.ttftMs >= 0) {
    target.ttftMessages += 1;
    target.ttftMs += m.ttftMs;
  }
}

function metrics(entry) {
  const { latencies, ...stats } = entry;
  latencies.sort((a, b) => a - b);
  return {
    ...stats,
    tps: stats.generationMs > 0 ? stats.generationTokens * 1000 / stats.generationMs : null,
    e2eTps: stats.durationMs > 0 ? stats.timedTokens * 1000 / stats.durationMs : null,
    avgLatencyMs: stats.timedMessages ? stats.durationMs / stats.timedMessages : null,
    p95LatencyMs: latencies.length ? latencies[Math.ceil(latencies.length * 0.95) - 1] : null,
    avgTtftMs: stats.ttftMessages ? stats.ttftMs / stats.ttftMessages : null,
    avgCost: stats.messages ? stats.cost / stats.messages : null,
    cacheHitRate: stats.input + stats.cacheRead > 0 ? stats.cacheRead / (stats.input + stats.cacheRead) : null,
  };
}

function bump(map, key, m, fields = {}) {
  let entry = map.get(key);
  if (!entry) {
    entry = { ...fields, ...empty() };
    map.set(key, entry);
  }
  add(entry, m);
}

function dayKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Aggregate usage into totals, per-model, per-provider, per-day series and sessions. */
export function summarize(data, since, { sessions = true, maxDays = 60 } = {}) {
  const messages = (data.messages || []).filter((m) => !since || m.time >= since);

  const totals = empty();
  const byModel = new Map();
  const byProvider = new Map();
  const byDay = new Map();

  for (const m of messages) {
    add(totals, m);
    bump(byModel, JSON.stringify([m.provider, m.model || 'unknown']), m, { model: m.model || 'unknown', provider: m.provider });
    bump(byProvider, m.provider || 'unknown', m, { provider: m.provider || 'unknown' });
    bump(byDay, dayKey(m.time), m);
  }

  const end = startOfDay(Date.now());
  let start = since ? startOfDay(since) : null;
  if (!start) {
    const earliest = messages.length ? startOfDay(messages[0].time) : end;
    start = earliest;
  }
  const earliestAllowed = end - (maxDays - 1) * DAY;
  if (start < earliestAllowed) start = earliestAllowed;

  const series = [];
  for (let t = start; t <= end; t += DAY) {
    const key = dayKey(t);
    const day = byDay.get(key);
    series.push({
      date: key,
      input: day?.input || 0,
      output: day?.output || 0,
      reasoning: day?.reasoning || 0,
      cacheRead: day?.cacheRead || 0,
      cacheWrite: day?.cacheWrite || 0,
      total: day?.total || 0,
      cost: day?.cost || 0,
    });
  }

  const models = [...byModel.values()]
    .map(metrics)
    .sort((a, b) => b.total - a.total);

  const providers = [...byProvider.values()]
    .map(metrics)
    .sort((a, b) => b.total - a.total);

  const grand = totals.total || 1;
  for (const row of [...models, ...providers]) row.share = row.total / grand;

  const sessionRows = sessions
    ? (data.sessions || [])
        .filter((s) => !since || s.updated >= since)
        .sort((a, b) => b.updated - a.updated)
        .slice(0, 40)
        .map((s) => ({ ...s, total: s.input + s.output + s.reasoning + s.cacheRead + s.cacheWrite }))
    : undefined;

  return {
    totals: metrics(totals),
    byModel: models,
    byProvider: providers,
    series,
    sessions: sessionRows,
    from: start,
    to: end,
    messageCount: messages.length,
  };
}
