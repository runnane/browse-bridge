import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

/** The browse version this app installs and expects on the remote host. */
export const PINNED_BROWSE_VERSION = '0.1.4';

/**
 * Pins earlier releases of this app wrote into config.json as the default.
 * A stored value equal to one of these was never a user choice, so it is
 * dropped on load and the current pin applies.
 */
const SUPERSEDED_DEFAULT_PINS = ['0.1.3'];

export const DEFAULTS = Object.freeze({
  /** ssh destination, e.g. "jon@dev004" or an alias from ~/.ssh/config. */
  host: '',
  /** "ssh" for real use; "local" runs browse on this machine (tests, single-machine use). */
  transport: 'ssh',
  /** Port the browser extension pairs with: localhost:<localPort>. The app's proxy owns it. */
  localPort: 19988,
  /** Port ssh's -L forward listens on; the proxy pipes localPort → innerPort. */
  innerPort: 19989,
  /** Relay port on the remote host until `browse status --json` reports the real one. */
  remotePort: 19988,
  /** Path of the browse binary on the remote host. A leading $HOME/ is expanded remotely. */
  remoteBrowse: '$HOME/.local/bin/browse',
  /** Version setup installs and the warning state checks against. */
  browseVersion: PINNED_BROWSE_VERSION,
  /** Connect as soon as the app starts. */
  autoConnect: true,
  /** Seconds between remote status polls. */
  pollSeconds: 10,
  /** Extra ssh -o options, e.g. ["IdentityFile=~/.ssh/id_dev"]. */
  sshOptions: [],
});

const PORT_KEYS = ['localPort', 'innerPort', 'remotePort'];

/**
 * Validate and normalise one host's effective (flat) config: a host entry plus
 * the app-wide pollSeconds/browseVersion. Throws with a readable message on
 * anything that would make an ssh call unsafe or a port bind impossible.
 */
