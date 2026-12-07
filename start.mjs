const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13) || major === 23) {
  console.error(`TokenDeck requires Node.js 22.13+ or 24+ (found ${process.version}). Install Node.js 24 LTS or newer, then run npm start again.`);
  process.exitCode = 1;
} else {
  await import('./server.mjs');
}
