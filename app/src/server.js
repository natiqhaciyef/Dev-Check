import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { APP_DIR, DEFAULT_REPO, ENGINE_DIR, HOME_DIR, readJson, uid, writeJson } from './util.js';
import { Store } from './store.js';
import * as engine from './engine.js';
import * as ai from './ai.js';

const PUBLIC = path.join(APP_DIR, 'public');
const CONFIG = path.join(HOME_DIR, 'config.json');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon' };

const DEFAULT_SETTINGS = {
  repo: DEFAULT_REPO,
  package: 'iba.mobilbank.regression',
  packageFilter: ['iba.mobilbank'],
  provider: 'auto',
  claudePath: '',
  model: '',
  apiModel: 'claude-opus-5-5',
  agentTimeoutSec: 900,
  lan: false,
};

export class App {
  constructor() {
    this.store = new Store();
    this.clients = new Set();
    this.handles = new Map(); // running child processes by key
    this.activeRun = null;
    const config = readJson(CONFIG, {});
    this.settings = { ...DEFAULT_SETTINGS, ...(config.settings || {}) };
    this.token = config.token || crypto.randomBytes(16).toString('hex');
    if (!config.token) this.saveConfig();
  }

  saveConfig() { writeJson(CONFIG, { settings: this.settings, token: this.token }); }

