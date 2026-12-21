// Bridge to the Python devcheck engine and adb.
import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_DIR, run, runStreaming } from './util.js';

const CLI = path.join(ENGINE_DIR, 'devcheck.py');
const SCENARIOS = path.join(ENGINE_DIR, 'scenarios');

export const ACTIONS = ['launch', 'deeplink', 'intent', 'wait', 'tap', 'tap_text', 'wait_for', 'swipe', 'scroll',
  'text', 'key', 'back', 'screenshot', 'pause', 'shell'];

export const METRIC_KEYS = ['startup.totalTime', 'startup.fullyDrawn', 'trace.bindApplicationMs',
  'trace.longestMainTaskMs', 'trace.longTaskCount', 'trace.classLoadingMs', 'trace.lockContentionMs',
  'trace.mainBusyMs', 'frames.jankyPct', 'frames.p90', 'frames.p99', 'frames.frozenFrames',
  'memory.totalPssKb', 'memory.javaHeapKb', 'memory.nativeHeapKb', 'memory.graphicsKb',
  'logcat.skipped', 'logcat.strictMode', 'logcat.contention', 'logcat.fatal'];

export async function devices() {
  try {
    const out = await run('adb', ['devices', '-l'], { timeout: 10000 });
    return out.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p[1] === 'device')
      .map((p) => ({ serial: p[0], model: (p.find((x) => x.startsWith('model:')) || 'model:?').slice(6).replace(/_/g, ' ') }));
  } catch (e) {
    return { error: `adb is not available: ${e.message}` };
  }
}

export async function packages(serial, filter) {
  if (!serial) return [];
  try {
    const out = await run('adb', ['-s', serial, 'shell', 'pm', 'list', 'packages'], { timeout: 15000 });
    return out.split('\n').map((l) => l.replace('package:', '').trim())
      .filter((p) => p && (!filter || filter.some((f) => p.startsWith(f)))).sort();
  } catch {
    return [];
  }
}

export function templates() {
  return fs.readdirSync(SCENARIOS).filter((f) => f.endsWith('.json')).map((f) => {
    const data = JSON.parse(fs.readFileSync(path.join(SCENARIOS, f), 'utf8'));
    return { id: f.replace(/\.json$/, ''), name: data.name, description: data.description, scenario: data };
  });
}

/** Normalises a scenario coming from the AI or the editor; throws a readable error when it cannot run. */
export function validateScenario(scenario) {
  if (!scenario || typeof scenario !== 'object') throw new Error('Scenario is not a JSON object.');
  if (!Array.isArray(scenario.steps) || !scenario.steps.length) throw new Error('Scenario needs at least one step.');
  for (const [i, step] of [...(scenario.setup || []), ...scenario.steps].entries()) {
    if (!step || !ACTIONS.includes(step.action)) throw new Error(`Step ${i + 1}: unknown action "${step && step.action}".`);
    if (step.action === 'deeplink' && !step.uri) throw new Error(`Step ${i + 1}: deeplink needs "uri".`);
  }
  return {
    name: scenario.name || 'Scenario',
    description: scenario.description || '',
    mode: scenario.mode === 'warm' ? 'warm' : 'cold',
    iterations: Math.min(Math.max(parseInt(scenario.iterations, 10) || 5, 1), 30),
    warmup: Math.min(Math.max(parseInt(scenario.warmup ?? 1, 10), 0), 5),
    trace: scenario.trace !== false,
    setup: scenario.setup || [],
    steps: scenario.steps,
    budgets: scenario.budgets || {},
  };
}

/**
 * Starts `devcheck.py run`. Lines are reported through onLine; a "PAUSE:" line means the scenario waits
 * for the user, who resumes it by creating `continueFile`.
 */
export function startRun({ scenarioFile, label, serial, pkg, outDir, baselineDir, iterations, compile, trace,
  continueFile, onLine }) {
  const args = [CLI, 'run', scenarioFile, '--label', label, '--package', pkg, '--out', outDir, '--no-open'];
  if (serial) args.push('--serial', serial);
  if (baselineDir) args.push('--baseline', baselineDir);
  if (iterations) args.push('--iterations', String(iterations));
  if (compile) args.push('--compile', compile);
  if (trace === false) args.push('--no-trace');
  return runStreaming('python3', args, {
    cwd: ENGINE_DIR,
    env: { DEVCHECK_CONTINUE_FILE: continueFile, PYTHONUNBUFFERED: '1' },
    onLine,
  });
}

export async function summary(runDir, baselineDir) {
  const args = [CLI, 'summary', runDir];
  if (baselineDir) args.push('--baseline', baselineDir);
  return JSON.parse(await run('python3', args, { cwd: ENGINE_DIR, timeout: 60000 }));
}

export async function rebuildReport(runDir, baselineDir) {
  const args = [CLI, 'report', runDir, '--no-open'];
  if (baselineDir) args.push('--baseline', baselineDir);
  await run('python3', args, { cwd: ENGINE_DIR, timeout: 60000 });
}

export function readme() {
  try { return fs.readFileSync(path.join(ENGINE_DIR, 'README.md'), 'utf8'); } catch { return ''; }
}
