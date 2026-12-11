import { makeEvidence } from '../core/evidence';
import { stableId } from '../core/ids';
import type {
  ApiCall,
  ArchitecturalLayer,
  FileAnalysis,
  ImplementationFlow,
  RouteDefinition,
  SourceEvidence,
} from '../core/types';
import { normalizeCfcRemoteCall, normalizeUrlTemplate } from './extractor';

/** Prefer the CFC-remoting key when a URL has that shape; otherwise the generic template. */
function bindingTemplate(url: string): string {
  return normalizeCfcRemoteCall(url) ?? normalizeUrlTemplate(url);
}

/**
 * Cross-file implementation flow tracing.
 *
 * Produces the chain the architecture asks for:
 *
 *   EmployeeForm.jsx → POST /api/employees → EmployeeController.cfc
 *                    → EmployeeService.cfc → EmployeeModel.cfc → Database
 *
 * Two properties matter more than completeness:
 *
 *  1. A flow records where it STOPPED and why. A chain that cannot reach the
 *     database because the backend lives in another repository is recorded as
 *     `partial` with a reason, never silently truncated - Module 05 turns that
 *     into `backend_analysis: unavailable`, and Module 06 then knows not to
 *     assert on persistence.
 *
 *  2. Linking is done on normalised URL templates, not file paths, which is
 *     what lets a React call bind to a ColdFusion route. Technology boundaries
 *     are where enterprise apps actually live.
 */

export interface FlowTraceOptions {
  analyses: FileAnalysis[];
  /** file -> architectural layer, from Module 03. */
  layerOf: (file: string) => ArchitecturalLayer;
  /** file -> language, for cross-technology detection. */
  languageOf: (file: string) => string | undefined;
  maxDepth: number;
  /**
   * Routing values recovered from configuration. Used to disambiguate a
   * relative call that matches the same action in several mounted modules.
   */
  configValues?: Record<string, string>;
}

export interface ApiBinding {
  call: ApiCall;
  callFile: string;
  route?: RouteDefinition;
  routeFile?: string;
  resolution: 'resolved' | 'unresolved-external' | 'unresolved-internal';
  crossTechnology: boolean;
  note?: string;
}

/**
 * Match frontend API calls to backend route definitions.
 * Exposed separately because Module 05 needs the bindings themselves, not just
 * the flows built from them.
 */
export function bindApiCallsToRoutes(options: FlowTraceOptions): ApiBinding[] {
  const { analyses, languageOf } = options;
  const mountedPrefixes = mountedPrefixesFrom(options.configValues);

  // Index routes by normalised template + method, and by template alone so a
  // call whose method we could not resolve can still find its handler.
  const byTemplateAndMethod = new Map<string, Array<{ route: RouteDefinition; file: string }>>();
  const byTemplate = new Map<string, Array<{ route: RouteDefinition; file: string }>>();

  for (const analysis of analyses) {
    for (const route of analysis.routes) {
      const template = bindingTemplate(route.path);
      if (!template) continue;

      push(byTemplate, template, { route, file: analysis.file });
      push(byTemplateAndMethod, `${route.method}::${template}`, { route, file: analysis.file });
    }
  }

  const bindings: ApiBinding[] = [];

  for (const analysis of analyses) {
    for (const call of analysis.api_calls) {
      const template = bindingTemplate(call.url);
      const callLanguage = languageOf(analysis.file);

      // An absolute URL to another host is external by definition.
      if (/^(?:https?:)?\/\//.test(call.url)) {
        bindings.push({
          call,
          callFile: analysis.file,
          resolution: 'unresolved-external',
          crossTechnology: false,
          note: 'Call targets an absolute external URL; its implementation is outside this repository.',
        });
        continue;
      }

      const exact = hasStaticSegment(template) ? byTemplateAndMethod.get(`${call.method}::${template}`) ?? [] : [];
      const looseCandidates = hasStaticSegment(template) ? byTemplate.get(template) ?? [] : [];

      // Prefer an exact method match; fall back to path-only when the call's
      // method could not be resolved statically.
      const candidates = exact.length
        ? exact
        : call.method === 'UNKNOWN'
          ? looseCandidates
          : looseCandidates.filter((c) => c.route.method === 'UNKNOWN');

      // Try a suffix match for calls that include a base path the routes omit
      // (`/api/employees` vs a router mounted at `/api` declaring `/employees`).
      const resolved = hasStaticSegment(template)
        ? candidates[0] ?? findBySuffix(template, byTemplate, mountedPrefixes)
        : undefined;

      if (!resolved) {
        bindings.push({
          call,
          callFile: analysis.file,
          resolution: 'unresolved-internal',
          crossTechnology: false,
          note: call.dynamic
            ? 'Endpoint is constructed at runtime; no static route match could be established.'
            : 'No route definition matching this endpoint was found in the analysed source.',
        });
        continue;
      }

      const routeLanguage = languageOf(resolved.file);

      bindings.push({
        call,
        callFile: analysis.file,
        route: resolved.route,
        routeFile: resolved.file,
        resolution: 'resolved',
        crossTechnology: Boolean(callLanguage && routeLanguage && callLanguage !== routeLanguage),
      });
    }
  }

  return bindings;
}