  broadcast(event) {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of this.clients) res.write(data);
  }

  touch(item) { this.store.save(item); this.broadcast({ type: 'investigation', id: item.id }); }

  // ───────────── investigations ─────────────

  async create({ description, pkg, serial, source }) {
    description = String(description || '').trim();
    if (!description) throw Object.assign(new Error('Problemin təsvirini yazın.'), { status: 400 });
    const item = this.store.create({
      title: description.split('\n')[0].slice(0, 90), description: description.slice(0, 40000),
      package: pkg || this.settings.package, serial: serial || null, repo: this.settings.repo, source: source || 'app',
    });
    this.analyze(item);
    return item;
  }

  async analyze(item) {
    item.status = 'analyzing';
    item.progress = ['Analiz başladı…'];
    this.touch(item);
    const devices = await engine.devices();
    const device = Array.isArray(devices) ? devices.find((d) => d.serial === item.serial) || devices[0] : null;
    try {
      const analysis = await ai.analyze({
        description: item.description, pkg: item.package, repo: item.repo || this.settings.repo,
        deviceInfo: device ? `${device.model} (${device.serial})` : null, settings: this.settings,
        onProgress: (line) => { item.progress = [...(item.progress || []), String(line).slice(0, 300)].slice(-30); this.broadcast({ type: 'investigation', id: item.id }); },
        register: (handle) => this.handles.set(`analyze:${item.id}`, handle),
      });
      item.analysis = { ...analysis, at: new Date().toISOString() };
      if (analysis.title && item.source !== 'manual-title') item.title = analysis.title;
      item.scenario = analysis.scenarioError ? (item.scenario || analysis.scenario) : analysis.scenario;
      item.status = 'ready';
    } catch (error) {
      item.status = 'failed';
      item.error = error.message;
    } finally {
      this.handles.delete(`analyze:${item.id}`);
      item.progress = null;
      this.touch(item);
    }
  }

  update(item, body) {
    if (body.scenario !== undefined) item.scenario = engine.validateScenario(body.scenario);
    if (body.checklist !== undefined) item.checklist = body.checklist;
    if (body.notes !== undefined) item.notes = String(body.notes).slice(0, 20000);
    if (body.title) { item.title = String(body.title).slice(0, 120); item.source = 'manual-title'; }
    if (body.package) item.package = body.package;
    if (body.serial !== undefined) item.serial = body.serial;
    this.touch(item);
    return item;
  }

  // ───────────── device runs ─────────────

  startRun(item, body) {
    if (this.activeRun) throw Object.assign(new Error('Cihazda artıq bir run gedir. Onun bitməsini gözləyin və ya dayandırın.'), { status: 409 });
    if (!item.scenario) throw Object.assign(new Error('Ssenari yoxdur.'), { status: 400 });
    item.scenario = engine.validateScenario(item.scenario);
    this.store.save(item);
    const runRecord = {
      id: uid('r'), label: (body.label || `run-${(item.runs || []).length + 1}`).replace(/[^\w.-]/g, '_'),
      status: 'running', startedAt: new Date().toISOString(), package: body.package || item.package,
      serial: body.serial || item.serial || null, baselineDir: body.baselineDir || null,
      iterations: body.iterations || null, compile: body.compile || null, trace: body.trace !== false,
      log: [], pause: null, dir: null,
    };
    item.runs = [...(item.runs || []), runRecord];
    item.status = 'running';
    this.touch(item);

    const continueFile = path.join(os.tmpdir(), `devcheck-continue-${runRecord.id}`);
    const handle = engine.startRun({
      scenarioFile: this.store.scenarioFile(item.id), label: runRecord.label, serial: runRecord.serial,
      pkg: runRecord.package, outDir: this.store.runsDir(item.id), baselineDir: runRecord.baselineDir,
      iterations: runRecord.iterations, compile: runRecord.compile, trace: runRecord.trace, continueFile,
      onLine: (line) => {
        if (!line.trim()) return;
        runRecord.log = [...runRecord.log, line.slice(0, 400)].slice(-300);
        const pause = line.match(/\[devcheck\] PAUSE: (.*)/);
        if (pause) runRecord.pause = pause[1];
        if (/\[devcheck\] RESUMED/.test(line)) runRecord.pause = null;
        const results = line.match(/\[devcheck\] results: (.*)\/run\.json/);
        if (results) runRecord.dir = results[1].trim();
        this.broadcast({ type: 'run', id: item.id, runId: runRecord.id, line, pause: runRecord.pause });
      },
    });
    this.activeRun = { itemId: item.id, runId: runRecord.id, handle, continueFile };
    handle.promise.then(async () => {
      runRecord.status = 'done';
      runRecord.summary = await engine.summary(runRecord.dir, runRecord.baselineDir).catch((e) => ({ error: e.message }));
      runRecord.verdict = runRecord.summary?.verdict;
    }).catch((error) => {
      runRecord.status = 'failed';
      runRecord.error = error.message;
    }).finally(() => {
      runRecord.finishedAt = new Date().toISOString();
      runRecord.pause = null;
      this.activeRun = null;
      item.status = 'ready';
      this.touch(item);
      if (runRecord.status === 'done') this.interpret(item);
    });
    return runRecord;
  }

  continueRun(runId) {
    if (!this.activeRun || this.activeRun.runId !== runId) throw Object.assign(new Error('Bu run gözləmədə deyil.'), { status: 409 });
    fs.writeFileSync(this.activeRun.continueFile, 'go');
  }

  stopRun(runId) {
    if (!this.activeRun || this.activeRun.runId !== runId) throw Object.assign(new Error('Bu run getmir.'), { status: 409 });
    this.activeRun.handle.cancel();
  }

  async interpret(item) {
    const runs = (item.runs || []).filter((r) => r.status === 'done' && r.summary && !r.summary.error);
    if (!runs.length) return;
    item.status = 'interpreting';
    this.touch(item);
    try {
      const result = await ai.interpret({
        description: item.description, analysis: item.analysis || {}, summaries: runs.slice(-3).map((r) => r.summary),
        repo: item.repo || this.settings.repo, settings: this.settings,
        register: (handle) => this.handles.set(`interpret:${item.id}`, handle),
      });
      item.interpretation = { ...result, at: new Date().toISOString(), runId: runs[runs.length - 1].id };
    } finally {
      this.handles.delete(`interpret:${item.id}`);
      item.status = 'ready';
      this.touch(item);
    }
  }

  exportMarkdown(item) {
    const a = item.analysis || {};
    const lines = [`# ${item.title}`, '', `_${item.createdAt} · ${item.package}_`, '', '## Problem', item.description, ''];
    if (a.summary) lines.push('## Analiz', a.summary, '');
    if (a.suspects?.length) lines.push('### Şübhəli kod', ...a.suspects.map((s) => `- \`${s.file}${s.lines ? `:${s.lines}` : ''}\` — ${s.why}`), '');
    if (a.hypotheses?.length) lines.push('### Fərziyyələr', ...a.hypotheses.map((h) => `- **${h.title}** — ${h.detail} _(yoxlama: ${h.howToConfirm})_`), '');
    if (item.interpretation) lines.push(`## Nəticə: ${item.interpretation.verdict}`, item.interpretation.text, '');
    for (const r of item.runs || []) {
      if (r.status !== 'done' || !r.summary) continue;
      lines.push(`### Run \`${r.label}\` (${r.summary.verdict})${r.summary.baselineLabel ? ` vs \`${r.summary.baselineLabel}\`` : ''}`);
      lines.push('| Göstərici | Median | Status | Fərq |', '|---|---|---|---|');
      for (const m of r.summary.metrics) {
        const value = m.unit === 'MB' ? (m.median / 1024).toFixed(1) : m.median;
        lines.push(`| ${m.label} | ${value} ${m.unit} | ${m.status} | ${m.delta === undefined || m.delta === null ? '' : `${m.delta > 0 ? '+' : ''}${m.unit === 'MB' ? (m.delta / 1024).toFixed(1) : Math.round(m.delta * 10) / 10}`} |`);
      }
      lines.push(`\nHesabat: \`${r.dir}/report.html\``, '');
    }
    if (a.manualTests?.length) {
      lines.push('## Manual testlər');
      a.manualTests.forEach((t, i) => {
        const state = item.checklist?.[i];
        lines.push(`- [${state === 'pass' ? 'x' : ' '}] **${t.title}**${state === 'fail' ? ' ❌' : ''}`, ...t.steps.map((s, j) => `  ${j + 1}. ${s}`), `  - Gözlənilən: ${t.expected}`);
      });
      lines.push('');
    }
    if (item.notes) lines.push('## Qeydlər', item.notes, '');
    return lines.join('\n');
  }

  // ───────────── state ─────────────

  async state() {
    const devices = await engine.devices();
    return {
      app: 'devcheck-app', home: HOME_DIR, engine: ENGINE_DIR,
      settings: this.settings, ai: await ai.aiStatus(this.settings),
      devices: Array.isArray(devices) ? devices : [], adbError: Array.isArray(devices) ? null : devices.error,
      templates: engine.templates().map(({ id, name, description }) => ({ id, name, description })),
      investigations: this.store.list(),
      activeRun: this.activeRun ? { itemId: this.activeRun.itemId, runId: this.activeRun.runId } : null,
      lan: this.settings.lan ? lanUrls(this.port, this.token) : [],
    };
  }
}

