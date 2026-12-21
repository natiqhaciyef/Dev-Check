// Turns a problem description into an analysis + device scenario, and interprets run results.
// Providers: Claude Code CLI (reads the repo itself), Claude API (repo hints gathered here), or
// built-in rules when no AI is set up.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOME_DIR, extractJson, run, runStreaming } from './util.js';
import { ACTIONS, METRIC_KEYS, templates, validateScenario } from './engine.js';

// ───────────────────────────── providers ─────────────────────────────

function claudeCandidates(settings) {
  const home = os.homedir();
  const list = [settings.claudePath, 'claude', path.join(home, '.claude', 'local', 'claude'),
    path.join(home, '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  // Claude Code that ships inside the Claude desktop app
  const bundled = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
  try {
    for (const version of fs.readdirSync(bundled).sort().reverse()) {
      for (const hash of fs.readdirSync(path.join(bundled, version))) {
        list.push(path.join(bundled, version, hash, 'claude.app', 'Contents', 'MacOS', 'claude'));
      }
    }
  } catch { /* not installed */ }
  return list.filter(Boolean);
}

let claudeCache = null;
async function findClaude(settings) {
  if (claudeCache && claudeCache.key === settings.claudePath) return claudeCache.bin;
  let found = null;
  for (const candidate of claudeCandidates(settings)) {
    try { await run(candidate, ['--version'], { timeout: 15000 }); found = candidate; break; } catch { /* next */ }
  }
  claudeCache = { key: settings.claudePath, bin: found };
  return found;
}

/** Installed is not enough: headless calls need a signed-in CLI. Re-checked at most every 30 s. */
let loginState = null;
export async function claudeLogin(settings) {
  if (loginState && Date.now() - loginState.at < 30000 && loginState.path === settings.claudePath) return loginState.value;
  const bin = await findClaude(settings);
  let value = { ok: false, bin, reason: 'not-found' };
  if (bin) {
    try {
      const out = await run(bin, ['auth', 'status'], { timeout: 15000 });
      const signedIn = /"loggedIn"\s*:\s*true/i.test(out) || (/logged in/i.test(out) && !/not logged in/i.test(out));
      value = signedIn ? { ok: true, bin, reason: null } : { ok: false, bin, reason: 'not-logged-in' };
    } catch {
      value = { ok: false, bin, reason: 'not-logged-in' };
    }
  }
  loginState = { at: Date.now(), path: settings.claudePath, value };
  return value;
}

function apiKey() {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY.trim();
  try { return fs.readFileSync(path.join(HOME_DIR, 'anthropic_api_key'), 'utf8').trim() || null; } catch { return null; }
}

const claudeCli = {
  id: 'claude-cli',
  name: 'Claude Code CLI (reads the repository itself)',
  async available(settings) { return (await claudeLogin(settings)).ok; },
  async complete({ system, prompt, cwd, settings, onProgress, register }) {
    const bin = await findClaude(settings);
    if (!bin) throw new Error('Claude Code CLI not found.');
    const args = ['-p', '--output-format', 'json', '--append-system-prompt', system,
      '--allowedTools', 'Read,Grep,Glob,Bash(git log:*),Bash(git show:*),Bash(git grep:*),Bash(git blame:*)'];
    if (settings.model) args.push('--model', settings.model);
    onProgress?.('Claude Code oxuyur: repo, ssenari formatı…');
    const handle = runStreaming(bin, args, { cwd, input: prompt, timeout: (settings.agentTimeoutSec || 900) * 1000 });
    register?.(handle);
    let out;
    try { out = await handle.promise; } catch (error) {
      if (!error.stdout) throw error;
      out = error.stdout; // the CLI exits non-zero but still prints its JSON result
    }
    const json = JSON.parse(out);
    if (json.is_error) {
      const reason = String(json.result || 'Claude CLI error');
      throw new Error(/login/i.test(reason)
        ? 'Claude Code CLI daxil olmayıb. Ayarlarda göstərilən login əmrini terminalda işlədin, sonra "Yenidən analiz" basın.'
        : reason);
    }
    return json.result || '';
  },
};

const anthropicApi = {
  id: 'anthropic-api',
  name: 'Claude API (ANTHROPIC_API_KEY)',
  async available() { return !!apiKey(); },
  async complete({ system, prompt, settings, onProgress }) {
    const key = apiKey();
    if (!key) throw new Error('ANTHROPIC_API_KEY is not set.');
    const model = settings.apiModel || 'claude-opus-5-5';
    onProgress?.(`${model} çağırılır…`);
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 16000, thinking: { type: 'adaptive' }, system,
        messages: [{ role: 'user', content: prompt }] }),
    });
    const json = await response.json();
    if (!response.ok) throw new Error(json.error?.message || `API error ${response.status}`);
    if (json.stop_reason === 'refusal') throw new Error('The model declined this request.');
    return json.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  },
};

