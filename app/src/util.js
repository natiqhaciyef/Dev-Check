import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The devcheck folder: the Python engine sits next to the app. */
export const ENGINE_DIR = path.resolve(APP_DIR, '..');
/** Default project for code analysis (changeable in Settings): the Android Studio working clone. */
export const DEFAULT_REPO = process.env.DEVCHECK_REPO || path.join(os.homedir(), 'StudioProjects', 'ibam-android-app');
export const HOME_DIR = process.env.DEVCHECK_HOME || path.join(os.homedir(), '.devcheck');

export const PATH_ENV = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
  path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools'), process.env.PATH || ''].join(':');

export function uid(prefix = '') {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `${prefix}${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
  fs.renameSync(tmp, file);
}

/** Runs a command and resolves with stdout; rejects with stderr on failure or timeout. */
export function run(cmd, args, { cwd, input, timeout = 60000, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, PATH: PATH_ENV, ...env } });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`${cmd} timed out`)); }, timeout);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error((err || out).trim().split('\n').slice(-3).join('\n') || `${cmd} exited with ${code}`));
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

/** Like run(), but reports output line by line and can be cancelled through the returned handle. */
export function runStreaming(cmd, args, { cwd, input, timeout = 0, env, onLine } = {}) {
  let child;
  const promise = new Promise((resolve, reject) => {
    child = spawn(cmd, args, { cwd, env: { ...process.env, PATH: PATH_ENV, ...env } });
    let out = '', err = '', buffer = '';
    const timer = timeout ? setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`${cmd} timed out`)); }, timeout) : null;
    const feed = (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach((l) => onLine?.(l));
    };
    child.stdout.on('data', (d) => { out += d; feed(String(d)); });
    child.stderr.on('data', (d) => { err += d; feed(String(d)); });
    child.on('error', (e) => { if (timer) clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (buffer) onLine?.(buffer);
      if (code === 0) resolve(out);
      else reject(Object.assign(new Error(signal ? `stopped (${signal})` : (err || out).trim().split('\n').slice(-4).join('\n') || `exit ${code}`), { stdout: out }));
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
  return { promise, cancel: () => child && child.kill('SIGTERM') };
}

/** First JSON object in a model reply (tolerates ```json fences and prose around it). */
export function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced && fenced[1], text];
  for (const c of candidates) {
    if (!c) continue;
    const start = c.indexOf('{');
    const end = c.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(c.slice(start, end + 1)); } catch { /* next */ }
    }
  }
  return null;
}
