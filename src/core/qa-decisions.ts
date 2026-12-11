import * as fs from 'node:fs';
import * as path from 'node:path';
import type { QaDecisionInput, QaReviewState, QualificationResult, TestCaseQualification } from './types';

/**
 * Persistence for human review decisions.
 *
 * These are not a pipeline artifact: a QA engineer records them through the
 * UI, between pipeline runs, and they must survive a stage re-run. Storing
 * them in the same artifact the qualification stage writes would mean every
 * recompute overwrites human judgement with whatever the automated pass
 * produces this time — exactly the bug the architecture calls out ("a later
 * re-analysis must not silently erase historical QA decisions").
 *
 * So this is a separate, append-only-by-key file, `qa-review-decisions.json`
 * alongside the stage artifacts. The qualification stage reads it and
 * overlays it onto freshly computed results; the UI writes to it directly
 * without touching the pipeline at all.
 */

/** On-disk shape. `signature` is a fingerprint of what the decision was made
 *  against — present only in storage, never returned to a caller directly. */
interface StoredDecision extends QaReviewState {
  signature?: string;
}

type DecisionStore = Record<string, StoredDecision>;

function filePath(runDir: string): string {
  return path.join(runDir, 'artifacts', 'qa-review-decisions.json');
}

function readStore(runDir: string): DecisionStore {
  try {
    const raw = fs.readFileSync(filePath(runDir), 'utf8');
    return JSON.parse(raw) as DecisionStore;
  } catch {
    return {};
  }
}

function writeStore(runDir: string, decisions: DecisionStore): void {
  const target = filePath(runDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(decisions, null, 2), 'utf8');
}

/**
 * Record one QA decision for one test case.
 *
 * `signature` is a cheap fingerprint of the automated qualification result
 * this decision was made against (status + evidence classification is
 * enough). It is stored so a later recompute can tell "the finding this
 * decision answered is still the same" from "the evidence changed under it".
 */
export function recordQaDecision(
  runDir: string,
  testId: string,
  input: QaDecisionInput,
  signature: string,
): QaReviewState {
  const decisions = readStore(runDir);

  const stored: StoredDecision = {
    status: input.status,
    reviewer: input.reviewer,
    notes: input.notes,
    confirmed_without_new_evidence: input.confirmed_without_new_evidence,
    decided_at: new Date().toISOString(),
    stale: false,
    signature,
  };

  decisions[testId] = stored;
  writeStore(runDir, decisions);

  const { signature: _drop, ...state } = stored;
  return state;
}

/**
 * Read every stored decision, overlaid with staleness against each test
 * case's current signature. A test case with no stored decision gets the
 * default `not-reviewed` state — never fabricated as reviewed.
 */
/**
 * A fingerprint of the automated result, used only to detect "this changed
 * under a standing decision". Shared between the pipeline stage (which
 * computes it once per run) and the UI read path (which must reproduce it
 * identically, since a decision recorded after the stage ran is only ever
 * applied by overlaying at read time, never by re-running the pipeline).
 */
export function qualificationSignature(q: Pick<TestCaseQualification, 'status' | 'evidence_classification' | 'spec_validation_status' | 'script_validation_status'>): string {
  return [q.status, q.evidence_classification, q.spec_validation_status, q.script_validation_status].join('|');
}

/**
 * Apply every stored QA decision onto a freshly-read qualification artifact.
 *
 * The qualification stage only runs once per pipeline execution, but a QA
 * engineer records decisions afterward, between runs, with no pipeline
 * re-run involved. If the UI simply returned the artifact as written, every
 * decision made after that write would be invisible — this is what makes a
 * decision actually show up without forcing a recompute.
 */
export function withQaDecisions(runDir: string, result: QualificationResult): QualificationResult {
  const signatures = Object.fromEntries(result.qualifications.map((q) => [q.test_id, qualificationSignature(q)]));
  const decisions = readQaDecisions(runDir, signatures);

  return {
    ...result,
    qualifications: result.qualifications.map((q) => ({
      ...q,
      qa_review: decisions[q.test_id] ?? q.qa_review,
    })),
  };
}

export function readQaDecisions(runDir: string, currentSignatures: Record<string, string>): Record<string, QaReviewState> {
  const stored = readStore(runDir);
  const result: Record<string, QaReviewState> = {};

  for (const [testId, decision] of Object.entries(stored)) {
    const { signature, ...state } = decision;
    const current = currentSignatures[testId];
    result[testId] = {
      ...state,
      // Unknown current signature (the test case no longer exists in this
      // run) is left non-stale: there's nothing to compare against, and
      // flagging it stale would read as "the evidence changed" when really
      // the case just isn't present in this computation.
      stale: current !== undefined && signature !== undefined && signature !== current,
    };
  }

  return result;
}
