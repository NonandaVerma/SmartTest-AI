/**
 * Copies non-TypeScript assets into dist/.
 *
 * The Python AST bridge is a .py file that lives beside its TypeScript caller;
 * tsc does not copy it, and the extractor resolves it relative to __dirname at
 * runtime, so it has to land in the same place in dist.
 */
const fs = require('node:fs');
const path = require('node:path');

const ASSETS = [['src/m04-analysis/extractors/python-ast.py', 'dist/m04-analysis/extractors/python-ast.py']];

/** Directories copied wholesale — the UI is plain HTML/CSS/JS with no build step. */
const ASSET_DIRS = [['src/ui/static', 'dist/ui/static']];

let copied = 0;

for (const [from, to] of ASSETS) {
  const source = path.resolve(__dirname, '..', from);
  const target = path.resolve(__dirname, '..', to);

  if (!fs.existsSync(source)) {
    console.error(`asset missing: ${from}`);
    process.exitCode = 1;
    continue;
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  copied++;
}

for (const [from, to] of ASSET_DIRS) {
  const source = path.resolve(__dirname, '..', from);
  const target = path.resolve(__dirname, '..', to);

  if (!fs.existsSync(source)) {
    console.error(`asset directory missing: ${from}`);
    process.exitCode = 1;
    continue;
  }

  // Replace rather than merge, so a deleted source file does not linger in
  // dist and get served indefinitely.
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(source, target, { recursive: true });

  copied += fs.readdirSync(target).length;
}

console.log(`copied ${copied} asset(s) to dist/`);
