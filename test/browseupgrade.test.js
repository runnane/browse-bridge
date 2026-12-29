import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hostConfig, loadConfig, normalizeAppConfig, saveConfig, withHostAdded, withHostEdits, withPreviousBrowse,
} from '../src/core/config.js';
import { Controller } from '../src/core/controller.js';
import { HostManager } from '../src/core/hosts.js';
import { ROLLBACK_BROWSE_LABEL } from '../src/core/labels.js';
import { Logger } from '../src/core/log.js';

const OLD = '0.1.5';
const NEW = '0.1.6';

// ---------- the version to roll back to, in the config (BBR-113) ----------

const twoHosts = (extra = {}) => ({ hosts: [
  { id: 'canary', host: 'u@canary.invalid', autoConnect: false, ...extra },
  { id: 'steady', host: 'u@steady.invalid', autoConnect: false },
] });

test('config: previousBrowseVersion is per host, is stored and loads back, and null removes it', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'bb-ver-')), 'config.json');
  const app = saveConfig(path, withPreviousBrowse(normalizeAppConfig(twoHosts()), 'canary', OLD));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).hosts.map((h) => h.previousBrowseVersion), [OLD, undefined]);
  assert.equal(hostConfig(loadConfig(path), 'canary').previousBrowseVersion, OLD);
  assert.equal('previousBrowseVersion' in withPreviousBrowse(app, 'canary', null).hosts[0], false);
  assert.throws(() => withPreviousBrowse(app, 'ghost', OLD), /no host with id "ghost"/);
});

test('config: a previousBrowseVersion that is not a stable x.y.z is refused before anything runs', () => {
  for (const bad of ['0.1.6-dev.254', '0.1.6; rm -rf ~', 'latest', '^0.1.4']) {
    assert.throws(() => normalizeAppConfig(twoHosts({ previousBrowseVersion: bad })), /host "canary": previousBrowseVersion must be a stable version/, bad);
  }
});

test('config: the Settings form and Add Host cannot set it, and an edit keeps it', () => {
  const app = normalizeAppConfig(twoHosts({ previousBrowseVersion: OLD }));
  assert.equal('previousBrowseVersion' in withHostEdits(app, 'steady', { previousBrowseVersion: '9.9.9' }).hosts[1], false);
  assert.equal(normalizeAppConfig(withHostEdits(app, 'canary', { name: 'y' })).hosts[0].previousBrowseVersion, OLD);
  assert.equal('previousBrowseVersion' in withHostAdded(app, { host: 'u@new.invalid', previousBrowseVersion: '9.9.9' }).hosts[2], false);
});

// ---------- the controller: upgrade, roll back, verification at the receiver ----------

function setupOut({ version, listen = ['127.0.0.1:19988'], autoupdate = 'ok' }) {
  return [
    // What SETUP_SCRIPT's native install prints since BBR-54: the method and the verified tarball hash.
    '@@BB@@ step install ok', '@@BB@@ install-via native', `@@BB@@ install-sha512 ${'ab'.repeat(64)}`,
    `@@BB@@ step autoupdate ${autoupdate}`, '@@BB@@ step hostname ok', '@@BB@@ step restart ok',
    `@@BB@@ version ${version}`,
    '@@BB@@ listen-begin', ...listen, '@@BB@@ listen-end',
    '@@BB@@ status-begin', JSON.stringify(statusJson({ connected: false })), '@@BB@@ status-end', '',
  ].join('\n');
}

/** `browse status --json`. `version` absent: this relay does not say what it runs, so only setup's own read checks it. */
function statusJson({ connected, version = null }) {
  return {
    relay: { running: true, pid: 4242, endpoint: 'http://127.0.0.1:19988', ...(version ? { version } : {}) },
    extension: { connected },
    autoUpdate: { effective: 'off' },
  };
}

/**
 * A transport that never runs anything: `script` answers with setup output
 * reporting `reported`, `browse` with each of `statuses` in turn (the last
 * one repeats). Every call is recorded.
 */
