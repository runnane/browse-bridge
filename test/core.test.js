import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig, saveConfig, loadConfig, DEFAULTS } from '../src/core/config.js';
import { Logger, redact } from '../src/core/log.js';
import { timed, createLagMonitor } from '../src/core/stall.js';
import { shQuote, shQuotePath, controlPath, createTransport, sshBrowseArgs, sshScriptArgs } from '../src/core/exec.js';
import { createCountingProxy, probePort, rewriteHostValue, rewriteRequestHead } from '../src/core/proxy.js';
import { TunnelSupervisor, backoffMs, checkPortFree, tunnelArgs } from '../src/core/tunnel.js';
import { mergeBrowsers, parsePairList, parsePairOutput, parseSetupOutput, summarizeStatus, verifySetup, endpointPort } from '../src/core/browse.js';
import { computeOverall, Controller } from '../src/core/controller.js';

test('config: rejects an ssh destination that ssh would read as an option', () => {
  assert.throws(() => normalizeConfig({ host: '-oProxyCommand=evil' }), /not a valid ssh destination/);
  assert.throws(() => normalizeConfig({ host: 'a b' }), /not a valid ssh destination/);
  assert.equal(normalizeConfig({ host: ' jon@dev004 ' }).host, 'jon@dev004');
});

test('config: ports validated, defaults applied, round-trips through disk', () => {
  assert.throws(() => normalizeConfig({ remotePort: 0 }), /remotePort must be a port/);
  assert.throws(() => normalizeConfig({ remotePort: 5000, innerPort: 5000 }), /innerPort 5000 is the pairing port on 127\.0\.0\.1/);
  assert.equal(normalizeConfig({ localPort: 20000, remotePort: 29988 }).localPort, 29988, 'localPort is the relay port, never a setting (BBR-21)');
  assert.throws(() => normalizeConfig({ sshOptions: ['nokey'] }), /Key=value/);
  const dir = mkdtempSync(join(tmpdir(), 'bb-cfg-'));
  const path = join(dir, 'config.json');
  const fresh = loadConfig(path);
  assert.deepEqual(fresh.hosts.map((h) => [h.id, h.host, h.localAddress, h.innerPort]), [['host-1', '', '127.0.0.1', 19989]], 'no file: one unconfigured host');
  saveConfig(path, { hosts: [{ id: 'host-1', host: 'dev004', localAddress: ' 127.0.0.7 ', remotePort: '20000' }] });
  const back = loadConfig(path).hosts[0];
  assert.equal(back.localAddress, '127.0.0.7');
  assert.equal(back.remotePort, 20000);
  assert.equal(back.host, 'dev004');
  assert.equal(back.innerPort, DEFAULTS.innerPort);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { hosts: [{ id: 'host-1', host: 'dev004', localAddress: '127.0.0.7', remotePort: 20000 }] }, 'only non-defaults are stored');
});

test('config: an older default pin stored by a previous release is dropped; a deliberate pin is kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-pin-'));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ host: 'dev004', browseVersion: '0.1.3', localPort: 19988 }));
  assert.equal(loadConfig(path).browseVersion, DEFAULTS.browseVersion);
  writeFileSync(path, JSON.stringify({ browseVersion: '0.1.3', hosts: [{ id: 'a', host: 'dev004' }] }));
  assert.equal(loadConfig(path).browseVersion, DEFAULTS.browseVersion, 'also in the host-list shape');
  assert.equal(DEFAULTS.browseVersion, '0.1.5');
  writeFileSync(path, JSON.stringify({ host: 'dev004', browseVersion: '0.1.4' }));
  assert.equal(loadConfig(path).browseVersion, '0.1.5', '0.1.4 was the previous default pin and moves with the pin');
  writeFileSync(path, JSON.stringify({ browseVersion: '0.1.4', hosts: [{ id: 'a', host: 'dev004' }] }));
  assert.equal(loadConfig(path).browseVersion, '0.1.5', '0.1.4 moves in the host-list shape too');
  writeFileSync(path, JSON.stringify({ host: 'dev004', browseVersion: '0.1.2' }));
  assert.equal(loadConfig(path).browseVersion, '0.1.2');
});

test('log: a pairing code never reaches the file or the ring', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-log-'));
  const file = join(dir, 'app.log');
  const log = new Logger({ file });
  log.info('pair', 'Pairing code: YCGB-NSHE enter it');
  assert.equal(redact('x AB12-CD34 y'), 'x ****-**** y');
  assert.ok(!readFileSync(file, 'utf8').includes('YCGB-NSHE'));
  assert.ok(!log.ring.at(-1).message.includes('YCGB-NSHE'));
  assert.match(readFileSync(file, 'utf8'), /\*\*\*\*-\*\*\*\*/);
});

test('exec: quoting keeps hostile text inert and $HOME expandable', () => {
  assert.equal(shQuote('status'), 'status');
  assert.equal(shQuote("a'b; rm -rf ~"), `'a'\\''b; rm -rf ~'`);
  assert.equal(shQuotePath('$HOME/.local/bin/browse'), '"$HOME"/.local/bin/browse');
  assert.equal(shQuotePath('/opt/my browse'), `'/opt/my browse'`);
});

test('exec: ssh transport passes BatchMode, "--" before the host, and one quoted remote command', () => {
  const cfg = normalizeConfig({ host: 'jon@dev004', sshOptions: ['IdentityFile=/k'] });
  assert.equal(createTransport(cfg).kind, 'ssh');
  assert.throws(() => createTransport(normalizeConfig({ host: '' })), /No host configured/);
  const a = sshBrowseArgs(cfg, ['pair', "x'; touch /tmp/pwn"], '/run/bb');
  assert.deepEqual(a.slice(0, 2), ['-o', 'BatchMode=yes']);
  assert.ok(a.includes('IdentityFile=/k'));
  assert.ok(a.includes(`ControlPath=${controlPath(cfg, '/run/bb')}`));
  assert.match(controlPath(cfg, '/run/bb'), /^\/run\/bb\/cm-[0-9a-f]{12}$/);
  assert.deepEqual(a.slice(-3), ['--', 'jon@dev004', `"$HOME"/.local/bin/browse pair 'x'\\''; touch /tmp/pwn'`]);
  const s = sshScriptArgs(cfg, ['$HOME/.local/bin/browse', '0.1.3']);
  assert.equal(s.at(-1), `sh -s -- '$HOME/.local/bin/browse' 0.1.3`, 'the path reaches the script literally; the script expands it');
  assert.ok(!s.some((x) => x.startsWith('ControlPath')), 'no multiplexing unless asked');
  for (const argv of [a, s]) assert.ok(argv.includes('ClearAllForwardings=yes'), 'a command call never runs the user\'s LocalForward');
});

