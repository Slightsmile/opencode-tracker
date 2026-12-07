import childProcess from 'node:child_process';

export function openBrowser(url) {
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = childProcess.spawn(command, args, { detached: true, stdio: 'ignore' });
  const warn = () => console.warn(`Could not open your browser automatically. Open ${url} manually.`);
  child.on('error', warn);
  child.on('exit', code => { if (code !== null && code !== 0) warn(); });
  child.unref();
}
