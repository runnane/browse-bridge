/**
 * The window's view-model: plain functions over HostManager snapshots and log
 * entries. No DOM and no Node imports, so the renderer loads it as an ES
 * module and test/viewmodel.test.js runs it without a display.
 */

/** Each state has a glyph and a word, so meaning never rides on colour alone. */
export const GLYPH = Object.freeze({
  ready: '●', warning: '◉', needsPairing: '◎', relayIdle: '◎', error: '✕',
  connecting: '○', unknown: '?', stopped: '■', unconfigured: '■',
});

/** The window-wide glyph for HostManager's aggregate (hosts.js AGGREGATE). */
export const AGGREGATE_GLYPH = Object.freeze({ none: '■', allUp: '●', someDown: '◉', allDown: '✕', stopped: '■' });

/** The aggregate's colour class: reuses the per-host state classes. */
export const AGGREGATE_CLASS = Object.freeze({ none: 'unconfigured', allUp: 'ready', someDown: 'warning', allDown: 'error', stopped: 'stopped' });

/** The one line the pairing dialog carries (BBR-11's finding: the extension keeps one relay address per profile). */
export const PROFILE_NOTE =
  'A browser profile follows one host at a time. Switching a profile to another host’s address needs no new code once it has paired there, and a second profile can use another host at the same time.';

// ---------- formatting ----------

export function fmtBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

export const fmtRate = (n) => `${fmtBytes(Math.round(n))}/s`;

export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** An error from ipcRenderer.invoke without Electron's "Error invoking remote method 'x': Error: " prefix. */
export function cleanError(message) {
  return String(message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ---------- hosts ----------

/** What a host is called in the list and in messages: its name, else its id. */
export function hostTitle(snap) {
  return snap.name || snap.id || 'host';
}

/** The host to show: the current selection while it exists, else the first host, else null. */
export function pickSelected(hosts, selectedId) {
  if (hosts.some((h) => h.id === selectedId)) return selectedId;
  return hosts[0]?.id ?? null;
}

/** The snapshot of one host from a HostManager snapshot ({ hosts: [...] }). */
export function hostById(state, id) {
  return state?.hosts?.find((h) => h.id === id) ?? null;
}

/** Rows for the host list, in config order. */
export function hostRows(state, selectedId) {
  return (state?.hosts ?? []).map((h) => ({
    id: h.id,
    title: hostTitle(h),
    host: h.host || 'no ssh host',
    /** What a browser profile pairs with to use this host. */
    address: `localhost:${h.localPort}`,
    overall: h.overall,
    label: h.busy ? `${h.busy}…` : h.label,
    glyph: GLYPH[h.overall] ?? '?',
    selected: h.id === selectedId,
  }));
}

/** Replace one host's snapshot in a HostManager snapshot (on a per-host "state" event). Unknown ids are ignored. */
export function withHostSnapshot(state, snap) {
  if (!state || !state.hosts.some((h) => h.id === snap.id)) return state;
  return { ...state, hosts: state.hosts.map((h) => (h.id === snap.id ? snap : h)) };
}

// ---------- log ----------

/**
 * The app-log lines for one host: lines tagged with exactly that id. "all"
 * returns every line, app-wide ones included.
 */
export function logForHost(entries, id) {
  if (id === 'all') return entries;
  return entries.filter((e) => e.host === id);
}

/** One rendered log line. Tagged lines show "<host>/<source>". */
export function logText(e) {
  return `${e.ts.slice(11, 19)}  ${e.level.padEnd(5)}  ${(e.host ? `${e.host}/${e.source}` : e.source).padEnd(7)}  ${e.message}`;
}

// ---------- pairing ----------

/**
 * The pairing dialog for the host with a live code: the selected host's when
 * it has one, else the first host's that has. `dismissed` holds the codes the
 * user closed (any host's), so closing one host's dialog never brings back
 * another's. The address is always that host's own localhost:<localPort>.
 */
export function pairingView(state, selectedId, { now = Date.now(), dismissed = [] } = {}) {
  const closed = new Set(dismissed);
  const live = (h) => h?.pairing && new Date(h.pairing.expiresAt).getTime() > now
    && h.status?.extensionConnected !== true && !closed.has(h.pairing.code);
  const hosts = state?.hosts ?? [];
  const h = [hostById(state, selectedId), ...hosts].find(live);
  if (!h) return null;
  return {
    id: h.id,
    title: `Pair Browser with ${hostTitle(h)}`,
    code: h.pairing.code,
    address: `localhost:${h.localPort}`,
    expiresAt: h.pairing.expiresAt,
    note: PROFILE_NOTE,
  };
}

// ---------- host form ----------

/**
 * The Settings form's fields → the host fields IPC sends. A blank local port
 * on Add means "next free pair" and is left out; on Edit it keeps the port.
 * Returns { fields } or { error, field } for what can be told without the config.
 */
export function parseHostForm(form, { adding = false } = {}) {
  const host = String(form.host ?? '').trim();
  if (adding && !host) return { error: 'Enter the SSH host (user@host or an ~/.ssh/config alias).', field: 'host' };
  const fields = {
    name: String(form.name ?? '').trim(),
    host,
    sshOptions: String(form.sshOptions ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    autoConnect: Boolean(form.autoConnect),
  };
  const port = String(form.localPort ?? '').trim();
  // The inner (ssh -L) port is never asked for: the config allocator picks a free one.
  if (port) fields.localPort = Number(port);
  if (adding) {
    const id = String(form.id ?? '').trim();
    if (id) fields.id = id;
  }
  return { fields };
}

/**
 * Which form field a config error is about, so it is shown next to that
 * field. Matches the messages normalizeAppConfig throws; anything else is
 * shown on the form as a whole (field null), never dropped.
 */
export function errorField(message) {
  const m = String(message);
  if (/not a valid ssh destination/.test(m)) return 'host';
  if (/host id .* must be|two hosts have the id/.test(m)) return 'id';
  if (/port \d+ is used twice|localPort|innerPort|no free local port/.test(m)) return 'localPort';
  if (/sshOptions/.test(m)) return 'sshOptions';
  return null;
}
