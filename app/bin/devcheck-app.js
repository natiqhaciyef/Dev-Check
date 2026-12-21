#!/usr/bin/env node
// DevCheck app: describe a problem → analysis + device scenario → run on a device → report.
//   node bin/devcheck-app.js serve [--port 4880] [--host 0.0.0.0] [--no-open]
//   node bin/devcheck-app.js new "problem description"     (creates an investigation in the running app)
import { exec } from 'node:child_process';
import { startServer } from '../src/server.js';

const args = process.argv.slice(2);
const command = args[0] || 'serve';
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const port = parseInt(option('--port', process.env.DEVCHECK_PORT || '4880'), 10);
const base = `http://localhost:${port}`;

function open(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
  exec(`${cmd} "${url}"`);
}

if (command === 'serve') {
  try {
    const { url } = await startServer({ port, host: option('--host') });
    console.log(`DevCheck: ${url}`);
    if (!args.includes('--no-open')) open(url);
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      console.log(`DevCheck is already running: ${base}`);
      if (!args.includes('--no-open')) open(base);
    } else {
      console.error(error.message);
      process.exit(1);
    }
  }
} else if (command === 'new') {
  const text = args.slice(1).filter((a) => !a.startsWith('--')).join(' ');
  const response = await fetch(`${base}/api/snippet`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-devcheck': '1' },
    body: JSON.stringify({ text, source: 'cli' }),
  }).catch(() => null);
  if (!response) { console.error(`DevCheck is not running at ${base}. Start it with: devcheck-app serve`); process.exit(1); }
  const json = await response.json();
  if (json.error) { console.error(json.error); process.exit(1); }
  open(`${base}/#/i/${json.id}`);
  console.log(`${base}/#/i/${json.id}`);
} else {
  console.log('Usage: devcheck-app serve [--port N] [--host 0.0.0.0] [--no-open] | devcheck-app new "description"');
}