const PROVIDERS = [claudeCli, anthropicApi];

export async function aiStatus(settings) {
  const list = [];
  for (const p of PROVIDERS) list.push({ id: p.id, name: p.name, available: await p.available(settings).catch(() => false) });
  const active = await resolve(settings);
  const login = await claudeLogin(settings);
  return { selected: settings.provider || 'auto', active: active ? active.id : null, providers: list,
    claude: { path: login.bin, reason: login.reason, loginCommand: login.bin ? `"${login.bin}" auth login` : null } };
}

async function resolve(settings) {
  if (settings.provider === 'none') return null;
  if (settings.provider && settings.provider !== 'auto') return PROVIDERS.find((p) => p.id === settings.provider) || null;
  for (const p of PROVIDERS) if (await p.available(settings).catch(() => false)) return p;
  return null;
}

// ───────────────────────────── repo context ─────────────────────────────

const STOP = new Set(['when', 'then', 'with', 'this', 'that', 'from', 'after', 'before', 'there', 'which', 'should',
  'button', 'screen', 'issue', 'problem', 'error', 'android', 'about', 'into', 'have', 'does', 'like']);

function keywords(description) {
  const words = new Set();
  for (const m of description.matchAll(/\b[A-Z][a-z]+(?:[A-Z][a-z0-9]+)+\b/g)) words.add(m[0].replace(/Kt$/, '')); // CamelCase, Kotlin file classes
  for (const m of description.matchAll(/\b[a-z]+(?:\.[a-z0-9_]+){2,}\b/gi)) words.add(m[0].split('.').pop()); // dotted
  for (const m of description.matchAll(/\b[\w-]+\.(?:kt|java|xml|js|html)\b/g)) words.add(m[0].replace(/\.\w+$/, ''));
  for (const m of description.toLowerCase().matchAll(/\b[a-z][a-z-]{4,}\b/g)) if (!STOP.has(m[0])) words.add(m[0]);
  return [...words].slice(0, 12);
}

/** Files that mention words from the description (for the API provider and the rule-based fallback). */
export async function repoHints(repo, description) {
  const hits = [];
  for (const word of keywords(description)) {
    try {
      const out = await run('git', ['grep', '-l', '-i', '-e', word, '--', '*.kt', '*.java', '*.xml'], { cwd: repo, timeout: 15000 });
      const files = out.split('\n').filter((f) => f && !f.includes('/build/') && !f.includes('/test/') && !/\/res\/values-|detekt|baseline\.xml|lint-baseline/.test(f));
      if (files.length && files.length < 40) hits.push({ word, files: files.slice(0, 6) });
    } catch { /* no match */ }
  }
  return hits.slice(0, 8);
}

function projectGuide(repo) {
  for (const name of ['CLAUDE.md', 'README.md']) {
    try { return fs.readFileSync(path.join(repo, name), 'utf8').slice(0, 5000); } catch { /* next */ }
  }
  return '';
}

// ───────────────────────────── prompts ─────────────────────────────

const SCENARIO_DOC = `
## devcheck scenario format (JSON)
{
  "name": string, "description": string,
  "mode": "cold" | "warm",            // cold: process killed before each run (startup problems); warm: app stays open
  "iterations": 3-10, "warmup": 0-2, "trace": true,
  "setup": [steps run once before measuring, e.g. launch + pause for login],
  "steps": [steps repeated in every measured run],
  "budgets": { "<metric key>": { "warn": number, "fail": number } }
}
Step actions: ${ACTIONS.join(', ')}.
- launch {label}                      launcher activity, measured
- deeplink {uri, label}               measured. External format for the regression app:
                                      https://example.com/app?deeplink=<type>&action=<action>[&k=v]
                                      (myapp:// is internal only and will NOT resolve from adb)
- tap {at:[x,y]}                      0..1 = fraction of the screen, >1 = pixels
- tap_text {text|desc|id, timeout_ms} finds the element on screen (Views and Compose)
- wait_for {text|desc|id|activity, timeout_ms}
- swipe {from:[x,y], to:[x,y], ms, repeat, pause_ms}; scroll {direction:"down"|"up", repeat}
- text {value}; key {code}; back; wait {ms}; screenshot {name}; shell {cmd}
- pause {message}                     the user does it by hand (login, OTP, anything needing credentials)
Never put passwords, PINs, OTPs or card numbers in a scenario: use pause.
Metric keys: ${METRIC_KEYS.join(', ')}.
What is measured: TTID per launch/deeplink (am start -W), main-thread Perfetto slices of one extra traced run
(bindApplication, long tasks >100 ms, class/dex loading, lock contention, inflate), gfxinfo frames (janky %, p90,
p99, frozen), meminfo PSS/heaps, logcat (StrictMode grouped by caller, Skipped frames, Davey, monitor contention,
ANR, crash), screenshots.`;

