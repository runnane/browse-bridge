/* global bridge */
const $ = (id) => document.getElementById(id);

// Each state has a glyph and a word, so meaning never rides on colour alone.
const GLYPH = {
  ready: '●', warning: '◉', needsPairing: '◎', relayIdle: '◎', error: '✕',
  connecting: '○', unknown: '?', stopped: '■', unconfigured: '■',
};
const TABS = ['status', 'traffic', 'log', 'settings'];

let snap = null;
let settingsDirty = false;
let dismissedPair = null;
let logView = 'app';
const appLog = [];
const samples = []; // { at, up, down } once a second, for the rate chart
const flash = []; // transient message bars: { kind, text, at }

// ---------- formatting ----------

function fmtBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}
const fmtRate = (n) => `${fmtBytes(Math.round(n))}/s`;
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
const yesNo = (v, yes, no) => (v === true ? yes : v === false ? no : 'unknown');

// ---------- tabs ----------

function showTab(name) {
  for (const t of document.querySelectorAll('.tab')) t.setAttribute('aria-selected', String(t.dataset.tab === name));
  for (const n of TABS) $(`${n}Page`).hidden = n !== name;
  if (name === 'traffic') drawChart();
}
for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => showTab(t.dataset.tab));
document.addEventListener('keydown', (ev) => {
  if (ev.ctrlKey && /^[1-4]$/.test(ev.key)) {
    ev.preventDefault();
    showTab(TABS[Number(ev.key) - 1]);
  }
});

// ---------- message bars ----------

function message(kind, text, { dismissable = true } = {}) {
  const el = document.createElement('div');
  el.className = `msg ${kind}`;
  const p = document.createElement('p');
  p.textContent = text;
  el.append(p);
  if (dismissable) {
    const x = Object.assign(document.createElement('button'), { className: 'x', textContent: '×', title: 'Dismiss' });
    x.onclick = () => { const i = flash.findIndex((f) => f.el === el); if (i >= 0) flash.splice(i, 1); el.remove(); };
    el.append(x);
  }
  return el;
}

function addFlash(kind, text) {
  flash.splice(0, flash.length); // one action result at a time
  const el = message(kind, text);
  flash.push({ el, kind, text });
  renderMessages();
}

function renderMessages() {
  const box = $('messages');
  const bars = [...flash.map((f) => f.el)];
  if (snap) {
    if (snap.overall === 'unconfigured') bars.push(message('info', 'Set the SSH host in Settings to get started.', { dismissable: false }));
    for (const w of snap.warnings) bars.push(message('warn', w, { dismissable: false }));
  }
  box.replaceChildren(...bars);
}

// ---------- render ----------

function render(s) {
  snap = s;
  const g = GLYPH[s.overall] ?? '?';
  for (const [glyphId, labelId] of [['pillGlyph', 'pillLabel'], ['glyph', 'label'], ['sbGlyph', 'sbLabel']]) {
    $(glyphId).textContent = g;
    $(glyphId).className = `glyph s-${s.overall}`;
    $(labelId).textContent = s.label;
  }
  $('pill').className = `pill s-${s.overall}`;
  $('label').className = `s-${s.overall}`;
  document.title = `browse-bridge — ${s.label}`;

  const configured = s.overall !== 'unconfigured';
  $('btnConnect').querySelector('span').textContent = s.connected ? 'Disconnect' : 'Connect';
  $('btnConnect').disabled = !configured;
  for (const id of ['btnPair', 'btnSetup', 'btnRelay']) $(id).disabled = !configured || Boolean(s.busy);
  if (s.busy) $('sbLabel').textContent = `${s.busy}…`;

  // Status
  $('host').textContent = s.host || 'not set';
  $('tunnel').textContent = `${s.tunnel.state}${s.tunnel.detail ? ` — ${s.tunnel.detail}` : ''}`;
  const st = s.status;
  $('relay').textContent = st
    ? `${yesNo(st.relayRunning, 'running', 'not running')}${st.relayPort ? ` on remote port ${st.relayPort}` : ''}${st.relayVersion ? ` · browse ${st.relayVersion}` : ''}`
    : (s.statusError ? `unknown — ${s.statusError}` : 'unknown');
  $('browser').textContent = st
    ? `${yesNo(st.extensionConnected, 'connected', 'not connected')}${st.browsers != null ? ` · ${st.browsers} paired` : ''}`
    : 'unknown';
  $('tabs').textContent = st ? `${st.tabs ?? 'unknown'} open · ${st.activeTargets ?? 'unknown'} attached` : 'unknown';
  $('autoupdate').textContent = st?.autoUpdate ?? 'unknown';
  const next = st?.nextStep && st.extensionConnected !== true && s.connected ? st.nextStep : '';
  $('nextStep').hidden = !next;
  $('nextStepText').textContent = next;
  $('sbChecked').textContent = s.statusAt ? `Checked ${fmtTime(s.statusAt)}` : 'Not checked yet';

  renderTraffic(s);
  renderPairing(s);
  renderMessages();
}

