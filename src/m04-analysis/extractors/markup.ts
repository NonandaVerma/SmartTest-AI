import { parse as parseHtml, type HTMLElement } from 'node-html-parser';
import { makeEvidence } from '../../core/evidence';
import { stableId } from '../../core/ids';
import type { FileAnalysis, FileRecord, NavigationTarget, UIElement, UIElementKind } from '../../core/types';
import {
  emptyAnalysis,
  isDynamicUrl,
  normalizeHttpMethod,
  offsetToLine,
  type Extractor,
  type ExtractorContext,
} from '../extractor';
import { buildLocatorHints, deriveLabel, TEST_ID_ATTRIBUTES, type LocatorSourceAttributes } from '../locators';

/**
 * Markup / server-rendered template extractor.
 *
 * Shared by HTML, ColdFusion .cfm, JSP, PHP, ERB, Razor and friends. These
 * languages all embed server tags inside HTML, so the strategy is: strip the
 * server-side constructs down to placeholders, parse what remains as HTML to
 * recover the real DOM structure, then map elements back to source lines.
 *
 * This is where Playwright locators for server-rendered applications come from,
 * which makes it as important as the JSX path - a large share of enterprise
 * applications have no component framework at all.
 */

const TAG_KINDS: Record<string, UIElementKind> = {
  form: 'form',
  input: 'input',
  textarea: 'textarea',
  select: 'select',
  option: 'option',
  button: 'button',
  a: 'link',
  table: 'table',
  img: 'image',
  nav: 'nav',
  ul: 'list',
  ol: 'list',
  label: 'label',
  dialog: 'dialog',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
};

/**
 * Server-side constructs replaced before HTML parsing, grouped by the
 * template family that actually uses them.
 *
 * Applying every family to every file is not merely wasteful, it is
 * destructive. The ColdFusion self-closing rule `<cf[a-z]+ ... />` matches
 * the "CF" in `<CFormInput />` case-insensitively, so running it over a Vue
 * file silently deleted CoreUI's entire `CForm*` component family — every
 * input on a login page vanished, no feature formed from the page, and the
 * validation rules declared for those fields had nothing to attach to.
 *
 * So a file only ever has its OWN family's constructs stripped.
 */
const CONSTRUCTS_BY_FAMILY: Record<string, Array<{ pattern: RegExp; placeholder: string }>> = {
  coldfusion: [
    { pattern: /<cfoutput>|<\/cfoutput>/gi, placeholder: '' },
    { pattern: /<cf[a-z]+\b[^>]*\/>/gi, placeholder: '' },
    { pattern: /<cfscript\b[\s\S]*?<\/cfscript>/gi, placeholder: '' },
    { pattern: /<\/?cf[a-z]+\b[^>]*>/gi, placeholder: '' },
    { pattern: /#[^#\n<>"']{1,120}#/g, placeholder: '${expr}' },
  ],
  jsp: [
    { pattern: /<%@[\s\S]*?%>/g, placeholder: '' },
    { pattern: /<%[\s\S]*?%>/g, placeholder: '${expr}' },
    { pattern: /\$\{[^}]*\}/g, placeholder: '${expr}' },
    { pattern: /<\/?(?:c|fmt|spring|form|sec):[a-z]+\b[^>]*>/gi, placeholder: '' },
  ],
  php: [
    { pattern: /<\?php[\s\S]*?\?>/g, placeholder: '${expr}' },
    { pattern: /<\?=[\s\S]*?\?>/g, placeholder: '${expr}' },
  ],
  template: [
    { pattern: /<%[=-]?[\s\S]*?%>/g, placeholder: '${expr}' },
    { pattern: /\{\{[\s\S]*?\}\}/g, placeholder: '${expr}' },
    { pattern: /\{%[\s\S]*?%\}/g, placeholder: '' },
    { pattern: /@[a-z]+\s*\([^)]*\)/gi, placeholder: '' },
  ],
  // Single-file components: the only server-ish construct is interpolation.
  // Crucially NOT the ColdFusion or Blade rules, whose tag patterns collide
  // with ordinary component names.
  spa: [{ pattern: /\{\{[\s\S]*?\}\}/g, placeholder: '${expr}' }],
};