test('controller: recent connections record open, close with byte counts, and failures, capped at 50', () => {
  const ctl = new Controller({ config: normalizeConfig({ transport: 'local', localAddress: '127.0.0.2' }), logger: new Logger() });
  ctl.onProxyEvent({ type: 'open', id: 1, target: 1 });
  assert.equal(ctl.snapshot().connections[0].state, 'open');
  ctl.onProxyEvent({ type: 'close', id: 1, target: 1, up: 5, down: 10, ms: 3, error: null });
  ctl.onProxyEvent({ type: 'fail', id: 2, target: 1, up: 0, down: 0, ms: 1, error: 'ECONNREFUSED' });
  const [a, b] = ctl.snapshot().connections;
  assert.deepEqual([a.state, a.up, a.down, Boolean(a.closedAt)], ['closed', 5, 10, true]);
  assert.deepEqual([b.state, b.error], ['failed', 'ECONNREFUSED']);
  for (let i = 3; i < 60; i++) ctl.onProxyEvent({ type: 'open', id: i, target: 1 });
  assert.equal(ctl.snapshot().connections.length, 50);
  assert.equal(ctl.snapshot().connections.at(-1).id, 59);
});

test('controller: a status poll that ssh refused carries the guidance; the log keeps ssh\'s line; success clears it', async () => {
  const logger = new Logger();
  const ctl = new Controller({ config: normalizeConfig({ host: 'dev004', localAddress: '127.0.0.2' }), logger });
  const answers = [
    { code: 255, signal: null, stdout: '', stderr: 'Host key verification failed.\n', timedOut: false },
    { code: 1, signal: null, stdout: '', stderr: 'browse: relay not running\n', timedOut: false },
    { code: 0, signal: null, stdout: JSON.stringify({ relay: { running: true, endpoint: 'http://127.0.0.1:19988' }, autoUpdate: { effective: 'off' } }), stderr: '', timedOut: false },
  ];
  ctl.transport = () => ({ browse: async () => answers.shift() });
  ctl.schedulePoll = () => {};
  ctl.wanted = true; // as connect() leaves it, without a tunnel or proxy
  await ctl.pollNow();
  let snap = ctl.snapshot();
  assert.equal(snap.statusError, 'This host\'s key is not in known_hosts yet. Run ssh dev004 once in a terminal and accept it.');
  assert.deepEqual(snap.problem, { kind: 'hostKeyUnknown', text: snap.statusError });
  assert.ok(logger.ring.some((e) => e.message.startsWith('browse status failed: Host key verification failed.')), 'the raw line is logged');
  await ctl.pollNow();
  snap = ctl.snapshot();
  assert.equal(snap.statusError, 'browse: relay not running', 'anything else is the raw last line, as before');
  assert.equal(snap.problem, null, 'and is no ssh guidance');
  await ctl.pollNow();
  assert.deepEqual([ctl.snapshot().statusError, ctl.snapshot().problem], [null, null]);
  ctl.wanted = false;
});

test('controller: a taken pairing address is an error state with a reason, not "Stopped"', async (t) => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.2', r));
  t.after(() => blocker.close());
  const port = blocker.address().port;
  const ctl = new Controller({ config: normalizeConfig({ transport: 'local', localAddress: '127.0.0.2', remotePort: port, innerPort: port + 1 }), logger: new Logger() });
  await ctl.connect();
  const snap = ctl.snapshot();
  assert.equal(snap.overall, 'error');
  assert.equal(snap.connected, false, 'the button offers Connect again, not Disconnect');
  assert.match(snap.tunnel.detail, new RegExp(`127\\.0\\.0\\.2:${port} is in use`));
  await ctl.disconnect();
  assert.equal(ctl.snapshot().overall, 'stopped', 'disconnect clears the fault');
});

test('controller: the pairing address follows the relay when it moves port (BBR-21)', async (t) => {
  const ports = await new Promise((resolve) => {
    const a = net.createServer().listen(0, '127.0.0.1', () => {
      const b = net.createServer().listen(0, '127.0.0.1', () => {
        const out = [a.address().port, b.address().port];
        a.close(); b.close(); resolve(out);
      });
    });
  });
  const ctl = new Controller({ config: normalizeConfig({ transport: 'local', localAddress: '127.0.0.6', remotePort: ports[0], innerPort: 39999, pollSeconds: 600 }), logger: new Logger() });
  t.after(() => ctl.disconnect());
  ctl.schedulePoll = () => {}; // no status polls: browse is not run here
  await ctl.connect();
  assert.equal(ctl.snapshot().pairingAddress, `127.0.0.6:${ports[0]}`);
  assert.equal(await probePort(ports[0], { host: '127.0.0.6', timeoutMs: 500 }), true);
  await ctl.followRelayPort(ports[1]);
  assert.equal(ctl.snapshot().pairingAddress, `127.0.0.6:${ports[1]}`, 'the address the window shows moves with the relay');
  assert.equal(await probePort(ports[1], { host: '127.0.0.6', timeoutMs: 500 }), true, 'the proxy listens on the new port');
  assert.equal(await probePort(ports[0], { host: '127.0.0.6', timeoutMs: 500 }), false, 'and left the old one');
  assert.equal(ctl.proxy.target, ports[1], 'local transport: the proxy targets the relay\'s new port');
});

test('proxy: counts bytes both ways and logs open/close per connection', async () => {
  const echo = net.createServer((s) => s.on('data', (d) => s.write(Buffer.concat([d, d]))));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const events = [];
  const proxy = createCountingProxy({ listenPort: 0, targetPort: echo.address().port, onEvent: (e) => events.push(e) });
  const port = await proxy.listen();
  const reply = await new Promise((resolve, reject) => {
    const c = net.connect({ port, host: '127.0.0.1' }, () => c.write('hello'));
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      if (buf.length >= 10) { c.end(); resolve(buf); }
    });
    c.on('error', reject);
  });
  assert.equal(reply, 'hellohello');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(proxy.stats.bytesUp, 5);
  assert.equal(proxy.stats.bytesDown, 10);
  assert.equal(proxy.stats.connectionsTotal, 1);
  assert.equal(proxy.stats.connectionsActive, 0);
  assert.deepEqual(events.map((e) => e.type), ['open', 'close']);
  assert.equal(events[1].up, 5);
  assert.equal(events[1].down, 10);
  await proxy.close();
  echo.close();
});

