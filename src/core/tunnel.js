import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { baseSshOptions, guardedSpawn } from './exec.js';
import { probePort } from './proxy.js';
import { classifySshError } from './ssherror.js';
import { forgetChild, portOwner, recordChild } from './procs.js';

/**
 * Is 127.0.0.1:port free for ssh's -L to bind (BBR-109)? Binds it for a moment and lets go.
 * Resolves null when it is free, or { pid, cmd } (either may be null) when something else
 * holds it. Only EADDRINUSE means taken: any other bind error (a privileged test port, say)
 * is left for ssh to report. A real bind, not a read of the listen table, because only the
 * kernel knows whether a dual-stack [::]:port listener blocks 127.0.0.1:port.
 */
export function checkPortFree(port, { owner = portOwner } = {}) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err) => resolve(err.code === 'EADDRINUSE' ? (owner(port) ?? { pid: null, cmd: null }) : null));
    srv.listen({ host: '127.0.0.1', port, exclusive: true }, () => srv.close(() => resolve(null)));
  });
}

/** How long a restart waits for the ssh it signalled to exit and free the port before checking again. */
export const DYING_WAIT_MS = 3000;

let pdeathsigCache;
/**
 * Can `setpriv --pdeathsig` run here (util-linux)? Measured once by running it, not by
 * reading its help: a setpriv that cannot set the signal fails, and so does a missing one.
 */
export function setprivHasPdeathsig() {
  if (pdeathsigCache === undefined) {
    const r = spawnSync('setpriv', ['--pdeathsig', 'TERM', '--', 'true'], { stdio: 'ignore', timeout: 5000 });
    pdeathsigCache = r.status === 0;
  }
  return pdeathsigCache;
}

/**
 * The command that runs ssh. With `pdeathsig` the kernel sends ssh SIGTERM when the
 * app dies, however it dies (BBR-109). setpriv execs ssh, so the child's pid is ssh's own
 * and killChild() still signals ssh itself.
 */
export function tunnelCommand(sshBin, args, { pdeathsig }) {
  return pdeathsig ? ['setpriv', ['--pdeathsig', 'TERM', '--', sshBin, ...args]] : [sshBin, args];
}

/** Backoff after the Nth consecutive failure: 1s, 2s, 4s … capped at 30s. */
export function backoffMs(failures) {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1));
}

/** The ssh argv for the forward: 127.0.0.1:innerPort → remote 127.0.0.1:remotePort. */
export function tunnelArgs(cfg, remotePort) {
  return [
    ...baseSshOptions(cfg),
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    // Never let this become (or ride on) a ControlMaster: its lifetime is the tunnel's.
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-L', `127.0.0.1:${cfg.innerPort}:127.0.0.1:${remotePort}`,
    '--', cfg.host,
  ];
}

/**
 * Keeps one ssh -L forward alive. States: stopped → starting → up, and back
 * to "retrying" with backoff whenever ssh exits. A live ssh process is not
 * proof of a working forward, so "up" also requires the local port to accept.
 *
 * Events: "state" ({ state, detail }), "log" ({ level, message }).
 */
export class TunnelSupervisor extends EventEmitter {
  /**
   * `checkPort(port)` says whether the forward's local port is free (null) or held
   * ({ pid, cmd }); it may return the answer or a promise of it. `pdeathsig` is a
   * boolean or a function measuring it. `pidDir`, when set and pdeathsig is not
   * available, is where each live child is recorded for reapStaleTunnels().
   */
  constructor(cfg, {
    spawnImpl = guardedSpawn, sshBin = 'ssh', checkPort = checkPortFree, pdeathsig = setprivHasPdeathsig, pidDir = null,
  } = {}) {
    super();
    this.cfg = cfg;
    this.spawnImpl = spawnImpl;
    this.sshBin = sshBin;
    this.checkPort = checkPort;
    this.pdeathsigOpt = pdeathsig;
    this.pidDir = pidDir;
    /** Bumped whenever a pending port check stops being the current attempt. */
    this.attempt = 0;
    /** True while a port check is in flight, so start() does not begin a second attempt. */
    this.checking = false;
    /** The ssh killChild() signalled, until it exits. */
    this.dying = null;
    this.child = null;
    this.state = 'stopped';
    this.detail = '';
    this.failures = 0;
    this.remotePort = cfg.remotePort;
    this.timer = null;
    this.wanted = false;
    /**
     * The last exit's ssh failure when classifySshError recognised it ({ kind, text }), else null.
     * Kept across the retry's "starting" so the guidance does not flicker; cleared once the forward is up or stopped.
     */
    this.problem = null;
  }

