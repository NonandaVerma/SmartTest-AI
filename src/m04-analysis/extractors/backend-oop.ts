import { makeEvidence } from '../../core/evidence';
import { stableId } from '../../core/ids';
import { basenameNoExt } from '../../core/paths';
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
 * C# / Java / PHP extractor.
 *
 * These three ecosystems converge on the same shape for web applications:
 * annotated or attributed classes whose public methods are routes, declarative
 * validation attributes on model properties, and an ORM in between. That shared
 * shape is what makes a single extractor reasonable; the per-language parts are
 * isolated in the LANGUAGE_PROFILES table below.
 *
 * This is targeted source analysis, not a Roslyn/JDT parse. Findings are tagged
 * `text-match` (weaker than the Babel and Python AST paths) so that Module 06
 * weights them correctly and Module 07 can demand corroboration. Introducing a
 * real Roslyn or JDT bridge would slot in behind the same Extractor interface
 * without touching anything downstream.
 */

interface LanguageProfile {
  language: string;
  /** Route declarations: attribute/annotation driven. */
  routeAnnotations: Array<{ pattern: RegExp; methodFrom: 'name' | 'argument' | 'fixed'; fixedMethod?: HttpMethod }>;
  /** Class-level route prefix, e.g. [Route("api/employees")] or @RequestMapping. */
  classRoutePattern?: RegExp;
  /** Declarative validation attributes on fields/properties. */
  validationAnnotations: Array<{ pattern: RegExp; kind: ValidationKind; describe: (match: RegExpExecArray, field: string) => string }>;
  /** Authentication/authorization annotations. */
  authAnnotations: Array<{ pattern: RegExp; kind: 'authentication' | 'authorization' | 'role' }>;
  classPattern: RegExp;
  methodPattern: RegExp;
  importPattern: RegExp;
  /** Outbound HTTP calls. */
  httpCallPatterns: Array<{ pattern: RegExp; mechanism: 'httpclient' | 'resttemplate' | 'curl'; urlGroup: number; methodGroup?: number }>;
  throwPattern: RegExp;
}

