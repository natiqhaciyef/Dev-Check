/* DevCheck UI: hash routes #/new, #/i/<id>, #/settings. */
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS = { analyzing: 'analiz edilir', ready: 'hazır', running: 'cihazda gedir', interpreting: 'nəticə yazılır', failed: 'xəta', done: 'bitdi' };
const VERDICT = { reproduced: 'təkrarlandı', 'not-reproduced': 'təkrarlanmadı', inconclusive: 'qeyri-müəyyən' };
const ACTION_TEXT = {
  launch: 'App-ı aç', deeplink: 'Deeplink', intent: 'Intent', wait: 'Gözlə', tap: 'Toxun', tap_text: 'Mətnə toxun',
  wait_for: 'Gözlə ki görünsün', swipe: 'Sürüşdür', scroll: 'Scroll', text: 'Yaz', key: 'Düymə', back: 'Geri',
  screenshot: 'Screenshot', pause: 'Əl ilə', shell: 'Shell',
};

let state = null;
let current = null;      // open investigation
let tab = 'analysis';
let scenarioMode = 'view';
let liveLog = [];

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', 'x-devcheck': '1', ...(options.headers || {}) },
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body,
  });
  const type = response.headers.get('content-type') || '';
  const data = type.includes('json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(data.error || data || response.statusText);
  return data;
}

function toast(text, ms = 3500) {
  const t = $('#toast');
  t.textContent = text;
  t.style.display = 'block';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.style.display = 'none'; }, ms);
}

// ───────────────────────── sidebar ─────────────────────────

async function loadState() {
  state = await api('/api/state');
  renderSidebar();
}

function renderSidebar() {
  const q = ($('#search').value || '').toLowerCase();
  const id = current && current.id;
  $('#list').innerHTML = state.investigations.filter((i) => !q || i.title.toLowerCase().includes(q)).map((i) => `
    <a href="#/i/${i.id}" class="${i.id === id ? 'active' : ''}">
      <div class="t">${esc(i.title)}</div>
      <div class="m"><span class="dot ${['analyzing', 'running', 'interpreting'].includes(i.status) ? 'busy' : i.status === 'failed' ? 'bad' : 'ok'}"></span>
        ${esc(i.category || STATUS[i.status] || i.status)}${i.verdict ? ` · <span class="pill ${i.verdict}">${VERDICT[i.verdict]}</span>` : ''}
        <span class="spacer"></span>${new Date(i.createdAt).toLocaleDateString()}</div>
    </a>`).join('') || '<div class="muted small">Hələ yoxlama yoxdur.</div>';
  const devices = state.devices;
  $('#device-status').innerHTML = state.adbError
    ? `<span class="dot bad"></span> ${esc(state.adbError)}`
    : devices.length
      ? devices.map((d) => `<div><span class="dot ${state.activeRun ? 'busy' : 'ok'}"></span> ${esc(d.model)} <span class="small">${esc(d.serial)}</span></div>`).join('')
      : '<span class="dot bad"></span> Cihaz qoşulmayıb';
}

// ───────────────────────── router ─────────────────────────

