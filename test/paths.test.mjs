import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { expandPath, getPaths } from '../lib/paths.mjs';

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`${platform}: defaults and XDG overrides use the OpenCode directories`, () => {
    const p = platform === 'win32' ? path.win32 : path.posix;
    const home = platform === 'win32' ? 'C:\\Users\\Demo User' : '/home/demo user';
    const cwd = p.join(home, 'project');
    const result = getPaths({ env: {}, home, cwd, platform });
    assert.equal(result.configFiles[0], p.join(home, '.config', 'opencode', 'opencode.json'));
    assert.equal(result.configFiles[1], p.join(home, '.config', 'opencode', 'opencode.jsonc'));
    assert.equal(result.dbPath, p.join(home, '.local', 'share', 'opencode', 'opencode.db'));
    assert.equal(result.authPath, p.join(home, '.local', 'share', 'opencode', 'auth.json'));
    const env = { XDG_CONFIG_HOME: '~/settings', XDG_DATA_HOME: '~/data', XDG_CACHE_HOME: '~/cache', OPENCODE_CONFIG_DIR: '~/extra', OPENCODE_CONFIG: './project.jsonc', OPENCODE_DB: 'work.db' };
    const overridden = getPaths({ env, home, cwd, platform });
    assert.equal(overridden.configDir, p.join(home, 'settings', 'opencode'));
    assert.equal(overridden.configFiles[2], p.join(home, 'extra', 'opencode.json'));
    assert.equal(overridden.configOverride, p.join(cwd, 'project.jsonc'));
    assert.equal(overridden.dbPath, p.join(home, 'data', 'opencode', 'work.db'));
    assert.equal(overridden.modelsPath, p.join(home, 'cache', 'opencode', 'models.json'));
    assert.equal(expandPath('~', home, p), home);
    assert.equal(expandPath('~other/key', home, p), '~other/key');
    assert.equal(getPaths({ env: { OPENCODE_DB: ':memory:' }, home, cwd, platform }).dbPath, ':memory:');
  });
}
