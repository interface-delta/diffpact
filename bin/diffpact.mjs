#!/usr/bin/env node
import fs from 'node:fs';

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
  throw err;
});

const distEntry = new URL('../dist/cli.js', import.meta.url);
const { runCli } = fs.existsSync(distEntry)
  ? await import('../dist/cli.js')
  : await import('../src/cli.ts');

const code = await runCli(process.argv.slice(2));
process.exitCode = code;