export function normalizeConfig(raw = {}) {
  const cfg = { ...DEFAULTS, ...raw };
  cfg.host = String(cfg.host ?? '').trim();
  if (cfg.transport !== 'ssh' && cfg.transport !== 'local') {
    throw new Error(`transport must be "ssh" or "local", got ${JSON.stringify(cfg.transport)}`);
  }
  if (cfg.transport === 'ssh' && cfg.host !== '') {
    // A destination that starts with "-" would be read by ssh as an option.
    if (cfg.host.startsWith('-') || /\s/.test(cfg.host)) {
      throw new Error(`host ${JSON.stringify(cfg.host)} is not a valid ssh destination`);
    }
  }
  for (const key of PORT_KEYS) {
    const n = Number(cfg[key]);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${key} must be a port number, got ${cfg[key]}`);
    cfg[key] = n;
  }
  if (cfg.localPort === cfg.innerPort) throw new Error('localPort and innerPort must differ');
  if (!Array.isArray(cfg.sshOptions) || cfg.sshOptions.some((o) => typeof o !== 'string' || !o.includes('='))) {
    throw new Error('sshOptions must be a list of "Key=value" strings');
  }
  const poll = Number(cfg.pollSeconds);
  cfg.pollSeconds = Number.isFinite(poll) && poll >= 2 ? poll : DEFAULTS.pollSeconds;
  cfg.autoConnect = Boolean(cfg.autoConnect);
  cfg.remoteBrowse = String(cfg.remoteBrowse || DEFAULTS.remoteBrowse);
  cfg.browseVersion = String(cfg.browseVersion || PINNED_BROWSE_VERSION);
  return cfg;
}

/** Settings that apply to the whole app, not to one host. */
export const APP_KEYS = Object.freeze(['pollSeconds', 'browseVersion']);

/** Settings each host entry carries. `id` and `name` have no default; the rest fall back to DEFAULTS. */
export const HOST_KEYS = Object.freeze(['id', 'name', 'host', 'transport', 'localPort', 'innerPort', 'remotePort', 'remoteBrowse', 'sshOptions', 'autoConnect']);

/** A host id goes into log lines and ipc; lower-case only, so it can never look like a pairing code. */
const HOST_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The ports this machine binds for one host. remotePort lives on the remote, so it never clashes here. */
const LOCAL_PORT_KEYS = ['localPort', 'innerPort'];

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
const isSet = (v) => v !== undefined && v !== null && v !== '';

/**
 * Fill each host's missing localPort/innerPort from the pairs 19988/19989,
 * 19990/19991, … skipping every port another host already states. Ports a
 * host states are never moved, so removing one host does not shift another's
 * pairing address.
 */
function allocatePorts(entries) {
  const taken = new Set();
  for (const e of entries) for (const k of LOCAL_PORT_KEYS) if (isSet(e[k])) taken.add(Number(e[k]));
  return entries.map((e) => {
    const out = { ...e };
    const missing = LOCAL_PORT_KEYS.filter((k) => !isSet(out[k]));
    if (!missing.length) return out;
    const own = LOCAL_PORT_KEYS.filter((k) => !missing.includes(k)).map((k) => Number(out[k]));
    for (let pair = 0; ; pair++) {
      const candidate = { localPort: DEFAULTS.localPort + 2 * pair, innerPort: DEFAULTS.innerPort + 2 * pair };
      if (candidate.innerPort > 65535) throw new Error('no free local port pair left for a new host');
      if (missing.some((k) => taken.has(candidate[k]) || own.includes(candidate[k]))) continue;
      for (const k of missing) {
        out[k] = candidate[k];
        taken.add(candidate[k]);
      }
      return out;
    }
  });
}

/** Give every host without an id the first free "host-N". */
function assignIds(entries) {
  const idOf = (e) => (isSet(e.id) ? String(e.id).trim() : '');
  const used = new Set(entries.map(idOf).filter(Boolean));
  let n = 1;
  return entries.map((e) => {
    const id = idOf(e);
    if (id) return { ...e, id };
    while (used.has(`host-${n}`)) n++;
    used.add(`host-${n}`);
    return { ...e, id: `host-${n}` };
  });
}

/**
 * Validate and normalise the whole app config:
 *
 *   { pollSeconds, browseVersion, hosts: [{ id, name, host, transport, localPort, innerPort, … }] }
 *
 * A config without a `hosts` key is the single-host shape earlier releases
 * wrote (top-level `host`, `localPort`, …): it becomes a one-entry list with
 * the same effective values. An empty config gives one unconfigured host.
 * Refuses duplicate ids and any local port two hosts would both bind — a
 * clash is a config error, not a runtime "port in use".
 */
export function normalizeAppConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be an object');
  let entries;
  if (raw.hosts === undefined) entries = [pick(raw, HOST_KEYS)];
  else if (!Array.isArray(raw.hosts)) throw new Error('hosts must be a list');
  else entries = raw.hosts;
  entries.forEach((e, i) => {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) throw new Error(`host #${i + 1} must be an object`);
  });
  entries = allocatePorts(assignIds(entries.map((e) => pick(e, HOST_KEYS))));

  const app = normalizeConfig(pick(raw, APP_KEYS));
  const seen = new Set();
  const hosts = entries.map((e) => {
    if (!HOST_ID.test(e.id)) throw new Error(`host id ${JSON.stringify(e.id)} must be lower-case letters, digits, "-" or "_" (at most 32)`);
    if (seen.has(e.id)) throw new Error(`two hosts have the id "${e.id}"`);
    seen.add(e.id);
    let flat;
    try {
      flat = normalizeConfig({ ...e, pollSeconds: app.pollSeconds, browseVersion: app.browseVersion });
    } catch (err) {
      throw new Error(`host "${e.id}": ${err.message}`);
    }
    return { ...pick(flat, HOST_KEYS), id: e.id, name: String(e.name ?? '').trim() };
  });

  const owner = new Map();
  for (const h of hosts) {
    for (const k of LOCAL_PORT_KEYS) {
      const prev = owner.get(h[k]);
      if (prev) throw new Error(`port ${h[k]} is used twice: host "${prev.id}" ${prev.key} and host "${h.id}" ${k}`);
      owner.set(h[k], { id: h.id, key: k });
    }
  }
  return { pollSeconds: app.pollSeconds, browseVersion: app.browseVersion, hosts };
}