const ANALYZE_SYSTEM = `You are a senior Android performance and QA engineer working inside the DevCheck desktop app.
A developer describes a problem in an Android app (often in Azerbaijani). You:
1. find the code that is most likely involved (read the repository; follow its CLAUDE.md rules),
2. form hypotheses about the cause,
3. design a devcheck scenario that reproduces and measures it on a real device,
4. write manual tests for what the scenario cannot check automatically.
You cannot ask questions and must not modify files. Write all prose in the language of the description.
${SCENARIO_DOC}

Reply with ONE JSON object and nothing else:
{
  "title": "short title",
  "category": "startup|ui-jank|memory|anr|network|webview|crash|battery|other",
  "summary": "markdown, 3-8 sentences: what is probably happening and why",
  "suspects": [{"file": "repo-relative path", "lines": "40-72 or null", "why": "..."}],
  "hypotheses": [{"title": "...", "detail": "...", "howToConfirm": "which metric / trace section / log will show it"}],
  "watch": ["metric keys that will show the problem"],
  "scenario": { devcheck scenario },
  "scenarioNotes": "what the user must adjust before running (deeplink params, test account state…)",
  "manualTests": [{"title": "...", "steps": ["..."], "expected": "..."}],
  "risks": ["side effects or areas to regression-test"]
}`;

const INTERPRET_SYSTEM = `You are a senior Android performance engineer in the DevCheck app. You get a problem
description, the earlier analysis and the measured results of devcheck runs on a device (optionally against a
baseline). Decide whether the problem was reproduced, explain the evidence with concrete numbers, name the most
likely cause, and list next steps (code to change, extra scenario to run). Note when the setup weakens the
numbers (debuggable build, emulator, code not precompiled, single traced sample).
Write in the language of the description, in markdown. The FIRST line must be exactly one of:
VERDICT: reproduced
VERDICT: not-reproduced
VERDICT: inconclusive`;

export function analysisPrompt({ description, pkg, repo, hints, deviceInfo }) {
  return [
    `# Problem description\n${description}`,
    `# Context\n- App package on the device: ${pkg}\n- Repository: ${repo}\n- Device: ${deviceInfo || 'unknown'}`,
    hints?.length ? `# Files mentioning words from the description\n${hints.map((h) => `- "${h.word}": ${h.files.join(', ')}`).join('\n')}` : '',
    'Produce the JSON now.',
  ].filter(Boolean).join('\n\n');
}

// ───────────────────────────── rule-based fallback ─────────────────────────────

const CATEGORY_RULES = [
  ['anr', /\banr\b|donub qal|cavab verm|not responding|freez/i],
  ['startup', /açıl(ış|ma)|startup|launch|splash|cold start|ilk ekran|bindapplication|initializer|application\.oncreate/i],
  ['crash', /crash|çök|bağlan(ır|di)|exception|fatal/i],
  ['memory', /yaddaş|memory|oom|outofmemory|leak|sızma|heap/i],
  ['webview', /webview|html|story|share|paylaş/i],
  ['ui-jank', /jank|lag|ilişir|donur|yavaş scroll|scroll|kadr|fps|animasiya|stutter|smooth/i],
  ['network', /network|şəbəkə|request|api|timeout|yüklən/i],
];