function fakeTransport({ reported, statuses = [statusJson({ connected: true })] }) {
  const calls = { script: [], browse: 0 };
  const queue = [...statuses];
  return {
    calls,
    transport: {
      kind: 'fake',
      script: async (_body, args) => {
        calls.script.push(args);
        return { code: 0, signal: null, stdout: setupOut({ version: reported }), stderr: '', timedOut: false };
      },
      browse: async () => {
        calls.browse++;
        const s = queue.length > 1 ? queue.shift() : queue[0];
        return { code: 0, signal: null, stdout: JSON.stringify(s), stderr: '', timedOut: false };
      },
      closeMaster: async () => null,
    },
  };
}

/** A controller for host "canary" as the app would build it, connected with a browser, its I/O faked. */
function canary({ previous = OLD, reported, statuses, connectedBefore = true, timeoutMs = 9_000, intervalMs = 3_000 }) {
  const logger = new Logger();
  const app = normalizeAppConfig(twoHosts(previous ? { previousBrowseVersion: previous } : {}));
  const slept = [];
  const ctl = new Controller({
    config: hostConfig(app, 'canary'), logger: logger.forHost('canary'),
    reconnectTimeoutMs: timeoutMs, reconnectIntervalMs: intervalMs, sleep: async (ms) => { slept.push(ms); },
  });
  const fake = fakeTransport({ reported, statuses });
  ctl.transport = () => fake.transport;
  ctl.pollNow = async () => {}; // the regular poll is not under test here
  ctl.wanted = true;
  ctl.tunnelState = { state: 'up', detail: '' };
  // What the last poll saw: a relay that does not report its version, and a browser connected or not.
  ctl.status = { relayRunning: true, relayPort: 19988, relayVersion: null, extensionConnected: connectedBefore, autoUpdate: 'off' };
  return { ctl, logger, calls: fake.calls, slept };
}

test('controller: an upgrade whose receiver reports the wrong version is a problem on the host, not a success', async () => {
  const { ctl, logger, calls } = canary({ reported: OLD, statuses: [statusJson({ connected: true })] });
  const res = await ctl.changeBrowse('upgrade', NEW);
  assert.deepEqual(calls.script, [['$HOME/.local/bin/browse', NEW]], 'setup ran with the chosen version as its second argument');
  assert.equal(res.ok, false);
  assert.ok(res.problems.includes(`browse version is ${OLD}, expected ${NEW}`), res.problems.join('; '));
  const snap = ctl.snapshot();
  assert.equal(snap.browseChange.ok, false, 'the snapshot keeps the failed outcome');
  assert.equal(snap.browseChange.action, 'upgrade');
  assert.ok(snap.warnings.some((w) => w.startsWith(`Upgrade to browse ${NEW} did not verify: browse version is ${OLD}`) && w.includes(`"${ROLLBACK_BROWSE_LABEL}"`)), snap.warnings.join('\n'));
  assert.equal(snap.overall, 'warning', 'a connected host with a failed upgrade is not shown as plain Connected');
  assert.ok(logger.ring.some((e) => e.host === 'canary' && e.level === 'error' && e.message === `upgrade to browse ${NEW}: browse version is ${OLD}, expected ${NEW}`), 'the host\'s log has it');
  assert.equal(snap.busy, null);
});

test('controller: a relay that reports another version after the restart fails the upgrade though setup read the right one', async () => {
  const { ctl } = canary({ reported: NEW, statuses: [statusJson({ connected: true, version: OLD })] });
  const res = await ctl.changeBrowse('upgrade', NEW);
  assert.equal(res.ok, false);
  assert.deepEqual(res.problems, [`the relay reports browse ${OLD}, expected ${NEW}`]);
});

test('controller: a browser that was connected and does not come back within the timeout fails the upgrade', async () => {
  const { ctl, calls, slept } = canary({ reported: NEW, statuses: [statusJson({ connected: false })], timeoutMs: 9_000, intervalMs: 3_000 });
  const res = await ctl.changeBrowse('upgrade', NEW);
  assert.equal(res.ok, false);
  assert.deepEqual(res.problems, ['the browser did not reconnect within 9 s']);
  assert.equal(calls.browse, 3, 'asked every 3 s for 9 s');
  assert.deepEqual(slept, [3_000, 3_000]);
});

