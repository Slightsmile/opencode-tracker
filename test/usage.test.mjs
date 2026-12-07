import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadUsage, summarize } from '../lib/usage.mjs';

test('reads modern and legacy timing without inventing missing measurements', (t) => {
  const root = path.join(os.tmpdir(), 'opencode');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'tokendeck-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'usage.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE session_message (id TEXT, session_id TEXT, time_created INTEGER, type TEXT, data TEXT);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE session (id TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
  `);
  const modern = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
  const legacy = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
  const created = Date.now() - 10_000;
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('s', 'Legacy session', created, created);
  const data = {
    model: { id: 'shared-model', providerID: 'alpha' },
    tokens: { input: 100, output: 80, reasoning: 20, cache: { read: 300, write: 10 } },
    time: { created, firstToken: created + 1000, streamed: created + 3000, completed: created + 4000 },
  };
  modern.run('modern', 's', created, 'assistant', JSON.stringify(data));
  modern.run('missing', 's', created, 'assistant', JSON.stringify({ ...data, time: undefined }));
  modern.run('unfinished', 's', created, 'assistant', JSON.stringify({ ...data, time: { created, firstToken: created + 1000 } }));
  modern.run('invalid', 's', created, 'assistant', JSON.stringify({ ...data, time: { created, firstToken: created - 1, completed: created } }));
  modern.run('no-stream-end', 's', created, 'assistant', JSON.stringify({ ...data, time: { ...data.time, streamed: undefined } }));
  modern.run('invalid-stream-end', 's', created, 'assistant', JSON.stringify({ ...data, time: { ...data.time, streamed: created + 5000 } }));
  modern.run('broken', 's', created, 'assistant', '{invalid');
  const old = { ...data, role: 'assistant', modelID: 'shared-model', providerID: 'beta', time: { created, completed: created + 2000 } };
  legacy.run('legacy', 's', created, JSON.stringify(old));
  legacy.run('modern', 's', created, JSON.stringify(old));
  legacy.run('user', 's', created, JSON.stringify({ ...old, role: 'user' }));
  db.close();

  const usage = loadUsage(file);
  assert.equal(usage.ok, true);
  assert.equal(usage.messages.length, 7);
  assert.equal(usage.sessions[0].title, 'Legacy session');
  assert.equal(usage.sessions[0].output, 7 * 80);
  assert.equal(usage.sessions[0].model, 'shared-model');
  const row = (id) => usage.messages.find(m => m.id === id);
  assert.equal(row('modern').durationMs, 4000);
  assert.equal(row('modern').ttftMs, 1000);
  assert.equal(row('modern').generationMs, 2000);
  assert.equal(row('modern').provider, 'alpha');
  assert.equal(row('legacy').durationMs, 2000);
  assert.equal(row('legacy').generationMs, null);
  assert.equal(row('legacy').ttftMs, null);
  assert.equal(row('no-stream-end').generationMs, 3000);
  assert.equal(row('invalid-stream-end').generationMs, null);
  for (const id of ['missing', 'unfinished', 'invalid']) {
    assert.equal(row(id).durationMs, null);
    assert.equal(row(id).generationMs, null);
    assert.equal(row(id).ttftMs, null);
  }
});

function message(overrides = {}) {
  const m = {
    time: Date.now(), model: 'shared-model', provider: 'alpha',
    input: 100, output: 80, reasoning: 20, cacheRead: 300, cacheWrite: 0, cost: 1,
    durationMs: 2000, generationMs: 1000, ttftMs: 1000,
    ...overrides,
  };
  return { ...m, total: m.input + m.output + m.reasoning + m.cacheRead + m.cacheWrite };
}

test('preserves stored session totals when a legacy session table is also present', (t) => {
  const root = path.join(os.tmpdir(), 'opencode');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'tokendeck-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'usage.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE session (id TEXT, title TEXT);
    CREATE TABLE session_v2 (id TEXT, title TEXT, tokens_input INTEGER, tokens_output INTEGER, model TEXT);
    INSERT INTO session VALUES ('s', 'Old title');
    INSERT INTO session_v2 VALUES ('s', 'Current title', 300, 100, '{"id":"coder","providerID":"example"}');
  `);
  db.close();
  const usage = loadUsage(file);
  assert.equal(usage.sessions.length, 1);
  assert.equal(usage.sessions[0].title, 'Current title');
  assert.equal(usage.sessions[0].input, 300);
  assert.equal(usage.sessions[0].output, 100);
  assert.equal(usage.sessions[0].provider, 'example');
});

test('weights TPS by measured time and keeps providers and untimed tokens separate', () => {
  const data = { messages: [
    message(),
    message({ output: 160, reasoning: 40, durationMs: 10_000, generationMs: 9000 }),
    message({ output: 1000, reasoning: 0, durationMs: null, generationMs: null, ttftMs: null }),
    message({ provider: 'beta' }),
  ] };
  const result = summarize(data, null);
  assert.equal(result.byModel.length, 2);
  const alpha = result.byModel.find(m => m.provider === 'alpha');
  assert.equal(alpha.messages, 3);
  assert.equal(alpha.output + alpha.reasoning, 1300);
  assert.equal(alpha.tps, 30);
  assert.equal(alpha.e2eTps, 25);
  assert.equal(alpha.avgLatencyMs, 6000);
  assert.equal(alpha.p95LatencyMs, 10_000);
  assert.equal(alpha.avgTtftMs, 1000);
  assert.equal(alpha.timedMessages, 2);
  assert.equal(alpha.generationMessages, 2);
  assert.equal(alpha.ttftMessages, 2);
  assert.equal(alpha.cacheHitRate, 0.75);
  assert.equal(alpha.avgCost, 1);
  assert.equal(result.byModel.find(m => m.provider === 'beta').tps, 100);
  assert.equal(result.byProvider.find(p => p.provider === 'alpha').tps, 30);
  assert.equal(result.totals.tps, 400 / 11);
  assert.equal('latencies' in alpha, false);
  assert.equal(result.byModel.reduce((sum, m) => sum + m.share, 0), 1);
});

test('range filters also filter performance samples; missing data stays null', () => {
  const now = Date.now();
  const data = { messages: [
    message({ time: now - 2 * 86_400_000 }),
    message({ time: now, durationMs: null, generationMs: null, ttftMs: null }),
  ] };
  const result = summarize(data, now - 86_400_000);
  assert.equal(result.byModel[0].messages, 1);
  for (const field of ['tps', 'e2eTps', 'avgLatencyMs', 'p95LatencyMs', 'avgTtftMs']) {
    assert.equal(result.byModel[0][field], null);
    assert.equal(summarize({ messages: [] }, null).totals[field], null);
  }
  const zero = summarize({ messages: [message({ output: 0, reasoning: 0, ttftMs: 0, generationMs: 0 })] }, null).totals;
  assert.equal(zero.avgTtftMs, 0);
  assert.equal(zero.tps, null);
  assert.equal(zero.e2eTps, 0);
});