const MANUAL_TESTS = {
  startup: [
    { title: 'Soyuq açılış (yeni quraşdırma)', steps: ['App-ı silin və yenidən quraşdırın', 'Launcher-dən açın', 'İlk ekran görünənə qədər vaxtı izləyin'], expected: 'İlk ekran gecikmədən görünür, ANR dialoqu çıxmır.' },
    { title: 'Zəif cihazda açılış', steps: ['Aşağı səviyyəli cihazda app-ı tam bağlayın', 'Yenidən açın'], expected: 'Açılış 5 s-dən az, ekran donmur.' },
  ],
  'ui-jank': [
    { title: 'Sürətli scroll', steps: ['Ekranı açın', 'Siyahını sürətlə aşağı-yuxarı sürüşdürün'], expected: 'Scroll axıcıdır, şəkillər və elementlər gecikmədən görünür.' },
  ],
  memory: [
    { title: 'Ekrana təkrar giriş-çıxış', steps: ['Ekrana 10 dəfə girib çıxın', 'Android Studio Profiler-də heap-ə baxın'], expected: 'Yaddaş hər dəfə artmır, GC-dən sonra əvvəlki səviyyəyə qayıdır.' },
  ],
  webview: [
    { title: 'Məzmun və paylaşma', steps: ['Ekranı açın', 'Animasiyaların bitməsini gözləyin', 'Paylaşın və nəticə şəklini yoxlayın'], expected: 'Bütün məzmun (şəkillər, canvas, şriftlər) ekrandakı kimi görünür.' },
  ],
  crash: [
    { title: 'Təkrar etmə', steps: ['Təsvirdəki addımları 3 dəfə təkrarlayın', 'logcat-də FATAL EXCEPTION axtarın'], expected: 'App çökmür.' },
  ],
  anr: [
    { title: 'Main thread bloklanması', steps: ['Problemli addımı edin', 'Ekrana toxunmağa davam edin'], expected: 'App 5 s ərzində cavab verir, ANR dialoqu çıxmır.' },
  ],
  network: [
    { title: 'Zəif şəbəkə', steps: ['Developer options → şəbəkəni məhdudlaşdırın və ya təyyarə rejimini açıb-bağlayın', 'Ekranı açın'], expected: 'Yüklənmə göstəricisi və səhv mesajı düzgündür, UI donmur.' },
  ],
  other: [
    { title: 'Təsvirdəki addımlar', steps: ['Problemi təsvir olunan addımlarla təkrarlayın'], expected: 'Problem təkrarlanmır.' },
  ],
};

const WATCH = {
  startup: ['startup.totalTime', 'trace.bindApplicationMs', 'trace.longestMainTaskMs', 'trace.classLoadingMs', 'trace.lockContentionMs'],
  anr: ['trace.longestMainTaskMs', 'trace.longTaskCount', 'trace.lockContentionMs', 'logcat.fatal', 'logcat.contention'],
  'ui-jank': ['frames.jankyPct', 'frames.p90', 'frames.p99', 'frames.frozenFrames', 'logcat.skipped'],
  memory: ['memory.totalPssKb', 'memory.javaHeapKb', 'memory.nativeHeapKb', 'memory.graphicsKb'],
  webview: ['frames.jankyPct', 'memory.totalPssKb', 'trace.longestMainTaskMs', 'logcat.strictMode'],
  crash: ['logcat.fatal', 'logcat.strictMode'],
  network: ['logcat.strictMode', 'trace.longestMainTaskMs', 'frames.jankyPct'],
  other: ['startup.totalTime', 'frames.jankyPct', 'memory.totalPssKb', 'logcat.fatal'],
};

export function ruleBasedAnalysis(description, hints) {
  const category = (CATEGORY_RULES.find(([, re]) => re.test(description)) || ['other'])[0];
  const all = templates();
  const pick = (id) => JSON.parse(JSON.stringify((all.find((t) => t.id === id) || all[0]).scenario));
  const scenario = ['startup', 'anr'].includes(category) ? pick('cold_start') : pick('screen_after_login');
  scenario.name = `Yoxlama: ${description.split('\n')[0].slice(0, 60)}`;
  if (category === 'memory') {
    scenario.steps = [...scenario.steps, ...scenario.steps];
    scenario.iterations = 6;
  }
  return {
    title: description.split('\n')[0].slice(0, 80),
    category,
    summary: `AI qoşulmayıb, ona görə analiz qaydalara əsaslanır. Təsvir **${category}** növünə uyğun gəlir. `
      + 'Ssenari şablondan götürülüb: deeplink və addımları problemin olduğu ekrana uyğun dəyişin, sonra cihazda işlədin.',
    suspects: (hints || []).flatMap((h) => h.files.slice(0, 2).map((f) => ({ file: f, lines: null, why: `"${h.word}" sözü burada keçir` }))).slice(0, 8),
    hypotheses: [],
    watch: WATCH[category],
    scenario,
    scenarioNotes: category === 'startup' || category === 'anr'
      ? 'Soyuq açılış ölçülür. Problem login-dən sonradırsa warm rejimli ssenari yazın.'
      : 'Deeplink-i problemin olduğu ekrana dəyişin (format: https://example.com/app?deeplink=<type>&action=<action>).',
    manualTests: MANUAL_TESTS[category],
    risks: [],
    provider: 'rules',
  };
}

