import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

test('fresh installation serves metrics and probes with XDG config, environment keys and an alias', { timeout: 20_000 }, async (t) => {
  const root = path.join(os.tmpdir(), 'opencode');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'tokendeck-server-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const upstream = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-secret');
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      assert.equal(req.url, '/v1/models');
      res.end(JSON.stringify({ data: [{ id: 'remote-coder' }] }));
    } else {
      assert.equal(req.url, '/v1/responses');
      let body = '';
      for await (const chunk of req) body += chunk;
      assert.equal(JSON.parse(body).model, 'remote-coder');
      res.end(JSON.stringify({ output: [{ content: [{ text: 'OK' }] }], usage: { input_tokens: 8, output_tokens: 3 } }));
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { upstream.closeAllConnections(); upstream.close(resolve); }));

  const configDir = path.join(dir, 'config', 'opencode');
  const dataDir = path.join(dir, 'data', 'opencode');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(configDir, 'opencode.jsonc'), JSON.stringify({ providers: { fixture: {
    package: '@opencode/ai/providers/openai/responses',
    settings: { baseURL: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: '{env:TOKENDECK_FIXTURE_KEY}' },
    models: { coder: { modelID: 'remote-coder' } },
  } } }));
  const db = new DatabaseSync(path.join(dataDir, 'opencode.db'));
  db.exec('CREATE TABLE session_message (id TEXT, session_id TEXT, time_created INTEGER, type TEXT, data TEXT)');
  const now = Date.now() - 5000;
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run('message', 'session', now, 'assistant', JSON.stringify({
    model: { id: 'coder', providerID: 'fixture' }, tokens: { input: 10, output: 50 }, time: { created: now, firstToken: now + 1000, streamed: now + 2000, completed: now + 2100 },
  }));
  db.close();

  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('OPENCODE_') || /(?:KEY|TOKEN|SECRET)$/.test(name)) delete env[name];
  Object.assign(env, {
    PORT: '0', HOST: '127.0.0.1', XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_DATA_HOME: path.join(dir, 'data'),
    XDG_CACHE_HOME: path.join(dir, 'cache'), TOKENDECK_DATA_DIR: path.join(dir, 'state'), TOKENDECK_FIXTURE_KEY: 'fixture-secret',
  });
  const child = spawn(process.execPath, ['start.mjs'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { if (child.exitCode === null) { const closed = once(child, 'close'); child.kill(); await closed; } });
  child.stderr.on('data', () => {});
  const base = await new Promise((resolve, reject) => {
    let output = '';
    child.on('error', reject);
    child.on('exit', code => reject(new Error(`Server exited before listening (${code})`)));
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output);
      if (match) resolve(match[0]);
    });
  });
  const post = async (route, body) => fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  const health = await fetch(`${base}/api/health`).then(r => r.json());
  assert.ok(health.port > 0);
  const duplicate = spawn(process.execPath, ['start.mjs'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...env, PORT: String(health.port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let duplicateOutput = '';
  duplicate.stdout.on('data', chunk => { duplicateOutput += chunk; });
  duplicate.stderr.on('data', () => {});
  assert.equal((await once(duplicate, 'close'))[0], 0);
  assert.ok(duplicateOutput.includes('TokenDeck is already running'));
  const stateText = await fetch(`${base}/api/state`).then(r => r.text());
  assert.ok(!stateText.includes('fixture-secret'));
  assert.equal(JSON.parse(stateText).providers[0].keySource, 'config');
  assert.equal((await post('/api/check', { id: 'fixture' })).ok, true);
  const { models } = await fetch(`${base}/api/models`).then(r => r.json());
  const alias = models.find(m => m.id === 'coder');
  assert.equal(alias.listed, true);
  assert.equal(alias.usage.tps, 50);
  assert.equal((await post('/api/probe', { id: 'fixture', model: 'coder' })).reply, 'OK');
  const csv = await fetch(`${base}/api/export`).then(r => r.text());
  assert.ok(csv.includes('fixture,coder,'));
  assert.equal((await fetch(`${base}/app.js`)).status, 200);
  // Let the debounced state writer finish before removing its temporary directory.
  await new Promise(resolve => setTimeout(resolve, 250));
});