function renderTraffic(s) {
  const t = s.traffic;
  $('up').textContent = t ? fmtBytes(t.bytesUp) : '—';
  $('down').textContent = t ? fmtBytes(t.bytesDown) : '—';
  $('conns').textContent = t ? `${t.connectionsActive} open · ${t.connectionsTotal} total · ${t.connectionsFailed} failed` : '—';
  $('sbTraffic').textContent = t ? `↑ ${fmtBytes(t.bytesUp)}   ↓ ${fmtBytes(t.bytesDown)}   ${t.connectionsActive} open` : '';
  const last = samples.at(-1);
  const prev = samples.at(-2);
  if (t && last && prev && last.at > prev.at) {
    const secs = (last.at - prev.at) / 1000;
    $('rate').textContent = `↑ ${fmtRate((last.up - prev.up) / secs)}   ↓ ${fmtRate((last.down - prev.down) / secs)}`;
  } else {
    $('rate').textContent = '—';
  }
  const rows = [...s.connections].reverse().map((c) => {
    const tr = document.createElement('tr');
    const end = c.closedAt ? new Date(c.closedAt) : new Date();
    const cells = [
      [String(c.id)], [fmtTime(c.openedAt)], [fmtDuration(end - new Date(c.openedAt)), 'num'],
      [c.state === 'open' ? '…' : fmtBytes(c.up), 'num'], [c.state === 'open' ? '…' : fmtBytes(c.down), 'num'],
      [c.state === 'failed' ? `failed${c.error ? ` (${c.error})` : ''}` : c.state],
    ];
    for (const [text, cls] of cells) tr.append(Object.assign(document.createElement('td'), { textContent: text, className: cls ?? '' }));
    return tr;
  });
  if (!rows.length) {
    const tr = document.createElement('tr');
    tr.append(Object.assign(document.createElement('td'), { colSpan: 6, textContent: 'No browser connections yet.', className: 'muted' }));
    rows.push(tr);
  }
  $('connRows').replaceChildren(...rows);
}

function renderPairing(s) {
  const d = $('pairDialog');
  const p = s.pairing;
  const live = p && new Date(p.expiresAt) > new Date() && s.status?.extensionConnected !== true && dismissedPair !== p.code;
  if (live) {
    $('pairCode').textContent = p.code;
    $('pairAddr').textContent = p.address;
    $('pairExpiry').textContent = fmtTime(p.expiresAt);
    if (!d.open) d.showModal();
  } else if (d.open) {
    d.close();
  }
}

// ---------- rate chart ----------

function sample() {
  const t = snap?.traffic;
  if (!t) return;
  samples.push({ at: Date.now(), up: t.bytesUp, down: t.bytesDown });
  while (samples.length > 121) samples.shift();
}