// ───────────────────────────── public API ─────────────────────────────

export async function analyze({ description, pkg, repo, deviceInfo, settings, onProgress, register }) {
  const provider = await resolve(settings);
  const hints = await repoHints(repo, description).catch(() => []);
  if (!provider) return { ...ruleBasedAnalysis(description, hints), aiNote: 'AI qoşulmayıb (Settings).' };
  const prompt = analysisPrompt({ description, pkg, repo, hints, deviceInfo });
  const system = provider.id === 'claude-cli' ? ANALYZE_SYSTEM : `${ANALYZE_SYSTEM}\n\n# Project guide\n${projectGuide(repo)}`;
  let text;
  try {
    text = await provider.complete({ system, prompt, cwd: repo, settings, onProgress, register });
  } catch (error) {
    return { ...ruleBasedAnalysis(description, hints), aiError: error.message };
  }
  const json = extractJson(text);
  if (!json || !json.scenario) {
    return { ...ruleBasedAnalysis(description, hints), aiError: 'AI cavabı JSON formatında deyildi.', aiRaw: text.slice(0, 4000) };
  }
  try { json.scenario = validateScenario(json.scenario); } catch (error) {
    json.scenarioError = error.message;
  }
  json.provider = provider.id;
  return json;
}

export async function interpret({ description, analysis, summaries, repo, settings, onProgress, register }) {
  const provider = await resolve(settings);
  if (!provider) return { provider: 'rules', verdict: ruleVerdict(summaries), text: ruleInterpretation(summaries) };
  const prompt = [
    `# Problem description\n${description}`,
    `# Earlier analysis\n${JSON.stringify({ summary: analysis.summary, hypotheses: analysis.hypotheses, watch: analysis.watch }, null, 1)}`,
    `# Measured results\n${JSON.stringify(summaries, null, 1).slice(0, 60000)}`,
  ].join('\n\n');
  try {
    const text = await provider.complete({ system: INTERPRET_SYSTEM, prompt, cwd: repo, settings, onProgress, register });
    const match = text.match(/^\s*VERDICT:\s*(reproduced|not-reproduced|inconclusive)/i);
    return { provider: provider.id, verdict: match ? match[1].toLowerCase() : 'inconclusive',
      text: text.replace(/^\s*VERDICT:.*\n?/i, '').trim() };
  } catch (error) {
    return { provider: 'rules', verdict: ruleVerdict(summaries), text: ruleInterpretation(summaries), aiError: error.message };
  }
}

function ruleVerdict(summaries) {
  const latest = summaries[summaries.length - 1];
  if (!latest) return 'inconclusive';
  return latest.verdict === 'fail' || latest.metrics.some((m) => m.regression) ? 'reproduced' : 'not-reproduced';
}

function ruleInterpretation(summaries) {
  const latest = summaries[summaries.length - 1];
  if (!latest) return 'Hələ run yoxdur.';
  const lines = latest.metrics.filter((m) => m.status === 'fail' || m.status === 'warn' || m.regression).map((m) =>
    `- **${m.label}**: ${m.unit === 'MB' ? (m.median / 1024).toFixed(1) : m.median} ${m.unit}`
    + `${m.status !== 'info' ? ` (${m.status})` : ''}${m.regression ? `, baseline-a görə +${Math.round(m.deltaPct || 0)}%` : ''}`);
  const longTasks = (latest.trace.longTasks || []).slice(0, 3).map((t) => `- main thread: \`${t.name}\` ${t.ms} ms`);
  return [
    'AI qoşulmayıb: aşağıdakılar limitləri aşan və ya pisləşən göstəricilərdir.',
    lines.length ? lines.join('\n') : '- Limitləri aşan göstərici yoxdur.',
    longTasks.length ? `\n**Uzun işlər**\n${longTasks.join('\n')}` : '',
    latest.strictMode.length ? `\n**StrictMode**\n${latest.strictMode.slice(0, 3).map((s) => `- ${s.count}× ${s.where}`).join('\n')}` : '',
  ].filter(Boolean).join('\n');
}
