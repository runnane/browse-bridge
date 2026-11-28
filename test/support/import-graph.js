// Walks a module's static import graph by reading source, the way a browser
// would have to load it (BBR-106). Only relative specifiers can load over
// file:// in the sandboxed renderer; a `node:` or bare specifier cannot.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// import … from 'x' | export … from 'x' (single or multi-line), side-effect import 'x', dynamic import('x').
const FORMS = [
  /(?:^|[\n;{}])\s*(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
  /(?:^|[\n;{}])\s*import\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

/** Every module specifier a source text names, in the forms above. */
export function specifiersOf(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const found = new Set();
  for (const re of FORMS) for (const m of code.matchAll(re)) found.add(m[1]);
  return [...found];
}

/**
 * Follow every relative import from `entry`. Returns { files, violations }:
 * `files` are the absolute paths read, `violations` are { file, specifier, via }
 * for each non-relative specifier, where `via` is the chain from the entry.
 * An unreadable relative import is a violation too (reason: unresolved).
 */
export function walkImportGraph(entry) {
  const files = [];
  const violations = [];
  const seen = new Set();
  const visit = (file, chain) => {
    if (seen.has(file)) return;
    seen.add(file);
    let source;
    try {
      source = readFileSync(file, 'utf8');
    } catch (err) {
      violations.push({ file, specifier: '(unreadable)', via: chain, reason: err.code || String(err) });
      return;
    }
    files.push(file);
    for (const spec of specifiersOf(source)) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        visit(resolve(dirname(file), spec), [...chain, file]);
      } else {
        violations.push({ file, specifier: spec, via: [...chain, file] });
      }
    }
  };
  visit(resolve(entry), []);
  return { files, violations };
}