test('proxy: only our own address literal is renamed to 127.0.0.1, and the port never changes (BBR-21)', () => {
  assert.equal(rewriteHostValue('127.0.0.3:19988', '127.0.0.3', 19988), '127.0.0.1:19988');
  assert.equal(rewriteHostValue(' 127.0.0.3:19988 ', '127.0.0.3', 19988), '127.0.0.1:19988');
  assert.equal(rewriteHostValue('evil.example:19988', '127.0.0.3', 19988), 'evil.example:19988', 'a rebound name reaches the relay as sent');
  assert.equal(rewriteHostValue('127.0.0.4:19988', '127.0.0.3', 19988), '127.0.0.4:19988', 'another address is not ours');
  assert.equal(rewriteHostValue('127.0.0.3:19992', '127.0.0.3', 19988), '127.0.0.3:19992', 'another port is not ours, and is never swapped');
  assert.equal(rewriteHostValue('127.0.0.3', '127.0.0.3', 19988), '127.0.0.3', 'portless is not ours');
  assert.equal(rewriteHostValue('localhost:19988', '127.0.0.1', 19988), 'localhost:19988', 'on 127.0.0.1 nothing is rewritten');
  const r = rewriteRequestHead('GET /extension HTTP/1.1\r\nhost: 127.0.0.3:19988\r\nUpgrade: websocket', '127.0.0.3', 19988);
  assert.equal(r.head, 'GET /extension HTTP/1.1\r\nhost: 127.0.0.1:19988\r\nUpgrade: websocket');
  assert.equal(r.upgrade, true);
});

