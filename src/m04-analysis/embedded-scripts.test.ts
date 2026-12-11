import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../core/config';
import type { Logger } from '../core/logger';
import type { FileRecord } from '../core/types';
import { findEmbeddedScripts, mayContainEmbeddedScript } from './embedded-scripts';
import { JavaScriptExtractor } from './extractors/javascript';

/**
 * Regression tests for a measured, confirmed defect: on a real Vue 3
 * application, 67 of 259 `.vue` files contain an API call and the platform
 * detected them in 3. Every `.vue` file went to the markup extractor, whose
 * `<script>` handling was a regex looking for obvious AJAX shapes — so the
 * frontend's entire data layer was invisible, nothing could bind to the
 * backend, and almost no expected outcome could be established.
 *
 * These tests cover the locating half (this module) and, in the last block,
 * the thing that actually matters end-to-end: that a real `axios` call inside
 * a Vue `<script setup>` is found by the real JavaScript extractor **and**
 * reports the line number it occupies in the host `.vue` file.
 *
 * Nothing here is Vue-specific by design — the same `<script>` mechanism is
 * what HTML, CFML `.cfm` templates, JSP, PHP, ERB, Razor and Blade all use.
 */

const silentLogger: Logger = {
  error() {}, warn() {}, info() {}, debug() {}, trace() {}, stage() {}, success() {},
  child() { return silentLogger; },
};

function fileRecord(path: string, ext: string): FileRecord {
  return { path, ext, size: 0, hash: 'h', lines: 0, language: 'JavaScript', category: 'source' } as FileRecord;
}

describe('findEmbeddedScripts', () => {
  it('finds the script body of a Vue single-file component', () => {
    const vue = [
      '<template>',
      '  <button @click="load">Load</button>',
      '</template>',
      '',
      '<script setup>',
      'import axios from "axios";',
      'const load = () => axios.get("/api/items");',
      '</script>',
    ].join('\n');

    const scripts = findEmbeddedScripts(vue);
    assert.equal(scripts.length, 1);
    assert.match(scripts[0].code, /axios\.get\("\/api\/items"\)/);
  });

  it('pads the body so parser line numbers point at the host file, not the block', () => {
    const host = ['<div>', '</div>', '<script>', 'const a = 1;', '</script>'].join('\n');

    const [script] = findEmbeddedScripts(host);
    // `<script>` is on line 3, so its body begins on line 3 (immediately after
    // the `>`), and `const a = 1;` sits on line 4 of the real file.
    assert.equal(script.startLine, 3);
    assert.equal(script.code.split('\n').findIndex((l) => l.includes('const a = 1;')) + 1, 4);
  });

  it('ignores a script that only references an external file', () => {
    assert.deepEqual(findEmbeddedScripts('<script src="/static/app.js"></script>'), []);
  });

  it('ignores non-JavaScript script types that would fail a JS parser', () => {
    const host = [
      '<script type="application/json">{"a":1}</script>',
      '<script type="text/x-template"><div>{{ x }}</div></script>',
      '<script type="importmap">{"imports":{}}</script>',
    ].join('\n');

    assert.deepEqual(findEmbeddedScripts(host), []);
  });

  it('keeps scripts whose type is explicitly JavaScript, or module, or absent', () => {
    const host = [
      '<script>const a = 1;</script>',
      '<script type="text/javascript">const b = 2;</script>',
      '<script type="module">const c = 3;</script>',
    ].join('\n');

    assert.equal(findEmbeddedScripts(host).length, 3);
  });

  it('flags a TypeScript block so the parser enables TS syntax', () => {
    const [script] = findEmbeddedScripts('<script lang="ts">const a: number = 1;</script>');
    assert.equal(script.typescript, true);
  });

  it('finds every block when a page has several, as legacy templates do', () => {
    const page = [
      '<script>var a = 1;</script>',
      '<div>markup</div>',
      '<script>$(function(){ $.get("/api/x"); });</script>',
    ].join('\n');

    assert.equal(findEmbeddedScripts(page).length, 2);
  });

  it('skips an empty block rather than feeding nothing to the parser', () => {
    assert.deepEqual(findEmbeddedScripts('<script>\n\n</script>'), []);
  });

  it('mayContainEmbeddedScript gates cheaply before any scanning', () => {
    assert.equal(mayContainEmbeddedScript('<div>no script here</div>'), false);
    assert.equal(mayContainEmbeddedScript('<script>const a = 1;</script>'), true);
  });
});

