import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeEvidence } from '../../core/evidence';
import { stableId } from '../../core/ids';
import type { FileAnalysis, FileRecord, HttpMethod, ValidationKind } from '../../core/types';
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
 * Python extractor.
 *
 * Prefers a real `ast` parse via a short-lived Python subprocess, because
 * Python's own parser is the only thing that can be trusted about Python.
 * When no interpreter is available the extractor degrades to a regex pass and
 * says so in its diagnostics - findings then carry `text-match` evidence, which
 * downstream scoring treats as weaker. It never silently pretends the weaker
 * pass is as good as the AST one.
 */

interface PythonAstResult {
  status: 'ok' | 'failed';
  error?: string;
  functions: Array<{
    name: string;
    owner: string | null;
    params: Array<{ name: string; type: string | null }>;
    is_async: boolean;
    line_start: number;
    line_end: number;
    snippet: string;
  }>;
  classes: Array<{ name: string; bases: string[]; methods: string[]; line_start: number; line_end: number; snippet: string }>;
  routes: Array<{ path: string; method: string; handler: string | null; framework: string; root: string | null; line: number; snippet: string }>;
  api_calls: Array<{ url: string; method: string; mechanism: string; line: number; snippet: string; enclosing: string | null }>;
  validations: Array<{
    kind: string;
    description: string;
    field: string | null;
    message?: string | null;
    params?: Record<string, number | string>;
    line: number;
    snippet: string;
    enclosing: string | null;
    confidence?: number;
  }>;
  db_operations: Array<{ verb: string; entities: string[]; line: number; snippet: string; enclosing: string | null; note?: string }>;
  auth_checks: Array<{ kind: string; subject: string | null; line: number; snippet: string; enclosing: string | null }>;
  imports: Array<{ specifier: string; external: boolean; symbols: string[]; line: number }>;
  diagnostics: string[];
}

/** Resolved once per process; probing the interpreter per file would be wasteful. */
let pythonCommand: string | null | undefined;

function resolvePythonCommand(): string | null {
  if (pythonCommand !== undefined) return pythonCommand;

  for (const candidate of ['python3', 'python', 'py']) {
    try {
      const result = spawnSync(candidate, ['-c', 'import ast,sys;print(sys.version_info[0])'], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
      });
      if (result.status === 0 && result.stdout.trim().startsWith('3')) {
        pythonCommand = candidate;
        return pythonCommand;
      }
    } catch {
      // Try the next candidate.
    }
  }

  pythonCommand = null;
  return pythonCommand;
}

function bridgeScriptPath(): string {
  // Resolves next to the compiled JS in dist/, where the .py is copied at build.
  const local = path.join(__dirname, 'python-ast.py');
  if (fs.existsSync(local)) return local;

  // Running straight from src (ts-node / tests).
  const fromSrc = path.resolve(__dirname, '..', '..', '..', 'src', 'm04-analysis', 'extractors', 'python-ast.py');
  return fromSrc;
}

export class PythonExtractor implements Extractor {
  readonly name = 'python-ast';
  readonly languages = ['Python'];
  readonly priority = 95;

  supports(file: FileRecord): boolean {
    return file.language === 'Python';
  }

  extract(context: ExtractorContext): FileAnalysis {
    const { file, content, config } = context;
    const analysis = emptyAnalysis(file.path, 'Python', this.name);

    const astResult = config.analysis.enablePythonAst ? this.runAstBridge(content, context) : undefined;

    if (astResult && astResult.status === 'ok') {
      this.applyAstResult(astResult, file.path, content, analysis);
    } else {
      analysis.extractor = 'python-fallback';
      analysis.status = 'partial';
      analysis.diagnostics.push(
        astResult?.error
          ? `Python AST parse failed (${astResult.error}); used pattern-based extraction with reduced confidence.`
          : 'No Python 3 interpreter available; used pattern-based extraction with reduced confidence.',
      );
      this.applyFallback(content, file.path, analysis);
    }

    return analysis;
  }

  private runAstBridge(content: string, context: ExtractorContext): PythonAstResult | undefined {
    const command = resolvePythonCommand();
    if (!command) return undefined;

    const script = bridgeScriptPath();
    if (!fs.existsSync(script)) {
      context.logger.debug(`Python AST bridge not found at ${script}`);
      return undefined;
    }

    try {
      const result = spawnSync(command, [script], {
        input: content,
        encoding: 'utf8',
        timeout: context.config.analysis.externalParserTimeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      });

      if (result.status !== 0 || !result.stdout) {
        return { status: 'failed', error: result.stderr?.slice(0, 200) || 'non-zero exit' } as PythonAstResult;
      }

      return JSON.parse(result.stdout) as PythonAstResult;
    } catch (error) {
      return { status: 'failed', error: (error as Error).message } as PythonAstResult;
    }
  }

