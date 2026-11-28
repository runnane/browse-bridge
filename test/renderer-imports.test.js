// BBR-106: the window's renderer runs sandboxed and loads ES modules over
// file://, so anything it imports, directly or through another module, may name
// only relative files. One `node:` or bare specifier anywhere in the graph fails
// the whole graph to load and the window renders nothing, with no error
// reported. No other gate loads the graph in a browser, so this reads it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { specifiersOf, walkImportGraph } from './support/import-graph.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
// BB_RENDERER_ENTRY lets a check point the walker at another checkout of the tree.
const ENTRY = process.env.BB_RENDERER_ENTRY || resolve(ROOT, 'src/ui/renderer.js');
const rel = (p) => relative(ROOT, p) || p;

test('the renderer’s static import graph has no node: or bare specifier', () => {
  const { files, violations } = walkImportGraph(ENTRY);
  assert.ok(files.length >= 3, `expected the walk to read the renderer and its imports, read ${files.length}`);
  assert.ok(files.some((f) => f.endsWith('/ui/renderer.js')), 'the walk must start at renderer.js');
  const lines = violations.map(
    (v) => `${rel(v.file)} imports ${JSON.stringify(v.specifier)}${v.reason ? ` (${v.reason})` : ''} via ${v.via.map(rel).join(' -> ')}`,
  );
  assert.deepEqual(lines, [], `the renderer cannot load these:\n${lines.join('\n')}`);
});

test('the walker sees every import form', () => {
  const src = [
    "import a from './a.js';",
    "import { b,\n  c } from '../b.js';",
    "export { d } from 'node:fs';",
    "export * from 'left-pad';",
    "import './side.js';",
    "const m = await import('./dyn.js');",
    "/* import x from 'in-a-comment'; */",
  ].join('\n');
  assert.deepEqual(specifiersOf(src).sort(), ['../b.js', './a.js', './dyn.js', './side.js', 'left-pad', 'node:fs']);
});
