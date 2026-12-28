/**
 * Post-process the ncc bundle.
 *
 * `@actions/core` v3 is ESM-only, so ncc emits an ES module (and writes
 * `dist/package.json` with `"type": "module"`). ncc rewrites most CommonJS
 * `require()` calls for that target, but it currently leaves a few literal
 * `require("fs")` / `require("path")` calls in the dependency code. Those throw
 * `ReferenceError: require is not defined in ES module scope` at startup.
 *
 * Fix: declare a real `require` in the bundle's module scope via
 * `createRequire`. This runs as part of `npm run build`; re-check it whenever
 * ncc or @actions/core is upgraded.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dist = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'dist',
  'index.js'
);

const MARKER = '/* verimailx: createRequire shim */';
const SHIM =
  `${MARKER}\n` +
  'import { createRequire as __vmxCreateRequire } from "node:module";\n' +
  'const require = __vmxCreateRequire(import.meta.url);\n';

const source = readFileSync(dist, 'utf8');

if (source.includes(MARKER)) {
  console.log('fix-esm-bundle: shim already present, nothing to do');
  process.exit(0);
}

writeFileSync(dist, SHIM + source, 'utf8');

const bare = (readFileSync(dist, 'utf8').match(/[^.\w]require\(/g) || []).length;
console.log(
  `fix-esm-bundle: shim injected (${bare} bare require() call(s) in the bundle now resolve)`
);
