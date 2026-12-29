import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { checkReleaseTag, checkTagOnMain } from '../scripts/check-release-tag.js';
import { checkSmoke } from '../scripts/check-smoke.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const gates = readFileSync(new URL('../.github/workflows/gates.yml', import.meta.url), 'utf8');

test('tag guard: v + version passes', () => {
  assert.equal(checkReleaseTag('v1.2.3', '1.2.3').ok, true);
  assert.equal(checkReleaseTag('v0.1.0-rc.1', '0.1.0-rc.1').ok, true);
});

test('tag guard: a different version, a missing v, a double v and an empty tag all fail', () => {
  assert.equal(checkReleaseTag('v1.2.4', '1.2.3').ok, false);
  assert.equal(checkReleaseTag('1.2.3', '1.2.3').ok, false);
  assert.equal(checkReleaseTag('vv1.2.3', '1.2.3').ok, false);
  assert.equal(checkReleaseTag('v1.2.3 ', '1.2.3').ok, false);
  assert.equal(checkReleaseTag('', '1.2.3').ok, false);
  assert.equal(checkReleaseTag(undefined, '1.2.3').ok, false);
  assert.equal(checkReleaseTag('v1.2.3', '').ok, false);
});

test('tag on main: a tag push whose commit is not on main fails', () => {
  const r = checkTagOnMain({ isTagPush: true, isAncestor: () => false });
  assert.equal(r.ok, false);
  assert.equal(r.skipped, false);
  assert.match(r.message, /not an ancestor of origin\/main/);
});

test('tag on main: a tag push whose commit is on main passes', () => {
  const r = checkTagOnMain({ isTagPush: true, isAncestor: () => true });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, false);
});

test('tag on main: not a tag push (a PR dry run) skips the check and never asks for ancestry', () => {
  let asked = false;
  const r = checkTagOnMain({ isTagPush: false, isAncestor: () => { asked = true; return false; } });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, true);
  assert.equal(asked, false);
});

test('release workflow: the guard job checks out full history for the ancestry check', () => {
  const guard = release.slice(release.indexOf('  guard:'), release.indexOf('  gates:'));
  assert.match(guard, /fetch-depth: 0/);
});

/**
 * Run the tag guard CLI on the version check alone. The gates also run inside the
 * release workflow on a tag push (BBR-84), where the runner sets GITHUB_REF_TYPE=tag
 * and GITHUB_SHA: inherited, they turn on the main-ancestry check, which fails on
 * the gates job's shallow checkout (no origin/main). That check has its own tests above.
 */
const runTagGuard = (tag, base = process.env) => {
  const env = { ...base };
  delete env.GITHUB_REF_TYPE;
  delete env.GITHUB_SHA;
  try {
    execFileSync(process.execPath, ['scripts/check-release-tag.js', tag], { stdio: 'pipe', env });
    return 0;
  } catch (e) {
    return e.status;
  }
};

test('tag guard CLI: exits 0 for this package.json version and 1 for another', () => {
  assert.equal(runTagGuard(`v${pkg.version}`), 0);
  assert.equal(runTagGuard(`v${pkg.version}.1`), 1);
});

test('tag guard CLI test: a tag-push environment does not reach the version check (BBR-84)', () => {
  // What the release workflow's gates job inherits on a tag push, with a commit no main has.
  const tagPush = { ...process.env, GITHUB_REF_TYPE: 'tag', GITHUB_SHA: '0'.repeat(40) };
  assert.equal(runTagGuard(`v${pkg.version}`, tagPush), 0);
});

test('smoke check: clean output showing the version passes', () => {
  assert.equal(checkSmoke({ errors: [], dialogs: { about: 'browse-bridge 1.2.3' } }, '1.2.3').ok, true);
});

test('smoke check: errors, a wrong or missing about, and a non-object all fail', () => {
  assert.equal(checkSmoke({ errors: ['boom'], dialogs: { about: '1.2.3' } }, '1.2.3').ok, false);
  assert.equal(checkSmoke({ dialogs: { about: '1.2.3' } }, '1.2.3').ok, false);
  assert.equal(checkSmoke({ errors: [], dialogs: { about: '1.2.2' } }, '1.2.3').ok, false);
  assert.equal(checkSmoke({ errors: [], dialogs: {} }, '1.2.3').ok, false);
  assert.equal(checkSmoke(null, '1.2.3').ok, false);
});

test('release workflow: reuses the gates workflow, which is callable', () => {
  assert.match(gates, /^\s*workflow_call:/m);
  assert.match(release, /uses: \.\/\.github\/workflows\/gates\.yml/);
});

test('release workflow: every run downloads the release files as publish does and checks them, before publish (BBR-112)', () => {
  const job = (name) => {
    const m = release.match(new RegExp(`^  ${name}:\\n((?:    .*\\n|\\s*\\n)*)`, 'm'));
    assert.ok(m, `job ${name} exists`);
    return m[1];
  };
  const verify = job('verify-release-files');
  const publish = job('publish');
  assert.match(verify, /^    needs: \[build, build-windows\]$/m);
  assert.doesNotMatch(verify, /^    if:/m, 'runs on the PR dry run too');
  assert.match(publish, /^    needs: verify-release-files$/m);
  const download = (body) => body.match(/uses: (actions\/download-artifact@[0-9a-f]{40})/)?.[1];
  assert.ok(download(verify), 'verify uses a pinned download-artifact');
  assert.equal(download(verify), download(publish), 'the same download-artifact as publish');
  for (const body of [verify, publish]) {
    assert.match(body, /pattern: release-files\*\n\s+merge-multiple: true/);
    assert.match(body, /cat \S*SHA256SUMS-windows >> \S*SHA256SUMS\n/, 'one SHA256SUMS covers both builds');
  }
  assert.match(verify, /sha256sum --check --strict SHA256SUMS/);
});

test('release workflow: publishing is gated to a v* tag push, and only the publish job can write', () => {
  assert.match(release, /if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.equal((release.match(/contents: write/g) ?? []).length, 1);
  assert.match(release, /^permissions:\n  contents: read/m);
});

test('release workflow: the Windows exes and their update feed are published (BBR-116)', () => {
  const create = release.slice(release.indexOf('gh release create'));
  for (const f of ['release/*.exe ', 'release/*.exe.blockmap', 'release/latest.yml', 'release/latest-linux.yml', 'release/*.AppImage']) {
    assert.ok(create.includes(f), `${f} is uploaded`);
  }
  assert.equal(pkg.build.nsis.artifactName, 'browse-bridge-setup-${version}-${arch}.${ext}');
  assert.equal(pkg.build.portable.artifactName, 'browse-bridge-portable-${version}-${arch}.${ext}');
  // A fixed unpack directory is deleted by a second launch while the first still runs from it.
  assert.equal(pkg.build.portable.unpackDirName, false);
});

test('windows: main sets the app id the installer gives the shortcut (BBR-116)', () => {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.equal(/setAppUserModelId\('([^']+)'\)/.exec(main)?.[1], pkg.build.appId);
});