describe('embedded script + real JavaScript extractor (the end-to-end case)', () => {
  it('finds an axios call inside a Vue <script setup> and reports its true line in the .vue file', () => {
    const vue = [
      '<template>',                                   // 1
      '  <button @click="load">Load</button>',        // 2
      '</template>',                                  // 3
      '',                                             // 4
      '<script setup>',                               // 5
      'import axios from "axios";',                   // 6
      '',                                             // 7
      'async function load() {',                      // 8
      '  const res = await axios.get("/api/items");', // 9  <- the call
      '  return res.data;',                           // 10
      '}',                                            // 11
      '</script>',                                    // 12
    ].join('\n');

    const [script] = findEmbeddedScripts(vue);
    const analysis = new JavaScriptExtractor().extract({
      file: fileRecord('src/views/Items.vue', '.js'),
      content: script.code,
      knownFiles: new Set<string>(),
      config: DEFAULT_CONFIG,
      logger: silentLogger,
    });

    assert.equal(analysis.status, 'ok', `embedded script must parse: ${analysis.diagnostics.join('; ')}`);

    const call = analysis.api_calls.find((c) => c.url.includes('/api/items'));
    assert.ok(call, 'the axios call inside the Vue <script> must be found — this is the defect being fixed');
    assert.equal(call!.method, 'GET');

    // The whole point of padding: evidence has to point at line 9 of the .vue
    // file. A raw slice would have reported line 5 and sent a reviewer (and
    // the UI source drill-down) to the wrong place.
    assert.equal(call!.evidence.line_start, 9);
  });

  it('parses a <script setup lang="ts"> block, which the host .vue extension alone would fail on', () => {
    // The real regression: `<script setup lang="ts">` is Vue's dominant form,
    // but the file path ends in `.vue`, so extension sniffing never enabled
    // the TypeScript plugin and every such block failed to parse. Measured on
    // a real app: the block failed, and the only "api calls" recorded came
    // from the markup extractor's weaker regex fallback.
    const vue = [
      '<script setup lang="ts">',                          // 1
      'import axios from "axios";',                        // 2
      'const id: number = 1;',                             // 3  <- TS-only syntax
      'async function load(): Promise<void> {',            // 4  <- TS-only syntax
      '  await axios.get("/api/theme/detail");',           // 5
      '}',                                                 // 6
      '</script>',                                         // 7
      '<template><button @click="load">Go</button></template>',
    ].join('\n');

    const [script] = findEmbeddedScripts(vue);
    assert.equal(script.typescript, true);

    const analysis = new JavaScriptExtractor().extract({
      file: fileRecord('src/components/List.vue', '.vue'),
      content: script.code,
      knownFiles: new Set<string>(),
      config: DEFAULT_CONFIG,
      logger: silentLogger,
      syntax: 'ts',
    });

    assert.equal(analysis.status, 'ok', `TS block must parse: ${analysis.diagnostics.join('; ')}`);
    const call = analysis.api_calls.find((c) => c.url.includes('/api/theme/detail'));
    assert.ok(call, 'the axios call in a lang="ts" block must be found');
    assert.equal(call!.evidence.line_start, 5);
  });

  it('fails to parse that same TypeScript block without the syntax hint — proving the hint is what fixes it', () => {
    const vue = ['<script setup lang="ts">', 'const id: number = 1;', 'export {};', '</script>'].join('\n');
    const [script] = findEmbeddedScripts(vue);

    const withoutHint = new JavaScriptExtractor().extract({
      file: fileRecord('src/components/List.vue', '.vue'),
      content: script.code,
      knownFiles: new Set<string>(),
      config: DEFAULT_CONFIG,
      logger: silentLogger,
    });

    assert.notEqual(withoutHint.status, 'ok', 'without the hint this is expected to fail — that was the bug');
  });
});
