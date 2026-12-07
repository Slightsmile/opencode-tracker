import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { openBrowser } from '../lib/browser.mjs';

test('browser launcher passes the URL without a shell and reports failures', t => {
  const child = new EventEmitter();
  let unref = false;
  child.unref = () => { unref = true; };
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  const warn = t.mock.method(console, 'warn', () => {});
  const url = 'http://127.0.0.1:4310';
  openBrowser(url);
  const [command, args, options] = spawn.mock.calls[0].arguments;
  assert.equal(command, process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open');
  assert.equal(args.at(-1), url);
  assert.deepEqual(options, { detached: true, stdio: 'ignore' });
  assert.equal(unref, true);
  child.emit('error', new Error('Browser unavailable'));
  child.emit('exit', 1);
  assert.equal(warn.mock.callCount(), 2);
  assert.ok(warn.mock.calls[0].arguments[0].includes(url));
});
