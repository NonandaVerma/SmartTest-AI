import { stableId } from './ids';
import type { EvidenceType, KnownUnknown, SourceEvidence, VerificationStatus } from './types';

/**
 * Helpers for constructing and reasoning about evidence.
 *
 * The confidence model is deliberately coarse. Precise-looking numbers would
 * imply a calibration the platform has not earned; what matters downstream is
 * the ordering (parsed > conventional > inferred) and the hard distinction
 * between `verified` and everything else.
 */

const BASE_CONFIDENCE: Record<EvidenceType, number> = {
  'ast-node': 0.97,
  symbol: 0.92,
  config: 0.9,
  dependency: 0.85,
  file: 0.7,
  convention: 0.6,
  'text-match': 0.55,
  'llm-inference': 0.4,
};

const VERIFICATION_BY_TYPE: Record<EvidenceType, VerificationStatus> = {
  'ast-node': 'verified',
  symbol: 'verified',
  config: 'verified',
  dependency: 'verified',
  file: 'verified',
  convention: 'inferred',
  'text-match': 'inferred',
  'llm-inference': 'inferred',
};

export interface EvidenceInput {
  file: string;
  symbol?: string;
  line_start?: number;
  line_end?: number;
  snippet?: string;
  type: EvidenceType;
  confidence?: number;
  verification?: VerificationStatus;
  note?: string;
}

export function makeEvidence(input: EvidenceInput): SourceEvidence {
  const evidence: SourceEvidence = {
    evidence_id: stableId(
      'EV',
      input.file,
      input.symbol,
      input.type,
      input.line_start,
      input.line_end,
      input.note,
    ),
    file: input.file,
    type: input.type,
    confidence: clamp01(input.confidence ?? BASE_CONFIDENCE[input.type]),
    verification: input.verification ?? VERIFICATION_BY_TYPE[input.type],
  };

  if (input.symbol) evidence.symbol = input.symbol;
  if (input.line_start !== undefined) evidence.line_start = input.line_start;
  if (input.line_end !== undefined) evidence.line_end = input.line_end;
  if (input.snippet) evidence.snippet = truncateSnippet(input.snippet);
  if (input.note) evidence.note = input.note;

  return evidence;
}

export function makeUnknown(input: {
  subject: string;
  reason: string;
  resolution_hint?: string;
  searched?: string[];
}): KnownUnknown {
  return {
    unknown_id: stableId('UNK', input.subject, input.reason),
    subject: input.subject,
    reason: input.reason,
    resolution_hint: input.resolution_hint,
    searched: input.searched ?? [],
  };
}

export function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Snippets exist to justify a claim, not to ship the file. */
export function truncateSnippet(snippet: string, maxChars = 600, maxLines = 12): string {
  const lines = snippet.split('\n').slice(0, maxLines);
  let text = lines.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars) + ' …';
  return text;
}

/**
 * Combining independent evidence should raise confidence but never reach
 * certainty. Uses a noisy-OR so three weak signals beat one weak signal without
 * ever exceeding the strongest plausible bound.
 */
export function combineConfidence(values: number[], ceiling = 0.99): number {
  if (!values.length) return 0;
  const productOfDoubt = values.reduce((acc, v) => acc * (1 - clamp01(v)), 1);
  return clamp01(Math.min(ceiling, 1 - productOfDoubt));
}

export function strongestEvidence(evidence: SourceEvidence[]): SourceEvidence | undefined {
  return [...evidence].sort((a, b) => b.confidence - a.confidence)[0];
}

export function hasVerifiedEvidence(evidence: SourceEvidence[]): boolean {
  return evidence.some((e) => e.verification === 'verified');
}

/** Deduplicate by evidence_id while preserving first-seen order. */
export function dedupeEvidence(evidence: SourceEvidence[]): SourceEvidence[] {
  const seen = new Set<string>();
  const result: SourceEvidence[] = [];
  for (const item of evidence) {
    if (seen.has(item.evidence_id)) continue;
    seen.add(item.evidence_id);
    result.push(item);
  }
  return result;
}

/** Renders "file.ts:12-20 (symbolName)" for reports and prompts. */
export function formatEvidenceRef(evidence: SourceEvidence): string {
  const lines =
    evidence.line_start !== undefined
      ? evidence.line_end !== undefined && evidence.line_end !== evidence.line_start
        ? `:${evidence.line_start}-${evidence.line_end}`
        : `:${evidence.line_start}`
      : '';
  const symbol = evidence.symbol ? ` (${evidence.symbol})` : '';
  return `${evidence.file}${lines}${symbol}`;
}

/** Index for O(1) guardrail lookups of "did the model cite a real evidence id?". */
export class EvidenceIndex {
  private readonly byId = new Map<string, SourceEvidence>();

  constructor(evidence: Iterable<SourceEvidence> = []) {
    for (const item of evidence) this.add(item);
  }

  add(evidence: SourceEvidence): void {
    this.byId.set(evidence.evidence_id, evidence);
  }

  addAll(evidence: Iterable<SourceEvidence>): void {
    for (const item of evidence) this.add(item);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  get(id: string): SourceEvidence | undefined {
    return this.byId.get(id);
  }

  get size(): number {
    return this.byId.size;
  }

  all(): SourceEvidence[] {
    return [...this.byId.values()];
  }
}
