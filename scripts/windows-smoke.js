// Runs the built Windows exes on a Windows machine (BBR-116; release.yml's build-windows job):
// the portable exe renders, the setup exe installs silently and its app renders, start at login
// is written the way Windows reads it, an update from a loopback feed installs on quit, and the
// uninstaller removes the app and its login item. Any failure exits non-zero.
//
// It installs into, and removes from, the current user's profile: for a throwaway runner only,
// so it refuses to run without CI set.
//
//   node scripts/windows-smoke.js <dist> <dist of a newer version> <out dir>
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join, resolve } from 'node:path';
import { checkSmoke } from './check-smoke.js';

if (process.platform !== 'win32' || !process.env.CI) {
  console.error('windows-smoke.js installs and uninstalls the app: it runs only on a Windows CI runner');
  process.exit(2);
}

const [dist, distNext, out] = process.argv.slice(2).map((p) => resolve(p));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const APP_ID = pkg.build.appId;
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const installDir = join(process.env.LOCALAPPDATA, 'Programs', 'browse-bridge');
const installed = join(installDir, 'browse-bridge.exe');
const shortcut = join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'browse-bridge.lnk');
const appData = join(process.env.APPDATA, 'browse-bridge');
const appLog = join(appData, 'logs', 'app.log');

function assert(ok, message) {
  if (!ok) throw new Error(message);
  console.log(`ok: ${message}`);
}

/** The one exe in `dir` whose name starts with `prefix`. */
function exe(dir, prefix) {
  const found = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.exe'));
  if (found.length !== 1) throw new Error(`expected one ${prefix}*.exe in ${dir}, found ${found.length}`);
  return join(dir, found[0]);
}

const versionOf = (dir) => /-(\d+\.\d+\.\d+.*)-x64\.exe$/.exec(basename(exe(dir, 'browse-bridge-setup-')))[1];

/** Run to the end; a hang is killed by the pid we started and is a failure. */
function runToEnd(file, args = [], env = {}, timeoutMs = 180_000) {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { env: { ...process.env, ...env }, stdio: 'inherit' });
    const timer = setTimeout(() => {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
      fail(new Error(`${basename(file)} did not finish in ${timeoutMs / 1000} s`));
    }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); fail(err); });
    child.on('exit', (code) => { clearTimeout(timer); done(code); });
  });
}

async function until(what, test, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (test()) { console.log(`ok: ${what}`); return; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out waiting: ${what}`);
}

async function render(name, file, version) {
  const prefix = join(out, name);
  const code = await runToEnd(file, [], { BB_SMOKE_OUT: prefix });
  assert(code === 0, `${name}: exit code 0 (got ${code})`);
  const r = checkSmoke(JSON.parse(readFileSync(`${prefix}.json`, 'utf8')), version);
  assert(r.ok, `${name}: renders and About shows ${version}${r.ok ? '' : `: ${r.problems.join('; ')}`}`);
}

function regValue(key, name) {
  const r = spawnSync('reg', ['query', key, '/v', name], { encoding: 'utf8' });
  return r.status === 0 ? /REG_SZ\s+(.*?)\r?\n/.exec(r.stdout)?.[1] ?? null : null;
}

function productVersion(file) {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', '(Get-Item -LiteralPath $env:BB_FILE).VersionInfo.ProductVersion'], { encoding: 'utf8', env: { ...process.env, BB_FILE: file } });
  return r.stdout.trim();
}

const readLog = () => (existsSync(appLog) ? readFileSync(appLog, 'utf8') : '');

async function main() {
  const version = versionOf(dist);
  const next = versionOf(distNext);
  mkdirSync(out, { recursive: true });
  mkdirSync(appData, { recursive: true });
  writeFileSync(join(appData, 'config.json'), JSON.stringify({
    hosts: [1, 2].map((n) => ({ id: `smoke-${n}`, name: `Smoke ${n}`, host: `smoke@${n}.invalid`, autoConnect: false })),
  }));

  assert(readFileSync(join(dist, 'latest.yml'), 'utf8').includes(`path: ${basename(exe(dist, 'browse-bridge-setup-'))}`), 'latest.yml names the setup exe, not the portable one');
  await render('portable', exe(dist, 'browse-bridge-portable-'), version);

  assert(await runToEnd(exe(dist, 'browse-bridge-setup-'), ['/S']) === 0, 'the setup exe installs silently');
  assert(existsSync(installed), `installed at ${installed}`);
  assert(existsSync(shortcut), 'a Start menu shortcut exists');
  assert(existsSync(join(installDir, 'resources', 'app-update.yml')), 'the installed app knows its update feed');
  await render('installed', installed, version);

  // A real start, with the tray. An existing login item is rewritten at start-up in the current form,
  // so planting one without --hidden shows both that it is read and what is written.
  spawnSync('reg', ['add', RUN_KEY, '/v', APP_ID, '/t', 'REG_SZ', '/d', `"${installed}"`, '/f']);
  const before = readLog().length;
  const app = spawn(installed, [], { stdio: 'inherit' });
  try {
    await until('the app starts with its tray', () => /\[app\] started /.test(readLog().slice(before)), 60_000);
    await until('start at login names the exe with --hidden', () => [`"${installed}" --hidden`, `${installed} --hidden`].includes(regValue(RUN_KEY, APP_ID)), 20_000);
    assert(app.exitCode === null, 'the app is still running');
  } finally {
    spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F']);
  }
  const started = readLog().slice(before);
  assert(!/ ERROR /.test(started), `no error in the log of that start${/ ERROR /.test(started) ? `:\n${started}` : ''}`);

  // The update path every installed copy will take: check, download, clean quit, install on quit.
  const feed = createServer((req, res) => {
    const file = join(distNext, basename(new URL(req.url, 'http://x').pathname));
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-length': statSync(file).size });
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => feed.listen(0, '127.0.0.1', r));
  const code = await runToEnd(installed, [], { BB_UPDATE_FEED_URL: `http://127.0.0.1:${feed.address().port}/`, BB_UPDATE_E2E_QUIT: '1' });
  assert(code === 0, `the updating app quits cleanly (got ${code})`);
  await until(`the installed app is now ${next}`, () => existsSync(installed) && productVersion(installed).startsWith(next));
  feed.closeAllConnections();
  feed.close();
  const uninstaller = join(installDir, 'Uninstall browse-bridge.exe');
  // The installer writes the uninstall entry last; the exe alone may appear before it is finished.
  await until('the update has finished', () => existsSync(uninstaller) && existsSync(shortcut));
  await new Promise((r) => setTimeout(r, 5000));
  await render('updated', installed, next);
  assert(regValue(RUN_KEY, APP_ID) !== null, 'an update keeps start at login');

  // The uninstaller copies itself aside and returns at once.
  await runToEnd(uninstaller, ['/S']);
  await until('uninstalled', () => !existsSync(installed) && !existsSync(shortcut));
  await until('the uninstaller removed start at login', () => regValue(RUN_KEY, APP_ID) === null, 20_000);
}

main().then(() => process.exit(0), (err) => {
  console.error(`windows smoke failed: ${err.message}`);
  console.error(`--- app.log ---\n${readLog()}`);
  process.exit(1);
});