/** Which construct family a language belongs to. */
const LANGUAGE_FAMILY: Record<string, keyof typeof CONSTRUCTS_BY_FAMILY> = {
  ColdFusion: 'coldfusion',
  JSP: 'jsp',
  PHP: 'php',
  ERB: 'template',
  Razor: 'template',
  'ASP.NET': 'template',
  Handlebars: 'template',
  EJS: 'template',
  Twig: 'template',
  Blade: 'template',
  Nunjucks: 'template',
  Liquid: 'template',
  Mustache: 'template',
  Vue: 'spa',
  Svelte: 'spa',
  HTML: 'spa',
};

export function constructsForLanguage(language: string | undefined): Array<{ pattern: RegExp; placeholder: string }> {
  const family = language ? LANGUAGE_FAMILY[language] : undefined;
  // An unrecognised template language gets the generic set rather than
  // nothing, but never the tag-stripping families, whose patterns are the
  // ones that collide with component names.
  return CONSTRUCTS_BY_FAMILY[family ?? 'template'];
}

export class MarkupExtractor implements Extractor {
  readonly name = 'markup-dom';
  readonly languages = [
    'HTML',
    'ColdFusion',
    'JSP',
    'PHP',
    'ERB',
    'Razor',
    'ASP.NET',
    'Handlebars',
    'EJS',
    'Twig',
    'Blade',
    'Nunjucks',
    'Liquid',
    'Mustache',
    'Vue',
    'Svelte',
  ];
  /** Below the JS extractor so .vue/.svelte script blocks still get AST treatment. */
  readonly priority = 60;

  supports(file: FileRecord): boolean {
    if (!this.languages.includes(file.language ?? '')) return false;

    // ColdFusion .cfc files are components, handled by the ColdFusion extractor.
    if (file.language === 'ColdFusion' && file.ext === '.cfc') return false;
    return true;
  }