/** One host's effective flat config: what Controller, the tunnel and the transport read. */
export function hostConfig(app, id) {
  const h = app.hosts.find((x) => x.id === id);
  if (!h) throw new Error(`no host with id "${id}"`);
  return normalizeConfig({ ...h, pollSeconds: app.pollSeconds, browseVersion: app.browseVersion });
}

/**
 * The app config with one host's fields replaced (e.g. by the Settings form).
 * Only host fields are taken from `fields`, and the id stays. Not validated
 * here: saveConfig / normalizeAppConfig do that.
 */
export function withHostEdits(app, id, fields) {
  if (!app.hosts.some((h) => h.id === id)) throw new Error(`no host with id "${id}"`);
  const edits = pick(fields, HOST_KEYS.filter((k) => k !== 'id'));
  return { ...app, hosts: app.hosts.map((h) => (h.id === id ? { ...h, ...edits } : h)) };
}

/**
 * A host id from a name or an ssh destination ("jon@dev005:22" → "dev005"),
 * made unique against `taken` with a "-2", "-3", … suffix. Empty when nothing
 * usable is left, so the config's own "host-N" applies.
 */
export function suggestHostId(fields, taken = []) {
  const source = isSet(fields.name) ? String(fields.name) : String(fields.host ?? '').replace(/^.*@/, '').replace(/:.*$/, '').split('.')[0];
  const base = source.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 28);
  if (!base) return '';
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * The app config with one host appended. Ports left blank are not filled
 * here: normalizeAppConfig's allocator gives the next free pair, so the window
 * never guesses a port. A blank id becomes suggestHostId's. Not validated
 * here: saveConfig / normalizeAppConfig do that (duplicate id, port clash, …).
 */
export function withHostAdded(app, fields) {
  const entry = Object.fromEntries(Object.entries(pick(fields, HOST_KEYS)).filter(([, v]) => isSet(v)));
  if (!isSet(entry.id)) {
    const id = suggestHostId(entry, app.hosts.map((h) => h.id));
    if (id) entry.id = id;
  }
  return { ...app, hosts: [...app.hosts, entry] };
}

/** The app config without one host. The last host cannot be removed: the window and tray always drive one. */
export function withHostRemoved(app, id) {
  if (!app.hosts.some((h) => h.id === id)) throw new Error(`no host with id "${id}"`);
  if (app.hosts.length === 1) throw new Error('the last host cannot be removed; edit it instead');
  return { ...app, hosts: app.hosts.filter((h) => h.id !== id) };
}

export function loadConfig(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (SUPERSEDED_DEFAULT_PINS.includes(raw.browseVersion)) delete raw.browseVersion;
    return normalizeAppConfig(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return normalizeAppConfig({});
    throw err;
  }
}

const differs = (k, v) => JSON.stringify(v) !== JSON.stringify(DEFAULTS[k]);

/** Validates first and writes nothing on an invalid config. Returns the normalised app config. */
export function saveConfig(path, cfg) {
  const clean = normalizeAppConfig(cfg);
  // Persist only what differs from the defaults, so a later default (e.g. a new pin) still applies.
  // Ports compare with the fixed defaults, not a host's allocated pair, so a stored port never moves.
  const stored = Object.fromEntries(APP_KEYS.filter((k) => differs(k, clean[k])).map((k) => [k, clean[k]]));
  stored.hosts = clean.hosts.map((h) => ({
    id: h.id,
    ...(h.name ? { name: h.name } : {}),
    ...Object.fromEntries(HOST_KEYS.filter((k) => k !== 'id' && k !== 'name' && differs(k, h[k])).map((k) => [k, h[k]])),
  }));
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`);
  renameSync(tmp, path);
  return clean;
}