function drawChart() {
  const c = $('chart');
  if (c.offsetParent === null) return; // tab hidden
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth;
  const h = c.clientHeight;
  c.width = w * dpr;
  c.height = h * dpr;
  const ctx = c.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const rates = [];
  for (let i = 1; i < samples.length; i++) {
    const secs = (samples[i].at - samples[i - 1].at) / 1000 || 1;
    rates.push({ up: (samples[i].up - samples[i - 1].up) / secs, down: (samples[i].down - samples[i - 1].down) / secs });
  }
  const max = Math.max(1024, ...rates.map((r) => Math.max(r.up, r.down)));
  $('chartMax').textContent = `scale ${fmtRate(max)}`;
  ctx.strokeStyle = css.getPropertyValue('--frame');
  ctx.lineWidth = 1;
  for (const f of [0.25, 0.5, 0.75]) {
    ctx.beginPath();
    ctx.moveTo(0, Math.round(h * f) + 0.5);
    ctx.lineTo(w, Math.round(h * f) + 0.5);
    ctx.stroke();
  }
  const step = w / 120;
  const line = (key, color, dash) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.setLineDash(dash);
    ctx.beginPath();
    rates.forEach((r, i) => {
      const x = w - (rates.length - 1 - i) * step;
      const y = h - 4 - (r[key] / max) * (h - 10);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.setLineDash([]);
  };
  line('up', css.getPropertyValue('--hl').trim(), []);
  line('down', css.getPropertyValue('--ok').trim(), [4, 3]);
}

// ---------- log ----------

function logLine(e) {
  const div = document.createElement('div');
  div.className = `lvl-${e.level}`;
  div.textContent = `${e.ts.slice(11, 19)}  ${e.level.padEnd(5)}  ${(e.host ? `${e.host}/${e.source}` : e.source).padEnd(7)}  ${e.message}`;
  return div;
}

function appendLog(e) {
  appLog.push(e);
  if (appLog.length > 500) appLog.shift();
  if (logView !== 'app') return;
  const el = $('log');
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  el.append(logLine(e));
  while (el.childElementCount > 500) el.firstChild.remove();
  if (atBottom) el.scrollTop = el.scrollHeight;
}

async function showLog(view) {
  logView = view;
  $('segApp').setAttribute('aria-pressed', String(view === 'app'));
  $('segRelay').setAttribute('aria-pressed', String(view === 'relay'));
  $('btnRefreshRelay').hidden = view !== 'relay';
  const el = $('log');
  if (view === 'app') {
    el.replaceChildren(...appLog.map(logLine));
  } else {
    el.textContent = 'Loading…';
    el.textContent = await bridge.relayLog();
  }
  el.scrollTop = el.scrollHeight;
}
$('segApp').onclick = () => showLog('app');
$('segRelay').onclick = () => showLog('relay');
$('btnRefreshRelay').onclick = () => showLog('relay');
$('btnOpenLog').onclick = () => bridge.openLogFile();

// ---------- actions ----------

async function act(fn, describe) {
  try {
    const r = await fn();
    const out = describe?.(r);
    if (out) addFlash(out[0], out[1]);
  } catch (err) {
    addFlash('bad', err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
}

$('btnConnect').onclick = () => act(() => (snap?.connected ? bridge.disconnect() : bridge.connect()));
$('btnPair').onclick = () => {
  dismissedPair = null;
  act(() => bridge.pair(), (p) => (p ? null : ['bad', 'No pairing code came back. Is the relay running? Try Restart Relay, then see the Log tab.']));
};
$('btnRelay').onclick = () => act(() => bridge.startRelay(), (ok) => (ok ? ['ok', 'Relay restarted.'] : ['bad', 'The relay did not start — see the Log tab.']));
$('btnSetup').onclick = () => act(() => bridge.setup(), (r) => (r.ok
  ? ['ok', 'Host verified: pinned browse version, auto-update off, relay listening on loopback only.']
  : ['bad', `Setup found problems: ${r.problems.join('; ')}`]));
$('btnCopyCode').onclick = () => bridge.copy($('pairCode').textContent);
$('btnCopyAddr').onclick = () => bridge.copy($('pairAddr').textContent);
$('btnPairClose').onclick = () => { dismissedPair = snap?.pairing?.code ?? null; $('pairDialog').close(); };
$('pairDialog').addEventListener('cancel', () => { dismissedPair = snap?.pairing?.code ?? null; });

// ---------- settings ----------

function fillSettings(cfg) {
  const f = $('settings');
  f.host.value = cfg.host;
  f.localPort.value = cfg.localPort;
  f.sshOptions.value = cfg.sshOptions.join(', ');
  f.autoConnect.checked = cfg.autoConnect;
  settingsDirty = false;
  $('btnApply').disabled = true;
  $('btnReset').disabled = true;
}

$('settings').addEventListener('input', (ev) => {
  if (ev.target.id === 'autostart') return;
  settingsDirty = true;
  $('btnApply').disabled = false;
  $('btnReset').disabled = false;
});
$('btnReset').onclick = () => snap && fillSettings(snap.config);
$('settings').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  try {
    const cfg = await bridge.saveConfig({
      host: f.host.value,
      localPort: Number(f.localPort.value),
      sshOptions: f.sshOptions.value.split(',').map((x) => x.trim()).filter(Boolean),
      autoConnect: f.autoConnect.checked,
    });
    fillSettings(cfg);
    addFlash('ok', 'Settings applied.');
  } catch (err) {
    addFlash('bad', err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
});
$('settings').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
    ev.preventDefault();
    if (settingsDirty) $('settings').requestSubmit();
  }
});
$('autostart').addEventListener('change', (ev) => bridge.setAutostart(ev.target.checked));

// ---------- start ----------

(async () => {
  const s = await bridge.state();
  render(s);
  fillSettings(s.config);
  if (s.overall === 'unconfigured') showTab('settings');
  $('autostart').checked = await bridge.autostart();
  for (const e of await bridge.log()) appendLog(e);
  bridge.onState((next) => {
    render(next);
    if (!settingsDirty) fillSettings(next.config);
  });
  bridge.onLog(appendLog);
  bridge.onShowTab?.(showTab);
  // Byte counters change without events; sample once a second for rates and the chart.
  setInterval(async () => {
    render(await bridge.state());
    sample();
    drawChart();
  }, 1000);
  window.addEventListener('resize', drawChart);
})();