  extract(context: ExtractorContext): FileAnalysis {
    const { file, content } = context;
    const analysis = emptyAnalysis(file.path, file.language ?? 'HTML', this.name);

    const { stripped, offsetMap } = stripServerConstructs(content, file.language);

    let root: HTMLElement;
    try {
      root = parseHtml(stripped, {
        lowerCaseTagName: false,
        comment: false,
        voidTag: { closingSlash: true },
        blockTextElements: { script: false, noscript: false, style: false, pre: true },
      });
    } catch (error) {
      analysis.status = 'failed';
      analysis.diagnostics.push(`HTML parse error: ${(error as Error).message}`);
      return analysis;
    }

    const elements = collectElements(root);
    const labelsByFor = indexLabels(elements);

    for (const element of elements) {
      const rawTag = element.rawTagName;
      const tag = rawTag?.toLowerCase();
      if (!tag || !rawTag) continue;

      const kind = TAG_KINDS[tag] ?? componentControlKind(rawTag);
      if (!kind || kind === 'label' || kind === 'option') continue;

      const attributes = readAttributes(element);

      // Hidden inputs cannot be driven by a browser test.
      if (kind === 'input' && attributes.type?.toLowerCase() === 'hidden') continue;

      const inputType = attributes.type?.toLowerCase();
      const effectiveKind = refineKind(kind, inputType);

      const line = resolveLine(content, stripped, element, offsetMap);
      const text = normalizeText(element.text);

      const associatedLabel =
        attributes['aria-label'] ??
        (attributes.id ? labelsByFor.get(attributes.id) : undefined) ??
        findWrappingLabel(element);

      const testId = TEST_ID_ATTRIBUTES.map((attr) => attributes[attr]).find(Boolean);

      const label = deriveLabel(associatedLabel, attributes['aria-label'], attributes.name, attributes.placeholder);

      const locatorSource: LocatorSourceAttributes = {
        testId,
        domId: attributes.id,
        name: attributes.name,
        label: associatedLabel ?? attributes['aria-label'],
        placeholder: attributes.placeholder,
        text: effectiveKind === 'button' || effectiveKind === 'link' ? text || attributes.value : undefined,
        altText: attributes.alt,
        title: attributes.title,
        role: attributes.role,
        className: attributes.class,
        tag,
      };

      const evidenceBase = {
        file: file.path,
        line_start: line,
        line_end: line,
        snippet: elementSourceSnippet(element),
      };

      const uiElement: UIElement = {
        element_id: stableId('UI', file.path, tag, attributes.name ?? attributes.id ?? text ?? String(line)),
        kind: effectiveKind,
        name: attributes.name,
        dom_id: attributes.id,
        test_id: testId,
        label: label,
        input_type: inputType,
        placeholder: attributes.placeholder,
        role: attributes.role,
        href: attributes.href,
        text: text || undefined,
        required: 'required' in attributes ? attributes.required !== 'false' : undefined,
        max_length: numeric(attributes.maxlength),
        min_length: numeric(attributes.minlength),
        min: attributes.min,
        max: attributes.max,
        pattern: attributes.pattern,
        disabled: 'disabled' in attributes ? attributes.disabled !== 'false' : undefined,
        handlers: readInlineHandlers(attributes),
        parent_form: findEnclosingForm(element),
        locator_hints: buildLocatorHints(locatorSource, effectiveKind, inputType, evidenceBase),
        evidence: makeEvidence({
          ...evidenceBase,
          type: 'ast-node',
          confidence: 0.9,
          note: `<${tag}> in server-rendered template`,
        }),
      };

      analysis.ui_elements.push(uiElement);

      for (const handler of uiElement.handlers) {
        analysis.event_handlers.push({
          binding_id: stableId('EVT', file.path, uiElement.element_id, handler.event),
          element_ref: uiElement.element_id,
          event: handler.event,
          handler_symbol: handler.symbol,
          evidence: makeEvidence({
            ...evidenceBase,
            type: 'ast-node',
            confidence: 0.88,
            note: `on${handler.event} calls ${handler.symbol}`,
          }),
        });
      }

      // A form action is an endpoint the application exposes.
      if (effectiveKind === 'form' && attributes.action) {
        const resolvedAction = resolveFormActionUrl(attributes.action);
        if (resolvedAction) {
          analysis.api_calls.push({
            call_id: stableId('API', file.path, resolvedAction.url, attributes.method ?? 'GET'),
            url: resolvedAction.url,
            method: normalizeHttpMethod(attributes.method ?? 'GET'),
            mechanism: 'form-action',
            dynamic: resolvedAction.dynamic,
            body_fields: collectFormFieldNames(element),
            evidence: makeEvidence({
              ...evidenceBase,
              type: 'ast-node',
              confidence: 0.92,
              note: `form submits to ${resolvedAction.url}`,
            }),
          });
        }
      }

      // Internal links are navigation targets a test can reach.
      if (effectiveKind === 'link' && attributes.href && isInternalHref(attributes.href)) {
        const navigation: NavigationTarget = {
          nav_id: stableId('NAV', file.path, attributes.href),
          path: attributes.href,
          kind: 'link',
          dynamic: isDynamicUrl(attributes.href),
          evidence: makeEvidence({
            ...evidenceBase,
            type: 'ast-node',
            confidence: 0.85,
            note: `link to ${attributes.href}`,
          }),
        };
        analysis.navigation.push(navigation);
      }
    }

    // The template file itself is a reachable page in server-rendered apps.
    if (analysis.ui_elements.length > 0) {
      analysis.navigation.push({
        nav_id: stableId('NAV', file.path, 'page'),
        path: `/${file.path.replace(/^.*?(?:webroot|public|www|views|pages|templates)\//i, '')}`,
        kind: 'page-template',
        dynamic: false,
        evidence: makeEvidence({
          file: file.path,
          type: 'file',
          confidence: 0.6,
          note: 'Template renders UI; its URL depends on server routing and may differ from its path.',
        }),
      });
    }

    // Inline <script> blocks in templates carry real behaviour.
    extractInlineScripts(content, file.path, analysis);

    if (!analysis.ui_elements.length) {
      analysis.diagnostics.push('No interactable UI elements were found in this template.');
    }

    return analysis;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Replace server-side constructs with placeholders of the *same length* where
 * possible, so character offsets in the stripped text still map back to the
 * original source lines.
 */
function stripServerConstructs(content: string, language?: string): { stripped: string; offsetMap: number[] } {
  let stripped = content;

  for (const { pattern, placeholder } of constructsForLanguage(language)) {
    stripped = stripped.replace(new RegExp(pattern.source, pattern.flags), (match) => {
      // Preserve newlines so line numbers stay aligned.
      const newlines = (match.match(/\n/g) ?? []).length;
      const replacement = placeholder + '\n'.repeat(newlines);
      return replacement.length <= match.length
        ? replacement + ' '.repeat(match.length - replacement.length)
        : replacement;
    });
  }

  return { stripped, offsetMap: [] };
}

function collectElements(root: HTMLElement): HTMLElement[] {
  const result: HTMLElement[] = [];

  const walk = (node: HTMLElement): void => {
    if (node.rawTagName) result.push(node);
    for (const child of node.childNodes) {
      if ((child as HTMLElement).rawTagName !== undefined) walk(child as HTMLElement);
    }
  };

  walk(root);
  return result;
}

function readAttributes(element: HTMLElement): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(element.attributes ?? {})) {
    result[key.toLowerCase()] = value ?? '';
  }
  return result;
}

