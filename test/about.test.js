import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXTENSION_URL, LINKS, REPO_URL, aboutInfo, isStoreUrl, linkUrl, splitStoreLinks } from '../src/core/about.js';

test('about: the repository link is the project on GitHub', () => {
  assert.equal(REPO_URL, 'https://github.com/runnane/browse-bridge');
  assert.equal(linkUrl('repo'), 'https://github.com/runnane/browse-bridge');
  assert.equal(linkUrl('issues'), 'https://github.com/runnane/browse-bridge/issues');
  assert.equal(linkUrl('browseIssues'), 'https://github.com/anomalyco/browse/issues');
});

test('about: only a listed key opens anything — never a URL, an inherited name or a non-string', () => {
  for (const key of [
    'https://example.invalid/', REPO_URL, 'file:///etc/passwd', 'constructor', '__proto__', 'toString', 'hasOwnProperty',
    '', 'REPO', ' repo', undefined, null, 1, ['repo'], { toString: () => 'repo' },
  ]) {
    assert.equal(linkUrl(key), null, `key ${JSON.stringify(String(key))} must open nothing`);
  }
});

test('about: every link is https and the allowlist cannot be extended at run time', () => {
  const { extension, ...rest } = LINKS;
  assert.equal(isStoreUrl(extension.url), true);
  for (const [key, { url }] of Object.entries(rest)) assert.match(url, /^https:\/\/github\.com\//, key);
  assert.ok(Object.isFrozen(LINKS));
  assert.throws(() => { 'use strict'; LINKS.evil = { url: 'https://example.invalid/' }; });
  assert.equal(linkUrl('evil'), null);
});

test('about: the dialog data names the running version, the licence and every link', () => {
  const info = aboutInfo({ version: '0.1.0+3 1b86d65' });
  assert.equal(info.name, 'browse-bridge');
  assert.equal(info.version, '0.1.0+3 1b86d65');
  assert.deepEqual(info.links.map((l) => l.key), Object.keys(LINKS));
  assert.equal(info.links.find((l) => l.key === 'repo').url, REPO_URL);
  assert.equal(aboutInfo().version, 'unknown');
  // The licence named in the dialog is the one the repo ships.
  assert.equal(info.license, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).license);
  assert.match(readFileSync(new URL('../LICENSE', import.meta.url), 'utf8'), /^MIT License/);
});

