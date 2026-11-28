/**
 * What the Help and About dialogs show, and the only links the window may
 * open (BBR-32). The renderer names a link by key; main looks the key up
 * here and hands the URL to the system browser. A key that is not listed —
 * a URL, `constructor`, anything not a string — opens nothing, so a page
 * that went wrong still cannot send the user anywhere this file does not name.
 */
import { PINNED_BROWSE_VERSION } from './config.js';

export const REPO_URL = 'https://github.com/runnane/browse-bridge';

/** key → { label, url }. Frozen: the allowlist is not something a caller can extend. */
export const LINKS = Object.freeze({
  repo: Object.freeze({ label: 'github.com/runnane/browse-bridge', url: REPO_URL }),
  issues: Object.freeze({ label: 'Report a browse-bridge problem', url: `${REPO_URL}/issues` }),
  readme: Object.freeze({ label: 'README', url: `${REPO_URL}#readme` }),
  license: Object.freeze({ label: 'MIT License', url: `${REPO_URL}/blob/main/LICENSE` }),
  browse: Object.freeze({ label: 'browse (by OpenCode)', url: 'https://github.com/anomalyco/browse' }),
  browseIssues: Object.freeze({ label: 'browse’s issue tracker', url: 'https://github.com/anomalyco/browse/issues' }),
});

/** The URL for a link key, or null when the key is not on the list. */
export function linkUrl(key) {
  if (typeof key !== 'string' || !Object.hasOwn(LINKS, key)) return null;
  return LINKS[key].url;
}

/**
 * BBR-104: browse's own next step names the extension's Chrome Web Store page
 * ("Add the browse extension from https://chromewebstore.google.com/detail/…").
 * That URL comes from browse, not from LINKS, so it gets a check of its own:
 * https, the Web Store host, a `detail/` path of plain URL characters, and
 * nothing else — no query, no fragment, no other host.
 */
const STORE_URL = /https:\/\/chromewebstore\.google\.com\/detail\/[A-Za-z0-9._~%/-]+/g;

/** True when `url` is exactly a Chrome Web Store detail page, the only outside URL the window may open. */
export function isStoreUrl(url) {
  if (typeof url !== 'string') return false;
  const m = url.match(STORE_URL);
  return m !== null && m.length === 1 && m[0] === url && !url.endsWith('.');
}

/**
 * Split text into [{ text } | { url }] so the page can show each Web Store
 * URL as a link and the rest as plain text. A sentence's full stop after a URL
 * stays text. Joining every segment's text or url gives back the input.
 */
export function splitStoreLinks(text) {
  const s = typeof text === 'string' ? text : '';
  const out = [];
  let at = 0;
  for (const m of s.matchAll(STORE_URL)) {
    const url = m[0].replace(/\.+$/, '');
    if (m.index > at) out.push({ text: s.slice(at, m.index) });
    out.push({ url });
    at = m.index + url.length;
  }
  if (at < s.length) out.push({ text: s.slice(at) });
  return out;
}

/** Everything the About dialog shows, as plain data; `version` is the running version (core/version.js). */
export function aboutInfo({ version = '' } = {}) {
  return {
    name: 'browse-bridge',
    version: version || 'unknown',
    description: 'Lets AI agents on a remote dev host drive the browser on this machine, through browse over an SSH tunnel.',
    browseVersion: PINNED_BROWSE_VERSION,
    license: 'MIT',
    links: Object.entries(LINKS).map(([key, { label, url }]) => ({ key, label, url })),
  };
}