const CSHARP: LanguageProfile = {
  language: 'C#',
  routeAnnotations: [
    { pattern: /\[Http(Get|Post|Put|Patch|Delete)(?:\s*\(\s*"([^"]*)"\s*\))?\]/g, methodFrom: 'name' },
    { pattern: /\[Route\s*\(\s*"([^"]+)"\s*\)\]/g, methodFrom: 'fixed', fixedMethod: 'UNKNOWN' },
  ],
  classRoutePattern: /\[Route\s*\(\s*"([^"]+)"\s*\)\]\s*(?:\[[^\]]*\]\s*)*public\s+(?:partial\s+)?class\s+(\w+)/g,
  validationAnnotations: [
    { pattern: /\[Required(?:\s*\([^)]*\))?\]/g, kind: 'required', describe: (_m, field) => `${field} is required` },
    {
      pattern: /\[StringLength\s*\(\s*(\d+)(?:\s*,\s*MinimumLength\s*=\s*(\d+))?\s*\)\]/g,
      kind: 'length',
      describe: (m, field) =>
        m[2]
          ? `${field} must be between ${m[2]} and ${m[1]} characters`
          : `${field} has a maximum length of ${m[1]} characters`,
    },
    { pattern: /\[MaxLength\s*\(\s*(\d+)\s*\)\]/g, kind: 'length', describe: (m, field) => `${field} has a maximum length of ${m[1]} characters` },
    { pattern: /\[MinLength\s*\(\s*(\d+)\s*\)\]/g, kind: 'length', describe: (m, field) => `${field} has a minimum length of ${m[1]} characters` },
    { pattern: /\[Range\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)\]/g, kind: 'range', describe: (m, field) => `${field} must be between ${m[1].trim()} and ${m[2].trim()}` },
    { pattern: /\[EmailAddress(?:\s*\([^)]*\))?\]/g, kind: 'format', describe: (_m, field) => `${field} must be a valid email address` },
    { pattern: /\[RegularExpression\s*\(\s*"([^"]+)"/g, kind: 'format', describe: (m, field) => `${field} must match the pattern ${m[1]}` },
    { pattern: /\[Compare\s*\(\s*(?:nameof\()?"?(\w+)"?\)?\s*\)\]/g, kind: 'comparison', describe: (m, field) => `${field} must match ${m[1]}` },
  ],
  authAnnotations: [
    { pattern: /\[Authorize\s*\(\s*Roles\s*=\s*"([^"]+)"\s*\)\]/g, kind: 'role' },
    { pattern: /\[Authorize(?:\s*\([^)]*\))?\]/g, kind: 'authentication' },
    { pattern: /\[AllowAnonymous\]/g, kind: 'authentication' },
  ],
  classPattern: /(?:public|internal|protected)?\s*(?:abstract\s+|sealed\s+|static\s+|partial\s+)*class\s+(\w+)(?:\s*:\s*([\w<>,\s.]+))?/g,
  methodPattern: /(?:public|private|protected|internal)\s+(?:static\s+|async\s+|virtual\s+|override\s+)*(?:[\w<>[\],?\s.]+?)\s+(\w+)\s*\(([^)]*)\)\s*(?:where[^{]*)?\{/g,
  importPattern: /^\s*using\s+(?:static\s+)?([\w.]+)\s*;/gm,
  httpCallPatterns: [
    { pattern: /\b_?(?:http|client|httpClient)\.(Get|Post|Put|Patch|Delete)(?:Async)?\s*(?:<[^>]*>)?\s*\(\s*(?:\$?)"([^"]+)"/gi, mechanism: 'httpclient', urlGroup: 2, methodGroup: 1 },
  ],
  throwPattern: /throw\s+new\s+\w*(?:Exception|Error)\s*\(\s*(?:\$?)"([^"]{5,180})"/g,
};

const JAVA: LanguageProfile = {
  language: 'Java',
  routeAnnotations: [
    { pattern: /@(Get|Post|Put|Patch|Delete)Mapping\s*(?:\(\s*(?:value\s*=\s*)?"([^"]*)"[^)]*\))?/g, methodFrom: 'name' },
    { pattern: /@RequestMapping\s*\(\s*(?:value\s*=\s*)?"([^"]+)"(?:[^)]*method\s*=\s*RequestMethod\.(\w+))?/g, methodFrom: 'argument' },
    { pattern: /@(?:Path)\s*\(\s*"([^"]+)"\s*\)/g, methodFrom: 'fixed', fixedMethod: 'UNKNOWN' },
  ],
  classRoutePattern: /@RequestMapping\s*\(\s*(?:value\s*=\s*)?"([^"]+)"[^)]*\)\s*(?:@\w+(?:\([^)]*\))?\s*)*public\s+class\s+(\w+)/g,
  validationAnnotations: [
    { pattern: /@NotNull(?:\s*\([^)]*\))?/g, kind: 'required', describe: (_m, field) => `${field} must not be null` },
    { pattern: /@NotBlank(?:\s*\([^)]*\))?/g, kind: 'required', describe: (_m, field) => `${field} must not be blank` },
    { pattern: /@NotEmpty(?:\s*\([^)]*\))?/g, kind: 'required', describe: (_m, field) => `${field} must not be empty` },
    { pattern: /@Size\s*\(\s*(?:min\s*=\s*(\d+))?\s*,?\s*(?:max\s*=\s*(\d+))?/g, kind: 'length', describe: (m, field) => `${field} length must be ${m[1] ? `at least ${m[1]}` : ''}${m[1] && m[2] ? ' and ' : ''}${m[2] ? `at most ${m[2]}` : ''}`.trim() },
    { pattern: /@Email(?:\s*\([^)]*\))?/g, kind: 'format', describe: (_m, field) => `${field} must be a valid email address` },
    { pattern: /@Pattern\s*\(\s*regexp\s*=\s*"([^"]+)"/g, kind: 'format', describe: (m, field) => `${field} must match the pattern ${m[1]}` },
    { pattern: /@Min\s*\(\s*(?:value\s*=\s*)?(\d+)/g, kind: 'range', describe: (m, field) => `${field} must be at least ${m[1]}` },
    { pattern: /@Max\s*\(\s*(?:value\s*=\s*)?(\d+)/g, kind: 'range', describe: (m, field) => `${field} must be at most ${m[1]}` },
    { pattern: /@Column\s*\([^)]*nullable\s*=\s*false[^)]*\)/g, kind: 'required', describe: (_m, field) => `${field} is required (non-nullable column)` },
    { pattern: /@Column\s*\([^)]*unique\s*=\s*true[^)]*\)/g, kind: 'uniqueness', describe: (_m, field) => `${field} must be unique` },
  ],
  authAnnotations: [
    { pattern: /@PreAuthorize\s*\(\s*"([^"]+)"\s*\)/g, kind: 'authorization' },
    { pattern: /@Secured\s*\(\s*\{?\s*"([^"]+)"/g, kind: 'role' },
    { pattern: /@RolesAllowed\s*\(\s*\{?\s*"([^"]+)"/g, kind: 'role' },
  ],
  classPattern: /(?:public|protected)?\s*(?:abstract\s+|final\s+|static\s+)*class\s+(\w+)(?:\s+extends\s+([\w<>.]+))?(?:\s+implements\s+([\w<>,.\s]+))?/g,
  methodPattern: /(?:public|private|protected)\s+(?:static\s+|final\s+|synchronized\s+|abstract\s+)*(?:[\w<>[\],?\s.]+?)\s+(\w+)\s*\(([^)]*)\)\s*(?:throws[^{;]*)?[{;]/g,
  importPattern: /^\s*import\s+(?:static\s+)?([\w.*]+)\s*;/gm,
  httpCallPatterns: [
    { pattern: /restTemplate\.(getForObject|postForObject|put|delete|exchange)\s*\(\s*"([^"]+)"/g, mechanism: 'resttemplate', urlGroup: 2, methodGroup: 1 },
    { pattern: /HttpRequest\.newBuilder\(\s*\)\s*\.uri\s*\(\s*URI\.create\s*\(\s*"([^"]+)"/g, mechanism: 'httpclient', urlGroup: 1 },
  ],
  throwPattern: /throw\s+new\s+\w*(?:Exception|Error)\s*\(\s*"([^"]{5,180})"/g,
};

const PHP: LanguageProfile = {
  language: 'PHP',
  routeAnnotations: [
    { pattern: /Route::(get|post|put|patch|delete|any)\s*\(\s*['"]([^'"]+)['"]/g, methodFrom: 'name' },
    { pattern: /\$(?:app|router)->(get|post|put|patch|delete)\s*\(\s*['"]([^'"]+)['"]/g, methodFrom: 'name' },
    { pattern: /#\[Route\s*\(\s*['"]([^'"]+)['"](?:[^)]*methods:\s*\[\s*['"](\w+)['"])?/g, methodFrom: 'argument' },
  ],
  validationAnnotations: [
    { pattern: /['"](\w+)['"]\s*=>\s*['"]([^'"]*\brequired\b[^'"]*)['"]/g, kind: 'required', describe: (m) => `${m[1]} is required` },
  ],
  authAnnotations: [
    { pattern: /->middleware\s*\(\s*['"]auth['"]/g, kind: 'authentication' },
    { pattern: /->middleware\s*\(\s*['"]role:([^'"]+)['"]/g, kind: 'role' },
    { pattern: /Gate::authorize\s*\(\s*['"]([^'"]+)['"]/g, kind: 'authorization' },
  ],
  classPattern: /(?:abstract\s+|final\s+)?class\s+(\w+)(?:\s+extends\s+([\w\\]+))?(?:\s+implements\s+([\w\\,\s]+))?/g,
  methodPattern: /(?:public|private|protected)\s+(?:static\s+)?function\s+(\w+)\s*\(([^)]*)\)/g,
  importPattern: /^\s*use\s+([\w\\]+)(?:\s+as\s+\w+)?\s*;/gm,
  httpCallPatterns: [
    { pattern: /Http::(get|post|put|patch|delete)\s*\(\s*['"]([^'"]+)['"]/g, mechanism: 'curl', urlGroup: 2, methodGroup: 1 },
    { pattern: /\$client->(get|post|put|patch|delete|request)\s*\(\s*['"]([^'"]+)['"]/g, mechanism: 'curl', urlGroup: 2, methodGroup: 1 },
  ],
  throwPattern: /throw\s+new\s+\w*(?:Exception|Error)\s*\(\s*['"]([^'"]{5,180})['"]/g,
};

const LANGUAGE_PROFILES: Record<string, LanguageProfile> = {
  'C#': CSHARP,
  Java: JAVA,
  Kotlin: JAVA,
  PHP: PHP,
};

export class BackendOopExtractor implements Extractor {
  readonly name = 'backend-oop-targeted';
  readonly languages = Object.keys(LANGUAGE_PROFILES);
  readonly priority = 80;

  supports(file: FileRecord): boolean {
    if (!file.language || !LANGUAGE_PROFILES[file.language]) return false;
    // Blade templates are markup, not PHP classes.
    if (file.language === 'PHP' && file.path.endsWith('.blade.php')) return false;
    return true;
  }

  extract(context: ExtractorContext): FileAnalysis {
    const { file, content } = context;
    const language = file.language!;
    const profile = LANGUAGE_PROFILES[language];

    const analysis = emptyAnalysis(file.path, language, this.name);

    const evidence = (line: number, note: string, symbol?: string, confidence = 0.8, span = 3) =>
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

    // --- Classes ----------------------------------------------------------
    const classes = this.extractClasses(content, file.path, profile, evidence);
    analysis.classes.push(...classes.records);

    // --- Methods ----------------------------------------------------------
    const methods = this.extractMethods(content, file.path, profile, classes.ranges, evidence);
    analysis.functions.push(...methods.records);

    // --- Class-level route prefix ----------------------------------------
    const classPrefix = this.extractClassRoutePrefix(content, profile);

    // --- Routes -----------------------------------------------------------
    this.extractRoutes(content, file.path, profile, classPrefix, methods.ranges, analysis, evidence);

    // --- Validation annotations ------------------------------------------
    this.extractValidations(content, file.path, profile, methods.ranges, analysis, evidence);

    // --- Auth -------------------------------------------------------------
    this.extractAuth(content, file.path, profile, methods.ranges, analysis, evidence);

    // --- Outbound HTTP ----------------------------------------------------
    for (const { pattern, mechanism, urlGroup, methodGroup } of profile.httpCallPatterns) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null;

      while ((match = regex.exec(content)) !== null) {
        const url = match[urlGroup];
        if (!url) continue;

        const line = offsetToLine(content, match.index);
        const rawMethod = methodGroup ? match[methodGroup] : undefined;

        analysis.api_calls.push({
          call_id: stableId('API', file.path, url, rawMethod ?? '', String(line)),
          url,
          method: normalizeMethodFromCallName(rawMethod),
          mechanism,
          dynamic: isDynamicUrl(url),
          enclosing_symbol: symbolAt(methods.ranges, line),
          evidence: evidence(line, `outbound HTTP call to ${url}`, symbolAt(methods.ranges, line), 0.85, 2),
        });
      }
    }

    // --- Database ---------------------------------------------------------
    this.extractDatabase(content, file.path, language, methods.ranges, analysis, evidence);

    // --- Imperative validation (throw with a message) --------------------
    {
      const regex = new RegExp(profile.throwPattern.source, profile.throwPattern.flags);
      let match: RegExpExecArray | null;

      while ((match = regex.exec(content)) !== null) {
        const message = match[1];
        const line = offsetToLine(content, match.index);

        analysis.validations.push({
          rule_id: stableId('VAL', file.path, message, String(line)),
          kind: classifyMessage(message),
          description: message,
          message,
          enclosing_symbol: symbolAt(methods.ranges, line),
          layer: 'backend',
          evidence: evidence(line, `throws "${message}"`, symbolAt(methods.ranges, line), 0.82, 2),
        });
      }
    }

    // --- Imports ----------------------------------------------------------
    {
      const regex = new RegExp(profile.importPattern.source, profile.importPattern.flags);
      let match: RegExpExecArray | null;

      while ((match = regex.exec(content)) !== null) {
        analysis.imports.push({
          specifier: match[1],
          external: !match[1].startsWith('.'),
          symbols: [match[1].split(/[.\\]/).pop() ?? match[1]],
          line: offsetToLine(content, match.index),
        });
      }
    }

    if (!analysis.functions.length && !analysis.classes.length) {
      analysis.status = 'partial';
      analysis.diagnostics.push('No classes or methods were recovered; file may use syntax this extractor does not cover.');
    }

    return analysis;
  }

  // -------------------------------------------------------------------------

  private extractClasses(
    content: string,
    filePath: string,
    profile: LanguageProfile,
    evidence: EvidenceFactory,
  ): { records: FileAnalysis['classes']; ranges: SymbolRange[] } {
    const records: FileAnalysis['classes'] = [];
    const ranges: SymbolRange[] = [];

    const regex = new RegExp(profile.classPattern.source, profile.classPattern.flags);
    let match: RegExpExecArray | null;

    while ((match = regex.exec(content)) !== null) {
      const name = match[1];
      const line = offsetToLine(content, match.index);
      const end = findBlockEnd(content, match.index);

      records.push({
        symbol_id: stableId('CLS', filePath, name),
        name,
        kind: inferKind(name, match[2]),
        extends: match[2]?.trim(),
        implements: match[3]?.split(',').map((s) => s.trim()).filter(Boolean),
        methods: [],
        line_start: line,
        line_end: end > 0 ? offsetToLine(content, end) : line,
        evidence: evidence(line, `class "${name}" declared`, name, 0.88, 2),
      });

      ranges.push({ name, start: line, end: end > 0 ? offsetToLine(content, end) : line });
    }

    return { records, ranges };
  }

  private extractMethods(
    content: string,
    filePath: string,
    profile: LanguageProfile,
    classRanges: SymbolRange[],
    evidence: EvidenceFactory,
  ): { records: FileAnalysis['functions']; ranges: SymbolRange[] } {
    const records: FileAnalysis['functions'] = [];
    const ranges: SymbolRange[] = [];

    const regex = new RegExp(profile.methodPattern.source, profile.methodPattern.flags);
    let match: RegExpExecArray | null;

    while ((match = regex.exec(content)) !== null) {
      const name = match[1];
      // Control-flow keywords match the method shape in these languages.
      if (/^(?:if|for|while|switch|catch|return|using|lock|foreach|do|try)$/i.test(name)) continue;

      const line = offsetToLine(content, match.index);
      const end = findBlockEnd(content, match.index);
      const endLine = end > 0 ? offsetToLine(content, end) : line;

      records.push({
        symbol_id: stableId('FN', filePath, name, String(line)),
        name,
        kind: 'method',
        owner: symbolAt(classRanges, line),
        params: parseParameters(match[2] ?? ''),
        is_async: /\basync\b/.test(match[0]),
        is_exported: /\bpublic\b/.test(match[0]),
        line_start: line,
        line_end: endLine,
        calls: [],
        evidence: evidence(line, `method "${name}" declared`, name, 0.85, 2),
      });

      ranges.push({ name, start: line, end: endLine });
    }

    return { records, ranges };
  }

  private extractClassRoutePrefix(content: string, profile: LanguageProfile): string {
    if (!profile.classRoutePattern) return '';

    const regex = new RegExp(profile.classRoutePattern.source, profile.classRoutePattern.flags);
    const match = regex.exec(content);
    if (!match) return '';

    // ASP.NET `[controller]` token resolves to the class name minus "Controller".
    const prefix = match[1];
    const className = match[2];
    if (className && prefix.includes('[controller]')) {
      return prefix.replace('[controller]', className.replace(/Controller$/i, '').toLowerCase());
    }
    return prefix;
  }

  private extractRoutes(
    content: string,
    filePath: string,
    profile: LanguageProfile,
    classPrefix: string,
    methodRanges: SymbolRange[],
    analysis: FileAnalysis,
    evidence: EvidenceFactory,
  ): void {
    for (const { pattern, methodFrom, fixedMethod } of profile.routeAnnotations) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null;

      while ((match = regex.exec(content)) !== null) {
        let method: HttpMethod;
        let routePath: string | undefined;

        if (methodFrom === 'name') {
          method = normalizeHttpMethod(match[1]);
          routePath = match[2];
        } else if (methodFrom === 'argument') {
          routePath = match[1];
          method = normalizeHttpMethod(match[2]);
        } else {
          routePath = match[1];
          method = fixedMethod ?? 'UNKNOWN';
        }

        const line = offsetToLine(content, match.index);
        // The annotated method is the next one at or after this line.
        const handler = methodRanges.find((r) => r.start >= line && r.start <= line + 4)?.name;

        const combined = joinRoutePaths(classPrefix, routePath ?? '');
        if (!combined) continue;

        analysis.routes.push({
          route_id: stableId('RT', filePath, combined, method),
          path: combined,
          method,
          handler_symbol: handler,
          framework: profile.language,
          dynamic: isDynamicUrl(combined),
          requires_auth: 'unknown',
          evidence: evidence(line, `route ${method} ${combined} declared`, handler, 0.88, 2),
        });
      }
    }
  }

  private extractValidations(
    content: string,
    filePath: string,
    profile: LanguageProfile,
    methodRanges: SymbolRange[],
    analysis: FileAnalysis,
    evidence: EvidenceFactory,
  ): void {
    const lines = content.split('\n');

    for (const { pattern, kind, describe } of profile.validationAnnotations) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null;

      while ((match = regex.exec(content)) !== null) {
        const line = offsetToLine(content, match.index);
        // The annotated field is declared on this line or the next few.
        const field = findAnnotatedFieldName(lines, line - 1, profile.language) ?? match[1];
        if (!field) continue;

        const description = describe(match, field);

        analysis.validations.push({
          rule_id: stableId('VAL', filePath, field, kind, String(line)),
          kind,
          description,
          field,
          enclosing_symbol: symbolAt(methodRanges, line),
          layer: 'backend',
          evidence: evidence(line, `declarative validation: ${match[0].trim()}`, field, 0.9, 2),
        });
      }
    }
  }

  private extractAuth(
    content: string,
    filePath: string,
    profile: LanguageProfile,
    methodRanges: SymbolRange[],
    analysis: FileAnalysis,
    evidence: EvidenceFactory,
  ): void {
    for (const { pattern, kind } of profile.authAnnotations) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null;

      while ((match = regex.exec(content)) !== null) {
        const line = offsetToLine(content, match.index);

        analysis.auth_checks.push({
          check_id: stableId('AUTH', filePath, String(line), kind),
          kind,
          subject: match[1],
          enclosing_symbol: methodRanges.find((r) => r.start >= line && r.start <= line + 4)?.name ?? symbolAt(methodRanges, line),
          evidence: evidence(
            line,
            match[1] ? `${kind} requires "${match[1]}"` : `${kind} enforced by ${match[0].trim()}`,
            undefined,
            0.9,
            2,
          ),
        });
      }
    }
  }

  private extractDatabase(
    content: string,
    filePath: string,
    language: string,
    methodRanges: SymbolRange[],
    analysis: FileAnalysis,
    evidence: EvidenceFactory,
  ): void {
    // Inline SQL is the clearest signal and is common in all three ecosystems.
    const sqlPattern = /["'`]\s*(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE)\b([\s\S]{0,400}?)["'`]/gi;

    let match: RegExpExecArray | null;
    while ((match = sqlPattern.exec(content)) !== null) {
      const verb = match[1].split(/\s+/)[0].toLowerCase() as 'select' | 'insert' | 'update' | 'delete' | 'merge';
      const entities = extractTableNames(`${match[1]} ${match[2]}`);
      if (!entities.length) continue;

      const line = offsetToLine(content, match.index);
      analysis.db_operations.push({
        operation_id: stableId('DB', filePath, entities.join(','), String(line)),
        verb: verb === 'merge' ? 'upsert' : verb,
        entities,
        enclosing_symbol: symbolAt(methodRanges, line),
        evidence: evidence(line, `${verb.toUpperCase()} on ${entities.join(', ')}`, symbolAt(methodRanges, line), 0.85, 2),
      });
    }

    // ORM entity declarations.
    const entityPatterns: Record<string, RegExp> = {
      Java: /@(?:Entity|Table)\s*(?:\(\s*name\s*=\s*"([^"]+)"\s*\))?[\s\S]{0,200}?class\s+(\w+)/g,
      'C#': /public\s+(?:virtual\s+)?DbSet<(\w+)>\s+(\w+)/g,
      PHP: /class\s+(\w+)\s+extends\s+(?:Model|Eloquent)/g,
    };

    const entityPattern = entityPatterns[language];
    if (!entityPattern) return;

    const regex = new RegExp(entityPattern.source, entityPattern.flags);
    while ((match = regex.exec(content)) !== null) {
      const entity = match[1] ?? match[2];
      if (!entity) continue;

      const line = offsetToLine(content, match.index);
      analysis.db_operations.push({
        operation_id: stableId('DB', filePath, entity, 'entity', String(line)),
        verb: 'unknown',
        entities: [entity],
        enclosing_symbol: symbolAt(methodRanges, line),
        evidence: evidence(line, `ORM entity "${entity}" declared`, entity, 0.85, 2),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type EvidenceFactory = (
  line: number,
  note: string,
  symbol?: string,
  confidence?: number,
  span?: number,
) => ReturnType<typeof makeEvidence>;

interface SymbolRange {
  name: string;
  start: number;
  end: number;
}

/** Innermost symbol containing the given line. */
function symbolAt(ranges: SymbolRange[], line: number): string | undefined {
  let best: SymbolRange | undefined;
  for (const range of ranges) {
    if (line < range.start || line > range.end) continue;
    if (!best || range.end - range.start < best.end - best.start) best = range;
  }
  return best?.name;
}

function findBlockEnd(content: string, startIndex: number): number {
  const open = content.indexOf('{', startIndex);
  if (open < 0) return -1;

  let depth = 0;
  let inString: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = open; i < content.length; i++) {
    const char = content[i];
    const next = content[i + 1];

    if (inLineComment) {
      if (char === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (char === '\\') i++;
      else if (char === inString) inString = null;
      continue;
    }

    if (char === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (char === '/' && next === '*') {
      inBlockComment = true;
      i++;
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

function parseParameters(raw: string): Array<{ name: string; type?: string; optional?: boolean }> {
  if (!raw.trim()) return [];

  return splitTopLevel(raw)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      // Strip annotations/attributes that precede the declaration.
      const cleaned = part.replace(/(?:\[[^\]]*\]|@\w+(?:\([^)]*\))?)\s*/g, '').trim();
      const tokens = cleaned.split(/\s+/);

      if (tokens.length >= 2) {
        return { name: tokens[tokens.length - 1].replace(/[=,].*$/, ''), type: tokens.slice(0, -1).join(' ') };
      }
      return { name: cleaned.replace(/^\$/, '') };
    })
    .filter((p) => p.name && /^[\w$]+$/.test(p.name));
}

/** Split on commas not nested inside generics or parentheses. */
function splitTopLevel(raw: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';

  for (const char of raw) {
    if (char === '<' || char === '(' || char === '[') depth++;
    else if (char === '>' || char === ')' || char === ']') depth--;

    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

/** Find the field/property name declared just after an annotation line. */
function findAnnotatedFieldName(lines: string[], startIndex: number, language: string): string | undefined {
  for (let i = startIndex; i < Math.min(startIndex + 5, lines.length); i++) {
    const line = lines[i];
    if (!line) continue;

    if (language === 'C#') {
      // public string EmployeeName { get; set; }
      const match = line.match(/(?:public|private|protected|internal)\s+[\w<>?[\],.\s]+\s+(\w+)\s*(?:\{|;|=)/);
      if (match) return match[1];
    } else if (language === 'PHP') {
      const match = line.match(/\$(\w+)\s*[;=]/);
      if (match) return match[1];
    } else {
      // private String employeeName;
      const match = line.match(/(?:private|public|protected)\s+[\w<>?[\],.\s]+\s+(\w+)\s*[;=]/);
      if (match) return match[1];
    }
  }
  return undefined;
}

function joinRoutePaths(prefix: string, suffix: string): string {
  const clean = (value: string) => value.replace(/^\/+|\/+$/g, '');
  const parts = [clean(prefix), clean(suffix)].filter(Boolean);
  const joined = parts.join('/');
  return joined ? `/${joined}` : prefix ? `/${clean(prefix)}` : '';
}

function normalizeMethodFromCallName(name: string | undefined): HttpMethod {
  if (!name) return 'UNKNOWN';
  const cleaned = name.replace(/(?:Async|ForObject|ForEntity)$/i, '');
  return normalizeHttpMethod(cleaned);
}

function inferKind(
  name: string,
  superClass?: string,
): 'class' | 'component' | 'controller' | 'service' | 'model' | 'repository' | 'interface' {
  const haystack = `${name} ${superClass ?? ''}`;
  if (/Controller$|Resource$|ViewSet$/i.test(name)) return 'controller';
  if (/Service$|Manager$|Handler$/i.test(name)) return 'service';
  if (/Repository$|Dao$|Gateway$/i.test(name)) return 'repository';
  if (/Model$|Entity$|Dto$|Bean$/i.test(haystack)) return 'model';
  return 'class';
}

function extractTableNames(sql: string): string[] {
  const entities = new Set<string>();
  const patterns = [/\bfrom\s+([\w.[\]"`]+)/gi, /\bjoin\s+([\w.[\]"`]+)/gi, /\binto\s+([\w.[\]"`]+)/gi, /\bupdate\s+([\w.[\]"`]+)/gi];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(sql)) !== null) {
      const table = match[1].replace(/[[\]"`]/g, '').split('.').pop();
      if (table && table.length > 1 && !/^(?:select|where|set|values|dual)$/i.test(table)) entities.add(table);
    }
  }
  return [...entities];
}

function classifyMessage(message: string): ValidationKind {
  const lower = message.toLowerCase();
  if (/\brequired\b|\bmissing\b|cannot be (?:empty|null)|must be provided/.test(lower)) return 'required';
  if (/\bemail\b|\bformat\b|\bpattern\b|not valid|invalid/.test(lower)) return 'format';
  if (/\blength\b|\bcharacters\b|too long|too short/.test(lower)) return 'length';
  if (/already exists|duplicate|taken|unique/.test(lower)) return 'uniqueness';
  if (/greater than|less than|at least|at most|between|range|exceed/.test(lower)) return 'range';
  if (/not found|does not exist/.test(lower)) return 'custom';
  return 'custom';
}

export { basenameNoExt };
