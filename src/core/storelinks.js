/**
 * Chrome Web Store URL handling (BBR-104). This module imports nothing: the
 * window's renderer loads it over file:// in a sandboxed browser context, where
 * `node:` modules and bare specifiers cannot load (BBR-106). core/about.js
 * re-exports it for the main process.
 *
 * browse's own next step names the extension's Chrome Web Store page
 * ("Add the browse extension from https://chromewebstore.google.com/detail/…").
 * That URL comes from browse, not from LINKS, so it gets a check of its own:
 * https, the Web Store host, a `detail/` path of plain URL characters, and
 * nothing else — no query, no fragment, no other host.
 */

/** The OpenCode Browse extension's page: what the Pair Browser dialog and Help link to (BBR-118), through LINKS in core/about.js. */
export const EXTENSION_URL = 'https://chromewebstore.google.com/detail/mfnicocicmmlkpjnaffgihfjhdgjkdjg';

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
