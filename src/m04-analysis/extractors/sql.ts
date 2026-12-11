import { makeEvidence } from '../../core/evidence';
import { stableId } from '../../core/ids';
import type { FileAnalysis, FileRecord, ValidationRule } from '../../core/types';
import { emptyAnalysis, offsetToLine, sliceLines, type Extractor, type ExtractorContext } from '../extractor';

/**
 * SQL / DDL extractor.
 *
 * Schema files are an unusually reliable source of validation rules: NOT NULL,
 * UNIQUE, CHECK and VARCHAR(n) are enforced constraints, not conventions. They
 * give Module 06 genuine boundary and negative test material that would
 * otherwise have to be guessed from application code.
 */

export class SqlExtractor implements Extractor {
  readonly name = 'sql-ddl';
  readonly languages = ['SQL'];
  readonly priority = 70;

  supports(file: FileRecord): boolean {
    return file.language === 'SQL';
  }

  extract(context: ExtractorContext): FileAnalysis {
    const { file, content } = context;
    const analysis = emptyAnalysis(file.path, 'SQL', this.name);

    const evidence = (line: number, note: string, symbol?: string, confidence = 0.95, span = 2) =>
      makeEvidence({
        file: file.path,
        symbol,
        line_start: line,
        line_end: line + span - 1,
        snippet: sliceLines(content, line, line + span - 1),
        type: 'ast-node',
        confidence,
        note,
      });

    // --- CREATE TABLE ------------------------------------------------------
    const tablePattern = /create\s+table\s+(?:if\s+not\s+exists\s+)?([\w.[\]"`]+)\s*\(([\s\S]*?)\)\s*(?:;|$)/gi;

    let match: RegExpExecArray | null;
    while ((match = tablePattern.exec(content)) !== null) {
      const table = cleanIdentifier(match[1]);
      const body = match[2];
      const tableLine = offsetToLine(content, match.index);

      analysis.db_operations.push({
        operation_id: stableId('DB', file.path, table, 'schema'),
        verb: 'unknown',
        entities: [table],
        evidence: evidence(tableLine, `table "${table}" defined`, table, 0.97, 2),
      });

      analysis.validations.push(...this.parseColumnConstraints(body, table, file.path, content, tableLine, evidence));
    }

    // --- Standalone constraints -------------------------------------------
    const alterPattern =
      /alter\s+table\s+([\w.[\]"`]+)\s+add\s+constraint\s+\w+\s+(unique|check|foreign\s+key)\s*\(?([^;)]*)\)?/gi;

    while ((match = alterPattern.exec(content)) !== null) {
      const table = cleanIdentifier(match[1]);
      const kind = match[2].toLowerCase();
      const detail = match[3].trim();
      const line = offsetToLine(content, match.index);

      if (kind === 'unique') {
        const columns = detail.split(',').map((c) => cleanIdentifier(c.trim()));
        for (const column of columns) {
          if (!column) continue;
          analysis.validations.push({
            rule_id: stableId('VAL', file.path, table, column, 'unique'),
            kind: 'uniqueness',
            description: `${column} must be unique in ${table}`,
            field: column,
            entity: table,
            layer: 'data',
            evidence: evidence(line, `UNIQUE constraint on ${table}.${column}`, column, 0.97, 1),
          });
        }
      } else if (kind === 'check') {
        analysis.validations.push({
          rule_id: stableId('VAL', file.path, table, detail, 'check'),
          kind: 'custom',
          // The constraint expression IS the rule; it is not paraphrased.
          description: `${table} enforces CHECK (${detail})`,
          layer: 'data',
          evidence: evidence(line, `CHECK constraint on ${table}`, table, 0.95, 1),
        });
      }
    }

    if (!analysis.db_operations.length) {
      analysis.diagnostics.push('No table definitions were found; file may contain only queries or procedures.');
    }

    return analysis;
  }

  private parseColumnConstraints(
    body: string,
    table: string,
    filePath: string,
    content: string,
    tableLine: number,
    evidence: (line: number, note: string, symbol?: string, confidence?: number, span?: number) => ReturnType<typeof makeEvidence>,
  ): ValidationRule[] {
    const rules: ValidationRule[] = [];
    const lines = body.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('--')) continue;

      // Table-level constraints are handled separately.
      if (/^(?:primary\s+key|foreign\s+key|constraint|unique|check|key|index)\b/i.test(line)) {
        const uniqueMatch = line.match(/^unique\s*\(([^)]+)\)/i);
        if (uniqueMatch) {
          for (const column of uniqueMatch[1].split(',').map((c) => cleanIdentifier(c.trim()))) {
            rules.push({
              rule_id: stableId('VAL', filePath, table, column, 'unique'),
              kind: 'uniqueness',
              description: `${column} must be unique in ${table}`,
              field: column,
              entity: table,
              layer: 'data',
              evidence: evidence(tableLine + i, `UNIQUE(${column}) in ${table}`, column, 0.96, 1),
            });
          }
        }
        continue;
      }

      const columnMatch = line.match(/^([\w"`[\]]+)\s+([\w]+)(?:\s*\(\s*(\d+)(?:\s*,\s*\d+)?\s*\))?(.*)$/);
      if (!columnMatch) continue;

      const column = cleanIdentifier(columnMatch[1]);
      const dataType = columnMatch[2].toUpperCase();
      const size = columnMatch[3] ? Number(columnMatch[3]) : undefined;
      const modifiers = columnMatch[4] ?? '';
      const lineNumber = tableLine + i;

      // NOT NULL without a DEFAULT is a required field the UI must satisfy.
      if (/\bnot\s+null\b/i.test(modifiers) && !/\bdefault\b/i.test(modifiers)) {
        rules.push({
          rule_id: stableId('VAL', filePath, table, column, 'required'),
          kind: 'required',
          description: `${column} is required in ${table}`,
          field: column,
          entity: table,
          layer: 'data',
          evidence: evidence(lineNumber, `${table}.${column} declared NOT NULL`, column, 0.96, 1),
        });
      }

      if (size !== undefined && /CHAR|TEXT|STRING/i.test(dataType)) {
        rules.push({
          rule_id: stableId('VAL', filePath, table, column, 'length'),
          kind: 'length',
          description: `${column} has a maximum length of ${size} characters`,
          field: column,
          entity: table,
          params: { max: size },
          layer: 'data',
          evidence: evidence(lineNumber, `${table}.${column} declared ${dataType}(${size})`, column, 0.96, 1),
        });
      }

      if (/\bunique\b/i.test(modifiers)) {
        rules.push({
          rule_id: stableId('VAL', filePath, table, column, 'unique'),
          kind: 'uniqueness',
          description: `${column} must be unique in ${table}`,
          field: column,
          entity: table,
          layer: 'data',
          evidence: evidence(lineNumber, `${table}.${column} declared UNIQUE`, column, 0.96, 1),
        });
      }

      // `CHECK (status IN ('a','b'))` contains a nested paren, so match to the
      // LAST closing paren on the line rather than the first, or the value list
      // is truncated and the discovered state set comes out incomplete.
      const checkMatch = modifiers.match(/\bcheck\s*\((.+)\)\s*,?\s*$/i) ?? modifiers.match(/\bcheck\s*\(([^)]+)\)/i);

      if (checkMatch) {
        const expression = checkMatch[1].trim();
        rules.push({
          rule_id: stableId('VAL', filePath, table, column, 'check'),
          kind: /\bin\s*\(/i.test(expression) ? 'enum' : 'custom',
          // The table name is part of the rule: Module 05 matches schema rules
          // to features by the entity they mention, and a description without
          // it can never be attached to anything.
          description: `${column} in ${table} must satisfy ${expression}`,
          field: column,
          entity: table,
          layer: 'data',
          evidence: evidence(lineNumber, `CHECK on ${table}.${column}`, column, 0.95, 1),
        });
      }
    }

    void content;
    return rules;
  }
}

function cleanIdentifier(raw: string): string {
  return raw.replace(/["`[\]]/g, '').split('.').pop()?.trim() ?? raw;
}
