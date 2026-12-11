import { makeEvidence } from '../../core/evidence';
import { stableId } from '../../core/ids';
import { basenameNoExt } from '../../core/paths';
import type {
  FileAnalysis,
  FileRecord,
  FunctionSymbol,
  HttpMethod,
  ValidationKind,
} from '../../core/types';
import {
  emptyAnalysis,
  isDynamicUrl,
  normalizeHttpMethod,
  offsetToLine,
  sliceLines,
  type Extractor,
  type ExtractorContext,
} from '../extractor';

/**
 * ColdFusion (.cfc) extractor.
 *
 * There is no mature CFML AST library for Node, so this is targeted source
 * analysis rather than a parse tree - which the architecture explicitly allows
 * ("CFML-aware parser or targeted source analysis"). The important consequence
 * is honesty about strength: findings here are tagged `text-match` with lower
 * confidence than the Babel path, so Module 06 weights them accordingly and
 * Module 07 can require corroboration before asserting on them.
 *
 * CFML has two syntaxes - tag-based (<cffunction>) and script-based
 * (function x(){}) - and real codebases mix them inside one file, so both are
 * handled in a single pass.
 */

export class ColdFusionExtractor implements Extractor {
  readonly name = 'cfml-targeted';
  readonly languages = ['ColdFusion'];
  readonly extensions = ['.cfc'];
  readonly priority = 90;

  supports(file: FileRecord): boolean {
    return file.language === 'ColdFusion' && file.ext === '.cfc';
  }