test('controller: an upgrade verifies when the version is right and the browser reconnects', async () => {
  const { ctl, logger, calls } = canary({ reported: NEW, statuses: [statusJson({ connected: false }), statusJson({ connected: true, version: NEW })] });
  const res = await ctl.changeBrowse('upgrade', NEW);
  assert.deepEqual([res.ok, res.problems], [true, []]);
  assert.equal(calls.browse, 2, 'it waited for the reconnect');
  assert.equal(ctl.snapshot().browseChange.ok, true);
  assert.deepEqual(ctl.snapshot().warnings, []);
  assert.ok(logger.ring.some((e) => e.host === 'canary' && e.message === `upgrade to browse ${NEW} verified: version, auto-update off, relay on loopback only, browser reconnected`));
});

test('controller: with no browser connected before, the reconnect is noted as not checked, never as verified', async () => {
  const { ctl, logger, calls } = canary({ reported: NEW, connectedBefore: false, statuses: [statusJson({ connected: false })] });
  const res = await ctl.changeBrowse('upgrade', NEW);
  assert.equal(res.ok, true);
  assert.deepEqual(res.notes, ['no browser was connected before, so its reconnect was not checked']);
  assert.equal(calls.browse, 1, 'one status read, no waiting');
  assert.ok(!logger.ring.some((e) => e.message.includes('browser reconnected')));
});

test('controller: no browse version is a warning; auto-update that is on still is (BBR-113)', () => {
  const { ctl } = canary({ reported: NEW });
  for (const v of ['0.0.1', OLD, NEW, '9.9.9', null]) assert.deepEqual(ctl.statusWarnings({ autoUpdate: 'off', relayVersion: v }), [], String(v));
  assert.equal(ctl.statusWarnings({ autoUpdate: 'on', relayVersion: NEW }).length, 1);
});

test('controller: Set Up Host installs the version it is given, and a clean run clears a failed upgrade', async () => {
  const { ctl } = canary({ reported: OLD });
  await ctl.changeBrowse('upgrade', NEW);
  assert.equal(ctl.snapshot().browseChange.ok, false);
  const fixed = fakeTransport({ reported: NEW });
  ctl.transport = () => fixed.transport;
  const res = await ctl.setupRemote(NEW);
  assert.deepEqual([res.ok, res.version], [true, NEW]);
  assert.deepEqual(fixed.calls.script, [['$HOME/.local/bin/browse', NEW]]);
  assert.equal(ctl.snapshot().browseChange, null);
  assert.deepEqual(ctl.snapshot().warnings, []);
});

// ---------- HostManager: save first, then setup, and no tunnel restart ----------

function manager(transportFor) {
  const logger = new Logger();
  const createController = (opts) => {
    const c = new Controller({ ...opts, reconnectTimeoutMs: 1, reconnectIntervalMs: 1, sleep: async () => {} });
    c.transport = () => transportFor(c).transport;
    return c;
  };
  return { mgr: new HostManager({ logger, createController }), logger };
}

/** Two hosts, each faked to run `running`, whose next setup reports `reported.v`; saves go to a real file. */
async function managed({ running = OLD, reported = NEW, extra = {} } = {}) {
  const state = { reported };
  const scripts = [];
  const { mgr, logger } = manager((c) => {
    const fake = fakeTransport({ reported: state.reported });
    const { script } = fake.transport;
    fake.transport.script = (body, args) => { scripts.push([c.cfg.id, ...args]); return script(body, args); };
    return fake;
  });
  const path = join(mkdtempSync(join(tmpdir(), 'bb-upg-')), 'config.json');
  await mgr.apply(twoHosts(extra));
  for (const id of mgr.ids()) mgr.get(id).status = { relayVersion: running, autoUpdate: 'off' };
  const stored = () => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).hosts.map((h) => h.previousBrowseVersion) : null);
  return { mgr, logger, state, scripts, stored, save: (cfg) => saveConfig(path, cfg) };
}

const latestIs = (latest) => async () => ({ status: 'ok', latest });