/**
 * Resolve a request that lives behind an imported function.
 *
 * Precision comes from using the real call edge rather than guessing: the
 * extractor records which imported symbol a function actually invokes
 * (`outbound_calls`), the import record says which file that symbol came
 * from, and the target file says which of its functions issues the request
 * (`enclosing_symbol`). So importing `getThemes` attributes only the themes
 * endpoint - never every request the service module happens to contain.
 */
function findCallViaImportedSymbol(
  analysis: FileAnalysis,
  handlerSymbol: string,
  analysisByFile: Map<string, FileAnalysis>,
): { call: ApiCall; file: string; symbol: string } | undefined {
  const outbound = analysis.outbound_calls ?? [];
  if (!outbound.length) return undefined;

  // Prefer calls made by the handler itself; fall back to any call in the
  // file, since a handler may delegate through a local helper.
  const candidates = [
    ...outbound.filter((o) => handlerSymbol && o.enclosing_symbol === handlerSymbol),
    ...outbound.filter((o) => !handlerSymbol || o.enclosing_symbol !== handlerSymbol),
  ];

  for (const edge of candidates) {
    const imported = analysis.imports.find((i) => i.specifier === edge.module && i.resolved_path);
    if (!imported?.resolved_path) continue;

    const target = analysisByFile.get(imported.resolved_path);
    if (!target) continue;

    const call = target.api_calls.find((c) => c.enclosing_symbol === edge.symbol);
    if (call) return { call, file: target.file, symbol: edge.symbol };
  }

  return undefined;
}

/**
 * A template made solely of `{param}` placeholders (e.g. `#Aurl#` -> `{param}`)
 * has no static path to bind against and must never match wildcard routes
 * like `/:anything`.
 */
function hasStaticSegment(template: string): boolean {
  return /[a-z0-9]/i.test(template.replace(/\{param\}/g, ''));
}

function findBySuffix(
  template: string,
  byTemplate: Map<string, Array<{ route: RouteDefinition; file: string }>>,
  mountedPrefixes: string[] = [],
): { route: RouteDefinition; file: string } | undefined {
  // Compared case-insensitively on purpose. Extractors normalise a route's
  // path to lower case while a frontend call keeps the casing it was written
  // with, so `login/dealerCategory` and `/ilsWebApi/login/dealercategory`
  // are the same endpoint described twice. Measured on a real application:
  // every unresolved internal call was camelCase and every call that bound
  // was already lower case.
  const normA = template.replace(/^\/+/, '').toLowerCase();
  if (!normA || !hasStaticSegment(normA)) return undefined;

  const matches: Array<{ route: RouteDefinition; file: string }> = [];

  for (const [candidate, entries] of byTemplate) {
    if (!candidate || candidate.length < 4 || !hasStaticSegment(candidate)) continue;
    const normB = candidate.replace(/^\/+/, '').toLowerCase();
    if (normA === normB || normA.endsWith(`/${normB}`) || normB.endsWith(`/${normA}`)) {
      matches.push(...entries);
    }
  }

  if (!matches.length) return undefined;
  if (matches.length === 1) return matches[0];

  // The same action is frequently mounted in several modules - a web API and
  // a mobile API exposing `login/logout` apiece. Picking whichever the map
  // happened to hold first is a coin toss that silently attributes a
  // frontend call to the wrong backend. The application's own configured API
  // base says which module it actually talks to.
  for (const prefix of mountedPrefixes) {
    const preferred = matches.find((m) => m.route.path.toLowerCase().startsWith(prefix));
    if (preferred) return preferred;
  }

  // Genuinely ambiguous: no configured base distinguishes them. Refusing is
  // better than guessing, since a wrong handler produces a confidently wrong
  // expected result.
  return undefined;
}