  extract(context: ExtractorContext): FileAnalysis {
    const { file, content } = context;
    const analysis = emptyAnalysis(file.path, 'ColdFusion', this.name);

    const componentName = basenameNoExt(file.path);
    const evidenceFor = (line: number, note: string, symbol?: string, confidence = 0.8, span = 4) =>
      makeEvidence({
        file: file.path,
        symbol,
        line_start: line,
        line_end: line + span - 1,
        snippet: sliceLines(content, line, line + span - 1),
        type: 'text-match',
        confidence,
        note,
      });

    // --- Component declaration -------------------------------------------
    const componentMatch = content.match(
      /(?:<cfcomponent\b([^>]*)>|\bcomponent\b([^{]*)\{)/i,
    );
    if (componentMatch) {
      const attributes = parseCfAttributes(componentMatch[1] ?? componentMatch[2] ?? '');
      const line = offsetToLine(content, componentMatch.index ?? 0);

      analysis.classes.push({
        symbol_id: stableId('CLS', file.path, componentName),
        name: componentName,
        kind: inferComponentKind(componentName, attributes.extends),
        extends: attributes.extends,
        methods: [],
        line_start: line,
        line_end: content.split('\n').length,
        evidence: evidenceFor(line, `component "${componentName}" declared`, componentName, 0.9, 2),
      });
    }

    // --- Functions (both syntaxes) ---------------------------------------
    const functions = extractFunctions(content, componentName);
    for (const fn of functions) {
      analysis.functions.push({
        ...fn.symbol,
        symbol_id: stableId('FN', file.path, fn.symbol.name, String(fn.symbol.line_start)),
        evidence: evidenceFor(
          fn.symbol.line_start,
          `function "${fn.symbol.name}" declared`,
          fn.symbol.name,
          0.88,
          2,
        ),
      });

      // ColdBox handlers expose public methods as routes by convention.
      const route = inferColdBoxRoute(file.path, componentName, fn.symbol.name, fn.accessLevel);
      if (route) {
        analysis.routes.push({
          route_id: stableId('RT', file.path, route.path, route.method),
          path: route.path,
          method: route.method,
          handler_symbol: fn.symbol.name,
          controller: componentName,
          framework: 'ColdBox convention',
          dynamic: false,
          requires_auth: 'unknown',
          evidence: makeEvidence({
            file: file.path,
            symbol: fn.symbol.name,
            line_start: fn.symbol.line_start,
            snippet: sliceLines(content, fn.symbol.line_start, fn.symbol.line_start + 1),
            type: 'convention',
            // Convention-derived, not declared: the real route depends on
            // framework configuration this extractor cannot see.
            confidence: 0.55,
            verification: 'inferred',
            note: `ColdBox convention maps ${componentName}.${fn.symbol.name} to ${route.path}; actual routing may be overridden in config.`,
          }),
        });
      }

      // A `remote` function is directly callable from the browser at
      // `<this .cfc's path>?method=<name>` - plain Adobe/Lucee CFC remoting,
      // unrelated to any framework's router and present in a great many CFML
      // applications that are not using ColdBox's handler convention at all
      // (confirmed on the application this platform was investigated
      // against: every one of its backend operations is a `remote function`
      // outside any `handlers/` directory, so `inferColdBoxRoute` above never
      // fires, and historically nothing else did either - 43 of 43 API
      // bindings were unresolved). Unlike a framework convention, this
      // mapping is syntactic and unambiguous: the method name the browser
      // requests IS the function name declared here, so it earns a materially
      // higher confidence than the folder-guessing convention above.
      const cfcRoute = inferCfcRemoteRoute(file.path, fn.symbol.name, fn.accessLevel);
      if (cfcRoute) {
        analysis.routes.push({
          route_id: stableId('RT', file.path, cfcRoute.path, 'CFC'),
          path: cfcRoute.path,
          method: 'UNKNOWN',
          handler_symbol: fn.symbol.name,
          controller: componentName,
          framework: 'CFC remoting',
          dynamic: false,
          requires_auth: 'unknown',
          evidence: makeEvidence({
            file: file.path,
            symbol: fn.symbol.name,
            line_start: fn.symbol.line_start,
            snippet: sliceLines(content, fn.symbol.line_start, fn.symbol.line_start + 1),
            type: 'ast-node',
            confidence: 0.9,
            verification: 'verified',
            note: `"remote function ${fn.symbol.name}" in ${componentName}.cfc is directly callable at this path with ?method=${fn.symbol.name}.`,
          }),
        });
      }
    }

    if (analysis.classes.length && functions.length) {
      analysis.classes[0].methods = functions.map((f) => f.symbol.name);
    }

    // --- Explicit route declarations (ColdBox Router.cfc) ------------------
    extractColdBoxRoutes(content, file.path, analysis, evidenceFor);

    // --- Outbound HTTP (cfhttp) ------------------------------------------
    extractCfHttp(content, file.path, analysis, evidenceFor);

    // --- Database operations ---------------------------------------------
    extractCfQueries(content, file.path, analysis, evidenceFor, functions);

    // --- Validations ------------------------------------------------------
    extractValidations(content, file.path, analysis, evidenceFor, functions);

    // --- Authentication / authorization ----------------------------------
    extractAuthChecks(content, file.path, analysis, evidenceFor, functions);

    // --- Imports / component references ----------------------------------
    extractReferences(content, analysis);

    if (!functions.length) {
      analysis.status = 'partial';
      analysis.diagnostics.push(
        'No functions were recovered from this component; it may use a syntax this extractor does not cover.',
      );
    }

    return analysis;
  }
}

// ---------------------------------------------------------------------------
// Function extraction
// ---------------------------------------------------------------------------

interface ExtractedFunction {
  symbol: Omit<FunctionSymbol, 'symbol_id' | 'evidence'>;
  accessLevel: string;
  bodyStart: number;
  bodyEnd: number;
}

function extractFunctions(content: string, componentName: string): ExtractedFunction[] {
  const results: ExtractedFunction[] = [];
  const lines = content.split('\n');

  // Tag syntax: <cffunction name="createEmployee" access="public" ...>
  const tagPattern = /<cffunction\b([^>]*)>/gi;
  let match: RegExpExecArray | null;

  while ((match = tagPattern.exec(content)) !== null) {
    const attributes = parseCfAttributes(match[1]);
    if (!attributes.name) continue;

    const start = offsetToLine(content, match.index);
    const closeIndex = content.toLowerCase().indexOf('</cffunction>', match.index);
    const end = closeIndex >= 0 ? offsetToLine(content, closeIndex) : start;

    const body = closeIndex >= 0 ? content.slice(match.index, closeIndex) : '';

    results.push({
      symbol: {
        name: attributes.name,
        kind: 'method',
        owner: componentName,
        params: extractCfArguments(body),
        is_async: false,
        is_exported: (attributes.access ?? 'public').toLowerCase() === 'public',
        line_start: start,
        line_end: end,
        calls: extractCalledNames(body),
      },
      accessLevel: (attributes.access ?? 'public').toLowerCase(),
      bodyStart: start,
      bodyEnd: end,
    });
  }

  // Script syntax: public struct function createEmployee(required string name) {
  const scriptPattern =
    /^\s*(?:(public|private|package|remote)\s+)?(?:(\w+)\s+)?function\s+(\w+)\s*\(([^)]*)\)/gim;

  while ((match = scriptPattern.exec(content)) !== null) {
    const name = match[3];
    const start = offsetToLine(content, match.index);

    // Skip anything already captured by the tag pass.
    if (results.some((r) => r.symbol.name === name)) continue;

    const bodyEnd = findMatchingBrace(content, match.index);
    const end = bodyEnd > 0 ? offsetToLine(content, bodyEnd) : Math.min(start + 30, lines.length);
    const body = bodyEnd > 0 ? content.slice(match.index, bodyEnd) : '';

    results.push({
      symbol: {
        name,
        kind: 'method',
        owner: componentName,
        params: parseScriptArguments(match[4]),
        is_async: false,
        is_exported: (match[1] ?? 'public').toLowerCase() === 'public',
        line_start: start,
        line_end: end,
        calls: extractCalledNames(body),
      },
      accessLevel: (match[1] ?? 'public').toLowerCase(),
      bodyStart: start,
      bodyEnd: end,
    });
  }

  return results.sort((a, b) => a.symbol.line_start - b.symbol.line_start);
}

function extractCfArguments(body: string): Array<{ name: string; type?: string; optional?: boolean }> {
  const params: Array<{ name: string; type?: string; optional?: boolean }> = [];
  const pattern = /<cfargument\b([^>]*)>/gi;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const attributes = parseCfAttributes(match[1]);
    if (!attributes.name) continue;
    params.push({
      name: attributes.name,
      type: attributes.type,
      optional: (attributes.required ?? 'false').toLowerCase() !== 'true',
    });
  }
  return params;
}

