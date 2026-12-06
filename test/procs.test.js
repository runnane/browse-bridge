import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listeningInodes, portOwner, readCmdline, readPpid, reapStaleTunnels, tunnelPidDir } from '../src/core/procs.js';
import { setprivHasPdeathsig } from '../src/core/tunnel.js';

const here = dirname(fileURLToPath(import.meta.url));

/** A fake filesystem over a { path: contents } map; a directory is an array of names. */
function fakeFs(files) {
  const missing = (p) => Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
  return {
    files,
    readFile: (p) => { if (typeof files[p] !== 'string') throw missing(p); return files[p]; },
    readdir: (p) => { if (!Array.isArray(files[p])) throw missing(p); return [...files[p]]; },
    readlink: (p) => { if (typeof files[p] !== 'string') throw missing(p); return files[p]; },
    writeFile: (p, d) => { files[p] = String(d); },
    mkdir: () => {},
    unlink: (p) => {
      if (!(p in files)) throw missing(p);
      delete files[p];
      const dir = dirname(p);
      if (Array.isArray(files[dir])) files[dir] = files[dir].filter((n) => n !== p.slice(dir.length + 1));
    },
  };
}

const TCP_HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
// 19989 = 0x4E15. One LISTEN on 127.0.0.1:19989 (inode 777), one ESTABLISHED on the same port (inode 778, not a listener).
const TCP = `${TCP_HEAD}   0: 0100007F:4E15 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 777 1 0000000000000000 100 0 0 10 0
   1: 0100007F:4E15 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 778 1 0000000000000000 20 4 30 10 -1
`;
const TCP6 = `${TCP_HEAD}   0: 00000000000000000000000000000000:4E17 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 999 1 0000000000000000 100 0 0 10 0
`;

test('procs: the owner of a listening port is read from /proc/net and the fds that hold its socket', () => {
  const fs = fakeFs({
    '/proc/net/tcp': TCP,
    '/proc/net/tcp6': TCP6,
    '/proc': ['1', 'self', '4242', '5000'],
    '/proc/1/fd': [],
    '/proc/4242/fd': ['0', '3'],
    '/proc/4242/fd/0': '/dev/null',
    '/proc/4242/fd/3': 'socket:[777]',
    '/proc/4242/comm': 'ssh\n',
    '/proc/5000/fd': ['3'],
    '/proc/5000/fd/3': 'socket:[778]',
  });
  assert.deepEqual([...listeningInodes(19989, fs)], ['777'], 'LISTEN rows only');
  assert.deepEqual([...listeningInodes(19991, fs)], ['999'], 'tcp6 too');
  assert.deepEqual(portOwner(19989, fs), { pid: 4242, cmd: 'ssh' });
  assert.equal(portOwner(19991, fs), null, 'a listener whose holder is not readable is not named');
  assert.equal(portOwner(20001, fs), null, 'nothing listens');
  assert.equal(portOwner(19989, fakeFs({})), null, 'no /proc at all is not an error');
});

test('procs: the real /proc names this process as the owner of its own listener', async (t) => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen({ host: '127.0.0.1', port: 0 }, r));
  t.after(() => srv.close());
  const owner = portOwner(srv.address().port);
  assert.equal(owner?.pid, process.pid);
  assert.equal(readPpid(process.pid), process.ppid);
});

test('procs: cmdline and ppid parse the kernel\'s formats, and a gone pid is null', () => {
  const fs = fakeFs({
    '/proc/7/cmdline': 'ssh\0-N\0--\0dev004\0',
    '/proc/7/stat': '7 (ss h) (x)) S 1234 7 7 0 -1 4194560 0 0 0 0\n',
  });
  assert.deepEqual(readCmdline(7, fs), ['ssh', '-N', '--', 'dev004']);
  assert.equal(readPpid(7, fs), 1234, 'the name may contain spaces and parentheses');
  assert.equal(readCmdline(8, fs), null);
  assert.equal(readPpid(8, fs), null);
});

test('procs: the pid-record directory is under XDG_RUNTIME_DIR, and there is none without it', () => {
  assert.equal(tunnelPidDir({ XDG_RUNTIME_DIR: '/run/user/1000' }), '/run/user/1000/browse-bridge');
  assert.equal(tunnelPidDir({}), null);
});

