/**
 * Locating JavaScript that lives inside a non-JavaScript file.
 *
 * Most real applications keep behaviour in a host document rather than a
 * `.js` file: a Vue single-file component's `<script setup>`, a ColdFusion
 * `.cfm` template's `<script>` block, jQuery inside a `.jsp`/`.php`/`.erb`
 * page, an inline handler in plain HTML. One extractor claims each file
 * (highest priority wins), so a `.vue` file went to the markup extractor and
 * its `<script>` block — which is where every `axios` call lives — was only
 * ever scanned by a regex looking for obvious AJAX shapes.
 *
 * Measured on a real Vue 3 application: 67 of 259 `.vue` files contain an
 * API call; the platform found them in 3. The frontend's entire data layer
 * was invisible, so nothing could bind to the backend and almost no outcome
 * could be established.
 *
 * This module only *locates* the code. Parsing stays with the real
 * JavaScript extractor, so embedded script gets exactly the same AST
 * treatment as a standalone `.js` file — no second, weaker implementation.
 *
 * Line fidelity is the reason this returns padded code rather than a raw
 * slice: evidence must point at the true line in the host file, since that
 * is what a reviewer opens and what the UI's source drill-down reads. The
 * body is prefixed with the newlines (and leading spaces) that precede it,
 * so Babel's own line and column numbers come out already correct and no
 * downstream offset arithmetic is needed.
 */

export interface EmbeddedScript {
  /** Script body, padded so parser line/column numbers match the host file. */
  code: string;
  /** 1-based line in the host file where the body starts. */
  startLine: number;
  /** Set when the block declares TypeScript (`lang="ts"`). */
  typescript: boolean;
}

/** A `src=` script has no inline body worth parsing. */
const HAS_SRC = /\bsrc\s*=/i;

/**
 * Whether a `<script>` tag's `type` marks it as executable JavaScript.
 *
 * `<script type="text/x-template">` holds markup, `application/json` holds
 * data, and an importmap is configuration — feeding any of them to a JS
 * parser yields a parse error and a misleading `failed` diagnostic on a file
 * that is perfectly fine. An absent `type` means JavaScript, per HTML.
 */
function isJavaScriptType(attributes: string): boolean {
  const declared = attributes.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
  if (!declared) return true;

  const type = declared[1].toLowerCase();
  return type === 'module' || /^(?:text\/|application\/)?(?:javascript|ecmascript|babel|jsx)$/.test(type);
}

const SCRIPT_BLOCK = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

/**
 * Find every inline `<script>` body in a host document.
 *
 * Deliberately generic: it keys off the `<script>` element, which means the
 * same code serves Vue, Svelte, HTML, CFML templates, JSP, PHP, ERB, Razor,
 * Blade and anything else that embeds browser JavaScript the standard way.
 * No framework is named.
 *
 * Note on ColdFusion: `<cfscript>` is deliberately NOT included. It is
 * server-side CFML, not JavaScript — a JS parser would fail on it. Routing
 * `<cfscript>` to the ColdFusion extractor is a separate, real gap (the
 * markup extractor currently strips those blocks entirely).
 */
export function findEmbeddedScripts(content: string): EmbeddedScript[] {
  const scripts: EmbeddedScript[] = [];

  SCRIPT_BLOCK.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = SCRIPT_BLOCK.exec(content)) !== null) {
    const attributes = match[1] ?? '';
    const body = match[2] ?? '';

    if (HAS_SRC.test(attributes)) continue;
    if (!isJavaScriptType(attributes)) continue;
    if (!body.trim()) continue;

    // Offset of the body itself: just past the `>` closing the opening tag.
    const bodyOffset = match.index + match[0].indexOf('>') + 1;
    const before = content.slice(0, bodyOffset);

    const startLine = countLines(before);
    const lastNewline = before.lastIndexOf('\n');
    const startColumn = bodyOffset - lastNewline - 1;

    scripts.push({
      // Reproduce the body's exact position: every preceding line as a bare
      // newline, then its indentation. Cheap, and it keeps every line and
      // column the parser reports pointing at the real file.
      code: '\n'.repeat(startLine - 1) + ' '.repeat(Math.max(0, startColumn)) + body,
      startLine,
      typescript: /\blang\s*=\s*["']?(?:ts|typescript)\b/i.test(attributes),
    });
  }

  return scripts;
}

/** Whether a host document is worth scanning for embedded JavaScript at all. */
export function mayContainEmbeddedScript(content: string): boolean {
  return /<script\b/i.test(content);
}

function countLines(text: string): number {
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}