async function route() {
  const hash = location.hash || '#/new';
  const m = hash.match(/^#\/i\/([\w-]+)/);
  if (m) {
    if (!current || current.id !== m[1]) { tab = 'analysis'; scenarioMode = 'view'; liveLog = []; }
    current = await api(`/api/investigations/${m[1]}`).catch(() => null);
    if (!current) { $('#main').innerHTML = '<div class="empty">Tapılmadı.</div>'; return; }
    renderInvestigation();
  } else if (hash.startsWith('#/settings')) {
    current = null; renderSettings();
  } else {
    current = null; renderNew();
  }
  renderSidebar();
}

// ───────────────────────── new ─────────────────────────

const EXAMPLES = [
  'Story-də HTML nəticəni paylaşanda qlobus şəkildə görünmür, yalnız mətn qalır.',
  'Ana ekranda hyper-personalization kartlarını sürətlə scroll edəndə siyahı ilişir.',
  'Release build-də app açılanda bəzən ANR olur, trace-də OctopusInitProvider görünür.',
  'Kart detallarına 10 dəfə girib çıxanda yaddaş artır.',
];

function renderNew() {
  const devices = state.devices;
  $('#main').innerHTML = `<div class="wrap">
    <div class="hero"><img src="icon.svg" alt=""><div>
      <h1>Problemi təsvir edin</h1>
      <div class="muted">DevCheck kodu oxuyub səbəbini təxmin edir, cihazda test ssenarisi qurur, işlədir və hesabat çıxarır.
      İstənilən proqramda mətni seçib <span class="kbd">⌃⌘D</span> basmaqla da başlaya bilərsiniz.</div>
    </div></div>
    <div class="card">
      <textarea id="desc" class="big" placeholder="Nə baş verir, hansı ekranda, necə təkrarlanır? Jira mətni, stack trace və ya log da yapışdıra bilərsiniz."></textarea>
      <div class="examples muted small">Nümunələr: ${EXAMPLES.map((e, i) => `<button class="btn small" data-ex="${i}">${esc(e.slice(0, 48))}…</button>`).join('')}</div>
      <div class="fields" style="margin-top:14px">
        <label>Cihaz<select id="serial">${devices.map((d) => `<option value="${esc(d.serial)}">${esc(d.model)} · ${esc(d.serial)}</option>`).join('') || '<option value="">cihaz yoxdur</option>'}</select></label>
        <label>App<select id="pkg"><option>${esc(state.settings.package)}</option></select></label>
        <label>Kod analizi<input disabled value="${esc(state.ai.active ? state.ai.providers.find((p) => p.id === state.ai.active).name : 'AI yoxdur: qaydalarla')}"></label>
      </div>
      <div class="row" style="margin-top:14px"><span class="spacer"></span><button id="go" class="btn primary">Analiz et →</button></div>
      ${state.ai.active ? '' : `<div class="banner info small">AI qoşulmayıb: analiz qaydalara əsaslanacaq və ssenari şablondan götürüləcək. <a href="#/settings">Ayarlarda</a> Claude-u qoşun.</div>`}
    </div></div>`;
  document.querySelectorAll('[data-ex]').forEach((b) => b.onclick = () => { $('#desc').value = EXAMPLES[b.dataset.ex]; $('#desc').focus(); });
  loadPackages($('#serial').value, $('#pkg'), state.settings.package);
  $('#serial').onchange = () => loadPackages($('#serial').value, $('#pkg'), state.settings.package);
  $('#go').onclick = async () => {
    const description = $('#desc').value.trim();
    if (!description) return toast('Problemin təsvirini yazın.');
    $('#go').disabled = true;
    try {
      const item = await api('/api/investigations', { method: 'POST', body: { description, package: $('#pkg').value, serial: $('#serial').value || null } });
      location.hash = `#/i/${item.id}`;
    } catch (e) { toast(e.message); $('#go').disabled = false; }
  };
  $('#desc').focus();
}

async function loadPackages(serial, select, preferred) {
  if (!serial) return;
  const list = await api(`/api/packages?serial=${encodeURIComponent(serial)}`).catch(() => []);
  if (!list.length) return;
  select.innerHTML = list.map((p) => `<option ${p === preferred ? 'selected' : ''}>${esc(p)}</option>`).join('');
}

// ───────────────────────── investigation ─────────────────────────

function renderInvestigation() {
  const it = current;
  const a = it.analysis;
  const busy = ['analyzing', 'running', 'interpreting'].includes(it.status);
  const tabs = [['analysis', 'Analiz'], ['scenario', 'Test ssenarisi'], ['run', 'Cihazda yoxla'], ['results', `Nəticələr${it.runs.length ? ` (${it.runs.length})` : ''}`], ['manual', 'Manual testlər']];
  $('#main').innerHTML = `<div class="wrap">
    <div class="row">
      <h1 id="title" contenteditable="true" spellcheck="false">${esc(it.title)}</h1>
      <span class="pill ${it.status}">${STATUS[it.status] || it.status}</span>
      ${it.interpretation ? `<span class="pill ${it.interpretation.verdict}">${VERDICT[it.interpretation.verdict]}</span>` : ''}
      <span class="spacer"></span>
      <a class="btn small" href="/api/investigations/${it.id}/export" download>Export .md</a>
      <button class="btn small" id="reanalyze" ${busy ? 'disabled' : ''}>Yenidən analiz</button>
      <button class="btn small danger" id="delete">Sil</button>
    </div>
    <div class="muted small">${new Date(it.createdAt).toLocaleString()} · ${esc(it.package)}${it.source && it.source !== 'app' ? ` · ${esc(it.source)}` : ''}</div>
    <details class="card" ${a ? '' : 'open'}><summary><b>Problem</b></summary><div class="prose" style="white-space:pre-wrap;margin-top:8px">${esc(it.description)}</div></details>
    ${it.status === 'analyzing' ? `<div class="card"><h2><span class="dot busy"></span> Analiz gedir…</h2><div class="log" style="height:120px">${esc((it.progress || []).join('\n'))}</div></div>` : ''}
    ${it.error ? `<div class="banner fail">${esc(it.error)}</div>` : ''}
    ${a ? `<div class="card"><div class="tabs">${tabs.map(([k, t]) => `<button data-tab="${k}" class="${tab === k ? 'on' : ''}">${t}</button>`).join('')}</div><div id="tab"></div></div>` : ''}
  </div>`;
  $('#title').onblur = () => { const t = $('#title').textContent.trim(); if (t && t !== it.title) api(`/api/investigations/${it.id}`, { method: 'PUT', body: { title: t } }); };
  $('#reanalyze').onclick = async () => { await api(`/api/investigations/${it.id}/analyze`, { method: 'POST' }); };
  $('#delete').onclick = async () => {
    if (!confirm('Bu yoxlama silinsin? (~/.devcheck/trash qovluğuna köçürülür)')) return;
    await api(`/api/investigations/${it.id}`, { method: 'DELETE' });
    location.hash = '#/new';
    loadState();
  };
  document.querySelectorAll('[data-tab]').forEach((b) => b.onclick = () => { tab = b.dataset.tab; renderInvestigation(); });
  if (a) ({ analysis: renderAnalysis, scenario: renderScenario, run: renderRun, results: renderResults, manual: renderManual })[tab]();
}

function aiBanner(a) {
  if (a.aiError) return `<div class="banner warn small"><b>AI işləmədi:</b> ${esc(a.aiError)} — qaydalara əsaslanan analiz göstərilir. <a href="#/settings">Ayarlar</a></div>`;
  if (a.provider === 'rules') return `<div class="banner info small">AI qoşulmayıb: qaydalara əsaslanan analiz. Kodu oxuyan dərin analiz üçün <a href="#/settings">Claude-u qoşun</a>.</div>`;
  return '';
}

function renderAnalysis() {
  const a = current.analysis;
  $('#tab').innerHTML = `${aiBanner(a)}
    <div class="row" style="margin-top:6px"><span class="pill">${esc(a.category || 'other')}</span><span class="muted small">${esc(a.provider || '')} · ${a.at ? new Date(a.at).toLocaleString() : ''}</span></div>
    <div class="prose">${md(a.summary || '')}</div>
    ${a.suspects?.length ? `<h3>Şübhəli kod</h3>${a.suspects.map((s) => `<div class="suspect"><code>${esc(s.file)}${s.lines ? `:${esc(s.lines)}` : ''}</code><div class="muted">${esc(s.why)}</div></div>`).join('')}` : ''}
    ${a.hypotheses?.length ? `<h3>Fərziyyələr</h3>${a.hypotheses.map((h) => `<div class="hyp"><b>${esc(h.title)}</b><div>${esc(h.detail)}</div><div class="muted small">Necə yoxlanır: ${esc(h.howToConfirm)}</div></div>`).join('')}` : ''}
    ${a.watch?.length ? `<h3>Baxılacaq göstəricilər</h3><div class="chips">${a.watch.map((w) => `<span class="pill">${esc(w)}</span>`).join('')}</div>` : ''}
    ${a.risks?.length ? `<h3>Risklər</h3><ul>${a.risks.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    <div class="row" style="margin-top:16px"><span class="spacer"></span><button class="btn primary" id="to-scenario">Test ssenarisinə bax →</button></div>`;
  $('#to-scenario').onclick = () => { tab = 'scenario'; renderInvestigation(); };
}

function stepText(s) {
  const extra = { deeplink: s.uri, tap: s.at && `(${s.at.join(', ')})`, tap_text: s.text || s.desc || s.id, wait_for: s.text || s.desc || s.id || s.activity,
    wait: `${s.ms || 1000} ms`, scroll: `${s.direction || 'down'} ×${s.repeat || 1}`, swipe: `${JSON.stringify(s.from)} → ${JSON.stringify(s.to)} ×${s.repeat || 1}`,
    text: s.value, key: s.code, screenshot: s.name, pause: s.message, shell: s.cmd, intent: s.args, launch: s.label }[s.action];
  return `<span class="act">${esc(ACTION_TEXT[s.action] || s.action)}</span> ${extra ? `<span class="muted">${esc(extra)}</span>` : ''}`;
}

function renderScenario() {
  const it = current, sc = it.scenario || {};
  const a = it.analysis;
  const body = scenarioMode === 'json'
    ? `<textarea id="json" class="code">${esc(JSON.stringify(sc, null, 2))}</textarea>
       <div class="row" style="margin-top:8px"><span class="muted small">Format: README → "Ssenari yazmaq"</span><span class="spacer"></span><button class="btn primary" id="save">Yadda saxla</button></div>`
    : `<div class="fields"><div><div class="muted small">Ad</div><b>${esc(sc.name)}</b></div><div><div class="muted small">Rejim</div>${sc.mode === 'warm' ? 'warm (app açıq qalır)' : 'cold (hər dəfə proses öldürülür)'}</div>
       <div><div class="muted small">Ölçmə</div>${sc.iterations} run + ${sc.warmup ?? 1} isinmə${sc.trace !== false ? ' + Perfetto trace' : ''}</div></div>
       ${sc.description ? `<p class="muted">${esc(sc.description)}</p>` : ''}
       ${sc.setup?.length ? `<h3>Hazırlıq (bir dəfə)</h3><ol class="steps-view">${sc.setup.map((s) => `<li>${stepText(s)}</li>`).join('')}</ol>` : ''}
       <h3>Hər run-da</h3><ol class="steps-view">${(sc.steps || []).map((s) => `<li>${stepText(s)}</li>`).join('')}</ol>
       ${Object.keys(sc.budgets || {}).length ? `<h3>Limitlər</h3><div class="chips">${Object.entries(sc.budgets).map(([k, v]) => `<span class="pill">${esc(k)}: ${v.warn}/${v.fail}</span>`).join('')}</div>` : ''}`;
  $('#tab').innerHTML = `
    ${a.scenarioNotes ? `<div class="banner info small"><b>Run-dan əvvəl:</b> ${esc(a.scenarioNotes)}</div>` : ''}
    ${a.scenarioError ? `<div class="banner warn small">AI-nin ssenarisində xəta: ${esc(a.scenarioError)}</div>` : ''}
    <div class="row" style="margin:12px 0">
      <div class="seg"><button data-mode="view" class="${scenarioMode === 'view' ? 'on pass' : ''}">Addımlar</button><button data-mode="json" class="${scenarioMode === 'json' ? 'on pass' : ''}">JSON redaktə</button></div>
      <span class="spacer"></span>
      <select id="template"><option value="">Şablondan götür…</option>${state.templates.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}</select>
    </div>
    ${body}
    <div class="row" style="margin-top:16px"><span class="spacer"></span><button class="btn primary" id="to-run">Cihazda yoxla →</button></div>`;
  document.querySelectorAll('[data-mode]').forEach((b) => b.onclick = () => { scenarioMode = b.dataset.mode; renderScenario(); });
  $('#to-run').onclick = () => { tab = 'run'; renderInvestigation(); };
  if ($('#save')) $('#save').onclick = async () => {
    try {
      const scenario = JSON.parse($('#json').value);
      current = await api(`/api/investigations/${it.id}`, { method: 'PUT', body: { scenario } });
      toast('Ssenari saxlanıldı.');
      scenarioMode = 'view'; renderScenario();
    } catch (e) { toast(`Saxlanılmadı: ${e.message}`, 6000); }
  };
  $('#template').onchange = async () => {
    const id = $('#template').value;
    if (!id || !confirm('Cari ssenari şablonla əvəz olunsun?')) return;
    const full = await api(`/api/templates/${id}`).catch(() => null);
    if (!full) return toast('Şablon tapılmadı');
    current = await api(`/api/investigations/${it.id}`, { method: 'PUT', body: { scenario: full } });
    renderScenario();
  };
}

async function renderRun() {
  const it = current;
  const active = state.activeRun;
  const running = it.runs.find((r) => r.status === 'running');
  const allRuns = await api('/api/runs').catch(() => []);
  const devices = state.devices;
  const last = it.runs[it.runs.length - 1];
  $('#tab').innerHTML = `
    ${!devices.length ? '<div class="banner fail">Cihaz qoşulmayıb. USB debugging ilə telefon qoşun və ya emulator açın.</div>' : ''}
    <div class="fields" style="margin-top:8px">
      <label>Cihaz<select id="r-serial">${devices.map((d) => `<option value="${esc(d.serial)}" ${d.serial === it.serial ? 'selected' : ''}>${esc(d.model)} · ${esc(d.serial)}</option>`).join('')}</select></label>
      <label>App<select id="r-pkg"><option>${esc(it.package)}</option></select></label>
      <label>Bu build-in adı<input id="r-label" value="${esc(last ? `run-${it.runs.length + 1}` : 'develop')}" placeholder="develop, ST-1234…"></label>
      <label>Müqayisə (baseline)<select id="r-base"><option value="">— yoxdur —</option>${allRuns.map((r) => `<option value="${esc(r.dir)}">${esc(r.label)} · ${esc(r.investigation.slice(0, 30))} · ${r.at ? new Date(r.at).toLocaleString() : ''}</option>`).join('')}</select></label>
      <label>Ölçmə sayı<input id="r-iter" type="number" min="1" max="30" value="${it.scenario?.iterations || 5}"></label>
      <label>Kod vəziyyəti<select id="r-compile"><option value="">olduğu kimi</option><option value="verify">yeni quraşdırma (verify)</option><option value="speed-profile">Play-dən sonra (speed-profile)</option><option value="speed">tam kompilyasiya (speed)</option></select></label>
    </div>
    <label class="row" style="flex-direction:row;margin-top:10px;font-weight:500"><input type="checkbox" id="r-trace" ${it.scenario?.trace !== false ? 'checked' : ''}> Perfetto trace ilə main thread analizi (+1 run)</label>
    <div class="row" style="margin-top:12px">
      <span class="muted small">Tövsiyə: əvvəlcə dəyişiklikdən əvvəlki build-i "develop" adı ilə işlədin, sonra feature build-ini onu baseline seçərək.</span>
      <span class="spacer"></span>
      ${running ? `<button class="btn danger" id="r-stop">Dayandır</button>` : `<button class="btn primary" id="r-start" ${!devices.length || active ? 'disabled' : ''}>▶ Cihazda işlət</button>`}
    </div>
    ${active && !running ? '<div class="banner warn small">Başqa yoxlamada run gedir — cihaz məşğuldur.</div>' : ''}
    ${running && running.pause ? `<div class="banner pause"><b>Əl ilə addım:</b> ${esc(running.pause)}<span class="spacer"></span><button class="btn primary" id="r-continue">Hazırdır, davam et</button></div>` : ''}
    ${running || liveLog.length || last ? `<h3>Gediş</h3><div class="log" id="log">${esc((running ? running.log : (last ? last.log : [])).join('\n'))}</div>` : ''}`;
  loadPackages($('#r-serial')?.value, $('#r-pkg'), it.package);
  const logEl = $('#log'); if (logEl) logEl.scrollTop = logEl.scrollHeight;
  if ($('#r-start')) $('#r-start').onclick = async () => {
    try {
      await api(`/api/investigations/${it.id}/runs`, { method: 'POST', body: {
        serial: $('#r-serial').value, package: $('#r-pkg').value, label: $('#r-label').value || 'run',
        baselineDir: $('#r-base').value || null, iterations: parseInt($('#r-iter').value, 10) || null,
        compile: $('#r-compile').value || null, trace: $('#r-trace').checked } });
      await refresh();
    } catch (e) { toast(e.message, 6000); }
  };
  if ($('#r-stop')) $('#r-stop').onclick = () => api(`/api/investigations/${it.id}/runs/${running.id}/stop`, { method: 'POST' }).catch((e) => toast(e.message));
  if ($('#r-continue')) $('#r-continue').onclick = () => api(`/api/investigations/${it.id}/runs/${running.id}/continue`, { method: 'POST' }).catch((e) => toast(e.message));
}

function fmt(v, unit) {
  if (v === null || v === undefined) return '–';
  if (unit === 'MB') return (v / 1024).toFixed(1);
  if (unit === '%') return Number(v).toFixed(1);
  return Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
}

let selectedRun = null;
function renderResults() {
  const it = current;
  const done = it.runs.filter((r) => r.status !== 'running');
  if (!done.length) { $('#tab').innerHTML = '<div class="empty">Hələ run yoxdur. "Cihazda yoxla" bölməsindən başladın.</div>'; return; }
  const run = done.find((r) => r.id === selectedRun) || done[done.length - 1];
  const watch = new Set(it.analysis?.watch || []);
  const s = run.summary;
  const interp = it.interpretation;
  const folder = run.dir ? run.dir.split('/').pop() : null;
  $('#tab').innerHTML = `
    ${it.status === 'interpreting' ? '<div class="banner info"><span class="dot busy"></span> Nəticələr şərh olunur…</div>' : ''}
    ${interp ? `<div class="card" style="margin-top:6px"><h2>Nəticə <span class="pill ${interp.verdict}">${VERDICT[interp.verdict]}</span><span class="spacer"></span><button class="btn small" id="reinterp">Yenidən şərh et</button></h2>
      ${interp.aiError ? `<div class="banner warn small">AI işləmədi: ${esc(interp.aiError)}</div>` : ''}<div class="prose">${md(interp.text)}</div></div>` : ''}
    <div class="row" style="margin-top:14px">
      <select id="run-pick">${done.map((r) => `<option value="${r.id}" ${r.id === run.id ? 'selected' : ''}>${esc(r.label)} · ${r.status}${r.verdict ? ` · ${r.verdict}` : ''} · ${new Date(r.startedAt).toLocaleString()}</option>`).join('')}</select>
      ${s ? `<span class="pill ${s.verdict}">${esc(s.verdict)}</span>${s.baselineLabel ? `<span class="muted small">baseline: ${esc(s.baselineLabel)}</span>` : ''}` : ''}
      <span class="spacer"></span>
      ${folder ? `<a class="btn small" target="_blank" href="/files/${it.id}/${encodeURIComponent(folder)}/report.html">Hesabatı yeni pəncərədə aç</a>` : ''}
    </div>
    ${run.status === 'failed' ? `<div class="banner fail">Run alınmadı: ${esc(run.error || '')}</div><div class="log">${esc((run.log || []).join('\n'))}</div>` : ''}
    ${s && s.metrics ? `<table class="t" style="margin-top:10px"><tr><th>Göstərici</th><th class="r">Median</th><th class="r">Aralıq</th><th>Status</th><th class="r">Baseline-a görə</th></tr>
      ${s.metrics.map((m) => `<tr class="${watch.has(m.key) ? 'watch' : ''}"><td>${esc(m.label)}${watch.has(m.key) ? ' <span class="small muted">★</span>' : ''}</td><td class="r"><b>${fmt(m.median, m.unit)}</b> ${esc(m.unit)}</td>
      <td class="r muted">${fmt(m.min, m.unit)}–${fmt(m.max, m.unit)}</td><td><span class="pill ${m.status}">${m.status}</span></td>
      <td class="r">${m.delta === null || m.delta === undefined ? '' : `<span style="color:var(--${m.regression ? 'fail' : m.improvement ? 'pass' : 'muted'})">${m.delta > 0 ? '+' : ''}${fmt(m.delta, m.unit)}${m.deltaPct !== null && m.deltaPct !== undefined ? ` (${m.deltaPct > 0 ? '+' : ''}${Math.round(m.deltaPct)}%)` : ''}</span>`}</td></tr>`).join('')}
      </table><div class="muted small">★ analizdə bu problem üçün vacib sayılan göstəricilər</div>` : ''}
    ${s && s.stepErrors?.length ? `<div class="banner warn small"><b>Uğursuz addımlar:</b><br>${s.stepErrors.map(esc).join('<br>')}</div>` : ''}
    ${folder ? `<iframe class="report-frame" src="/files/${it.id}/${encodeURIComponent(folder)}/report.html"></iframe>` : ''}`;
  $('#run-pick').onchange = () => { selectedRun = $('#run-pick').value; renderResults(); };
  if ($('#reinterp')) $('#reinterp').onclick = () => api(`/api/investigations/${it.id}/interpret`, { method: 'POST' });
}

function renderManual() {
  const it = current;
  const tests = it.analysis?.manualTests || [];
  $('#tab').innerHTML = `
    ${tests.length ? tests.map((t, i) => `<div class="check"><div><b>${esc(t.title)}</b><ol>${(t.steps || []).map((s) => `<li>${esc(s)}</li>`).join('')}</ol><div class="small">Gözlənilən: ${esc(t.expected)}</div></div>
      <div class="seg" data-i="${i}"><button data-v="pass" class="${it.checklist?.[i] === 'pass' ? 'on pass' : ''}">✓ Keçdi</button><button data-v="fail" class="${it.checklist?.[i] === 'fail' ? 'on fail' : ''}">✗ Keçmədi</button></div></div>`).join('')
      : '<div class="empty">Manual test yoxdur.</div>'}
    <h3>Qeydlər</h3><textarea id="notes" rows="5" placeholder="Nə gördünüz, hansı cihazda…">${esc(it.notes || '')}</textarea>
    <div class="row" style="margin-top:8px"><span class="spacer"></span><button class="btn" id="save-notes">Yadda saxla</button></div>`;
  document.querySelectorAll('.seg[data-i] button').forEach((b) => b.onclick = async () => {
    const i = b.parentElement.dataset.i;
    const checklist = { ...(it.checklist || {}) };
    checklist[i] = checklist[i] === b.dataset.v ? null : b.dataset.v;
    current = await api(`/api/investigations/${it.id}`, { method: 'PUT', body: { checklist } });
    renderManual();
  });
  $('#save-notes').onclick = async () => { current = await api(`/api/investigations/${it.id}`, { method: 'PUT', body: { notes: $('#notes').value } }); toast('Saxlanıldı.'); };
}

// ───────────────────────── settings ─────────────────────────

function renderSettings() {
  const s = state.settings, ai = state.ai;
  $('#main').innerHTML = `<div class="wrap"><h1>Ayarlar</h1>
    <div class="card"><h2>Layihə</h2><div class="fields">
      <label>Repo (kod analizi üçün)<input id="s-repo" value="${esc(s.repo)}"></label>
      <label>Default app<input id="s-pkg" value="${esc(s.package)}"></label>
      <label>Göstərilən app-lar (prefiks, vergüllə)<input id="s-filter" value="${esc((s.packageFilter || []).join(', '))}"></label>
    </div></div>
    <div class="card"><h2>AI</h2>
      <table class="t">${ai.providers.map((p) => `<tr><td>${esc(p.name)}</td><td><span class="pill ${p.available ? 'pass' : 'fail'}">${p.available ? 'tapıldı' : 'yoxdur'}</span>${ai.active === p.id ? ' <span class="pill">aktiv</span>' : ''}</td></tr>`).join('')}</table>
      ${ai.claude && ai.claude.reason === 'not-logged-in' ? `<div class="banner warn small"><b>Claude Code tapıldı, amma daxil olunmayıb.</b> Bu əmri Terminal-da işlədin, brauzerdə daxil olun, sonra bu səhifəni yeniləyin:
        <pre style="margin:6px 0 4px;white-space:pre-wrap">${esc(ai.claude.loginCommand)}</pre><button class="btn small" id="copy-login">Kopyala</button></div>` : ''}
      ${ai.claude && ai.claude.reason === 'not-found' ? '<div class="banner info small">Claude Code CLI tapılmadı. Quraşdırın və ya yolunu aşağıda yazın.</div>' : ''}
      <div class="fields" style="margin-top:10px">
        <label>Provider<select id="s-provider">${['auto', 'claude-cli', 'anthropic-api', 'none'].map((p) => `<option ${s.provider === p ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
        <label>Claude CLI yolu<input id="s-claude" value="${esc(s.claudePath || '')}" placeholder="avtomatik"></label>
        <label>Model (CLI, boş = default)<input id="s-model" value="${esc(s.model || '')}"></label>
        <label>Model (API)<input id="s-apimodel" value="${esc(s.apiModel || '')}"></label>
      </div>
      <div class="prose small muted" style="margin-top:10px">${md(`**Claude Code CLI** (tövsiyə olunur: kodu özü oxuyur): terminalda \`claude\` qurulu və daxil olunmuş olmalıdır (\`claude\` → \`/login\`). Claude desktop app-ın içindəki CLI ayrıca daxil olmadan işləmir.

**Claude API**: \`ANTHROPIC_API_KEY\` mühit dəyişəni və ya \`${state.home}/anthropic_api_key\` faylı (yalnız sizin oxuya biləcəyiniz icazə ilə).

AI olmadan da işləyir: analiz qaydalarla, ssenari şablondan.`)}</div>
    </div>
    <div class="card"><h2>Hər yerdən giriş</h2>
      <div class="prose">${md(`- **Desktop:** Dock və menyu sətrində DevCheck ikonu.
- **Qlobal qısayol** \`⌃⌘D\`: istənilən proqramda mətni (Jira, Slack, stack trace) seçin → yeni yoxlama açılır. Heç nə seçilməyibsə ekranın bir hissəsini seçib mətni oxuyur (OCR).
- **Brauzer:** \`http://localhost:4880\`
- **Terminal:** \`node ${state.engine}/app/bin/devcheck-app.js new "təsvir"\``)}</div>
      <label class="row" style="flex-direction:row;font-weight:500;margin-top:8px"><input type="checkbox" id="s-lan" ${s.lan ? 'checked' : ''}> Lokal şəbəkədən giriş (telefon, başqa kompüter) — token ilə</label>
      ${state.lan.length ? `<div class="small" style="margin-top:6px">Link(lər): ${state.lan.map((u) => `<code>${esc(u)}</code>`).join(' ')}</div>` : ''}
    </div>
    <div class="row" style="margin-top:14px"><span class="muted small">Məlumatlar: ${esc(state.home)} · Engine: ${esc(state.engine)}</span><span class="spacer"></span><button class="btn primary" id="s-save">Yadda saxla</button></div>
  </div>`;
  if ($('#copy-login')) $('#copy-login').onclick = () => navigator.clipboard.writeText(ai.claude.loginCommand).then(() => toast('Kopyalandı.'), () => toast('Kopyalanmadı — əl ilə seçin.'));
  $('#s-save').onclick = async () => {
    const body = { repo: $('#s-repo').value.trim(), package: $('#s-pkg').value.trim(),
      packageFilter: $('#s-filter').value.split(',').map((x) => x.trim()).filter(Boolean),
      provider: $('#s-provider').value, claudePath: $('#s-claude').value.trim(), model: $('#s-model').value.trim(),
      apiModel: $('#s-apimodel').value.trim(), lan: $('#s-lan').checked };
    const result = await api('/api/settings', { method: 'PUT', body });
    toast(body.lan !== state.settings.lan ? 'Saxlanıldı. LAN dəyişikliyi üçün app-ı yenidən başladın.' : 'Saxlanıldı.');
    await loadState(); renderSettings();
    return result;
  };
}

// ───────────────────────── live updates ─────────────────────────

async function refresh() {
  await loadState();
  if (current) {
    current = await api(`/api/investigations/${current.id}`).catch(() => current);
    // keep the editor intact while the user types
    if (!(tab === 'scenario' && scenarioMode === 'json') && !(tab === 'manual' && document.activeElement?.id === 'notes')) renderInvestigation();
  }
}

let refreshTimer = null;
function scheduleRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 250); }

function connect() {
  const source = new EventSource('/api/events');
  source.onmessage = (e) => {
    const event = JSON.parse(e.data);
    if (event.type === 'run' && current && event.id === current.id && tab === 'run') {
      const log = $('#log');
      if (log) { log.textContent += `\n${event.line}`; log.scrollTop = log.scrollHeight; }
      if (/PAUSE:|RESUMED|results:|report:/.test(event.line)) scheduleRefresh();
      return;
    }
    if (event.type === 'investigation' || event.type === 'list') scheduleRefresh();
  };
  source.onerror = () => { source.close(); setTimeout(connect, 2000); };
}

window.DevCheck = { open: (id) => { location.hash = `#/i/${id}`; } };
$('#search').oninput = renderSidebar;
window.addEventListener('hashchange', route);
loadState().then(route).then(connect);