function refineKind(kind: UIElementKind, inputType?: string): UIElementKind {
  if (kind !== 'input') return kind;
  switch (inputType) {
    case 'checkbox':
      return 'checkbox';
    case 'radio':
      return 'radio';
    case 'submit':
    case 'button':
    case 'reset':
      return 'button';
    default:
      return 'input';
  }
}

function indexLabels(elements: HTMLElement[]): Map<string, string> {
  const map = new Map<string, string>();

  for (const element of elements) {
    if (element.rawTagName?.toLowerCase() !== 'label') continue;
    const forAttribute = element.getAttribute('for');
    const text = normalizeText(element.text);
    if (forAttribute && text) map.set(forAttribute, text);
  }
  return map;
}

/** `<label>Name <input/></label>` - the label wraps the control. */
function findWrappingLabel(element: HTMLElement): string | undefined {
  let parent = element.parentNode as HTMLElement | null;
  let depth = 0;

  while (parent && depth < 3) {
    if (parent.rawTagName?.toLowerCase() === 'label') {
      // The label's own text, minus any text contributed by the control.
      const text = normalizeText(parent.text);
      return text || undefined;
    }
    parent = parent.parentNode as HTMLElement | null;
    depth++;
  }
  return undefined;
}

function findEnclosingForm(element: HTMLElement): string | undefined {
  let parent = element.parentNode as HTMLElement | null;
  let depth = 0;

  while (parent && depth < 12) {
    if (parent.rawTagName?.toLowerCase() === 'form') {
      return parent.getAttribute('name') ?? parent.getAttribute('id') ?? 'form';
    }
    parent = parent.parentNode as HTMLElement | null;
    depth++;
  }
  return undefined;
}

function collectFormFieldNames(form: HTMLElement): string[] | undefined {
  const names: string[] = [];

  const walk = (node: HTMLElement): void => {
    const tag = node.rawTagName?.toLowerCase();
    if (tag && ['input', 'select', 'textarea'].includes(tag)) {
      const name = node.getAttribute('name');
      const type = node.getAttribute('type')?.toLowerCase();
      if (name && type !== 'submit' && type !== 'button') names.push(name);
    }
    for (const child of node.childNodes) {
      if ((child as HTMLElement).rawTagName !== undefined) walk(child as HTMLElement);
    }
  };

  walk(form);
  return names.length ? names : undefined;
}

