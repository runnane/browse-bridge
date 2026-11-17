/**
 * Drives the Controller against the real browse binary on this machine
 * (transport "local"), in a throwaway HOME on a spare port. Skipped unless
 * BROWSE_BIN points at a browse executable:
 *
 *   BROWSE_BIN=$HOME/.local/bin/browse node --test test/
 *
 * It always stops the relay it started, by the pid browse reports.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig } from '../src/core/config.js';
import { Logger } from '../src/core/log.js';
import { Controller } from '../src/core/controller.js';
import { createTransport } from '../src/core/exec.js';

const BIN = process.env.BROWSE_BIN;
const RELAY_PORT = 39988;

async function waitFor(fn, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

test('integration: setup, status, pairing and proxied traffic against real browse', { skip: !BIN && 'BROWSE_BIN not set' }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'bb-home-'));
  // Same layout as a real remote: the binary at $HOME/.local/bin/browse, named with a literal $HOME.
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  symlinkSync(BIN, join(home, '.local', 'bin', 'browse'));
  const env = { HOME: home, PATH: '/usr/bin:/bin', OPENCODE_BROWSER_PORT: String(RELAY_PORT) };
  const cfg = normalizeConfig({
    transport: 'local',
    remoteBrowse: '$HOME/.local/bin/browse',
    remotePort: RELAY_PORT,
    localPort: 39990,
    innerPort: 39991,
    pollSeconds: 60,
  });
  const logger = new Logger({ file: join(home, 'app.log') });
  const ctl = new Controller({ config: cfg, logger, localEnv: env });

  t.after(async () => {
    await ctl.disconnect();
    const res = await createTransport(cfg, { localEnv: env }).browse(['status', '--json']);
    const pid = (() => { try { return JSON.parse(res.stdout).relay?.pid; } catch { return null; } })();
    if (pid) process.kill(pid, 'SIGTERM');
  });

  const setup = await ctl.setupRemote();
  assert.deepEqual(setup.problems, [], 'setup verified at the receiver');
  assert.equal(setup.steps.install, 'skip');

  await ctl.connect();
  assert.ok(await waitFor(() => ctl.status?.relayRunning === true), `status polled: ${ctl.statusError}`);
  const snap = ctl.snapshot();
  assert.equal(snap.status.relayPort, RELAY_PORT);
  assert.equal(snap.status.autoUpdate, 'off');
  assert.equal(snap.overall, 'needsPairing', 'no browser paired in a fresh HOME');

  const pairing = await ctl.pair();
  assert.match(pairing.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(pairing.address, 'localhost:39990');
  assert.ok(!logger.ring.some((e) => e.message.includes(pairing.code)), 'code never logged');

  // A raw HTTP request through the app's proxy reaches the relay and is counted.
  const reply = await new Promise((resolve, reject) => {
    const c = net.connect({ port: cfg.localPort, host: '127.0.0.1' }, () => c.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'));
    let buf = '';
    c.on('data', (d) => { buf += d; });
    c.on('end', () => resolve(buf));
    c.on('error', reject);
  });
  assert.match(reply, /^HTTP\/1\.1 \d{3}/);
  assert.ok(await waitFor(() => ctl.proxy.stats.connectionsActive === 0, 3000));
  assert.ok(ctl.proxy.stats.bytesUp > 0 && ctl.proxy.stats.bytesDown > 0, JSON.stringify(ctl.proxy.stats));

  const tail = await ctl.relayLog(20);
  assert.ok(tail.length > 0 && !tail.startsWith('could not'), tail);
});
