import os from 'node:os';
import path from 'node:path';

export function expandPath(value, home = os.homedir(), paths = path) {
  if (value === '~') return home;
  return /^~[\\/]/.test(value) ? paths.join(home, value.slice(2)) : value;
}

/** OpenCode uses XDG locations on all platforms, including Windows. */
export function getPaths({ env = process.env, home = os.homedir(), cwd = process.cwd(), platform = process.platform } = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const resolve = (value, base = cwd) => paths.resolve(base, expandPath(value, home, paths));
  const configDir = paths.join(resolve(env.XDG_CONFIG_HOME || paths.join(home, '.config')), 'opencode');
  const dataDir = paths.join(resolve(env.XDG_DATA_HOME || paths.join(home, '.local', 'share')), 'opencode');
  const cacheDir = paths.join(resolve(env.XDG_CACHE_HOME || paths.join(home, '.cache')), 'opencode');
  const configDirs = [configDir, env.OPENCODE_CONFIG_DIR && resolve(env.OPENCODE_CONFIG_DIR)].filter(Boolean);
  return {
    home,
    configDir,
    configFiles: [...new Set(configDirs)].flatMap(dir => ['opencode.json', 'opencode.jsonc'].map(name => paths.join(dir, name))),
    configOverride: env.OPENCODE_CONFIG ? resolve(env.OPENCODE_CONFIG) : null,
    dbPath: env.OPENCODE_DB ? (env.OPENCODE_DB === ':memory:' ? ':memory:' : resolve(env.OPENCODE_DB, dataDir)) : paths.join(dataDir, 'opencode.db'),
    authPath: paths.join(dataDir, 'auth.json'),
    modelsPath: paths.join(cacheDir, 'models.json'),
  };
}
