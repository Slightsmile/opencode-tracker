import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadProviders } from '../lib/config.mjs';
import { getPaths } from '../lib/paths.mjs';

async function fixture(t, env = {}) {
  const root = path.join(os.tmpdir(), 'opencode');
  await fs.mkdir(root, { recursive: true });
  const home = await fs.mkdtemp(path.join(root, 'tokendeck-config-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const paths = getPaths({ env, home, cwd: home });
  const write = async (file, value) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  return { home, paths, write, load: () => loadProviders({ paths, env }) };
}

test('merges legacy and current config with file-relative, home and env references', async (t) => {
  const env = { GATEWAY_URL: 'https://gateway.example/v1', TEAM_KEY: 'env-key', MISSING: '' };
  const f = await fixture(t, env);
  await f.write(path.join(f.home, 'secret'), 'home-key\n');
  await f.write(path.join(f.paths.configDir, 'relative-key'), 'file-key\r\n');
  await f.write(f.paths.configFiles[0], { provider: {
    company: { npm: '@ai-sdk/openai-compatible', options: { baseURL: '{env:GATEWAY_URL}', apiKey: '{file:relative-key}' }, models: { old: { limit: { context: 100 } } } },
    homekey: { options: { baseURL: 'https://other.example', apiKey: '{file:~/secret}' } },
    missing: { options: { baseURL: 'https://missing.example', apiKey: '{env:NOT_SET}{file:absent}' } },
    envkey: { env: ['TEAM_KEY'], options: { baseURL: 'https://env.example' } },
  } });
  await f.write(f.paths.configFiles[1], { providers: { company: {
    package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://override.example/v1' },
    headers: { 'X-Team': '{env:TEAM_KEY}' }, models: { coder: { modelID: 'remote-coder', limit: { output: 16 } } },
  } } });
  const config = await f.load();
  const company = config.providers.find(p => p.id === 'company');
  assert.equal(company.baseURL, 'https://override.example/v1');
  assert.equal(company.apiKey, 'file-key');
  assert.equal(company.npm, '@opencode/ai/providers/openai-compatible');
  assert.equal(company.headers['X-Team'], 'env-key');
  assert.equal(company.catalogModels.find(m => m.id === 'coder').modelID, 'remote-coder');
  assert.equal(company.catalogModels.find(m => m.id === 'old').context, 100);
  assert.equal(config.providers.find(p => p.id === 'homekey').apiKey, 'home-key');
  assert.equal(config.providers.find(p => p.id === 'missing').apiKey, '');
  assert.equal(config.providers.find(p => p.id === 'envkey').keySource, 'environment');
  assert.equal(config.configPaths.length, 2);
});

test('JSONC preserves URLs and punctuation inside strings, including a BOM', async (t) => {
  const f = await fixture(t);
  await f.write(f.paths.configFiles[1], '\uFEFF{ // comment\n"providers": { "custom": { /* comment */ "name": "literal,} ] // text", "settings": { "baseURL": "https://example.test/v1", "apiKey": "key,}", }, }, }, }');
  const { providers: [p] } = await f.load();
  assert.equal(p.name, 'literal,} ] // text');
  assert.equal(p.apiKey, 'key,}');
  assert.equal(p.baseURL, 'https://example.test/v1');
});

test('works without a config and resolves common built-in endpoints from environment', async (t) => {
  const f = await fixture(t, { OPENAI_API_KEY: 'test-key', GEMINI_API_KEY: 'google-key' });
  const config = await f.load();
  assert.equal(config.configPath, null);
  assert.equal(config.providers.find(p => p.id === 'openai').baseURL, 'https://api.openai.com/v1');
  assert.equal(config.providers.find(p => p.id === 'google').apiKey, 'google-key');
  assert.equal(config.providers.find(p => p.id === 'openai').keySource, 'environment');
});

test('keeps the default model visible without a cache and resolves its environment reference', async (t) => {
  const f = await fixture(t, { SELECTED_MODEL: 'openai/gpt-test' });
  await f.write(f.paths.configFiles[0], { model: '{env:SELECTED_MODEL}' });
  const config = await f.load();
  assert.equal(config.defaultModel, 'openai/gpt-test');
  assert.equal(config.providers[0].catalogModels[0].id, 'gpt-test');
});

test('active SQLite API keys override legacy keys and environment without modifying the database', async (t) => {
  const f = await fixture(t, { OPENAI_API_KEY: 'environment-key' });
  await f.write(f.paths.authPath, { openai: { type: 'api', key: 'old-key' }, anthropic: { type: 'api', key: 'legacy-key' } });
  const db = new DatabaseSync(f.paths.dbPath);
  db.exec('CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER)');
  const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?)');
  insert.run('openai', JSON.stringify({ type: 'key', key: 'inactive-key' }), 0, 100);
  insert.run('openai', JSON.stringify({ type: 'key', key: 'active-key' }), 1, 10);
  insert.run('google', JSON.stringify({ type: 'oauth', access: 'do-not-use-as-api-key' }), 1, 11);
  db.close();
  const before = await fs.readFile(f.paths.dbPath);
  const config = await f.load();
  assert.equal(config.providers.find(p => p.id === 'openai').apiKey, 'active-key');
  assert.equal(config.providers.find(p => p.id === 'openai').keySource, 'opencode');
  assert.equal(config.providers.find(p => p.id === 'anthropic').apiKey, 'legacy-key');
  assert.equal(config.providers.find(p => p.id === 'google').apiKey, '');
  assert.deepEqual(await fs.readFile(f.paths.dbPath), before);
  await f.write(f.paths.configFiles[0], { providers: { openai: { settings: { apiKey: 'config-key' } } } });
  assert.equal((await f.load()).providers.find(p => p.id === 'openai').apiKey, 'config-key');
});

test('uses cached provider defaults, model metadata, aliases and local servers', async (t) => {
  const f = await fixture(t, { CATALOG_KEY: 'catalog-key' });
  await f.write(f.paths.modelsPath, { vendor: { api: 'https://vendor.example/v1', npm: '@ai-sdk/openai-compatible', env: ['CATALOG_KEY'], models: { remote: { release_date: '2026-01-01', limit: { context: 1000 } } } } });
  await f.write(f.paths.configFiles[0], { providers: { copy: { canonical: 'vendor', models: { alias: { modelID: 'remote' } } }, ollama: {}, lmstudio: {}, vllm: {} } });
  const config = await f.load();
  const copy = config.providers.find(p => p.id === 'copy');
  assert.equal(copy.baseURL, 'https://vendor.example/v1');
  assert.equal(copy.catalogModels.find(m => m.id === 'remote').releaseDate, '2026-01-01');
  for (const id of ['ollama', 'lmstudio', 'vllm']) assert.equal(config.providers.find(p => p.id === id).keyOptional, true);
});

test('explicit missing/invalid config errors do not silently fall back or disclose secrets', async (t) => {
  const f = await fixture(t);
  await f.write(f.paths.configFiles[0], { providers: { ollama: {} } });
  f.paths.configOverride = path.join(f.home, 'project.jsonc');
  await assert.rejects(f.load, /Cannot read OpenCode config/);
  await f.write(f.paths.configOverride, '{"apiKey": "SECRET-MUST-NOT-APPEAR", "bad": }');
  await assert.rejects(f.load, error => /Invalid JSON\/JSONC/.test(error.message) && !error.message.includes('SECRET-MUST-NOT-APPEAR'));
});