  private applyAstResult(result: PythonAstResult, filePath: string, content: string, analysis: FileAnalysis): void {
    const evidence = (line: number, note: string, symbol?: string, confidence = 0.95, snippet?: string) =>
      makeEvidence({
        file: filePath,
        symbol,
        line_start: line,
        snippet: snippet ?? sliceLines(content, line, line + 2),
        type: 'ast-node',
        confidence,
        note,
      });

    for (const fn of result.functions) {
      analysis.functions.push({
        symbol_id: stableId('FN', filePath, fn.name, String(fn.line_start)),
        name: fn.name,
        kind: fn.owner ? 'method' : 'function',
        owner: fn.owner ?? undefined,
        params: fn.params.map((p) => ({ name: p.name, type: p.type ?? undefined })),
        is_async: fn.is_async,
        is_exported: !fn.name.startsWith('_'),
        line_start: fn.line_start,
        line_end: fn.line_end,
        calls: [],
        evidence: evidence(fn.line_start, `function "${fn.name}" defined`, fn.name, 0.97, fn.snippet),
      });
    }

    for (const cls of result.classes) {
      analysis.classes.push({
        symbol_id: stableId('CLS', filePath, cls.name),
        name: cls.name,
        kind: inferPythonClassKind(cls.name, cls.bases),
        extends: cls.bases[0],
        implements: cls.bases.slice(1),
        methods: cls.methods,
        line_start: cls.line_start,
        line_end: cls.line_end,
        evidence: evidence(cls.line_start, `class "${cls.name}" defined`, cls.name, 0.97, cls.snippet),
      });
    }

    for (const route of result.routes) {
      const normalizedPath = route.path.startsWith('/') ? route.path : `/${route.path}`;
      analysis.routes.push({
        route_id: stableId('RT', filePath, normalizedPath, route.method),
        path: normalizedPath,
        method: normalizeHttpMethod(route.method) as HttpMethod,
        handler_symbol: route.handler ?? undefined,
        framework: route.framework,
        dynamic: isDynamicUrl(normalizedPath),
        requires_auth: 'unknown',
        evidence: evidence(
          route.line,
          `${route.framework} route ${route.method} ${normalizedPath}`,
          route.handler ?? undefined,
          0.95,
          route.snippet,
        ),
      });
    }

    for (const call of result.api_calls) {
      analysis.api_calls.push({
        call_id: stableId('API', filePath, call.url, call.method, String(call.line)),
        url: call.url,
        method: normalizeHttpMethod(call.method),
        mechanism: 'requests',
        dynamic: isDynamicUrl(call.url),
        enclosing_symbol: call.enclosing ?? undefined,
        evidence: evidence(call.line, `${call.method} ${call.url}`, call.enclosing ?? undefined, 0.94, call.snippet),
      });
    }

    for (const validation of result.validations) {
      analysis.validations.push({
        rule_id: stableId('VAL', filePath, validation.description, String(validation.line)),
        kind: validation.kind as ValidationKind,
        description: validation.description,
        field: validation.field ?? undefined,
        message: validation.message ?? undefined,
        params: validation.params,
        enclosing_symbol: validation.enclosing ?? undefined,
        layer: 'backend',
        evidence: evidence(
          validation.line,
          `validation: ${validation.description}`,
          validation.enclosing ?? undefined,
          validation.confidence ?? 0.9,
          validation.snippet,
        ),
      });
    }

    for (const operation of result.db_operations) {
      analysis.db_operations.push({
        operation_id: stableId('DB', filePath, operation.entities.join(','), String(operation.line)),
        verb: operation.verb as 'select' | 'insert' | 'update' | 'delete' | 'upsert' | 'unknown',
        entities: operation.entities,
        enclosing_symbol: operation.enclosing ?? undefined,
        evidence: evidence(
          operation.line,
          operation.note ?? `${operation.verb} on ${operation.entities.join(', ')}`,
          operation.enclosing ?? undefined,
          0.88,
          operation.snippet,
        ),
      });
    }

    for (const check of result.auth_checks) {
      analysis.auth_checks.push({
        check_id: stableId('AUTH', filePath, String(check.line), check.kind),
        kind: check.kind as 'authentication' | 'authorization' | 'role' | 'permission' | 'ownership',
        subject: check.subject ?? undefined,
        enclosing_symbol: check.enclosing ?? undefined,
        evidence: evidence(
          check.line,
          check.subject ? `${check.kind} requires "${check.subject}"` : `${check.kind} enforced`,
          check.enclosing ?? undefined,
          0.92,
          check.snippet,
        ),
      });
    }

    for (const record of result.imports) {
      analysis.imports.push({
        specifier: record.specifier,
        external: record.external,
        symbols: record.symbols,
        line: record.line,
      });
    }

    analysis.diagnostics.push(...result.diagnostics);
  }

