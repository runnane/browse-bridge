/* global bridge */
const $ = (id) => document.getElementById(id);

// Each state has a glyph and a word, so meaning never rides on colour alone.
const GLYPH = {
  ready: '●', warning: '◉', needsPairing: '◎', relayIdle: '◎', error: '✕',
  connecting: '○', unknown: '?', stopped: '■', unconfigured: '■',
};

let snap = null;
let lastTraffic = null;

function fmtBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

const yesNo = (v, yes, no) => (v === true ? yes : v === false ? no : 'unknown');

function render(s) {
  snap = s;
  $('glyph').textContent = GLYPH[s.overall] ?? '?';
  $('glyph').className = `glyph s-${s.overall}`;
  $('label').textContent = s.label;
  $('label').className = `s-${s.overall}`;
  $('host').textContent = s.host || 'not set';
  $('tunnel').textContent = `${s.tunnel.state}${s.tunnel.detail ? ` — ${s.tunnel.detail}` : ''}`;
  const st = s.status;
  $('relay').textContent = st
    ? `${yesNo(st.relayRunning, 'running', 'not running')}${st.relayPort ? ` on remote :${st.relayPort}` : ''}${st.relayVersion ? ` (browse ${st.relayVersion})` : ''}`
    : (s.statusError ? `unknown — ${s.statusError}` : 'unknown');
  $('browser').textContent = st ? `${yesNo(st.extensionConnected, 'connected', 'not connected')}${st.pairingState ? ` (${st.pairingState})` : ''}${st.browsers != null ? `, ${st.browsers} paired` : ''}` : 'unknown';
  $('tabs').textContent = st ? `${st.tabs ?? 'unknown'} tabs, ${st.activeTargets ?? 'unknown'} attached` : 'unknown';
  $('autoupdate').textContent = st?.autoUpdate ?? 'unknown';
  $('checked').textContent = s.statusAt ? new Date(s.statusAt).toLocaleTimeString() : 'never';
  $('warnings').replaceChildren(...s.warnings.map((w) => Object.assign(document.createElement('p'), { className: 'warn', textContent: `⚠ ${w}` })));
  const next = st?.nextStep && st.extensionConnected !== true ? st.nextStep : '';
  $('nextStep').hidden = !next;
  $('nextStep').textContent = next ? `browse says: ${next}` : '';

  const running = s.overall !== 'stopped' && s.overall !== 'unconfigured';
  $('btnConnect').textContent = running ? 'Disconnect' : 'Connect';
  $('btnConnect').className = running ? '' : 'primary';
  const configured = s.overall !== 'unconfigured';
  for (const id of ['btnConnect', 'btnPair', 'btnRelay', 'btnSetup', 'btnRelayLog']) $(id).disabled = !configured || Boolean(s.busy && id !== 'btnConnect');
  $('busy').textContent = s.busy ? `${s.busy}…` : '';

  const p = s.pairing;
  const showPair = p && new Date(p.expiresAt) > new Date() && st?.extensionConnected !== true;
  $('pairing').hidden = !showPair;
  if (showPair) {
    $('pairCode').textContent = p.code;
    $('pairAddr').textContent = p.address;
    $('pairExpiry').textContent = new Date(p.expiresAt).toLocaleTimeString();
  }
  renderTraffic(s.traffic);
}

function renderTraffic(t) {
  if (!t) {
    for (const id of ['up', 'down', 'rate', 'conns', 'fails']) $(id).textContent = '—';
    lastTraffic = null;
    return;
  }
  $('up').textContent = fmtBytes(t.bytesUp);
  $('down').textContent = fmtBytes(t.bytesDown);
  $('conns').textContent = `${t.connectionsActive} / ${t.connectionsTotal}`;
  $('fails').textContent = String(t.connectionsFailed);
  const now = Date.now();
  if (lastTraffic && now > lastTraffic.at) {
    const secs = (now - lastTraffic.at) / 1000;
    const up = Math.max(0, (t.bytesUp - lastTraffic.up) / secs);
    const down = Math.max(0, (t.bytesDown - lastTraffic.down) / secs);
    $('rate').textContent = `${fmtBytes(Math.round(up))}/s / ${fmtBytes(Math.round(down))}/s`;
  }
  lastTraffic = { at: now, up: t.bytesUp, down: t.bytesDown };
}