test('about: the window offers only link keys main knows, and shows no URL of its own', () => {
  const html = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  const keys = [...html.matchAll(/data-link="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.includes('repo'), 'the About dialog links the repository');
  for (const k of keys) assert.notEqual(linkUrl(k), null, `data-link="${k}" is not in LINKS`);
  // A real href would navigate the app window itself; links go through main.
  assert.doesNotMatch(html, /<a\s[^>]*href=/i);
});

const page = () => readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
const helpOf = (html) => html.slice(html.indexOf('<dialog id="helpDialog"'), html.indexOf('</dialog>', html.indexOf('<dialog id="helpDialog"')));

// BBR-118: a user without the extension must be able to get it from the pairing dialog and from Help.
test('extension link: one URL, offered in the pairing dialog (with Copy), in Help and in the README', () => {
  assert.equal(EXTENSION_URL, 'https://chromewebstore.google.com/detail/mfnicocicmmlkpjnaffgihfjhdgjkdjg');
  assert.equal(linkUrl('extension'), EXTENSION_URL);
  const html = page();
  const at = html.indexOf('<dialog id="pairDialog"');
  const pair = html.slice(at, html.indexOf('</dialog>', at));
  assert.match(pair, /^<dialog id="pairDialog" class="info">/, 'the body scrolls, so Close stays reachable in a small window');
  const firstStep = pair.slice(pair.indexOf('<li>'), pair.indexOf('</li>'));
  assert.match(firstStep, /<button class="link" data-link="extension">/, 'the pairing dialog starts with the install link');
  assert.match(firstStep, /id="btnCopyExtension"/, 'the install step has Copy');
  assert.match(helpOf(html), /<button class="link" data-link="extension">/, 'the Help step links the extension');
  const renderer = readFileSync(new URL('../src/ui/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /\$\('btnCopyExtension'\)\.onclick = \(\) => bridge\.copy\(EXTENSION_URL\);/);
  assert.doesNotMatch(html + renderer, /mfnicocicmmlkpjnaffgihfjhdgjkdjg/, 'the page takes the URL from the constant');
  assert.ok(readFileSync(new URL('../README.md', import.meta.url), 'utf8').includes(`(${EXTENSION_URL})`), 'the README links the same page');
});

test('help: every state the app shows is explained, under the label the app shows it with', async () => {
  const { OVERALL } = await import('../src/core/controller.js');
  const help = helpOf(page());
  const states = Object.fromEntries([...help.matchAll(/<dt data-state="([^"]+)">([^<]+)<\/dt>/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(Object.keys(states).sort(), Object.keys(OVERALL).sort());
  for (const [k, label] of Object.entries(states)) assert.equal(label, OVERALL[k], k);
});

test('help: every control it tells you to click exists under that name outside the help', () => {
  const html = page();
  const help = helpOf(html);
  const rest = html.replace(help, '');
  const named = new Set([...help.matchAll(/<b>([^<]+)<\/b>/g)].map((m) => m[1]));
  // Words the help puts in bold that are not this window's controls: the extension's own UI, tab names (data-tab), states.
  const elsewhere = new Set(['Connected', 'advanced', 'Pair with a code', 'browse', 'OpenCode Browse', 'Status', 'Traffic', 'Log', 'Settings', 'Quit', 'Connect']);
  const unchecked = [...named].filter((n) => !elsewhere.has(n));
  assert.ok(unchecked.includes('Set Up Host') && unchecked.includes('Pair Browser…'), 'the toolbar names are checked');
  // A button reads ">Name<"; a form field's label reads ">Name:<".
  for (const n of unchecked) assert.ok(rest.includes(`>${n}<`) || rest.includes(`>${n}:<`), `the help names "${n}", which no control outside it is labelled`);
  for (const tab of ['Status', 'Traffic', 'Log', 'Settings']) assert.match(rest, new RegExp(`role="tab"[^>]*>${tab}<`));
});

// BBR-104: browse 0.1.5's own next step, as its binary prints it; the extension id is spliced in at run time.
const STORE = 'https://chromewebstore.google.com/detail/abcdefghijklmnopabcdefghijklmnop';
const NEXT_STEP = `No browser has connected to browse yet. Add the browse extension from ${STORE} (if it's already added, open that browser), then run \`browse install\` to pair it, or \`browse pair\` for a code to enter in the extension.`;

test('next step: the Web Store URL in browse\'s text becomes its own link segment, the rest stays text', () => {
  const segs = splitStoreLinks(NEXT_STEP);
  assert.deepEqual(segs.filter((s) => s.url).map((s) => s.url), [STORE]);
  assert.equal(segs[0].text, 'No browser has connected to browse yet. Add the browse extension from ');
  assert.equal(segs.map((s) => s.text ?? s.url).join(''), NEXT_STEP);
});

test('next step: a sentence\'s full stop after the URL is not part of the link', () => {
  assert.deepEqual(splitStoreLinks(`Add it from ${STORE}.`), [{ text: 'Add it from ' }, { url: STORE }, { text: '.' }]);
  assert.deepEqual(splitStoreLinks(`${STORE}/name/id`), [{ url: `${STORE}/name/id` }]);
});

test('next step: text without a Web Store URL, or no text, has no link', () => {
  assert.deepEqual(splitStoreLinks('The paired browser is reconnecting; try again in a few seconds.'), [{ text: 'The paired browser is reconnecting; try again in a few seconds.' }]);
  assert.deepEqual(splitStoreLinks('see https://example.invalid/detail/x'), [{ text: 'see https://example.invalid/detail/x' }]);
  assert.deepEqual(splitStoreLinks(''), []);
  assert.deepEqual(splitStoreLinks(undefined), []);
});

test('next step: main opens only a Chrome Web Store detail page, never another URL', () => {
  assert.equal(isStoreUrl(STORE), true);
  for (const url of [
    'https://chromewebstore.google.com/', 'https://chromewebstore.google.com/detail/', 'http://chromewebstore.google.com/detail/x',
    'https://chromewebstore.google.com.example.invalid/detail/x', 'https://evil.invalid/https://chromewebstore.google.com/detail/x',
    `${STORE}?q=1`, `${STORE}#x`, `${STORE} `, ` ${STORE}`, `${STORE}.`, `${STORE}\nhttps://evil.invalid/`, `${STORE} ${STORE}`,
    'javascript:alert(1)', 'file:///etc/passwd', undefined, null, 1, [STORE], { toString: () => STORE },
  ]) {
    assert.equal(isStoreUrl(url), false, `${JSON.stringify(String(url))} must not open`);
  }
});

test('next step: the page offers the store link and its Copy button inside a selectable panel', () => {
  const html = page();
  assert.match(html, /<p class="selectable" id="nextStepText"><\/p>/);
  assert.match(html, /id="btnCopyStoreLink"/);
});