/**
 * Mount prefixes the application's configuration says it calls, most specific
 * first, e.g. `http://host:43756/ilsWebApi/` -> `/ilswebapi`.
 */
function mountedPrefixesFrom(configValues: Record<string, string> | undefined): string[] {
  if (!configValues) return [];

  const prefixes = new Set<string>();
  for (const value of Object.values(configValues)) {
    const path = value.match(/^https?:\/\/[^/]+(\/.*)$/i)?.[1] ?? (value.startsWith('/') ? value : undefined);
    const trimmed = path?.replace(/\/+$/, '').toLowerCase();
    if (trimmed && trimmed.length > 1) prefixes.add(trimmed);
  }

  // Longest first: a more specific mount wins over a shorter one it contains.
  return [...prefixes].sort((a, b) => b.length - a.length);
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

/**
 * Build end-to-end flows starting from UI elements that have a bound handler.
 * A flow with no UI entry point is not useful for browser testing, so tracing
 * is anchored at the UI and walks forward.
 */
export function traceImplementationFlows(options: FlowTraceOptions, bindings: ApiBinding[]): ImplementationFlow[] {
  const { analyses, layerOf, languageOf, maxDepth } = options;

  const analysisByFile = new Map(analyses.map((a) => [a.file, a]));
  const bindingsByCallId = new Map(bindings.map((b) => [b.call.call_id, b]));

  // Symbol -> the file(s) that define it, for walking controller → service → model.
  const definitionsBySymbol = new Map<string, Array<{ file: string; analysis: FileAnalysis }>>();
  for (const analysis of analyses) {
    for (const fn of analysis.functions) {
      push(definitionsBySymbol, fn.name.toLowerCase(), { file: analysis.file, analysis });
    }
    for (const cls of analysis.classes) {
      push(definitionsBySymbol, cls.name.toLowerCase(), { file: analysis.file, analysis });
    }
  }

  const flows: ImplementationFlow[] = [];

  for (const analysis of analyses) {
    for (const element of analysis.ui_elements) {
      // Only elements that actually do something can start a flow.
      if (!element.handlers.length && element.kind !== 'form') continue;

      for (const handler of element.handlers.length ? element.handlers : [{ event: 'submit', symbol: '' }]) {
        const flow = buildFlow({
          startFile: analysis.file,
          startAnalysis: analysis,
          elementLabel: element.label ?? element.text ?? element.name ?? element.kind,
          handlerSymbol: handler.symbol,
          event: handler.event,
          analysisByFile,
          bindingsByCallId,
          definitionsBySymbol,
          layerOf,
          languageOf,
          maxDepth,
        });

        if (flow && flow.steps.length >= 2) flows.push(flow);
      }
    }
  }

  // Deduplicate flows that converge on the same chain.
  const seen = new Set<string>();
  return flows.filter((flow) => {
    const key = flow.steps.map((s) => `${s.file}:${s.symbol ?? ''}`).join('>');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface BuildFlowOptions {
  startFile: string;
  startAnalysis: FileAnalysis;
  elementLabel: string;
  handlerSymbol: string;
  event: string;
  analysisByFile: Map<string, FileAnalysis>;
  bindingsByCallId: Map<string, ApiBinding>;
  definitionsBySymbol: Map<string, Array<{ file: string; analysis: FileAnalysis }>>;
  layerOf: (file: string) => ArchitecturalLayer;
  languageOf: (file: string) => string | undefined;
  maxDepth: number;
}

function buildFlow(options: BuildFlowOptions): ImplementationFlow | undefined {
  const {
    startFile,
    startAnalysis,
    elementLabel,
    handlerSymbol,
    event,
    analysisByFile,
    bindingsByCallId,
    definitionsBySymbol,
    layerOf,
    languageOf,
    maxDepth,
  } = options;

  const steps: ImplementationFlow['steps'] = [];
  const languages = new Set<string>();
  const visited = new Set<string>();

  const addLanguage = (file: string): void => {
    const language = languageOf(file);
    if (language) languages.add(language);
  };

  // Step 1 - the UI element.
  steps.push({
    layer: 'frontend',
    file: startFile,
    symbol: handlerSymbol || undefined,
    description: `User ${event === 'submit' ? 'submits' : event + 's'} "${elementLabel}"`,
  });
  addLanguage(startFile);

  // Step 2 - the handler function.
  const handlerFn = handlerSymbol
    ? startAnalysis.functions.find((f) => f.name === handlerSymbol)
    : undefined;

  if (handlerFn) {
    steps.push({
      layer: 'frontend',
      file: startFile,
      symbol: handlerFn.name,
      description: `Handler ${handlerFn.name}() executes`,
      evidence: handlerFn.evidence,
    });
  }

  // Step 3 - the API call the handler makes.
  let call = findCallForHandler(startAnalysis, handlerSymbol, handlerFn?.line_start, handlerFn?.line_end);
  let callFile = startFile;

  // The request is frequently not in this file at all: the component calls
  // `getThemes()` and `services/api.js` issues the request. Follow that one
  // hop, otherwise a UI whose data access is centralised - which is how
  // essentially every SPA is built - traces no flow at all.
  if (!call) {
    const viaService = findCallViaImportedSymbol(startAnalysis, handlerSymbol, analysisByFile);
    if (viaService) {
      call = viaService.call;
      callFile = viaService.file;
      steps.push({
        layer: 'frontend',
        file: viaService.file,
        symbol: viaService.call.enclosing_symbol,
        description: `${viaService.symbol}() in ${viaService.file.split('/').pop()} issues the request`,
      });
      addLanguage(viaService.file);
    }
  }

  if (!call) {
    // No outbound call. This is a legitimate UI-only interaction (toggling a
    // panel, client-side filtering), not a broken trace.
    return {
      flow_id: stableId('FLOW', startFile, handlerSymbol, elementLabel),
      steps,
      cross_technology: false,
      completeness: steps.length >= 2 ? 'complete' : 'partial',
      terminated_reason:
        steps.length >= 2
          ? 'Interaction is handled entirely on the client; no server call was found.'
          : 'No handler implementation was found for this element.',
    };
  }

  steps.push({
    layer: 'api',
    file: callFile,
    symbol: call.enclosing_symbol,
    description: `${call.method} ${call.url}${call.dynamic ? ' (endpoint built at runtime)' : ''}`,
    evidence: call.evidence,
  });

  const binding = bindingsByCallId.get(call.call_id);

  if (!binding || binding.resolution !== 'resolved' || !binding.route || !binding.routeFile) {
    return {
      flow_id: stableId('FLOW', startFile, handlerSymbol, call.url),
      steps,
      cross_technology: languages.size > 1,
      completeness: 'partial',
      terminated_reason:
        binding?.note ??
        'No backend route matching this call was found in the analysed source; the implementation may be outside this repository.',
    };
  }

  // Step 4 - the backend route handler.
  const routeFile = binding.routeFile;
  addLanguage(routeFile);

  steps.push({
    layer: 'backend',
    file: routeFile,
    symbol: binding.route.handler_symbol,
    description: `Route ${binding.route.method} ${binding.route.path} handled by ${binding.route.handler_symbol ?? 'an unnamed handler'}`,
    evidence: binding.route.evidence,
  });

  // Steps 5+ - walk the backend call chain toward the data layer.
  let currentFile = routeFile;
  let currentSymbol = binding.route.handler_symbol;
  let depth = 0;

  while (depth < maxDepth) {
    depth++;

    const analysis = analysisByFile.get(currentFile);
    if (!analysis) break;

    const key = `${currentFile}:${currentSymbol ?? ''}`;
    if (visited.has(key)) break;
    visited.add(key);

    // A database operation inside the current symbol ends the chain.
    const dbOperation = analysis.db_operations.find(
      (op) => !currentSymbol || op.enclosing_symbol === currentSymbol || !op.enclosing_symbol,
    );

    if (dbOperation) {
      steps.push({
        layer: 'data',
        file: currentFile,
        symbol: dbOperation.enclosing_symbol,
        description: `${dbOperation.verb.toUpperCase()} on ${dbOperation.entities.join(', ') || 'an unnamed entity'}`,
        evidence: dbOperation.evidence,
      });
      addLanguage(currentFile);

      return {
        flow_id: stableId('FLOW', startFile, handlerSymbol, call.url),
        steps,
        cross_technology: languages.size > 1,
        completeness: 'complete',
      };
    }

    // Otherwise follow the next call out of the current symbol.
    const next = findNextHop(analysis, currentSymbol, definitionsBySymbol, currentFile);
    if (!next) break;

    addLanguage(next.file);
    steps.push({
      layer: layerOf(next.file),
      file: next.file,
      symbol: next.symbol,
      description: `${next.symbol}() in ${next.file.split('/').pop()}`,
      evidence: next.evidence,
    });

    currentFile = next.file;
    currentSymbol = next.symbol;
  }

  return {
    flow_id: stableId('FLOW', startFile, handlerSymbol, call.url),
    steps,
    cross_technology: languages.size > 1,
    completeness: 'partial',
    terminated_reason:
      depth >= maxDepth
        ? `Trace stopped after ${maxDepth} hops without reaching a data operation.`
        : 'No further implementation could be resolved; the chain may continue in code outside this repository.',
  };
}

/** The API call a handler issues, preferring one inside the handler's line range. */
function findCallForHandler(
  analysis: FileAnalysis,
  handlerSymbol: string,
  lineStart?: number,
  lineEnd?: number,
): ApiCall | undefined {
  const byEnclosing = analysis.api_calls.find((c) => c.enclosing_symbol === handlerSymbol);
  if (byEnclosing) return byEnclosing;

  if (lineStart !== undefined && lineEnd !== undefined) {
    const byRange = analysis.api_calls.find((c) => {
      const line = c.evidence.line_start;
      return line !== undefined && line >= lineStart && line <= lineEnd;
    });
    if (byRange) return byRange;
  }

  // A file with exactly one outbound call and one handler is unambiguous.
  if (analysis.api_calls.length === 1 && analysis.ui_elements.length <= 3) return analysis.api_calls[0];

  return undefined;
}

interface NextHop {
  file: string;
  symbol: string;
  evidence: SourceEvidence;
}

/**
 * Follow a call out of the current symbol into another file.
 * Prefers service/repository-shaped destinations, which is how layered
 * backends are actually organised.
 */
function findNextHop(
  analysis: FileAnalysis,
  currentSymbol: string | undefined,
  definitionsBySymbol: Map<string, Array<{ file: string; analysis: FileAnalysis }>>,
  currentFile: string,
): NextHop | undefined {
  const fn = currentSymbol ? analysis.functions.find((f) => f.name === currentSymbol) : undefined;
  const candidateNames = fn?.calls ?? [];

  const ranked = [...candidateNames].sort((a, b) => score(b) - score(a));

  for (const rawName of ranked) {
    // `employeeService.save` -> look up `save`, but remember the receiver.
    const parts = rawName.split('.');
    const symbolName = parts[parts.length - 1];
    const receiver = parts.length > 1 ? parts[0] : undefined;

    const definitions = definitionsBySymbol.get(symbolName.toLowerCase());
    if (!definitions?.length) continue;

    // Prefer a definition in a different file whose name matches the receiver.
    const preferred =
      definitions.find(
        (d) =>
          d.file !== currentFile &&
          receiver &&
          d.file.toLowerCase().includes(receiver.replace(/service|repo|repository|dao|model/i, '').toLowerCase()),
      ) ?? definitions.find((d) => d.file !== currentFile);

    if (!preferred) continue;

    const definition = preferred.analysis.functions.find((f) => f.name === symbolName);

    return {
      file: preferred.file,
      symbol: symbolName,
      evidence:
        definition?.evidence ??
        makeEvidence({
          file: preferred.file,
          symbol: symbolName,
          type: 'symbol',
          confidence: 0.6,
          verification: 'inferred',
          note: `resolved call "${rawName}" by symbol name; multiple definitions may exist`,
        }),
    };
  }

  return undefined;
}

function score(name: string): number {
  if (/service/i.test(name)) return 5;
  if (/repository|repo|dao|gateway/i.test(name)) return 4;
  if (/model|entity/i.test(name)) return 3;
  if (/save|create|update|delete|find|get|list/i.test(name)) return 2;
  return 1;
}