  /**
   * Pattern-based fallback. Deliberately conservative: it extracts only what a
   * regex can establish with reasonable certainty, and tags everything as
   * `text-match` so nothing downstream mistakes it for parsed evidence.
   */
  private applyFallback(content: string, filePath: string, analysis: FileAnalysis): void {
    const evidence = (line: number, note: string, symbol?: string, confidence = 0.6) =>
      makeEvidence({
        file: filePath,
        symbol,
        line_start: line,
        snippet: sliceLines(content, line, line + 1),
        type: 'text-match',
        confidence,
        verification: 'inferred',
        note,
      });

    const functionPattern = /^\s*(async\s+)?def\s+(\w+)\s*\(([^)]*)\)/gm;
    let match: RegExpExecArray | null;

    while ((match = functionPattern.exec(content)) !== null) {
      const line = offsetToLine(content, match.index);
      analysis.functions.push({
        symbol_id: stableId('FN', filePath, match[2], String(line)),
        name: match[2],
        kind: 'function',
        params: match[3]
          .split(',')
          .map((p) => p.trim().split(/[:=]/)[0].trim())
          .filter((p) => p && p !== 'self' && p !== 'cls')
          .map((name) => ({ name })),
        is_async: Boolean(match[1]),
        is_exported: !match[2].startsWith('_'),
        line_start: line,
        line_end: line,
        calls: [],
        evidence: evidence(line, `def ${match[2]}`, match[2], 0.7),
      });
    }

    const classPattern = /^\s*class\s+(\w+)\s*(?:\(([^)]*)\))?\s*:/gm;
    while ((match = classPattern.exec(content)) !== null) {
      const line = offsetToLine(content, match.index);
      const bases = (match[2] ?? '').split(',').map((b) => b.trim()).filter(Boolean);
      analysis.classes.push({
        symbol_id: stableId('CLS', filePath, match[1]),
        name: match[1],
        kind: inferPythonClassKind(match[1], bases),
        extends: bases[0],
        methods: [],
        line_start: line,
        line_end: line,
        evidence: evidence(line, `class ${match[1]}`, match[1], 0.7),
      });
    }

    const routePattern = /@(\w+)\.(route|get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']([^)]*)\)/g;
    while ((match = routePattern.exec(content)) !== null) {
      const line = offsetToLine(content, match.index);
      const methodsMatch = match[4]?.match(/methods\s*=\s*\[\s*["'](\w+)["']/);
      const method = match[2] === 'route' ? (methodsMatch?.[1] ?? 'GET') : match[2];
      const routePath = match[3].startsWith('/') ? match[3] : `/${match[3]}`;

      analysis.routes.push({
        route_id: stableId('RT', filePath, routePath, method),
        path: routePath,
        method: normalizeHttpMethod(method),
        framework: 'flask-like',
        dynamic: isDynamicUrl(routePath),
        requires_auth: 'unknown',
        evidence: evidence(line, `route ${method.toUpperCase()} ${routePath}`, undefined, 0.65),
      });
    }

    const raisePattern = /raise\s+\w+\s*\(\s*["']([^"']{5,160})["']/g;
    while ((match = raisePattern.exec(content)) !== null) {
      const line = offsetToLine(content, match.index);
      analysis.validations.push({
        rule_id: stableId('VAL', filePath, match[1], String(line)),
        kind: 'custom',
        description: match[1],
        message: match[1],
        layer: 'backend',
        evidence: evidence(line, `raises "${match[1]}"`, undefined, 0.6),
      });
    }
  }
}

function inferPythonClassKind(
  name: string,
  bases: string[],
): 'class' | 'component' | 'controller' | 'service' | 'model' | 'repository' | 'interface' {
  const haystack = `${name} ${bases.join(' ')}`;

  if (/Model|Base$/i.test(haystack) && !/Serializer|Form|View/i.test(name)) return 'model';
  if (/ViewSet|View$|Controller$|Resource$/i.test(haystack)) return 'controller';
  if (/Service$|Manager$/i.test(name)) return 'service';
  if (/Repository$|Dao$/i.test(name)) return 'repository';
  if (/Protocol|ABC|Interface$/i.test(haystack)) return 'interface';
  return 'class';
}