function parseScriptArguments(raw: string): Array<{ name: string; type?: string; optional?: boolean }> {
  if (!raw.trim()) return [];

  return raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      // `required string employeeName = "x"`
      const required = /^required\b/i.test(part);
      const withoutRequired = part.replace(/^required\s+/i, '');
      const tokens = withoutRequired.split(/\s+/);

      const hasType = tokens.length > 1;
      const name = (hasType ? tokens[1] : tokens[0]).split('=')[0].trim();

      return {
        name,
        type: hasType ? tokens[0] : undefined,
        optional: !required,
      };
    })
    .filter((p) => p.name);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * ColdBox maps `handlers/Employee.cfc::index()` to `/employee/index`. This is a
 * convention, not a declaration, so the caller records it with reduced
 * confidence and `verification: inferred`.
 */
function inferColdBoxRoute(
  filePath: string,
  componentName: string,
  functionName: string,
  accessLevel: string,
): { path: string; method: HttpMethod } | undefined {
  if (accessLevel !== 'public') return undefined;
  if (!/(?:^|\/)handlers\//i.test(filePath)) return undefined;

  // ColdBox lifecycle methods are not actions.
  if (/^(?:init|onMissingAction|preHandler|postHandler|aroundHandler|onError|onInvalidHTTPMethod)$/i.test(functionName)) {
    return undefined;
  }

  const handlerPath = filePath
    .replace(/^.*?handlers\//i, '')
    .replace(/\.cfc$/i, '')
    .toLowerCase();

  const method: HttpMethod = /^(?:save|create|store|add|insert)/i.test(functionName)
    ? 'POST'
    : /^(?:update|edit|modify)/i.test(functionName)
      ? 'PUT'
      : /^(?:delete|remove|destroy)/i.test(functionName)
        ? 'DELETE'
        : /^(?:index|list|show|view|get|detail)/i.test(functionName)
          ? 'GET'
          : 'UNKNOWN';

  void componentName;

  // A handler inside a ColdBox module is served under that module's entry
  // point, not at the application root. Omitting it produced `/themes/index`
  // while the frontend actually calls `/ilsWebApi/themes/index`, so the two
  // could never match and the request stayed unbound to its handler.
  const entryPoint = coldBoxModuleEntryPoint(filePath);
  const prefix = entryPoint ? `/${entryPoint}` : '';

  return { path: `${prefix}/${handlerPath}/${functionName.toLowerCase()}`, method };
}

/**
 * The URL prefix a ColdBox module's handlers are served under.
 *
 * Taken from the module's folder name, which is what `this.entryPoint`
 * defaults to. A module CAN override it in `ModuleConfig.cfc`, and that
 * override is not read here - one more reason these routes stay
 * `convention`-typed and `inferred`, which is what makes Module 09b report
 * them as guessed rather than declared.
 */
export function coldBoxModuleEntryPoint(filePath: string): string | undefined {
  const match = filePath.match(/(?:^|\/)modules(?:_app)?\/([^/]+)\/handlers\//i);
  return match ? match[1] : undefined;
}

/**
 * Plain CFC remoting: `remote function foo()` in `thing.cfc` is directly
 * reachable at `.../thing.cfc?method=foo`, independent of any framework.
 *
 * The route is keyed on the CFC's filename rather than its full
 * repository-relative path, because the calling page and the component
 * rarely share a path root (a page under `admin/` typically calls
 * `api/thing.cfc` while the component itself lives at `admin/api/thing.cfc`
 * on disk) - matching on the directory would simply fail to bind a
 * convention that has no directory requirement in the first place. The
 * filename plus method name is what the browser actually requests and what
 * Adobe/Lucee actually dispatches on; a collision between two files sharing a
 * name is a real ambiguity worth surfacing, not one this extractor should
 * paper over by guessing which one is meant.
 */
function inferCfcRemoteRoute(filePath: string, functionName: string, accessLevel: string): { path: string } | undefined {
  if (accessLevel !== 'remote') return undefined;

  const filename = filePath.split('/').pop();
  if (!filename) return undefined;

  return { path: `${filename}?method=${functionName}` };
}

type EvidenceFactory = (line: number, note: string, symbol?: string, confidence?: number, span?: number) =>
  ReturnType<typeof makeEvidence>;

function extractColdBoxRoutes(
  content: string,
  filePath: string,
  analysis: FileAnalysis,
  evidenceFor: EvidenceFactory,
): void {
  // route( pattern="/employees/:id" ).to("employee.show")
  const patterns = [
    /\broute\s*\(\s*(?:pattern\s*=\s*)?["']([^"']+)["']([^)]*)\)/gi,
    /\baddRoute\s*\(\s*(?:pattern\s*=\s*)?["']([^"']+)["']([^)]*)\)/gi,
    /\.(get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']/gi,
  ];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    const regex = new RegExp(pattern.source, pattern.flags);

    while ((match = regex.exec(content)) !== null) {
      const isVerbForm = /^\.(get|post|put|patch|delete)/i.test(match[0]);
      const routePath = isVerbForm ? match[2] : match[1];
      const method: HttpMethod = isVerbForm ? normalizeHttpMethod(match[1]) : 'UNKNOWN';
      if (!routePath?.startsWith('/')) continue;

      const line = offsetToLine(content, match.index);
      const handlerMatch = match[0].match(/\.to\s*\(\s*["']([^"']+)["']/i);

      analysis.routes.push({
        route_id: stableId('RT', filePath, routePath, method),
        path: routePath,
        method,
        handler_symbol: handlerMatch?.[1],
        framework: 'ColdBox router',
        dynamic: isDynamicUrl(routePath),
        requires_auth: 'unknown',
        evidence: evidenceFor(line, `route "${routePath}" declared in router`, handlerMatch?.[1], 0.85, 2),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP, database, validation, auth
// ---------------------------------------------------------------------------

function extractCfHttp(
  content: string,
  filePath: string,
  analysis: FileAnalysis,
  evidenceFor: EvidenceFactory,
): void {
  const pattern = /<cfhttp\b([^>]*)>/gi;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const attributes = parseCfAttributes(match[1]);
    if (!attributes.url || !looksLikeHttpTarget(attributes.url)) continue;

    const line = offsetToLine(content, match.index);
    analysis.api_calls.push({
      call_id: stableId('API', filePath, attributes.url, attributes.method ?? 'GET'),
      url: attributes.url,
      method: normalizeHttpMethod(attributes.method ?? 'GET'),
      mechanism: 'cfhttp',
      dynamic: isDynamicUrl(attributes.url),
      evidence: evidenceFor(line, `cfhttp calls ${attributes.url}`, undefined, 0.88, 2),
    });
  }

  // Script form: cfhttp(url="...", method="post")
  const scriptPattern = /\bcfhttp\s*\(\s*([^)]*)\)/gi;
  while ((match = scriptPattern.exec(content)) !== null) {
    const attributes = parseCfAttributes(match[1].replace(/,/g, ' '));
    if (!attributes.url || !looksLikeHttpTarget(attributes.url)) continue;

    const line = offsetToLine(content, match.index);
    analysis.api_calls.push({
      call_id: stableId('API', filePath, attributes.url, attributes.method ?? 'GET'),
      url: attributes.url,
      method: normalizeHttpMethod(attributes.method ?? 'GET'),
      mechanism: 'cfhttp',
      dynamic: isDynamicUrl(attributes.url),
      evidence: evidenceFor(line, `cfhttp calls ${attributes.url}`, undefined, 0.85, 2),
    });
  }
}

function extractCfQueries(
  content: string,
  filePath: string,
  analysis: FileAnalysis,
  evidenceFor: EvidenceFactory,
  functions: ExtractedFunction[],
): void {
  const blocks: Array<{ sql: string; line: number }> = [];

  // <cfquery name="getEmployees">SELECT ...</cfquery>
  const tagPattern = /<cfquery\b[^>]*>([\s\S]*?)<\/cfquery>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(content)) !== null) {
    blocks.push({ sql: match[1], line: offsetToLine(content, match.index) });
  }

  // queryExecute("SELECT ...", {...})
  const executePattern = /\bqueryExecute\s*\(\s*(["'])([\s\S]*?)\1/gi;
  while ((match = executePattern.exec(content)) !== null) {
    blocks.push({ sql: match[2], line: offsetToLine(content, match.index) });
  }

  for (const block of blocks) {
    const { verb, entities } = parseSql(block.sql);
    if (verb === 'unknown' && !entities.length) continue;

    analysis.db_operations.push({
      operation_id: stableId('DB', filePath, verb, entities.join(','), String(block.line)),
      verb,
      entities,
      enclosing_symbol: enclosingFunctionName(functions, block.line),
      evidence: evidenceFor(
        block.line,
        `${verb.toUpperCase()} on ${entities.join(', ') || 'unknown table'}`,
        enclosingFunctionName(functions, block.line),
        0.85,
        3,
      ),
    });
  }
}

function extractValidations(
  content: string,
  filePath: string,
  analysis: FileAnalysis,
  evidenceFor: EvidenceFactory,
  functions: ExtractedFunction[],
): void {
  const seen = new Set<string>();

  const record = (line: number, message: string, field: string | undefined, kind: ValidationKind): void => {
    const key = `${line}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);

    analysis.validations.push({
      rule_id: stableId('VAL', filePath, message, String(line)),
      kind,
      description: message,
      field,
      message,
      enclosing_symbol: enclosingFunctionName(functions, line),
      layer: 'backend',
      evidence: evidenceFor(line, `validation rejects input with "${message}"`, undefined, 0.85, 3),
    });
  };

  // <cfthrow message="Employee name is required">
  const throwTagPattern = /<cfthrow\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = throwTagPattern.exec(content)) !== null) {
    const attributes = parseCfAttributes(match[1]);
    const message = attributes.message ?? attributes.detail;
    if (!message) continue;

    const line = offsetToLine(content, match.index);
    record(line, message, inferFieldFromMessage(message), classifyMessage(message));
  }

  // throw(message="...") / throw("...")
  const throwScriptPattern = /\bthrow\s*\(\s*(?:message\s*=\s*)?["']([^"']+)["']/gi;
  while ((match = throwScriptPattern.exec(content)) !== null) {
    const message = match[1];
    const line = offsetToLine(content, match.index);
    record(line, message, inferFieldFromMessage(message), classifyMessage(message));
  }

  // if (!len(trim(arguments.employeeName))) { ... "required" ... }
  const guardPattern =
    /\bif\s*\(\s*([^)]{3,120})\)\s*\{([\s\S]{0,300}?)\}/gi;
  while ((match = guardPattern.exec(content)) !== null) {
    const condition = match[1];
    const body = match[2];

    const messageMatch = body.match(/["']([^"']{8,160})["']/);
    if (!messageMatch) continue;
    if (!/\b(?:required|invalid|must|cannot|not valid|missing|empty|exists|already)\b/i.test(messageMatch[1])) continue;

    const line = offsetToLine(content, match.index);
    const field = inferFieldFromCondition(condition) ?? inferFieldFromMessage(messageMatch[1]);
    record(line, messageMatch[1], field, classifyMessage(messageMatch[1]));
  }

  // cfargument required="true" IS an enforced rule, declared not inferred.
  const argumentPattern = /<cfargument\b([^>]*)>/gi;
  while ((match = argumentPattern.exec(content)) !== null) {
    const attributes = parseCfAttributes(match[1]);
    if (!attributes.name) continue;
    if ((attributes.required ?? 'false').toLowerCase() !== 'true') continue;

    const line = offsetToLine(content, match.index);
    const message = `${attributes.name} is required`;

    analysis.validations.push({
      rule_id: stableId('VAL', filePath, attributes.name, 'required', String(line)),
      kind: 'required',
      description: message,
      field: attributes.name,
      enclosing_symbol: enclosingFunctionName(functions, line),
      layer: 'backend',
      evidence: evidenceFor(line, `cfargument "${attributes.name}" declared required="true"`, attributes.name, 0.9, 1),
    });

    if (attributes.type && !['any', 'string'].includes(attributes.type.toLowerCase())) {
      analysis.validations.push({
        rule_id: stableId('VAL', filePath, attributes.name, 'type', String(line)),
        kind: 'type',
        description: `${attributes.name} must be of type ${attributes.type}`,
        field: attributes.name,
        params: { type: attributes.type },
        enclosing_symbol: enclosingFunctionName(functions, line),
        layer: 'backend',
        evidence: evidenceFor(line, `cfargument "${attributes.name}" declared type="${attributes.type}"`, attributes.name, 0.88, 1),
      });
    }
  }
}

function extractAuthChecks(
  content: string,
  filePath: string,
  analysis: FileAnalysis,
  evidenceFor: EvidenceFactory,
  functions: ExtractedFunction[],
): void {
  const patterns: Array<{ pattern: RegExp; kind: 'authentication' | 'authorization' | 'role' }> = [
    { pattern: /\b(?:isLoggedIn|isAuthenticated|isUserLoggedIn|checkLogin|requireLogin)\s*\(/gi, kind: 'authentication' },
    { pattern: /\bsession\.(?:user|userId|isLoggedIn|auth)\b/gi, kind: 'authentication' },
    { pattern: /\b(?:hasPermission|isUserInRole|hasRole|checkPermission|can)\s*\(\s*["']([^"']+)["']/gi, kind: 'role' },
    { pattern: /\bsecured\s*=\s*["']([^"']+)["']/gi, kind: 'authorization' },
  ];

  const seen = new Set<number>();

  for (const { pattern, kind } of patterns) {
    const regex = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;

    while ((match = regex.exec(content)) !== null) {
      const line = offsetToLine(content, match.index);
      if (seen.has(line)) continue;
      seen.add(line);

      analysis.auth_checks.push({
        check_id: stableId('AUTH', filePath, String(line), kind),
        kind,
        subject: match[1],
        enclosing_symbol: enclosingFunctionName(functions, line),
        evidence: evidenceFor(
          line,
          match[1] ? `${kind} check for "${match[1]}"` : `${kind} check present`,
          undefined,
          0.8,
          2,
        ),
      });
    }
  }
}

function extractReferences(content: string, analysis: FileAnalysis): void {
  const patterns = [
    /\bcreateObject\s*\(\s*["']component["']\s*,\s*["']([^"']+)["']/gi,
    /\bnew\s+([\w.]+)\s*\(/g,
    /\bextends\s*=\s*["']([^"']+)["']/gi,
    /\bproperty\b[^;>]*\btype\s*=\s*["']([\w.]+)["']/gi,
  ];

  const seen = new Set<string>();

  for (const pattern of patterns) {
    const regex = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;

    while ((match = regex.exec(content)) !== null) {
      const specifier = match[1];
      if (!specifier || seen.has(specifier)) continue;
      // `new Date()` and similar built-ins are not component references.
      if (!specifier.includes('.') && /^(?:Date|Array|Struct|Query|String|Number)$/i.test(specifier)) continue;

      seen.add(specifier);
      analysis.imports.push({
        specifier,
        external: false,
        symbols: [specifier.split('.').pop() ?? specifier],
        line: offsetToLine(content, match.index),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * True when a `cfhttp` `url` attribute carries at least a URL path, scheme, or
 * server-page extension, rather than a bare CFML variable/property expression
 * such as `apiUrl`, `catalog_HTML`, or `getTemplateAsArray[1].template_catalog`.
 */
function looksLikeHttpTarget(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (trimmed.includes('/')) return true;
  if (/\.(?:cfc|cfm|php|aspx?|jsp)\b/i.test(trimmed)) return true;
  return false;
}

/** Parse `name="x" access="public"` into a lowercase-keyed record. */
function parseCfAttributes(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  const pattern = /(\w[\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>,)]+))/g;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    result[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return result;
}

function inferComponentKind(name: string, superClass?: string): 'controller' | 'service' | 'model' | 'repository' | 'class' {
  if (/Handler$|Controller$/i.test(name)) return 'controller';
  if (/Service$/i.test(name)) return 'service';
  if (/Gateway$|DAO$|Repository$/i.test(name)) return 'repository';
  if (/Model$|Entity$|Bean$/i.test(name)) return 'model';
  if (superClass && /handler/i.test(superClass)) return 'controller';
  return 'class';
}

function findMatchingBrace(content: string, startIndex: number): number {
  const open = content.indexOf('{', startIndex);
  if (open < 0) return -1;

  let depth = 0;
  let inString: string | null = null;

  for (let i = open; i < content.length; i++) {
    const char = content[i];

    if (inString) {
      if (char === inString && content[i - 1] !== '\\') inString = null;
      continue;
    }
    if (char === '"' || char === "'") {
      inString = char;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractCalledNames(body: string): string[] {
  const names = new Set<string>();
  const pattern = /\b([A-Za-z_][\w.]*)\s*\(/g;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const name = match[1];
    // CFML built-ins are noise for call-graph purposes.
    if (/^(?:if|for|while|switch|return|len|trim|isNull|isDefined|structNew|arrayNew|queryNew|cfhttp|writeOutput|createObject)$/i.test(name)) {
      continue;
    }
    names.add(name);
  }
  return [...names].slice(0, 50);
}

function enclosingFunctionName(functions: ExtractedFunction[], line: number): string | undefined {
  const match = functions.find((f) => line >= f.bodyStart && line <= f.bodyEnd);
  return match?.symbol.name;
}

function parseSql(sql: string): { verb: 'select' | 'insert' | 'update' | 'delete' | 'upsert' | 'unknown'; entities: string[] } {
  const normalized = sql.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const entities = new Set<string>();

  let verb: 'select' | 'insert' | 'update' | 'delete' | 'upsert' | 'unknown' = 'unknown';
  if (/^\s*select\b/i.test(normalized)) verb = 'select';
  else if (/^\s*insert\b/i.test(normalized)) verb = 'insert';
  else if (/^\s*update\b/i.test(normalized)) verb = 'update';
  else if (/^\s*delete\b/i.test(normalized)) verb = 'delete';
  else if (/^\s*merge\b/i.test(normalized)) verb = 'upsert';

  const tablePatterns = [
    /\bfrom\s+([\w.[\]"]+)/gi,
    /\bjoin\s+([\w.[\]"]+)/gi,
    /\binto\s+([\w.[\]"]+)/gi,
    /\bupdate\s+([\w.[\]"]+)/gi,
  ];

  for (const pattern of tablePatterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(normalized)) !== null) {
      const table = match[1].replace(/[[\]"]/g, '').split('.').pop();
      if (table && !/^(?:select|where|set|values)$/i.test(table)) entities.add(table);
    }
  }

  return { verb, entities: [...entities] };
}

function classifyMessage(message: string): ValidationKind {
  const lower = message.toLowerCase();
  if (/\brequired\b|\bmissing\b|cannot be empty|must be provided|is empty/.test(lower)) return 'required';
  if (/\bemail\b|\bformat\b|\bpattern\b|not valid|invalid format/.test(lower)) return 'format';
  if (/\blength\b|\bcharacters\b|too long|too short/.test(lower)) return 'length';
  if (/already exists|duplicate|taken|unique/.test(lower)) return 'uniqueness';
  if (/greater than|less than|at least|at most|between|range/.test(lower)) return 'range';
  return 'custom';
}

function inferFieldFromMessage(message: string): string | undefined {
  // "Employee name is required" -> "Employee name"
  const match = message.match(/^([A-Za-z][\w\s]{1,40}?)\s+(?:is|must|cannot|should|has)\b/i);
  return match?.[1]?.trim();
}

function inferFieldFromCondition(condition: string): string | undefined {
  const match = condition.match(/(?:arguments|form|rc|url|local)\.(\w+)/i);
  return match?.[1];
}
