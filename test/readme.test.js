import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

test('readme: the development commands use the gate the manifest names', () => {
  const manifest = JSON.parse(readFileSync(new URL('../.agents/repo.json', import.meta.url), 'utf8'));
  assert.ok(readme.includes(manifest.gates.all), `README Development should show "${manifest.gates.all}"`);
  assert.ok(!/\bpnpm gates\b/.test(readme), 'README still says "pnpm gates"; this repo has no pnpm');
});

test('readme: the AppImage install checks the download against SHA256SUMS before running it (BBR-74)', () => {
  const lines = readme.split('\n');
  const check = lines.findIndex((l) => /^sha256sum -c SHA256SUMS\b/.test(l));
  assert.ok(check >= 0, 'README Install has no "sha256sum -c SHA256SUMS" step');
  const run = lines.findIndex((l) => l.startsWith('./browse-bridge-x86_64.AppImage'));
  assert.ok(run > check, 'README must run the AppImage after the checksum step');
});
