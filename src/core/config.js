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
 * Validate and normalise a config object. Throws with a readable message on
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

export function loadConfig(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (SUPERSEDED_DEFAULT_PINS.includes(raw.browseVersion)) delete raw.browseVersion;
    return normalizeConfig(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return normalizeConfig({});
    throw err;
  }
}

export function saveConfig(path, cfg) {
  const clean = normalizeConfig(cfg);
  // Persist only what differs from the defaults, so a later default (e.g. a new pin) still applies.
  const stored = Object.fromEntries(Object.entries(clean).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(DEFAULTS[k])));
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`);
  renameSync(tmp, path);
  return clean;
}
