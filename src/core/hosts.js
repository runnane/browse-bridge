import { EventEmitter } from 'node:events';
import { hostConfig, normalizeAppConfig, withHostEdits } from './config.js';
import { Controller } from './controller.js';

/**
 * The state across every configured host. "Up" is the bridge — this host's
 * proxy and tunnel are running — not whether a browser is paired: a browser
 * profile follows one host at a time (BBR-11), so a healthy second host
 * normally waits at "Browser not connected".
 */
export const AGGREGATE = Object.freeze({
  none: 'No host configured',
  allUp: 'All hosts bridged',
  someDown: 'Some hosts down',
  allDown: 'All hosts down',
});

/** A host whose bridge is running: connection wanted, tunnel up, no fault. A stopped host counts as down. */
export function hostIsUp(snap) {
  return Boolean(snap.connected) && snap.tunnel?.state === 'up' && snap.overall !== 'error';
}

/** Unconfigured hosts are left out; with none configured the answer is "none". */
export function aggregateState(snaps) {
  const configured = snaps.filter((s) => s.overall !== 'unconfigured');
  if (!configured.length) return 'none';
  const up = configured.filter(hostIsUp).length;
  if (up === configured.length) return 'allUp';
  return up === 0 ? 'allDown' : 'someDown';
}

/**
 * Owns one Controller per configured host. UI-agnostic like Controller:
 * `apply(config)` brings the set of controllers in line with a config, and
 * every controller's "change" is re-emitted as "change" with the snapshot's
 * `id` naming the host.
 */
export class HostManager extends EventEmitter {
  constructor({ logger, controlDir = null, localEnv = process.env, spawnImpl, createController } = {}) {
    super();
    this.logger = logger;
    this.controlDir = controlDir;
    this.localEnv = localEnv;
    this.spawnImpl = spawnImpl;
    this.createController = createController ?? ((opts) => new Controller(opts));
    /** id → { ctl, key } where key is the effective config the controller was built from. */
    this.entries = new Map();
    this.config = null;
    this.queue = Promise.resolve();
  }

  /** Host ids in config order. */
  ids() {
    return this.config ? this.config.hosts.map((h) => h.id) : [];
  }

  get(id) {
    return this.entries.get(id)?.ctl ?? null;
  }

  /** The first host's controller: the one the single-host window and tray drive. */
  primary() {
    return this.get(this.ids()[0]) ?? null;
  }

  /**
   * Bring the controllers in line with `config`. Unchanged hosts are left
   * alone; removed and changed hosts are stopped first (so two hosts can swap
   * ports), then changed hosts get a new controller and added hosts are
   * created. A replaced host reconnects if it was connected or autoConnect is
   * on; an added host connects if autoConnect is on. Calls are serialised.
   */
  apply(config) {
    const run = this.queue.then(() => this.applyNow(config));
    this.queue = run.catch(() => {});
    return run;
  }

  async applyNow(config) {
    const clean = normalizeAppConfig(config);
    const next = new Map(clean.hosts.map((h) => [h.id, hostConfig(clean, h.id)]));
    const removed = [...this.entries.keys()].filter((id) => !next.has(id));
    const changed = [...next.keys()].filter((id) => this.entries.has(id) && this.entries.get(id).key !== JSON.stringify(next.get(id)));
    const added = [...next.keys()].filter((id) => !this.entries.has(id));

    const wasWanted = new Map();
    for (const id of [...removed, ...changed]) {
      const { ctl } = this.entries.get(id);
      wasWanted.set(id, ctl.wanted);
      await ctl.disconnect();
      ctl.removeAllListeners('change');
      this.entries.delete(id);
      if (removed.includes(id)) this.logger.info('config', `host ${id} removed`);
    }
    this.config = clean;
    const toConnect = [];
    for (const id of [...changed, ...added]) {
      const cfg = next.get(id);
      const ctl = this.createController({
        config: cfg,
        logger: this.logger.forHost(id),
        controlDir: this.controlDir,
        localEnv: this.localEnv,
        spawnImpl: this.spawnImpl,
      });
      ctl.on('change', (snap) => this.emit('change', snap));
      this.entries.set(id, { ctl, key: JSON.stringify(cfg) });
      this.logger.info('config', `host ${id} ${changed.includes(id) ? 'reconfigured' : 'added'}`);
      if (ctl.configured && (wasWanted.get(id) || cfg.autoConnect)) toConnect.push(ctl);
      ctl.changed();
    }
    for (const ctl of toConnect) await ctl.connect();
    return { added, changed, removed };
  }

  /**
   * Replace one host's fields (e.g. from the Settings form), persist with
   * `save` (which validates and returns the clean app config; saveConfig in
   * the shell), then apply. An invalid edit throws before anything is
   * written or restarted. Returns that host's effective config.
   */
  async editHost(id, fields, save = normalizeAppConfig) {
    await this.queue;
    const clean = save(withHostEdits(this.config, id, fields));
    await this.apply(clean);
    return hostConfig(clean, id);
  }

  snapshot() {
    const hosts = this.ids().map((id) => this.get(id).snapshot());
    const overall = aggregateState(hosts);
    return { overall, label: AGGREGATE[overall], hosts };
  }

  /** Disconnect every host (on quit). The controllers stay, so apply() can reconnect them. */
  async stopAll() {
    await Promise.all([...this.entries.values()].map(({ ctl }) => ctl.disconnect()));
  }
}
