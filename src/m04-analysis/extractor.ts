import type { DetectedCapability, FileAnalysis, FileRecord } from '../core/types';
import type { PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';

/**
 * The contract every language extractor implements.
 *
 * The architecture is explicit that AST parsing is a *technique* used inside
 * Module 04, not a module of its own, and that different languages need
 * different parsers. This interface is the seam: adding support for a new
 * technology means adding an extractor, not touching the pipeline.
 *
 * An extractor must never invent. When it cannot determine something it records
 * a diagnostic and leaves the field empty, so Module 05 can mark that part of
 * the application `unknown` rather than silently reporting absence.
 */
export interface ExtractorContext {
  file: FileRecord;
  content: string;
  /** All repository-relative paths, for resolving references. */
  knownFiles: Set<string>;
  config: PlatformConfig;
  logger: Logger;
  /**
   * Which syntax `content` is written in, when the file's own extension does
   * not say. Needed for embedded script: a `<script lang="ts">` inside a
   * `.vue` file is TypeScript, but the path ends in `.vue`, so extension
   * sniffing enables the wrong parser and the block fails to parse.
   *
   * Only overrides the parser. Evidence still cites `file.path`, so a finding
   * points at the real host file a reviewer can open.
   */
  syntax?: 'js' | 'jsx' | 'ts' | 'tsx';
  /**
   * Routing values recovered from configuration (see
   * `RepositoryInventory.configuration_values`), used to resolve endpoints
   * composed from an environment variable at runtime.
   */
  configValues?: Record<string, string>;
  /**
   * Capabilities this project declares (Module 02). Lets an extractor look
   * for the shape this application actually uses rather than one fixed
   * vocabulary - the difference between finding 8 validation rules and 1,589.
   */
  capabilities?: DetectedCapability[];
}

export interface Extractor {
  /** Stable name recorded on every FileAnalysis it produces. */
  readonly name: string;
  /** Languages (from the shared language map) this extractor handles. */
  readonly languages: string[];
  /** Optional extension gate when one language maps to several file roles. */
  readonly extensions?: string[];
  /** Higher priority wins when several extractors claim the same file. */
  readonly priority: number;

  supports(file: FileRecord): boolean;
  extract(context: ExtractorContext): FileAnalysis;
}

export function emptyAnalysis(file: string, language: string, extractor: string): FileAnalysis {
  return {
    file,
    language,
    extractor,
    status: 'ok',
    ui_elements: [],
    functions: [],
    classes: [],
    routes: [],
    api_calls: [],
    event_handlers: [],
    validations: [],
    db_operations: [],
    auth_checks: [],
    imports: [],
    navigation: [],
    outbound_calls: [],
    diagnostics: [],
  };
}

export class ExtractorRegistry {
  private readonly extractors: Extractor[] = [];

  register(extractor: Extractor): this {
    this.extractors.push(extractor);
    this.extractors.sort((a, b) => b.priority - a.priority);
    return this;
  }

  /** The highest-priority extractor claiming this file, if any. */
  resolve(file: FileRecord): Extractor | undefined {
    return this.extractors.find((e) => e.supports(file));
  }

  list(): Extractor[] {
    return [...this.extractors];
  }
}

/** Convert a character offset into a 1-based line number. */
export function offsetToLine(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content[i] === '\n') line++;
  }
  return line;
}

/** Extract an inclusive line range as text, for evidence snippets. */
export function sliceLines(content: string, start: number, end: number): string {
  return content
    .split('\n')
    .slice(Math.max(0, start - 1), end)
    .join('\n');
}

/**
 * Normalise an HTTP method string. Unknown is a real answer here: a call whose
 * method is computed at runtime must not be reported as GET by default, because
 * downstream modules would then assert against the wrong operation.
 */
export function normalizeHttpMethod(raw: string | undefined): import('../core/types').HttpMethod {
  if (!raw) return 'UNKNOWN';
  const upper = raw.trim().toUpperCase().replace(/['"`]/g, '');
  const known = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
  return (known.includes(upper) ? upper : 'UNKNOWN') as import('../core/types').HttpMethod;
}

/**
 * Decide whether a URL string is fully static.
 * Template literals with interpolation, string concatenation and variable
 * references all mean the real endpoint is only knowable at runtime.
 */
export function isDynamicUrl(url: string): boolean {
  return /\$\{|\+\s*\w|#[\w.]+#|\{[\w.]+\}|:[a-zA-Z]\w*|%s|\bformat\(|\.join\(/.test(url);
}

/** Collapse a dynamic URL into a comparable template, e.g. `/api/employees/{id}`. */
export function normalizeUrlTemplate(url: string): string {
  return url
    .replace(/\$\{[^}]*\}/g, '{param}')
    .replace(/#[\w.]+#/g, '{param}')
    .replace(/:[a-zA-Z]\w*/g, '{param}')
    .replace(/\{[\w.]+\}/g, '{param}')
    .replace(/\/\d+(?=\/|$)/g, '/{param}')
    .replace(/\?.*$/, '')
    .replace(/\/+$/, '')
    .trim();
}

/**
 * CFC remoting (`thing.cfc?method=foo`) is the one URL shape where the query
 * string IS the routing key, not noise to discard: every method on a
 * component normalises to the same path once `?method=...` is stripped, so
 * `normalizeUrlTemplate` alone collapses every distinct backend operation on
 * a `.cfc` into one indistinguishable template. This is checked first and,
 * when it matches, used INSTEAD of the generic template for that one URL -
 * every other shape keeps today's exact normalisation, unchanged.
 *
 * Matching on filename rather than full path is deliberate: the calling page
 * and the component practically never share a directory root (a page under
 * `admin/` calls `api/thing.cfc` for a component that lives on disk at
 * `admin/api/thing.cfc`), so requiring the directories to agree would simply
 * never bind this convention at all.
 */
export function normalizeCfcRemoteCall(url: string): string | undefined {
  const match = url.match(/([^/?]+\.cfc)\/?\?(?:.*&)?method=([a-zA-Z_]\w*)/i);
  if (!match) return undefined;
  return `${match[1].toLowerCase()}?method=${match[2].toLowerCase()}`;
}