test('proxy: renames our address in every request head, split across chunks, and nothing else', async (t) => {
  let received = '';
  const held = new Set();
  const sink = net.createServer((s) => {
    held.add(s);
    s.on('data', (d) => { received += d.toString('latin1'); });
  });
  await new Promise((r) => sink.listen(0, '127.0.0.1', r));
  const proxy = createCountingProxy({ listenHost: '127.0.0.5', listenPort: 0, targetPort: sink.address().port });
  const port = await proxy.listen();
  // Cleanup even when an assertion fails: a leaked server keeps this file's process alive for ever.
  t.after(async () => {
    await proxy.close();
    for (const s of held) s.destroy();
    sink.close();
  });
  // A body that looks like a head line must pass through untouched.
  const body = `\r\n\r\nHost: 127.0.0.5:${port}\r\n\r\n`;
  const first = `POST /a HTTP/1.1\r\nHost: 127.0.0.5:${port}\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
  const second = `GET /extension HTTP/1.1\r\nHost: 127.0.0.5:${port}\r\nUpgrade: websocket\r\n\r\nHost: 127.0.0.5:${port}\r\n`;
  const third = `GET /other HTTP/1.1\r\nHost: evil.example:${port}\r\n\r\n`;
  const sent = first + second + third;
  const c = net.connect({ port, host: '127.0.0.5' });
  await new Promise((r) => c.once('connect', r));
  for (let i = 0; i < sent.length; i += 7) {
    c.write(sent.slice(i, i + 7));
    await new Promise((r) => setTimeout(r, 1));
  }
  await new Promise((r) => setTimeout(r, 100));
  c.destroy();
  const expected = sent
    .replace(`Host: 127.0.0.5:${port}\r\nContent-Length`, `Host: 127.0.0.1:${port}\r\nContent-Length`)
    .replace(`Host: 127.0.0.5:${port}\r\nUpgrade`, `Host: 127.0.0.1:${port}\r\nUpgrade`);
  assert.notEqual(expected, sent, 'fixture: something is rewritten');
  assert.equal(received, expected, 'heads rewritten; the body and the post-upgrade bytes untouched');
  assert.equal(proxy.stats.bytesUp, sent.length, 'counts what the browser sent');
});

test('proxy: an unreachable target is a counted failure, not a hang', async () => {
  const dead = net.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));
  const events = [];
  const proxy = createCountingProxy({ listenPort: 0, targetPort: deadPort, onEvent: (e) => events.push(e) });
  const port = await proxy.listen();
  await new Promise((resolve) => {
    const c = net.connect({ port, host: '127.0.0.1' });
    c.on('close', resolve);
    c.on('error', () => {});
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(proxy.stats.connectionsFailed, 1);
  assert.equal(events.at(-1).type, 'fail');
  assert.equal(await probePort(deadPort, { timeoutMs: 300 }), false);
  await proxy.close();
});

test('tunnel: argv forwards loopback to loopback, refuses multiplexing, BatchMode on', () => {
  const cfg = normalizeConfig({ host: 'jon@dev004', innerPort: 19989 });
  const a = tunnelArgs(cfg, 19990);
  assert.deepEqual(a.slice(a.indexOf('-L'), a.indexOf('-L') + 2), ['-L', '127.0.0.1:19989:127.0.0.1:19990']);
  assert.deepEqual(a.slice(-2), ['--', 'jon@dev004']);
  for (const opt of ['BatchMode=yes', 'ExitOnForwardFailure=yes', 'ControlMaster=no', 'ServerAliveInterval=15']) {
    assert.ok(a.includes(opt), opt);
  }
  assert.ok(a.includes('-N'));
});

test('tunnel: backoff doubles to a 30 s cap', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(backoffMs), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
});

function fakeSpawner() {
  const children = [];
  const spawnImpl = (cmd, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 1000 + children.length;
    child.args = args;
    child.killedWith = null;
    child.kill = (sig) => { child.killedWith = sig; };
    children.push(child);
    return child;
  };
  // checkPort answers "free" at once, so these tests keep their synchronous spawn; pdeathsig is fixed off.
  return { children, spawnImpl, checkPort: () => null, pdeathsig: false };
}

test('tunnel: ssh exit → retrying with the reason, then respawns; stop kills only its own child', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { children, ...opts } = fakeSpawner();
  const cfg = normalizeConfig({ host: 'dev004', innerPort: 1 });
  const sup = new TunnelSupervisor(cfg, opts);
  const states = [];
  sup.on('state', (s) => states.push(s.state));
  sup.start();
  assert.equal(children.length, 1);
  const logs = [];
  sup.on('log', (l) => logs.push(l.message));
  children[0].stderr.emit('data', 'jon@dev004: Permission denied (publickey).\n');
  children[0].emit('exit', 255, null);
  assert.equal(sup.state, 'retrying');
  // The detail says what to do (BBR-46); the log keeps the line ssh printed.
  assert.match(sup.detail, /^exit 255: No usable key\. Load it with ssh-add, or set IdentityFile in SSH options\. — retry in 1s$/);
  assert.deepEqual(sup.problem, { kind: 'auth', text: 'No usable key. Load it with ssh-add, or set IdentityFile in SSH options.' });
  assert.ok(logs.includes('tunnel ended (exit 255): jon@dev004: Permission denied (publickey).'), logs.join('\n'));
  t.mock.timers.tick(1000);
  assert.equal(children.length, 2, 'respawned after the first backoff');
  assert.equal(sup.problem?.kind, 'auth', 'the guidance stays while the retry starts, so it does not flicker');
  sup.stop();
  assert.equal(children[1].killedWith, 'SIGTERM');
  assert.equal(children[0].killedWith, null, 'never signals a process it no longer owns');
  assert.equal(sup.state, 'stopped');
  assert.equal(sup.problem, null);
  t.mock.timers.tick(60_000);
  assert.equal(children.length, 2, 'no respawn after stop');
  assert.deepEqual(states.slice(0, 3), ['starting', 'retrying', 'starting']);
});

test('tunnel: kick on a forward retrying with a 30 s backoff spawns ssh now and resets the backoff (BBR-38)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { children, ...opts } = fakeSpawner();
  const sup = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: 1 }), opts);
  // Stop even when an assertion fails: a live fake child keeps confirmUp probing for ever.
  t.after(() => sup.stop());
  sup.start();
  // Six failures in a row: 1, 2, 4, 8, 16 s, then the 30 s cap.
  for (let n = 1; n <= 6; n++) {
    children.at(-1).emit('exit', 255, null);
    if (n < 6) t.mock.timers.tick(backoffMs(n));
  }
  assert.equal(children.length, 6);
  assert.equal(sup.state, 'retrying');
  assert.match(sup.detail, /retry in 30s$/);

  assert.equal(sup.kick(), true);
  assert.equal(children.length, 7, 'kick spawns ssh at once, without waiting out the 30 s backoff');
  assert.equal(sup.failures, 0, 'kick resets the failure count');
  t.mock.timers.tick(30_000);
  assert.equal(children.length, 7, 'the old 30 s retry was cancelled');

  children.at(-1).emit('exit', 255, null);
  assert.match(sup.detail, /retry in 1s$/, 'the next failure starts the backoff from 1 s again');
  t.mock.timers.tick(1000);
  assert.equal(children.length, 8);
  sup.stop();
});

test('tunnel: kick on a stopped forward spawns nothing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { children, ...opts } = fakeSpawner();
  const sup = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: 1 }), opts);
  assert.equal(sup.kick(), false, 'never started');
  sup.start();
  sup.stop();
  assert.equal(sup.kick(), false, 'stopped by the user');
  t.mock.timers.tick(60_000);
  assert.equal(children.length, 1);
  assert.equal(sup.state, 'stopped');
});

test('tunnel: retarget restarts the forward on the new remote port', () => {
  const { children, ...opts } = fakeSpawner();
  const sup = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: 1 }), opts);
  sup.start();
  sup.retarget(19991);
  assert.equal(children.length, 2);
  assert.equal(children[0].killedWith, 'SIGTERM');
  assert.ok(children[1].args.includes('127.0.0.1:1:127.0.0.1:19991'));
  sup.stop();
});

/** The next state the supervisor reports other than "starting". */
const settled = (sup) => new Promise((resolve) => {
  const on = (s) => {
    if (s.state === 'starting') return;
    sup.off('state', on);
    resolve(s);
  };
  sup.on('state', on);
});

test('tunnel: a foreign listener on innerPort is port-in-use naming its pid, never "up", and the retry delay grows (BBR-109)', { timeout: 20_000 }, async (t) => {
  // The orphan of 2026-12-06: something else listens on the forward's port. Before BBR-109 the
  // "up" probe reached it, reset the backoff, and ssh then died on its bind every second.
  const foreign = net.createServer();
  await new Promise((r) => foreign.listen({ host: '127.0.0.1', port: 0 }, r));
  const port = foreign.address().port;
  t.after(() => { if (foreign.listening) foreign.close(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { children, spawnImpl } = fakeSpawner();
  // The real port check (a test bind and the /proc owner lookup); only ssh is faked.
  const sup = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: port }), { spawnImpl, pdeathsig: false });
  t.after(() => sup.stop());
  const seen = [];
  sup.on('state', (s) => seen.push(s.state));

  let next = settled(sup);
  sup.start();
  let s = await next;
  assert.equal(s.state, 'retrying', `a held port is a failure, not "${s.state}"`);
  assert.equal(sup.problem?.kind, 'port-in-use');
  assert.match(sup.problem.text, new RegExp(`127\\.0\\.0\\.1:${port} is already in use by pid ${process.pid} \\(`), 'names the pid holding it');
  assert.match(sup.detail, /retry in 1s$/);
  for (const [wait, nextWait] of [[1000, '2s'], [2000, '4s'], [4000, '8s']]) {
    next = settled(sup);
    t.mock.timers.tick(wait);
    s = await next;
    assert.equal(s.state, 'retrying');
    assert.match(sup.detail, new RegExp(`retry in ${nextWait}$`), 'the backoff grows while the port stays held');
  }
  assert.equal(sup.failures, 4);
  assert.equal(children.length, 0, 'ssh is never spawned onto a held port');
  assert.ok(!seen.includes('up'), `never "up": ${seen.join(', ')}`);

  // Once the port is free, the next retry spawns ssh.
  await new Promise((r) => foreign.close(r));
  t.mock.timers.tick(8000);
  for (let i = 0; i < 200 && children.length === 0; i++) await new Promise((r) => setImmediate(r));
  assert.equal(children.length, 1, 'spawns once the port is free');
  assert.ok(children[0].args.includes(`127.0.0.1:${port}:127.0.0.1:${sup.remotePort}`));
});

test('tunnel: a kick waits for its own signalled ssh to let go of the port; that is not port-in-use (BBR-109)', { timeout: 20_000 }, async (t) => {
  // Real children stand in for ssh: each listens on innerPort and, like ssh, takes a moment to exit on SIGTERM.
  const probe = net.createServer();
  await new Promise((r) => probe.listen({ host: '127.0.0.1', port: 0 }, r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const script = `const s = require('net').createServer().listen({ host: '127.0.0.1', port: ${port} });
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));
setTimeout(() => process.exit(4), 30000);`;
  const children = [];
  const spawnImpl = (_cmd, _args, opts) => {
    const c = spawn(process.execPath, ['-e', script], opts);
    children.push(c);
    return c;
  };
  t.after(() => { for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); });
  const sup = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: port }), { spawnImpl, pdeathsig: false });
  t.after(() => sup.stop());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  sup.start();
  for (let i = 0; i < 200 && sup.state !== 'up'; i++) await sleep(25);
  assert.equal(sup.state, 'up', 'the first child is up');

  const seen = [];
  sup.on('state', (s) => seen.push(s.state));
  assert.equal(sup.kick(), true);
  for (let i = 0; i < 400 && !(children.length === 2 && sup.state === 'up'); i++) await sleep(25);
  assert.ok(!seen.includes('retrying'), `the old ssh still holding the port for a moment is not a failure: ${seen.join(', ')}`);
  assert.equal(sup.problem, null);
  assert.equal(sup.failures, 0);
  assert.equal(children.length, 2, 'the new ssh starts once the old one has gone');
  assert.equal(sup.state, 'up');
});

test('tunnel: a stop or a second start during the port check spawns nothing extra (BBR-109)', async () => {
  const pending = [];
  const checkPort = () => new Promise((r) => pending.push(r));
  const { children, spawnImpl } = fakeSpawner();
  const sup = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: 1 }), { spawnImpl, checkPort, pdeathsig: false });
  sup.start();
  sup.start();
  assert.equal(pending.length, 1, 'a second start while the check is in flight starts no second attempt');
  pending[0](null);
  await new Promise((r) => setImmediate(r));
  assert.equal(children.length, 1);
  sup.restart();
  assert.equal(pending.length, 2);
  sup.stop();
  pending[1](null);
  await new Promise((r) => setImmediate(r));
  assert.equal(children.length, 1, 'a check that finishes after stop spawns nothing');
  assert.equal(sup.state, 'stopped');
});

test('tunnel: only EADDRINUSE counts as held; a free port and a refused bind both go ahead (BBR-109)', async (t) => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen({ host: '127.0.0.1', port: 0 }, r));
  const port = srv.address().port;
  const held = await checkPortFree(port, { owner: () => null });
  assert.deepEqual(held, { pid: null, cmd: null }, 'held, even when the owner cannot be read');
  await new Promise((r) => srv.close(r));
  assert.equal(await checkPortFree(port), null, 'free once closed, and the probe let go of it');
  assert.equal(await checkPortFree(port), null, 'and again: the check itself never keeps the port');
  if (process.getuid?.() !== 0) assert.equal(await checkPortFree(1), null, 'EACCES on a privileged port is left for ssh to report');
  else t.diagnostic('running as root: the privileged-port case does not apply');
});

test('tunnel: spawned under setpriv --pdeathsig TERM when available, the bare ssh otherwise (BBR-109)', () => {
  for (const pdeathsig of [true, false]) {
    const { children, spawnImpl } = fakeSpawner();
    const cmds = [];
    const sup = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: 1 }), {
      spawnImpl: (cmd, args) => { cmds.push(cmd); return spawnImpl(cmd, args); }, checkPort: () => null, pdeathsig,
    });
    sup.start();
    const args = tunnelArgs(sup.cfg, sup.remotePort);
    if (pdeathsig) {
      assert.deepEqual([cmds[0], children[0].args], ['setpriv', ['--pdeathsig', 'TERM', '--', 'ssh', ...args]]);
    } else {
      assert.deepEqual([cmds[0], children[0].args], ['ssh', args]);
    }
    sup.stop();
    assert.equal(children[0].killedWith, 'SIGTERM', 'stop signals the spawned child itself');
  }
});

test('tunnel: without pdeathsig each child is recorded under pidDir and forgotten when it exits (BBR-109)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-pids-'));
  const { children, spawnImpl } = fakeSpawner();
  const sup = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: 1 }), { spawnImpl, checkPort: () => null, pdeathsig: false, pidDir: dir });
  sup.start();
  const file = join(dir, `tunnel-${children[0].pid}.json`);
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(rec, { pid: children[0].pid, ownerPid: process.pid, argv: ['ssh', ...children[0].args] });
  sup.stop();
  assert.equal(existsSync(file), true, 'kept until the child has actually exited');
  children[0].emit('exit', null, 'SIGTERM');
  assert.equal(existsSync(file), false);
  // With pdeathsig nothing is recorded: the kernel ties ssh to the app.
  const sup2 = new TunnelSupervisor(normalizeConfig({ host: 'dev004', innerPort: 1 }), { spawnImpl, checkPort: () => null, pdeathsig: true, pidDir: dir });
  sup2.start();
  assert.deepEqual(readdirSync(dir), []);
  sup2.stop();
});

// Fixtures below are real browse 0.1.3 output, captured 2026-11-17.
const PAIR_OUT = `Pairing code: YCGB-NSHE
Open the Extensions menu → browse → Options, expand advanced (or click Pair with a code), enter YCGB-NSHE as the pairing code and localhost:29988 as the relay address, then click Connect. It works once, within 10 minutes.
Waiting up to 4s for that browser. Later, \`browse pair --list\` shows paired browsers.
! Pairing not confirmed. For a fresh code run \`browse pair\`.
`;

const STATUS_UP = {
  connected: false,
  pairingState: 'not-seen',
  relay: { version: '0.1.3', endpoint: 'http://127.0.0.1:29988', instanceId: 'x', pid: 42 },
  extension: { connected: false, pairingState: 'not-seen', browsers: [], activeTargets: 0, nextStep: 'pair it' },
  tabs: [],
  autoUpdate: { mode: 'off', effective: 'off', version: '0.1.3' },
  setup: { installed: false, version: '0.1.3', agents: [] },
};
const STATUS_DOWN = { relay: { running: false, endpoint: 'http://127.0.0.1:29988' }, setup: { installed: false, version: '0.1.3' } };

test('browse: pairing code and browse\'s own instruction line are extracted', () => {
  const p = parsePairOutput(PAIR_OUT);
  assert.equal(p.code, 'YCGB-NSHE');
  assert.match(p.instructions, /relay address/);
  assert.equal(parsePairOutput('error: relay not running'), null);
});

test('browse: status summary keeps unmeasured fields null, never healthy', () => {
  const up = summarizeStatus(STATUS_UP);
  assert.equal(up.relayRunning, true);
  assert.equal(up.relayPort, 29988);
  assert.equal(up.extensionConnected, false);
  assert.equal(up.autoUpdate, 'off');
  const down = summarizeStatus(STATUS_DOWN);
  assert.equal(down.relayRunning, false);
  assert.equal(down.extensionConnected, null);
  assert.equal(down.autoUpdate, null);
  assert.equal(summarizeStatus(null), null);
  assert.equal(endpointPort('garbage'), null);
});

test('browse: status summary lists browser ids by id, else name, and unknown when any entry has neither (BBR-96)', () => {
  const withBrowsers = (browsers) => summarizeStatus({ ...STATUS_UP, extension: { ...STATUS_UP.extension, browsers } });
  assert.deepEqual(withBrowsers([]).browserIds, []);
  assert.deepEqual(withBrowsers([{ id: 'brave-bug', name: 'Brave on bug', connected: true }, { name: 'Edge' }]).browserIds, ['brave-bug', 'Edge']);
  assert.equal(withBrowsers([{ id: 'brave-bug' }, { connected: true }]).browserIds, null, 'a partial list cannot say which browser is new');
  assert.equal(withBrowsers([{ id: 'brave-bug' }, null]).browserIds, null);
  assert.equal(summarizeStatus(STATUS_DOWN).browserIds, null, 'no list is unknown, not none');
});

test('controller: Pair Browser records the browsers the relay listed before the code was issued (BBR-96)', async () => {
  const logger = new Logger();
  const ctl = new Controller({ config: normalizeConfig({ host: 'dev004', localAddress: '127.0.0.2' }), logger });
  const calls = [];
  const listed = { ...STATUS_UP, extension: { ...STATUS_UP.extension, connected: true, browsers: [{ id: 'brave-bug', connected: true }] } };
  ctl.transport = () => ({
    kind: 'fake',
    browse: async (args) => {
      calls.push(args[0]);
      const stdout = args[0] === 'status' ? JSON.stringify(listed) : args[0] === 'pair' ? PAIR_OUT : '';
      return { code: 0, signal: null, stdout, stderr: '', timedOut: false };
    },
    closeMaster: async () => null,
  });
  ctl.status = { extensionConnected: true, browserIds: ['stale-poll'] };
  const p = await ctl.pair();
  assert.deepEqual(calls, ['status', 'pair'], 'the baseline is read before the code exists, so a quick redemption is not in it');
  assert.equal(p.code, 'YCGB-NSHE');
  assert.deepEqual(p.browsersBefore, ['brave-bug'], 'the fresh read, not the last poll');
  assert.ok(!logger.ring.some((e) => e.message.includes('YCGB-NSHE')), 'code never logged');

  // That read failing: the last poll's list; neither: unknown.
  ctl.transport = () => ({
    kind: 'fake',
    browse: async (args) => ({ code: args[0] === 'pair' ? 0 : 1, signal: null, stdout: args[0] === 'pair' ? PAIR_OUT : '', stderr: '', timedOut: false }),
    closeMaster: async () => null,
  });
  assert.deepEqual((await ctl.pair()).browsersBefore, ['stale-poll']);
  ctl.status = null;
  assert.equal((await ctl.pair()).browsersBefore, null);
});

test('browse: status summary lists each browser by id and name, with unknown fields null (BBR-98)', () => {
  const withBrowsers = (browsers) => summarizeStatus({ ...STATUS_UP, extension: { ...STATUS_UP.extension, browsers } });
  assert.deepEqual(withBrowsers([
    { id: 'chrome-work', name: 'Chrome on workstation', default: true, connected: true, version: '0.1.5', tabs: 2 },
    { id: 'edge-laptop', name: 'Edge on laptop', default: false, connected: false, tabs: 0 },
    { id: 'bare' },
    { name: 'no id, so nothing can address it' },
    null,
  ]).browserList, [
    { id: 'chrome-work', name: 'Chrome on workstation', connected: true, default: true, tabs: 2 },
    { id: 'edge-laptop', name: 'Edge on laptop', connected: false, default: false, tabs: 0 },
    { id: 'bare', name: null, connected: null, default: null, tabs: null },
  ]);
  assert.deepEqual(withBrowsers([]).browserList, []);
  assert.equal(withBrowsers('nope').browserList, null);
  assert.equal(summarizeStatus(STATUS_DOWN).browserList, null, 'no list is unknown, not none');
});

/** `browse pair --list` as browse 0.1.5 prints it (measured; ids and names invented). */
const listText = (browsers) => (browsers.length
  ? browsers.map((b) => `${b.id}  ${b.name}\n  profile    00000000-0000-4000-8000-000000000000\n  paired     just now\n  last seen  2 min ago\n`).join('')
  : 'No paired browsers. Run `browse pair` for a code.\n');

test('browse: pair --list parses into ids and names; anything unreadable is null, not empty (BBR-98)', () => {
  assert.deepEqual(parsePairList(listText([{ id: 'chrome-work', name: 'Chrome on workstation' }, { id: 'edge-laptop', name: 'Edge on laptop' }])),
    [{ id: 'chrome-work', name: 'Chrome on workstation' }, { id: 'edge-laptop', name: 'Edge on laptop' }]);
  assert.deepEqual(parsePairList(listText([])), []);
  assert.equal(parsePairList(''), null, 'no output is unknown, not "none paired"');
  assert.equal(parsePairList('error: relay not running\n'), null);
  assert.equal(parsePairList(null), null);
});

test('browse: the Browsers list is every paired browser, with state from the connected ones (BBR-98)', () => {
  const paired = [{ id: 'chrome-work', name: 'Chrome on workstation' }, { id: 'edge-laptop', name: 'Edge on laptop' }];
  const live = [{ id: 'chrome-work', name: 'Chrome on workstation', connected: true, default: true, tabs: 2 }];
  assert.deepEqual(mergeBrowsers(paired, live), [
    { id: 'chrome-work', name: 'Chrome on workstation', connected: true, default: true, tabs: 2 },
    { id: 'edge-laptop', name: 'Edge on laptop', connected: false, default: null, tabs: null },
  ], 'paired but offline: listed, not connected');
  assert.equal(mergeBrowsers(paired, null)[1].connected, null, 'no status list: state unknown');
  assert.deepEqual(mergeBrowsers(null, live), live, 'no paired list: the connected ones alone');
  assert.equal(mergeBrowsers(null, null), null);
  assert.deepEqual(mergeBrowsers([], [{ id: 'x', name: null, connected: true, default: null, tabs: null }]).map((b) => b.id), ['x'], 'a live browser is never hidden');
});

/**
 * A controller whose relay has paired `paired` ([{id, name}]) with `connected` ids live, and
 * answers `pair --revoke` with `revoke`; after a revoke `pair --list` prints `listAfter`
 * (an array of browsers, or null for a failed read) (BBR-98).
 */
function unpairRig({ paired, connected = [], revoke = { code: 0, stdout: '✓ Unpaired', stderr: '' }, listAfter }) {
  const logger = new Logger();
  const ctl = new Controller({ config: normalizeConfig({ host: 'dev004', localAddress: '127.0.0.2' }), logger });
  const calls = [];
  let revoked = false;
  const live = () => paired.filter((b) => connected.includes(b.id)).map((b) => ({ ...b, connected: true }));
  const ok = (stdout) => ({ code: 0, signal: null, stdout, stderr: '', timedOut: false });
  ctl.transport = () => ({
    kind: 'fake',
    browse: async (args) => {
      calls.push(args);
      if (args[0] === 'status') return ok(JSON.stringify({ ...STATUS_UP, extension: { ...STATUS_UP.extension, connected: connected.length > 0, browsers: live() } }));
      if (args[0] === 'pair' && args[1] === '--list') {
        const list = revoked ? listAfter : paired;
        return list === null ? { code: 1, signal: null, stdout: '', stderr: 'relay down', timedOut: false } : ok(listText(list));
      }
      revoked = true;
      return { signal: null, timedOut: false, ...revoke };
    },
    closeMaster: async () => null,
  });
  ctl.wanted = true;
  ctl.schedulePoll = () => {};
  return { ctl, calls, logger };
}

const TWO_PAIRED = [{ id: 'chrome-work', name: 'Chrome on workstation' }, { id: 'edge-laptop', name: 'Edge on laptop' }];

test('controller: the poll lists a paired browser that is offline, which the status JSON leaves out (BBR-98)', async () => {
  const { ctl, calls } = unpairRig({ paired: TWO_PAIRED, connected: ['chrome-work'] });
  await ctl.pollNow();
  assert.deepEqual(calls.map((c) => c.join(' ')), ['status --json', 'pair --list']);
  assert.deepEqual(ctl.status.browserList.map((b) => [b.id, b.connected]), [['chrome-work', true], ['edge-laptop', false]]);
  assert.equal(ctl.status.browserListPartial, false);
  assert.deepEqual(ctl.status.browserIds, ['chrome-work'], 'Pair Browser\'s baseline (BBR-96) still reads the status list');

  const unread = unpairRig({ paired: TWO_PAIRED, connected: ['chrome-work'] });
  unread.ctl.readPairedList = async () => null;
  await unread.ctl.pollNow();
  assert.deepEqual(unread.ctl.status.browserList.map((b) => b.id), ['chrome-work'], 'unreadable list: connected ones only');
  assert.equal(unread.ctl.status.browserListPartial, true, 'and said to be partial');
});

test('controller: Unpair revokes a listed browser and is ok only once the relay stops listing it (BBR-98)', async () => {
  const { ctl, calls, logger } = unpairRig({ paired: TWO_PAIRED, connected: ['chrome-work'], listAfter: TWO_PAIRED.slice(0, 1) });
  await ctl.pollNow();
  calls.length = 0;
  ctl.wanted = false; // no follow-up poll: the calls below are Unpair's own
  const r = await ctl.unpairBrowser('edge-laptop');
  assert.deepEqual(calls, [['pair', '--revoke', 'edge-laptop'], ['pair', '--list']], 'an offline browser can be unpaired');
  assert.equal(r.ok, true);
  assert.match(r.message, /unpaired Edge on laptop \(edge-laptop\)/);
  assert.ok(logger.ring.some((e) => e.level === 'info' && e.message.includes('unpaired Edge on laptop')));

  const still = unpairRig({ paired: TWO_PAIRED, listAfter: TWO_PAIRED });
  await still.ctl.pollNow();
  const r2 = await still.ctl.unpairBrowser('edge-laptop');
  assert.equal(r2.ok, false, 'exit 0 is not proof: the relay still lists it');
  assert.match(r2.message, /still lists it/);

  const unread = unpairRig({ paired: TWO_PAIRED, listAfter: null });
  await unread.ctl.pollNow();
  assert.equal((await unread.ctl.unpairBrowser('edge-laptop')).ok, false, 'an unreadable list is not a confirmation');

  const refused = unpairRig({ paired: TWO_PAIRED, revoke: { code: 1, stdout: 'No paired browser "edge-laptop". Code ABCD-EF12', stderr: '' } });
  await refused.ctl.pollNow();
  refused.calls.length = 0;
  refused.ctl.wanted = false;
  const r3 = await refused.ctl.unpairBrowser('edge-laptop');
  assert.equal(r3.ok, false);
  assert.match(r3.message, /No paired browser/);
  assert.deepEqual(refused.calls.map((c) => c[1]), ['--revoke'], 'a refused revoke is not then reported as verified');
  assert.ok(!refused.logger.ring.some((e) => e.message.includes('ABCD-EF12')), 'a code-shaped string in the output never reaches the log');
});

test('controller: Unpair never sends an id the last status did not list (BBR-98)', async () => {
  const { ctl, calls } = unpairRig({ paired: TWO_PAIRED });
  await ctl.pollNow();
  calls.length = 0;
  for (const bad of ['--list', 'firefox-elsewhere', 'Chrome on workstation', '', undefined, null, 42]) {
    await assert.rejects(ctl.unpairBrowser(bad), /no browser/, String(bad));
  }
  ctl.status = null;
  await assert.rejects(ctl.unpairBrowser('chrome-work'), /no browser/, 'no status, no list, nothing sent');
  assert.deepEqual(calls, [], 'nothing reached the remote');
});

test('overall state: every unknown input lands on unknown, not connected', () => {
  const base = { configured: true, wanted: true, tunnel: 'up', warnings: [] };
  assert.equal(computeOverall({ ...base, configured: false }), 'unconfigured');
  assert.equal(computeOverall({ ...base, wanted: false }), 'stopped');
  assert.equal(computeOverall({ ...base, wanted: false, fault: 'port taken' }), 'error');
  assert.equal(computeOverall({ ...base, tunnel: 'retrying' }), 'error');
  assert.equal(computeOverall({ ...base, tunnel: 'unknown', status: summarizeStatus(STATUS_UP) }), 'unknown');
  assert.equal(computeOverall({ ...base, status: null }), 'unknown');
  assert.equal(computeOverall({ ...base, status: summarizeStatus(STATUS_DOWN) }), 'relayIdle');
  assert.equal(computeOverall({ ...base, status: summarizeStatus(STATUS_UP) }), 'needsPairing');
  const connected = summarizeStatus({ ...STATUS_UP, extension: { ...STATUS_UP.extension, connected: true } });
  assert.equal(computeOverall({ ...base, status: connected }), 'ready');
  assert.equal(computeOverall({ ...base, status: connected, warnings: ['x'] }), 'warning');
  assert.equal(computeOverall({ ...base, status: { ...connected, extensionConnected: null } }), 'unknown');
});

function setupOut({ autoupdate = 'ok', version = '0.1.3', listen = ['127.0.0.1:29988'], status = STATUS_UP } = {}) {
  return [
    '@@BB@@ step install skip',
    `@@BB@@ step autoupdate ${autoupdate}`,
    '@@BB@@ step hostname ok',
    '@@BB@@ step restart ok',
    `@@BB@@ version ${version}`,
    '@@BB@@ listen-begin', ...listen, '@@BB@@ listen-end',
    '@@BB@@ status-begin', JSON.stringify(status, null, 2), '@@BB@@ status-end', '',
  ].join('\n');
}

test('setup verification: only a receiver-side clean read is ok', () => {
  assert.deepEqual(verifySetup(parseSetupOutput(setupOut()), { version: '0.1.3' }), []);
  const exposed = verifySetup(parseSetupOutput(setupOut({ listen: ['0.0.0.0:29988'] })), { version: '0.1.3' });
  assert.match(exposed.join('\n'), /beyond loopback \(0\.0\.0\.0\)/);
  const v6 = verifySetup(parseSetupOutput(setupOut({ listen: ['[::]:29988'] })), { version: '0.1.3' });
  assert.match(v6.join('\n'), /beyond loopback \(::\)/);
  const noListen = verifySetup(parseSetupOutput(setupOut({ listen: [] })), { version: '0.1.3' });
  assert.match(noListen.join('\n'), /nothing listening on relay port 29988/);
  const au = verifySetup(parseSetupOutput(setupOut({ status: { ...STATUS_UP, autoUpdate: { effective: 'on' } } })), { version: '0.1.3' });
  assert.match(au.join('\n'), /auto-update is on/);
  const ver = verifySetup(parseSetupOutput(setupOut({ version: '0.1.4' })), { version: '0.1.3' });
  assert.match(ver.join('\n'), /0\.1\.4, expected 0\.1\.3/);
  const garbage = verifySetup(parseSetupOutput('ssh: connect to host dev004 port 22: timed out'), { version: '0.1.3' });
  assert.ok(garbage.length >= 4, garbage.join('\n'));
});

test('setup verification: an install that ran must report how, and a native one its verified sha512 (BBR-54)', () => {
  const hex = 'ab'.repeat(64);
  const withInstall = (lines) => setupOut().replace('@@BB@@ step install skip', lines.join('\n'));
  const native = parseSetupOutput(withInstall(['@@BB@@ step install ok', '@@BB@@ install-via native', `@@BB@@ install-sha512 ${hex}`]));
  assert.equal(native.installVia, 'native');
  assert.equal(native.installSha512, hex);
  assert.deepEqual(verifySetup(native, { version: '0.1.3' }), []);
  const noHash = verifySetup(parseSetupOutput(withInstall(['@@BB@@ step install ok', '@@BB@@ install-via native'])), { version: '0.1.3' });
  assert.match(noHash.join('\n'), /install ran but reported no verified sha512 \(via native\)/);
  const noVia = verifySetup(parseSetupOutput(withInstall(['@@BB@@ step install ok'])), { version: '0.1.3' });
  assert.match(noVia.join('\n'), /no verified sha512 \(via unknown\)/);
  const shortHash = verifySetup(parseSetupOutput(withInstall(['@@BB@@ step install ok', '@@BB@@ install-via native', `@@BB@@ install-sha512 ${hex.slice(1)}`])), { version: '0.1.3' });
  assert.match(shortHash.join('\n'), /no verified sha512/);
  const npm = parseSetupOutput(withInstall(['@@BB@@ step install ok', '@@BB@@ install-via npm']));
  assert.deepEqual(verifySetup(npm, { version: '0.1.3' }), [], 'npm (non-Linux only) checks the registry integrity itself');
  const failed = verifySetup(parseSetupOutput(withInstall(['@@BB@@ step install fail'])), { version: '0.1.3' });
  assert.match(failed.join('\n'), /step install: fail/);
  const missing = verifySetup(parseSetupOutput(withInstall([])), { version: '0.1.3' });
  assert.match(missing.join('\n'), /step install: did not run/);
});

test('stall: a traced call logs begin before it runs and end with its duration', () => {
  const log = new Logger();
  let now = 0;
  const clock = () => now;
  let ringDuring = null;
  const out = timed(log, 'tray.setContextMenu', () => { ringDuring = log.ring.map((e) => e.message); now += 4200; return 'ok'; }, { trace: true, clock });
  assert.equal(out, 'ok');
  assert.deepEqual(ringDuring, ['tray.setContextMenu: begin'], 'begin is on record before the call returns');
  assert.deepEqual(log.ring.map((e) => e.message), ['tray.setContextMenu: begin', 'tray.setContextMenu: end, 4200 ms']);
  assert.equal(log.ring[1].level, 'warn');
});

test('stall: an untraced fast call is silent; an untraced slow call logs its end; a throw is logged and rethrown', () => {
  const log = new Logger();
  let now = 0;
  const clock = () => now;
  timed(log, 'fast', () => { now += 5; }, { clock });
  assert.equal(log.ring.length, 0);
  timed(log, 'slow', () => { now += 80; }, { clock });
  assert.deepEqual(log.ring.map((e) => e.message), ['slow: end, 80 ms']);
  assert.throws(() => timed(log, 'bad', () => { throw new Error('boom'); }, { clock }), /boom/);
  assert.match(log.ring.at(-1).message, /bad: threw after 0 ms: boom/);
});

test('stall: lag monitor warns on a late tick, stays quiet on an on-time one, and is unref\'d and stoppable', () => {
  const log = new Logger();
  let now = 1000;
  let cb = null;
  let unrefd = false;
  let cleared = null;
  const handle = { unref() { unrefd = true; } };
  const mon = createLagMonitor(log, {
    intervalMs: 500, thresholdMs: 1000, clock: () => now,
    setTimer: (fn) => { cb = fn; return handle; },
    clearTimer: (h) => { cleared = h; },
  });
  mon.start();
  assert.equal(unrefd, true);
  now += 520; // 20 ms late: below threshold
  cb();
  assert.equal(log.ring.length, 0);
  now += 500 + 4200;
  cb();
  assert.equal(log.ring.length, 1);
  assert.equal(log.ring[0].level, 'warn');
  assert.equal(log.ring[0].message, 'main process stalled 4200 ms');
  mon.stop();
  assert.equal(cleared, handle);
});