function lanUrls(port, token) {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) if (net.family === 'IPv4' && !net.internal) urls.push(`http://${net.address}:${port}/?t=${token}`);
  }
  return urls;
}

// ───────────── HTTP ─────────────

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 2_000_000) throw Object.assign(new Error('Body too large'), { status: 413 }); }
  return raw ? JSON.parse(raw) : {};
}

function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function serveFile(res, file, root) {
  const resolved = path.resolve(file);
  if (!resolved.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return send(res, 404, { error: 'not found' });
  }
  send(res, 200, fs.readFileSync(resolved), MIME[path.extname(resolved)] || 'application/octet-stream');
}

export function startServer({ port = 4880, host } = {}) {
  const app = new App();
  app.port = port;
  const bindHost = host || (app.settings.lan ? '0.0.0.0' : '127.0.0.1');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      // LAN access needs the token once (then a cookie); local access is always allowed.
      if (!isLocal(req)) {
        const cookie = (req.headers.cookie || '').match(/devcheck_t=(\w+)/);
        const token = url.searchParams.get('t') || (cookie && cookie[1]);
        if (token !== app.token) return send(res, 401, 'DevCheck: open the link with ?t=<token> shown in Settings.', 'text/plain; charset=utf-8');
        if (url.searchParams.get('t')) res.setHeader('Set-Cookie', `devcheck_t=${app.token}; Path=/; HttpOnly; SameSite=Strict`);
      }
      // writes must come from the app itself (blocks cross-site form posts)
      if (req.method !== 'GET' && req.headers['x-devcheck'] !== '1') return send(res, 403, { error: 'missing X-DevCheck header' });

      const p = url.pathname;
      const parts = p.split('/').filter(Boolean);

      if (p === '/api/health') return send(res, 200, { app: 'devcheck-app', ok: true });
      if (p === '/api/state') return send(res, 200, await app.state());
      if (p === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write('data: {"type":"hello"}\n\n');
        app.clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => { clearInterval(ping); app.clients.delete(res); });
        return;
      }
      if (p === '/api/packages') return send(res, 200, await engine.packages(url.searchParams.get('serial'), app.settings.packageFilter));
      if (parts[0] === 'api' && parts[1] === 'templates' && parts[2]) {
        const t = engine.templates().find((x) => x.id === parts[2]);
        return t ? send(res, 200, t.scenario) : send(res, 404, { error: 'not found' });
      }
      if (p === '/api/runs') return send(res, 200, app.store.allRuns());
      if (p === '/api/settings' && req.method === 'PUT') {
        const body = await readBody(req);
        for (const key of Object.keys(DEFAULT_SETTINGS)) if (body[key] !== undefined) app.settings[key] = body[key];
        app.saveConfig();
        return send(res, 200, { settings: app.settings, ai: await ai.aiStatus(app.settings), restartNeeded: body.lan !== undefined });
      }
      if (p === '/api/snippet' && req.method === 'POST') {
        const body = await readBody(req);
        const item = await app.create({ description: body.text, source: body.source ? `hotkey:${body.source}` : 'hotkey' });
        return send(res, 200, { id: item.id });
      }
      if (p === '/api/investigations' && req.method === 'POST') {
        const body = await readBody(req);
        const item = await app.create({ description: body.description, pkg: body.package, serial: body.serial });
        return send(res, 200, item);
      }
      if (parts[0] === 'api' && parts[1] === 'investigations' && parts[2]) {
        const item = app.store.get(parts[2]);
        if (!item) return send(res, 404, { error: 'not found' });
        const action = parts[3];
        if (!action && req.method === 'GET') return send(res, 200, item);
        if (!action && req.method === 'PUT') return send(res, 200, app.update(item, await readBody(req)));
        if (!action && req.method === 'DELETE') {
          if (app.activeRun?.itemId === item.id) throw Object.assign(new Error('Əvvəlcə run-u dayandırın.'), { status: 409 });
          for (const job of ['analyze', 'interpret']) app.handles.get(`${job}:${item.id}`)?.cancel();
          app.store.remove(item.id); app.broadcast({ type: 'list' }); return send(res, 200, { ok: true }); }
        if (action === 'analyze' && req.method === 'POST') { app.analyze(item); return send(res, 200, { ok: true }); }
        if (action === 'interpret' && req.method === 'POST') { app.interpret(item); return send(res, 200, { ok: true }); }
        if (action === 'export') {
          return send(res, 200, app.exportMarkdown(item), 'text/markdown; charset=utf-8',
            { 'Content-Disposition': `attachment; filename="devcheck-${item.id}.md"` });
        }
        if (action === 'runs' && req.method === 'POST' && !parts[4]) return send(res, 200, app.startRun(item, await readBody(req)));
        if (action === 'runs' && parts[4] && parts[5] === 'continue') { app.continueRun(parts[4]); return send(res, 200, { ok: true }); }
        if (action === 'runs' && parts[4] && parts[5] === 'stop') { app.stopRun(parts[4]); return send(res, 200, { ok: true }); }
      }
      // run artefacts: /files/<investigationId>/<run folder>/<file>
      if (parts[0] === 'files' && parts.length >= 3) {
        return serveFile(res, path.join(HOME_DIR, 'investigations', parts[1], 'runs', ...parts.slice(2).map(decodeURIComponent)), path.join(HOME_DIR, 'investigations'));
      }
      if (req.method === 'GET') return serveFile(res, path.join(PUBLIC, p === '/' ? 'index.html' : p), PUBLIC);
      return send(res, 404, { error: 'not found' });
    } catch (error) {
      console.error('[devcheck-app]', error);
      if (!res.headersSent) send(res, error.status || 500, { error: error.message });
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, bindHost, () => resolve({ server, app, url: `http://localhost:${port}` }));
  });
}