test('hosts: Set Up Host installs whatever the registry says is newest at that click, on that host only (BBR-113)', async () => {
  const { mgr, scripts, stored, save } = await managed({ reported: '7.8.9' });
  const ctl = mgr.get('canary');
  const res = await mgr.setup('canary', latestIs('7.8.9'), save);
  assert.deepEqual([res.ok, res.version, res.problems], [true, '7.8.9', []]);
  assert.deepEqual(scripts, [['canary', '$HOME/.local/bin/browse', '7.8.9']]);
  assert.deepEqual(stored(), [OLD, undefined], 'what it ran before is kept for Roll back');
  assert.equal(mgr.get('canary'), ctl, 'the same controller: the tunnel was not restarted');
});

test('hosts: Set Up Host with an unreadable registry is a stated problem and touches nothing', async () => {
  const { mgr, logger, scripts, stored, save } = await managed();
  const res = await mgr.setup('canary', async () => ({ status: 'failed', reason: 'the npm registry answered HTTP 503' }), save);
  assert.deepEqual([res.ok, res.problems], [false, ['the newest browse could not be looked up: the npm registry answered HTTP 503']]);
  assert.deepEqual([scripts, stored()], [[], null]);
  assert.ok(logger.ring.some((e) => e.host === 'canary' && e.level === 'error' && /HTTP 503/.test(e.message)));
});

test('hosts: Set Up Host on a host already at the newest version keeps the version to roll back to', async () => {
  const { mgr, stored, save } = await managed({ running: NEW, extra: { previousBrowseVersion: OLD } });
  await mgr.setup('canary', latestIs(NEW), save);
  assert.equal(mgr.get('canary').cfg.previousBrowseVersion, OLD);
  assert.equal(stored(), null, 'nothing to save');
});

test('hosts: Upgrade remembers the version it replaces; a verified Roll back installs that and forgets it', async () => {
  const { mgr, state, scripts, stored, save } = await managed();
  const ctl = mgr.get('canary');
  const up = await mgr.changeBrowse('canary', NEW, save);
  assert.equal(up.ok, true, up.problems.join('; '));
  assert.deepEqual(stored(), [OLD, undefined]);
  ctl.status = { ...ctl.status, relayVersion: NEW };

  state.reported = OLD;
  const back = await mgr.changeBrowse('canary', null, save);
  assert.deepEqual([back.ok, back.action, back.version], [true, 'rollback', OLD]);
  assert.deepEqual(scripts.map((s) => s[2]), [NEW, OLD]);
  assert.deepEqual(stored(), [undefined, undefined]);
  assert.equal(mgr.get('canary'), ctl);
  await assert.rejects(mgr.changeBrowse('canary', null, save), /no earlier browse version/);
});

test('hosts: a failed upgrade or roll back keeps the version to return to, and the warning names it', async () => {
  const { mgr, state, stored, save } = await managed({ reported: OLD });
  const res = await mgr.changeBrowse('canary', NEW, save);
  assert.equal(res.ok, false);
  assert.ok(mgr.get('canary').snapshot().warnings.some((w) => w.includes(`"${ROLLBACK_BROWSE_LABEL}" to return to ${OLD}`)));
  state.reported = NEW;
  assert.equal((await mgr.changeBrowse('canary', null, save)).ok, false);
  assert.deepEqual(stored(), [OLD, undefined]);
});

test('hosts: a busy host refuses Upgrade before anything is saved or run', async () => {
  let ran = 0;
  const { mgr } = manager(() => { ran++; return fakeTransport({ reported: NEW }); });
  const path = join(mkdtempSync(join(tmpdir(), 'bb-upg-busy-')), 'config.json');
  await mgr.apply(twoHosts());
  mgr.get('canary').busy = 'Pairing';
  await assert.rejects(mgr.changeBrowse('canary', NEW, (cfg) => saveConfig(path, cfg)), /busy: Pairing/);
  assert.equal(existsSync(path), false, 'nothing written');
  assert.equal(ran, 0, 'nothing run');
  await assert.rejects(mgr.changeBrowse('ghost', NEW, (cfg) => saveConfig(path, cfg)), /no host with id "ghost"/);
});