  setState(state, detail = '') {
    if (state === this.state && detail === this.detail) return;
    this.state = state;
    this.detail = detail;
    this.emit('state', { state, detail });
  }

  log(level, message) {
    this.emit('log', { level, message });
  }

  start() {
    this.wanted = true;
    this.failures = 0;
    if (!this.child && !this.timer && !this.checking) this.spawnOnce();
  }

  get pdeathsig() {
    if (typeof this.pdeathsigOpt === 'function') this.pdeathsigOpt = Boolean(this.pdeathsigOpt());
    return this.pdeathsigOpt;
  }

  /** Point the forward at a different remote port (the relay moved). */
  retarget(remotePort) {
    if (remotePort === this.remotePort) return;
    this.log('info', `relay port changed ${this.remotePort} → ${remotePort}; restarting forward`);
    this.remotePort = remotePort;
    if (this.wanted) this.restart();
  }

  restart() {
    this.killChild();
    clearTimeout(this.timer);
    this.timer = null;
    if (this.wanted) this.spawnOnce();
  }

  /**
   * Start over now, as if freshly started (BBR-38): after a resume the forward
   * may sit on a dead TCP connection, and a retry may be waiting out a long
   * backoff. Forget the failure count, drop any pending retry and respawn.
   * Does nothing for a forward that is not wanted. Returns whether it acted.
   */
  kick() {
    if (!this.wanted) return false;
    this.failures = 0;
    this.restart();
    return true;
  }

  stop() {
    this.wanted = false;
    this.attempt++;
    this.checking = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.killChild();
    this.problem = null;
    this.setState('stopped');
  }

  killChild() {
    const child = this.child;
    if (!child) return;
    this.child = null;
    child.removeAllListeners('exit');
    if (child.recorded) child.once('exit', () => forgetChild(this.pidDir, child.pid));
    // Until it has exited, the ssh we signalled may still hold the port: a restart waits for it (afterCheck).
    this.dying = child;
    child.once('exit', () => { if (this.dying === child) this.dying = null; });
    // Signal only the process we spawned, by its own handle.
    child.kill('SIGTERM');
  }

  /**
   * The port is held while our own just-signalled ssh is still exiting (a restart, kick or
   * retarget): wait for it to go, at most `DYING_WAIT_MS`, and check again. Not a failure.
   */
  waitForDying(attempt) {
    const dying = this.dying;
    this.dying = null;
    this.checking = true;
    let timer = null;
    const again = () => {
      clearTimeout(timer);
      dying.off('exit', again);
      if (attempt !== this.attempt || !this.wanted) return;
      this.spawnOnce();
    };
    dying.once('exit', again);
    timer = setTimeout(again, DYING_WAIT_MS);
  }

  spawnOnce() {
    this.timer = null;
    const attempt = ++this.attempt;
    this.checking = false;
    this.setState('starting', `ssh ${this.cfg.host} -L ${this.cfg.innerPort}→${this.remotePort}`);
    // Never spawn onto a port someone else holds (BBR-109): ssh would fail its bind, while the
    // other listener answered the "up" probe and reset the backoff.
    let held;
    try { held = this.checkPort(this.cfg.innerPort); } catch { held = null; }
    if (held && typeof held.then === 'function') {
      this.checking = true;
      held.then((h) => h, () => null).then((h) => {
        if (attempt !== this.attempt || !this.wanted) return; // stopped or restarted meanwhile
        this.checking = false;
        this.afterCheck(h, attempt);
      });
      return;
    }
    this.afterCheck(held, attempt);
  }