/**
 * The event an attribute binds, across the syntaxes templates actually use.
 *
 * Only plain HTML `onclick` was recognised before, so a Vue template - where
 * every handler is `@click` or `v-on:click` - produced elements with no
 * handlers at all. Measured on a real application: 569 UI elements, zero
 * with a handler, and therefore zero traced flows, because a flow can only
 * start from an element that does something.
 *
 * Checked longest-prefix first: Svelte's `on:click` must not be read as the
 * HTML attribute `onclick`.
 */
function eventNameFrom(key: string): string | undefined {
  const patterns = [
    /^\(([a-zA-Z][\w-]*)\)$/, //  Angular:            (click)
    /^v-on:([a-zA-Z][\w-]*)/, //  Vue long form:      v-on:click.prevent
    /^on:([a-zA-Z][\w-]*)/, //    Svelte:             on:click|once
    /^@([a-zA-Z][\w-]*)/, //      Vue/Alpine short:   @click.prevent
    /^on([a-z]+)$/i, //           HTML:               onclick
  ];

  for (const pattern of patterns) {
    const match = key.match(pattern);
    if (match) return match[1].toLowerCase();
  }
  return undefined;
}

/**
 * The function a handler binding names.
 *
 * Accepts a bare reference as well as a call: `@click="load"` is every bit
 * as much a handler as `onclick="load()"`, and requiring parentheses missed
 * the entire idiomatic Vue/Svelte form.
 */
function handlerSymbolFrom(value: string): string | undefined {
  // Svelte writes `on:click={handler}`.
  const cleaned = value.trim().replace(/^\{/, '').replace(/\}$/, '').trim();
  if (!cleaned) return undefined;

  // A call anywhere in the expression, including inside an arrow wrapper
  // such as `() => load()`.
  const called = cleaned.match(/([A-Za-z_$][\w$]*)\s*\(/);
  if (called) return called[1];

  // A bare reference, optionally qualified: `load`, `this.load`, `vm.load`.
  const bare = cleaned.match(/^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/);
  if (bare) return bare[1].split('.').pop();

  return undefined;
}

/**
 * The control a component-library tag stands for.
 *
 * Component libraries do not emit plain `<input>`: CoreUI writes
 * `<CFormInput>`, Element `<el-input>`, Vuetify `<v-text-field>`, Quasar
 * `<q-btn>`, PrimeVue `<InputText>`. An exact tag lookup sees none of them,
 * so on a real application a login form yielded four UI elements - an image
 * and three links - while both of its actual fields were invisible, no
 * feature formed from the page, and the validation rules declared for those
 * fields had nothing to attach to.
 *
 * Decided on the tag's LAST word rather than a substring, because substrings
 * misfire badly in exactly these libraries: `CFormFeedback` contains "form"
 * and `CInputGroupText` contains "input", yet neither is a control. The last
 * word is what names the thing.
 */
const COMPONENT_ROLE_KINDS: Record<string, UIElementKind> = {
  input: 'input',
  field: 'input',
  textfield: 'input',
  textarea: 'textarea',
  select: 'select',
  dropdown: 'select',
  combobox: 'select',
  autocomplete: 'select',
  checkbox: 'checkbox',
  check: 'checkbox',
  switch: 'checkbox',
  toggle: 'checkbox',
  radio: 'radio',
  button: 'button',
  btn: 'button',
  form: 'form',
  link: 'link',
  anchor: 'link',
  table: 'table',
  datatable: 'table',
  grid: 'table',
  dialog: 'dialog',
  modal: 'dialog',
};

export function componentControlKind(rawTag: string): UIElementKind | undefined {
  // Two splits are needed, not one. `formInput` breaks on lower->upper, but
  // `CButton` and `CForm` have adjacent capitals and would otherwise stay a
  // single word - which is exactly how a library's commonest controls get
  // missed.
  const words = rawTag
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s\-_:.]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());

  if (!words.length) return undefined;

  const last = COMPONENT_ROLE_KINDS[words[words.length - 1]];
  if (last) return last;

  // PrimeVue puts the role first: `InputText`, `InputNumber`, `InputMask`.
  //
  // Guarded twice, because the same shape names containers. A separator marks
  // the kebab-case idiom (`input-group`) which is a wrapper, not a control;
  // and a trailing container word rules out `InputGroup` even in PascalCase.
  // Without both, every input group in the application becomes a phantom
  // input field.
  const hasSeparator = /[-_:.]/.test(rawTag);
  if (words.length === 2 && !hasSeparator && !CONTAINER_WORDS.has(words[1])) {
    return COMPONENT_ROLE_KINDS[words[0]];
  }

  return undefined;
}

