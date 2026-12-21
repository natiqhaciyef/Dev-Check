// Investigations are kept in ~/.devcheck/investigations/<id>/ (investigation.json, scenario.json, runs/).
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR, readJson, uid, writeJson } from './util.js';

const ROOT = path.join(HOME_DIR, 'investigations');
const TRASH = path.join(HOME_DIR, 'trash');

export class Store {
  constructor() {
    fs.mkdirSync(ROOT, { recursive: true });
    this.cache = new Map();
    for (const id of fs.readdirSync(ROOT)) {
      const item = readJson(path.join(ROOT, id, 'investigation.json'));
      if (!item) continue;
      // a server restart interrupts whatever was in flight
      if (['analyzing', 'interpreting'].includes(item.status)) item.status = item.analysis ? 'ready' : 'failed';
      for (const r of item.runs || []) if (r.status === 'running') { r.status = 'failed'; r.error = 'interrupted (server restarted)'; r.pause = null; }
      this.cache.set(id, item);
    }
  }

  dir(id) { return path.join(ROOT, id); }
  runsDir(id) { return path.join(ROOT, id, 'runs'); }

  list() {
    return [...this.cache.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((i) => ({
      id: i.id, title: i.title, status: i.status, createdAt: i.createdAt, package: i.package,
      category: i.analysis?.category, verdict: i.interpretation?.verdict, runs: (i.runs || []).length,
    }));
  }

  get(id) { return this.cache.get(id) || null; }

  create(fields) {
    const id = uid('i');
    const now = new Date().toISOString();
    const item = { id, createdAt: now, updatedAt: now, status: 'analyzing', analysis: null, scenario: null,
      runs: [], interpretation: null, checklist: {}, notes: '', ...fields };
    fs.mkdirSync(this.runsDir(id), { recursive: true });
    this.cache.set(id, item);
    this.save(item);
    return item;
  }

  save(item) {
    if (this.cache.get(item.id) !== item) return; // deleted while a job was still running
    item.updatedAt = new Date().toISOString();
    writeJson(path.join(this.dir(item.id), 'investigation.json'), item);
    if (item.scenario) writeJson(path.join(this.dir(item.id), 'scenario.json'), item.scenario);
  }

  scenarioFile(id) { return path.join(this.dir(id), 'scenario.json'); }

  /** Moves the folder to ~/.devcheck/trash (recoverable). */
  remove(id) {
    fs.mkdirSync(TRASH, { recursive: true });
    if (fs.existsSync(this.dir(id))) fs.renameSync(this.dir(id), path.join(TRASH, `${id}-${Date.now()}`));
    this.cache.delete(id);
  }

  /** Every finished run of every investigation (baseline candidates). */
  allRuns() {
    const out = [];
    for (const item of this.cache.values()) {
      for (const r of item.runs || []) {
        if (r.status === 'done' && r.dir) out.push({ id: r.id, label: r.label, dir: r.dir, at: r.finishedAt,
          investigation: item.title, investigationId: item.id, package: r.package, scenario: item.scenario?.name });
      }
    }
    return out.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  }
}