test('procs: startup reaping signals an orphaned recorded tunnel by pid, and only when its argv still matches (BBR-109)', () => {
  const D = '/run/user/1000/browse-bridge';
  const argv = ['ssh', '-o', 'BatchMode=yes', '-N', '-L', '127.0.0.1:19989:127.0.0.1:29988', '--', 'dev004'];
  const rec = (pid, ownerPid, a = argv) => JSON.stringify({ pid, ownerPid, argv: a });
  const fs = fakeFs({
    [D]: ['tunnel-101.json', 'tunnel-102.json', 'tunnel-103.json', 'tunnel-104.json', 'tunnel-105.json', 'tunnel-106.json', 'notes.txt'],
    // 101: orphaned (re-parented to 1), same argv → signalled.
    [`${D}/tunnel-101.json`]: rec(101, 50),
    '/proc/101/cmdline': `${argv.join('\0')}\0`,
    '/proc/101/stat': '101 (ssh) S 1 101 101 0',
    // 102: the pid was reused by something else → left alone, record dropped.
    [`${D}/tunnel-102.json`]: rec(102, 50),
    '/proc/102/cmdline': 'ssh\0-N\0--\0other\0',
    '/proc/102/stat': '102 (ssh) S 1 102 102 0',
    // 103: gone → record dropped.
    [`${D}/tunnel-103.json`]: rec(103, 50),
    // 104: still the child of its live app → left alone, record kept.
    [`${D}/tunnel-104.json`]: rec(104, 60),
    '/proc/104/cmdline': `${argv.join('\0')}\0`,
    '/proc/104/stat': '104 (ssh) S 60 104 104 0',
    // 105: unreadable record → dropped.
    [`${D}/tunnel-105.json`]: '{not json',
    // 106: same argv but one argument longer → left alone.
    [`${D}/tunnel-106.json`]: rec(106, 50),
    '/proc/106/cmdline': `${[...argv, 'x'].join('\0')}\0`,
    '/proc/106/stat': '106 (ssh) S 1 106 106 0',
    [`${D}/notes.txt`]: 'not ours',
  });
  const signals = [];
  const logs = [];
  const reaped = reapStaleTunnels(D, { fs, kill: (pid, sig) => signals.push([pid, sig]), log: (m) => logs.push(m) });
  assert.deepEqual(signals, [[101, 'SIGTERM']], 'only the orphan whose argv matches exactly');
  assert.deepEqual(reaped, [101]);
  assert.deepEqual(fs.files[D].sort(), ['notes.txt', 'tunnel-104.json'], 'records of the reaped, the reused, the gone and the unreadable are dropped');
  assert.ok(logs.some((m) => m.includes('pid 101')), logs.join('\n'));
  assert.deepEqual(reapStaleTunnels('/nowhere', { fs, kill: () => assert.fail('nothing to kill') }), []);
});

test('tunnel: a SIGKILLed parent takes its ssh child with it (BBR-109)', { timeout: 30_000 }, async (t) => {
  if (!setprivHasPdeathsig()) {
    // Not silent: the fallback (pid records, reaped at startup) is what covers this machine.
    t.skip('setpriv --pdeathsig is not available here; the pid-record fallback covers this case');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'bb-pdeath-'));
  // The stub stands in for ssh: it records its pid and becomes a sleep that ends on its own.
  const stub = join(dir, 'stub-ssh');
  const pidFile = join(dir, 'pid');
  writeFileSync(stub, '#!/bin/sh\necho $$ > "$BB_STUB_PIDFILE"\nexec sleep 47\n');
  chmodSync(stub, 0o755);
  const free = net.createServer();
  await new Promise((r) => free.listen({ host: '127.0.0.1', port: 0 }, r));
  const port = free.address().port;
  await new Promise((r) => free.close(r));

  const parent = spawn(process.execPath, [join(here, 'support/tunnel-parent.js'), stub, String(port)], {
    env: { ...process.env, BB_STUB_PIDFILE: pidFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  parent.stdout.on('data', (d) => { out += d; });
  parent.stderr.on('data', (d) => { err += d; });
  const parentGone = new Promise((r) => parent.once('exit', r));
  let childPid = null;
  t.after(async () => {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    // Never leave the stub behind (e.g. under a mutation): signal it by its pid, only while it is still our sleep.
    if (childPid && readCmdline(childPid)?.join(' ') === 'sleep 47') process.kill(childPid, 'SIGKILL');
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 200 && !/child \d+/.test(out); i++) await sleep(25);
  const m = /child (\d+) pdeathsig (\w+)/.exec(out);
  assert.ok(m, `the parent spawned the tunnel: ${out}${err}`);
  childPid = Number(m[1]);
  assert.equal(m[2], 'true');
  for (let i = 0; i < 200 && !readFileSafe(pidFile); i++) await sleep(25);
  assert.equal(Number(readFileSafe(pidFile)), childPid, 'setpriv execs the command, so the child handle\'s pid is the stub\'s own (killChild signals it)');
  for (let i = 0; i < 200 && readCmdline(childPid)?.[0] !== 'sleep'; i++) await sleep(25);
  assert.deepEqual(readCmdline(childPid), ['sleep', '47']);

  parent.kill('SIGKILL');
  await parentGone;
  let alive = true;
  for (let i = 0; i < 200 && alive; i++) {
    alive = isAlive(childPid);
    if (alive) await sleep(25);
  }
  assert.equal(alive, false, 'the ssh child exited when its parent was SIGKILLed');
});

function readFileSafe(p) {
  try { return readFileSync(p, 'utf8').trim(); } catch { return ''; }
}

/** Alive means running: gone (ESRCH) and a zombie awaiting its reaper both count as exited. */
function isAlive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  const stat = readFileSafe(`/proc/${pid}/stat`);
  return !/^\d+ \(.*\) Z /.test(stat);
}