/** Trailing words that mark a layout wrapper rather than a control. */
const CONTAINER_WORDS = new Set([
  'group',
  'wrapper',
  'container',
  'addon',
  'prepend',
  'append',
  'feedback',
  'row',
  'col',
  'column',
]);

function readInlineHandlers(attributes: Record<string, string>): Array<{ event: string; symbol: string }> {
  const handlers: Array<{ event: string; symbol: string }> = [];

  for (const [key, value] of Object.entries(attributes)) {
    if (!value) continue;

    const event = eventNameFrom(key);
    if (!event) continue;

    const symbol = handlerSymbolFrom(value);
    if (symbol) handlers.push({ event, symbol });
  }
  return handlers;
}

function resolveFormActionUrl(rawAction: string): { url: string; dynamic: boolean } | undefined {
  const trimmed = rawAction.trim();
  if (!trimmed || trimmed.startsWith('__SERVER')) return undefined;

  // ColdBox `#event.buildLink('orders.save')#` or `#event.buildLink(to='orders.save')#`
  if (/buildLink\s*\(/i.test(trimmed)) {
    const literal = trimmed.match(/buildLink\s*\([^)]*['"]([a-zA-Z0-9_./:-]+)['"]/i);
    if (!literal) return undefined;
    const target = literal[1];
    const url = target.includes('/') || /\.(?:cfc|cfm|php|aspx?|jsp)$/i.test(target)
      ? target
      : `/${target.replace(/\./g, '/')}`;
    return { url, dynamic: isDynamicUrl(url) };
  }

  // Skip raw server-side expression placeholders with no literal path segment.
  if (
    /^#[^#]+#$/.test(trimmed) ||
    /^\$\{[^}]+\}$/.test(trimmed) ||
    (/^<%=|^<\?/.test(trimmed) && !trimmed.includes('/'))
  ) {
    return undefined;
  }

  return { url: trimmed, dynamic: isDynamicUrl(trimmed) };
}

function isInternalHref(href: string): boolean {
  if (!href || href.startsWith('#')) return false;
  if (/^(?:https?:)?\/\//.test(href)) return false;
  if (/^(?:mailto|tel|javascript):/i.test(href)) return false;
  return true;
}

/**
 * Map a parsed element back to a line in the ORIGINAL source.
 * Server-construct stripping preserves newlines, so a search for the element's
 * opening tag in the stripped text yields a usable line number.
 */
function resolveLine(original: string, stripped: string, element: HTMLElement, _offsetMap: number[]): number {
  void _offsetMap;

  const tag = element.rawTagName;
  if (!tag) return 1;

  // Build a distinctive search key from the most identifying attribute.
  const identifying =
    element.getAttribute('name') ??
    element.getAttribute('id') ??
    element.getAttribute('data-testid') ??
    element.getAttribute('href') ??
    element.getAttribute('action');

  const needle = identifying ? `${identifying}` : `<${tag}`;
  const index = stripped.indexOf(needle);
  if (index >= 0) return offsetToLine(stripped, index);

  const fallback = original.indexOf(needle);
  return fallback >= 0 ? offsetToLine(original, fallback) : 1;
}

function elementSourceSnippet(element: HTMLElement): string {
  const outer = element.outerHTML ?? '';
  // Only the opening tag is useful as evidence; the subtree can be enormous.
  const openingTagEnd = outer.indexOf('>');
  const snippet = openingTagEnd > 0 ? outer.slice(0, openingTagEnd + 1) : outer;
  return snippet.slice(0, 300);
}

function normalizeText(text: string | undefined): string {
  if (!text) return '';
  return text.replace(/\$\{expr\}/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function numeric(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Pull API calls out of inline <script> blocks. Templates in legacy apps often
 * hold all their AJAX here, and missing it would hide the module's real
 * integration surface.
 */
function extractInlineScripts(content: string, filePath: string, analysis: FileAnalysis): void {
  const scriptPattern = /<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;

  let match: RegExpExecArray | null;
  while ((match = scriptPattern.exec(content)) !== null) {
    const script = match[1];
    const baseLine = offsetToLine(content, match.index);

    for (const call of findAjaxCalls(script)) {
      analysis.api_calls.push({
        call_id: stableId('API', filePath, call.url, call.method, String(baseLine + call.line)),
        url: call.url,
        method: normalizeHttpMethod(call.method),
        mechanism: call.mechanism,
        dynamic: isDynamicUrl(call.url),
        evidence: makeEvidence({
          file: filePath,
          line_start: baseLine + call.line,
          snippet: call.snippet,
          type: 'text-match',
          confidence: 0.75,
          note: `${call.method} ${call.url} in inline script`,
        }),
      });
    }
  }
}

interface AjaxCall {
  url: string;
  method: string;
  mechanism: 'fetch' | 'jquery-ajax' | 'xhr' | 'axios';
  line: number;
  snippet: string;
}

function findAjaxCalls(script: string): AjaxCall[] {
  const calls: AjaxCall[] = [];
  const lines = script.split('\n');

  const patterns: Array<{ pattern: RegExp; mechanism: AjaxCall['mechanism']; methodGroup?: number; urlGroup: number }> = [
    { pattern: /fetch\s*\(\s*["'`]([^"'`]+)["'`]\s*(?:,\s*\{[^}]*method\s*:\s*["'`](\w+)["'`])?/g, mechanism: 'fetch', urlGroup: 1, methodGroup: 2 },
    { pattern: /\$\.(?:get|post)\s*\(\s*["'`]([^"'`]+)["'`]/g, mechanism: 'jquery-ajax', urlGroup: 1 },
    { pattern: /\$\.ajax\s*\(\s*\{[^}]*url\s*:\s*["'`]([^"'`]+)["'`][^}]*?(?:type|method)\s*:\s*["'`](\w+)["'`]/g, mechanism: 'jquery-ajax', urlGroup: 1, methodGroup: 2 },
    { pattern: /axios\.(\w+)\s*\(\s*["'`]([^"'`]+)["'`]/g, mechanism: 'axios', urlGroup: 2, methodGroup: 1 },
    { pattern: /\.open\s*\(\s*["'`](\w+)["'`]\s*,\s*["'`]([^"'`]+)["'`]/g, mechanism: 'xhr', urlGroup: 2, methodGroup: 1 },
  ];

  for (const { pattern, mechanism, urlGroup, methodGroup } of patterns) {
    let match: RegExpExecArray | null;
    const regex = new RegExp(pattern.source, pattern.flags);

    while ((match = regex.exec(script)) !== null) {
      const url = match[urlGroup];
      if (!url) continue;

      const rawMethod = methodGroup ? match[methodGroup] : undefined;
      const inferred =
        rawMethod ?? (/\$\.post/.test(match[0]) ? 'POST' : /\$\.get/.test(match[0]) ? 'GET' : 'GET');

      const line = offsetToLine(script, match.index) - 1;
      calls.push({
        url,
        method: inferred,
        mechanism,
        line,
        snippet: lines[line]?.trim().slice(0, 200) ?? match[0],
      });
    }
  }

  return calls;
}
