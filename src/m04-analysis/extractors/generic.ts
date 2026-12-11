
import { makeEvidence } from '../../core/evidence';
import { stableId } from '../../core/ids';
import type { FileAnalysis, FileRecord } from '../../core/types';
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
 * Generic fallback extractor.
 *
 * The platform is meant to meet unfamiliar, possibly massive applications, and
 * will inevitably encounter technologies it has no dedicated extractor for
 * (Go, Rust, Ruby, Elixir, Perl, an in-house DSL). Rather than dropping those
 * files - which would make the application look smaller than it is and hide
 * real integration surface - this extractor recovers the few things that are
 * recognisable across almost any language: HTTP endpoints, route-ish strings,
 * and error messages.
 *
 * Everything it produces is tagged `text-match` with `verification: inferred`
 * and low confidence. That is the entire point: the information is surfaced as
 * a lead for a human or for a future dedicated extractor, and Module 06's
 * testability gate will mark features built only on this evidence as `limited`
 * rather than letting tests assert against it.
 */

export class GenericExtractor implements Extractor {
  readonly name = 'generic-text';
  readonly languages = ['*'];
  /** Lowest priority: only runs when no dedicated extractor claims the file. */
  readonly priority = 0;

  supports(file: FileRecord): boolean {
    // Only behaviour-bearing categories; docs and assets have nothing to offer.
    return file.category === 'source' || file.category === 'template';
  }

  extract(context: ExtractorContext): FileAnalysis {
    const { file, content } = context;
    const analysis = emptyAnalysis(file.path, file.language ?? 'Unknown', this.name);
    analysis.status = 'partial';
    analysis.diagnostics.push(
      `No dedicated extractor for ${file.language ?? 'this file type'}; ` +
        'findings are pattern-based and marked as inferred.',
    );

    const evidence = (line: number, note: string, confidence: number) =>
      makeEvidence({
        file: file.path,
        line_start: line,
        snippet: sliceLines(content, line, line + 1),
        type: 'text-match',
        confidence,
        verification: 'inferred',
        note,
      });

    // --- URL-ish string literals that look like endpoints -----------------
    const endpointPattern = /["'`](\/(?:api|v\d|rest|services?|ajax)\/[\w\-{}:./]*)["'`]/gi;
    const seenUrls = new Set<string>();

    let match: RegExpExecArray | null;
    while ((match = endpointPattern.exec(content)) !== null) {
      const url = match[1];
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);

      const line = offsetToLine(content, match.index);
      // Look for an HTTP verb nearby to avoid defaulting everything to GET.
      const context_ = sliceLines(content, Math.max(1, line - 1), line + 1);
      const verbMatch = context_.match(/\b(GET|POST|PUT|PATCH|DELETE)\b/i);

      analysis.api_calls.push({
        call_id: stableId('API', file.path, url, String(line)),
        url,
        method: normalizeHttpMethod(verbMatch?.[1]),
        mechanism: 'unknown',
        dynamic: isDynamicUrl(url),
        evidence: evidence(line, `string literal resembling an endpoint: ${url}`, 0.45),
      });
    }

    // --- Route registration shapes common across many frameworks ----------
    const routePattern =
      /\b(?:get|post|put|patch|delete|handle|route|mapping)\s*\(?\s*["'`](\/[\w\-{}:./]*)["'`]/gi;
    const seenRoutes = new Set<string>();

    while ((match = routePattern.exec(content)) !== null) {
      const routePath = match[1];
      if (seenRoutes.has(routePath) || seenUrls.has(routePath)) continue;
      seenRoutes.add(routePath);

      const line = offsetToLine(content, match.index);
      const verbMatch = match[0].match(/\b(get|post|put|patch|delete)\b/i);

      analysis.routes.push({
        route_id: stableId('RT', file.path, routePath, String(line)),
        path: routePath,
        method: normalizeHttpMethod(verbMatch?.[1]),
        framework: 'unknown',
        dynamic: isDynamicUrl(routePath),
        requires_auth: 'unknown',
        evidence: evidence(line, `possible route registration for ${routePath}`, 0.4),
      });
    }

    // --- Error messages that read like validation rules --------------------
    const messagePattern =
      /["'`]([^"'`\n]{10,160}?\b(?:is required|must be|cannot be|is invalid|not valid|already exists|too long|too short)\b[^"'`\n]{0,60})["'`]/gi;
    const seenMessages = new Set<string>();

    while ((match = messagePattern.exec(content)) !== null) {
      const message = match[1].trim();
      if (seenMessages.has(message)) continue;
      seenMessages.add(message);

      const line = offsetToLine(content, match.index);
      analysis.validations.push({
        rule_id: stableId('VAL', file.path, message, String(line)),
        kind: 'custom',
        description: message,
        message,
        layer: 'unknown',
        evidence: evidence(line, `message string suggesting a validation rule`, 0.4),
      });
    }

    // --- Function-ish declarations, for a rough symbol inventory ----------
    const functionPattern = /\b(?:func|fn|def|sub|function|proc|method)\s+(\w+)\s*\(/gi;
    const seenFunctions = new Set<string>();

    while ((match = functionPattern.exec(content)) !== null) {
      const name = match[1];
      if (seenFunctions.has(name)) continue;
      seenFunctions.add(name);

      const line = offsetToLine(content, match.index);
      analysis.functions.push({
        symbol_id: stableId('FN', file.path, name, String(line)),
        name,
        kind: 'function',
        params: [],
        is_async: false,
        is_exported: false,
        line_start: line,
        line_end: line,
        calls: [],
        evidence: evidence(line, `declaration of "${name}"`, 0.45),
      });
    }

    if (
      !analysis.api_calls.length &&
      !analysis.routes.length &&
      !analysis.validations.length &&
      !analysis.functions.length
    ) {
      analysis.status = 'skipped';
      analysis.diagnostics.push('No recognisable application behaviour found.');
    }

    return analysis;
  }
}