  afterCheck(held, attempt) {
    if (held && this.dying) {
      this.waitForDying(attempt);
      return;
    }
    if (held) {
      this.portInUse(held);
      return;
    }
    const args = tunnelArgs(this.cfg, this.remotePort);
    const pdeathsig = this.pdeathsig;
    const [cmd, argv] = tunnelCommand(this.sshBin, args, { pdeathsig });
    let child;
    try {
      child = this.spawnImpl(cmd, argv, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      this.onExit(null, null, String(err));
      return;
    }
    this.child = child;
    if (this.pidDir && !pdeathsig && child.pid) {
      recordChild(this.pidDir, { pid: child.pid, ownerPid: process.pid, argv: [cmd, ...argv] });
      child.recorded = true;
      child.once('exit', () => forgetChild(this.pidDir, child.pid));
    }
    let stderr = '';
    child.stderr?.on('data', (d) => {
      const text = String(d);
      stderr = (stderr + text).slice(-4000);
      for (const line of text.split('\n')) if (line.trim()) this.log('warn', `ssh: ${line.trim()}`);
    });
    child.on('error', (err) => { stderr += String(err); });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.onExit(code, signal, stderr);
    });
    this.confirmUp(child);
  }

  async confirmUp(child) {
    // ssh has no "forward ready" signal; poll the forward's local port for as long as this ssh lives
    // (a slow login must not leave the state stuck at "unknown").
    for (let i = 0; this.child === child; i++) {
      if (await probePort(this.cfg.innerPort, { timeoutMs: 500 })) {
        if (this.child !== child) return;
        this.failures = 0;
        this.problem = null;
        this.setState('up', `127.0.0.1:${this.cfg.innerPort} → ${this.cfg.host}:${this.remotePort}`);
        this.log('info', `tunnel up (ssh pid ${child.pid})`);
        return;
      }
      if (i === 20) this.setState('unknown', 'ssh is running but the forward port does not answer yet');
      await new Promise((r) => setTimeout(r, i < 20 ? 500 : 2000));
    }
  }

  /** The forward's local port is held by another process: a failure like any other, so the backoff grows. */
  portInUse({ pid = null, cmd = null } = {}) {
    this.failures++;
    const port = this.cfg.innerPort;
    const who = pid ? ` by pid ${pid}${cmd ? ` (${cmd})` : ''}` : ' by another process';
    const text = `The tunnel's local port 127.0.0.1:${port} is already in use${who}, perhaps a tunnel left over from an earlier run. Stop that process; the tunnel retries on its own.`;
    this.problem = { kind: 'port-in-use', text };
    const wait = backoffMs(this.failures);
    this.setState('retrying', `${text} — retry in ${Math.round(wait / 1000)}s`);
    this.log('error', `tunnel not started: 127.0.0.1:${port} is already in use${who}`);
    this.timer = setTimeout(() => this.spawnOnce(), wait);
  }

  onExit(code, signal, stderr) {
    if (!this.wanted) return;
    this.failures++;
    // The detail carries what to do (BBR-46); the log keeps the line ssh printed.
    const c = classifySshError(stderr, { host: this.cfg.host });
    this.problem = c.kind === 'unknown' ? null : { kind: c.kind, text: c.text };
    const why = signal ? `signal ${signal}` : `exit ${code}`;
    const wait = backoffMs(this.failures);
    this.setState('retrying', `${why}${c.text ? `: ${c.text}` : ''} — retry in ${Math.round(wait / 1000)}s`);
    this.log('error', `tunnel ended (${why})${c.line ? `: ${c.line}` : ''}`);
    this.timer = setTimeout(() => this.spawnOnce(), wait);
  }
}