function appendLog(e) {
  const el = $('log');
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  const line = document.createElement('div');
  line.className = `lvl-${e.level}`;
  line.textContent = `${e.ts.slice(11, 19)} ${e.level.padEnd(5)} [${e.source}] ${e.message}`;
  el.append(line);
  while (el.childElementCount > 500) el.firstChild.remove();
  if (atBottom) el.scrollTop = el.scrollHeight;
}

function fillSettings(cfg) {
  const f = $('settings');
  f.host.value = cfg.host;
  f.localPort.value = cfg.localPort;
  f.sshOptions.value = cfg.sshOptions.join(', ');
  f.autoConnect.checked = cfg.autoConnect;
}

async function act(fn, describe) {
  $('actionResult').hidden = true;
  try {
    const r = await fn();
    const text = describe?.(r);
    if (text) {
      $('actionResult').hidden = false;
      $('actionResult').className = text.startsWith('✕') ? 'err' : 'muted';
      $('actionResult').textContent = text;
    }
  } catch (err) {
    $('actionResult').hidden = false;
    $('actionResult').className = 'err';
    $('actionResult').textContent = `✕ ${err.message}`;
  }
}

$('btnConnect').onclick = () => act(() => (snap && snap.overall !== 'stopped' && snap.overall !== 'unconfigured' ? bridge.disconnect() : bridge.connect()));
$('btnPair').onclick = () => act(() => bridge.pair(), (p) => (p ? '' : '✕ No pairing code came back — see the log. Is the relay running? Try "Start relay".'));
$('btnRelay').onclick = () => act(() => bridge.startRelay(), (ok) => (ok ? '✓ Relay started.' : '✕ Relay did not start — see the log.'));
$('btnSetup').onclick = () => act(() => bridge.setup(), (r) => (r.ok
  ? '✓ Remote verified: pinned browse version, auto-update off, relay listening on loopback only.'
  : `✕ Setup problems: ${r.problems.join('; ')}`));
$('btnCopyCode').onclick = () => bridge.copy($('pairCode').textContent);
$('btnCopyAddr').onclick = () => bridge.copy($('pairAddr').textContent);
$('btnOpenLog').onclick = () => bridge.openLogFile();
$('btnRelayLog').onclick = async () => {
  const pre = $('relayLog');
  pre.hidden = false;
  pre.textContent = 'loading…';
  pre.textContent = await bridge.relayLog();
  pre.scrollTop = pre.scrollHeight;
};

$('settings').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  $('settingsMsg').textContent = '';
  try {
    const cfg = await bridge.saveConfig({
      host: f.host.value,
      localPort: Number(f.localPort.value),
      sshOptions: f.sshOptions.value.split(',').map((x) => x.trim()).filter(Boolean),
      autoConnect: f.autoConnect.checked,
    });
    fillSettings(cfg);
    $('settingsMsg').className = 'muted';
    $('settingsMsg').textContent = '✓ Saved';
  } catch (err) {
    $('settingsMsg').className = 'err';
    $('settingsMsg').textContent = `✕ ${err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`;
  }
});
$('settings').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
    ev.preventDefault();
    $('settings').requestSubmit();
  }
});
$('autostart').addEventListener('change', (ev) => bridge.setAutostart(ev.target.checked));

(async () => {
  const s = await bridge.state();
  render(s);
  fillSettings(s.config);
  $('autostart').checked = await bridge.autostart();
  for (const e of await bridge.log()) appendLog(e);
  bridge.onState(render);
  bridge.onLog(appendLog);
  // Byte counters change without events; refresh once a second for live rates.
  setInterval(async () => render(await bridge.state()), 1000);
})();
