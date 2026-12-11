import { z } from 'zod';

/**
 * Output schemas for every LLM interaction.
 *
 * These are enforcement, not documentation. A model cannot "mostly" satisfy
 * them: LlmClient rejects and re-prompts on any violation. Several fields exist
 * purely to make hallucination structurally awkward - the model must name the
 * evidence ids it relied on, and must mark an expected result as
 * `evidence_backed: false` if it cannot, which Module 07 then acts on.
 */

export const TestStepSchema = z.object({
  order: z.number().int().min(1),
  action: z.enum(['goto', 'fill', 'click', 'select', 'check', 'uncheck', 'upload', 'press', 'wait', 'expect']),
  target: z.string().optional(),
  value: z.string().optional(),
  description: z.string().min(1).max(300),
  /** Evidence ids proving the target exists. Validated against the packet. */
  evidence_refs: z.array(z.string()).default([]),
});

export const ExpectedResultSchema = z.object({
  assertion: z.string().min(1).max(300),
  observable: z.enum(['request-issued', 'element-visible', 'element-state', 'text-content', 'url', 'response-status', 'unknown']),
  evidence_refs: z.array(z.string()).default([]),
  /**
   * The single most important field in this file. The model must declare
   * whether the provided evidence actually establishes this outcome. Module 07
   * re-checks the claim independently and Module 08 will not emit a hard
   * assertion for anything marked false.
   */
  evidence_backed: z.boolean(),
});

/**
 * A taxonomy enum that corrects near-misses instead of failing the batch.
 *
 * The distinction this draws is deliberate and narrow:
 *
 *   SAFETY fields — `evidence_backed`, `classification`, `evidence_refs` —
 *   stay strict. Getting those wrong produces a test that asserts something
 *   unproven, which is the failure this platform exists to prevent.
 *
 *   TAXONOMY fields — `test_level`, `test_type`, `priority` — are labels for
 *   humans sorting a suite. A model answering `test_level: "ui"` (a valid
 *   `test_type`, not a `test_level`) has made a filing error, not a factual
 *   one. Rejecting the whole response for it wastes an API call, a retry, and
 *   every other scenario in that batch — which on a 20-requests-per-day free
 *   tier is the difference between a usable run and a failed one.
 */
function lenientEnum<T extends readonly [string, ...string[]]>(
  values: T,
  fallback: T[number],
  corrections: Record<string, T[number]> = {},
) {
  return z.preprocess((raw) => {
    if (typeof raw !== 'string') return fallback;
    if ((values as readonly string[]).includes(raw)) return raw;

    const normalized = raw.toLowerCase().replace(/[\s_]+/g, '-');
    if ((values as readonly string[]).includes(normalized)) return normalized;

    return corrections[normalized] ?? fallback;
  }, z.enum(values));
}

export const GherkinStepSchema = z.object({
  keyword: z.enum(['Given', 'When', 'Then', 'And', 'But']),
  text: z.string().min(2).max(300),
  evidence_refs: z.array(z.string()).default([]),
  evidence_backed: z.boolean().optional(),
});

export const GeneratedScenarioSchema = z.object({
  title: z.string().min(3).max(160),
  objective: z.string().min(3).max(400),
  test_type: lenientEnum(
    ['positive', 'negative', 'boundary', 'ui', 'navigation', 'auth', 'integration', 'exploratory'] as const,
    'positive',
    { functional: 'positive', security: 'auth', permission: 'auth', 'end-to-end': 'integration', regression: 'positive' },
  ),

  // The most commonly confused field: `ui`, `functional` and `security` are
  // all valid test_TYPE values that models reach for here.
  test_level: lenientEnum(
    ['smoke', 'critical-functional', 'negative', 'boundary', 'permission', 'integration', 'regression'] as const,
    'critical-functional',
    {
      ui: 'smoke',
      functional: 'critical-functional',
      positive: 'critical-functional',
      security: 'permission',
      auth: 'permission',
      'role-based-access': 'permission',
      'end-to-end': 'integration',
      api: 'integration',
      exploratory: 'integration',
      'edge-case': 'boundary',
    },
  ),

  priority: lenientEnum(['critical', 'high', 'medium', 'low'] as const, 'medium', {
    highest: 'critical',
    urgent: 'critical',
    normal: 'medium',
    lowest: 'low',
    minor: 'low',
    major: 'high',
  }),

  /** Which of the eight situation categories this explores. */
  scenario_category: z
    .enum([
      'normal-workflow',
      'alternative-workflow',
      'negative',
      'edge-case',
      'cross-feature',
      'permission',
      'state-transition',
      'failure-recovery',
    ])
    .default('normal-workflow'),

  /**
   * How established the expected outcome is. The model must state this; the
   * guardrails then re-derive it from the outcomes and reject any scenario
   * whose self-assessment is more optimistic than its evidence supports.
   */
  classification: z
    .enum(['implementation-backed', 'requirement-backed', 'partially-supported', 'exploratory', 'unsupported'])
    .default('exploratory'),

  /** Given/When/Then form. The human-reviewable artifact. */
  gherkin_steps: z.array(GherkinStepSchema).min(2).max(25).optional(),

  /**
   * What kinds of testing this performs. Usually several at once.
   * Re-derived from the scenario's structure afterwards; a declared discipline
   * the scenario does not actually perform is dropped.
   */
  test_disciplines: z
    .array(z.enum(['functional', 'end-to-end', 'role-based-access', 'ui-ux', 'api', 'security', 'regression']))
    .default([]),

  /** Features this scenario spans. More than one means cross-feature. */
  involved_features: z.array(z.string()).default([]),

  preconditions: z.array(z.string().max(300)).default([]),
  steps: z.array(TestStepSchema).min(1).max(30),
  expected_results: z.array(ExpectedResultSchema).min(1).max(10),
  test_data: z.record(z.string(), z.string()).default({}),
  /** Feature ids cited. Must be in the packet's allow-list. */
  feature_id: z.string(),
  /** Validation rule ids this scenario exercises. */
  covers_validations: z.array(z.string()).default([]),
  /**
   * CoverageObligation ids (from the packet's COVERAGE OBLIGATIONS section)
   * this scenario addresses. Not trusted blindly — only credited once the id
   * is confirmed to exist and the scenario survives guardrails/validation,
   * the same way `addresses_gap_id` is checked.
   */
  covers_obligation_ids: z.array(z.string()).default([]),
  evidence_refs: z.array(z.string()).default([]),
  /** Behaviour the model could not establish; carried forward, never resolved. */
  unknowns: z.array(z.string().max(300)).default([]),
  /**
   * During gap-fill only: the exact gap_id (from the listed coverage gaps)
   * this scenario claims to address. Optional, and never trusted blindly — a
   * gap is only credited as fulfilled if this id matches one of the gaps
   * actually requested, which is checked downstream rather than assumed.
   * Replaces a fragile substring match on the scenario title.
   */
  addresses_gap_id: z.string().optional(),
  /** For exploratory scenarios: the precise question a developer should answer. */
  open_questions: z.array(z.string().max(300)).default([]),
  /** Runtime condition the test must create for the situation to occur. */
  runtime_setup: z
    .object({
      kind: z.enum(['abort-request', 'delay-request', 'error-response', 'anonymous-session', 'clear-session']),
      target: z.string().optional(),
      delay_ms: z.number().int().min(0).max(30_000).optional(),
      status: z.number().int().min(100).max(599).optional(),
      rationale: z.string().max(300),
    })
    .optional(),
});

export const ScenarioGenerationResponseSchema = z.object({
  scenarios: z.array(GeneratedScenarioSchema).max(40),
  /**
   * Behaviour the model noticed but deliberately did not turn into a test
   * because the evidence did not support it. This is a valuable output, not a
   * failure - it feeds the coverage-gap report.
   */
  declined: z
    .array(
      z.object({
        behavior: z.string().max(300),
        reason: z.string().max(400),
      }),
    )
    .default([]),
});

export type ScenarioGenerationResponse = z.infer<typeof ScenarioGenerationResponseSchema>;
export type GeneratedScenario = z.infer<typeof GeneratedScenarioSchema>;

// ---------------------------------------------------------------------------
// Playwright script generation (Module 08)
// ---------------------------------------------------------------------------

export const ScriptGenerationResponseSchema = z.object({
  /** Complete Playwright spec file contents. */
  code: z.string().min(20),
  /** Test ids implemented, so Module 10 can verify the mapping. */
  test_ids: z.array(z.string()).min(1),
  helpers_used: z.array(z.string()).default([]),
  fixtures_used: z.array(z.string()).default([]),
  notes: z.array(z.string().max(300)).default([]),
});

export type ScriptGenerationResponse = z.infer<typeof ScriptGenerationResponseSchema>;

// ---------------------------------------------------------------------------
// Script correction (Module 09 repair loop)
// ---------------------------------------------------------------------------

export const ScriptCorrectionResponseSchema = z.object({
  code: z.string().min(20),
  /** What the model changed, for the audit trail. */
  changes: z.array(z.string().max(300)).default([]),
  /**
   * Issues the model could not fix with available evidence. These escalate to
   * human review instead of being silently papered over.
   */
  unresolved: z.array(z.string().max(300)).default([]),
});

export type ScriptCorrectionResponse = z.infer<typeof ScriptCorrectionResponseSchema>;

// ---------------------------------------------------------------------------
// Module grouping assistance (Module 03, optional)
// ---------------------------------------------------------------------------

export const ModuleGroupingResponseSchema = z.object({
  modules: z
    .array(
      z.object({
        name: z.string().min(2).max(80),
        files: z.array(z.string()).min(1),
        rationale: z.string().max(400),
        confidence: z.number().min(0).max(1),
      }),
    )
    .max(60),
  ungrouped: z.array(z.string()).default([]),
});

export type ModuleGroupingResponse = z.infer<typeof ModuleGroupingResponseSchema>;

/** Human-readable schema text embedded in prompts so the model sees the shape. */
export const SCENARIO_SCHEMA_DESCRIPTION = `{
  "scenarios": [
    {
      "title": "string (the situation, concretely: 'HR submits the form twice because the response is slow')",
      "objective": "string (what this verifies or investigates)",
      "test_type": "positive | negative | boundary | ui | navigation | auth | integration | exploratory",
      "test_level": "smoke | critical-functional | negative | boundary | permission | integration | regression",
      "priority": "critical | high | medium | low",
      "scenario_category": "normal-workflow | alternative-workflow | negative | edge-case | cross-feature | permission | state-transition | failure-recovery",
      "test_disciplines": ["functional | end-to-end | role-based-access | ui-ux | api | security | regression (one or more)"],
      "classification": "implementation-backed | partially-supported | exploratory",
      "gherkin_steps": [
        { "keyword": "Given", "text": "the HR administrator is signed in", "evidence_refs": ["EV_..."] },
        { "keyword": "When", "text": "the administrator enters valid employee details", "evidence_refs": ["EV_..."] },
        { "keyword": "And",  "text": "clicks Save Employee", "evidence_refs": ["EV_..."] },
        { "keyword": "Then", "text": "a POST request is issued to /api/employees", "evidence_refs": ["EV_..."], "evidence_backed": true }
      ],
      "involved_features": ["FEAT_... (include a second id only for cross-feature scenarios)"],
      "addresses_gap_id": "string, OPTIONAL — during gap-fill only: the exact gap_id of the coverage gap this scenario covers, copied verbatim from the list provided. Omit if this scenario is not addressing a specific listed gap.",
      "open_questions": ["for exploratory scenarios: the precise question a developer should answer"],
      "runtime_setup": {
        "kind": "abort-request | delay-request | error-response | anonymous-session | clear-session",
        "target": "URL fragment to intercept",
        "delay_ms": 2000,
        "status": 500,
        "rationale": "why this condition is being simulated"
      },
      "preconditions": ["string"],
      "steps": [
        {
          "order": 1,
          "action": "goto | fill | click | select | check | uncheck | upload | press | wait | expect",
          "target": "the element name/label EXACTLY as given in the evidence packet",
          "value": "string (for fill/select/press)",
          "description": "string",
          "evidence_refs": ["EV_... ids from the packet proving this target exists"]
        }
      ],
      "expected_results": [
        {
          "assertion": "string",
          "observable": "request-issued | element-visible | element-state | text-content | url | response-status | unknown",
          "evidence_refs": ["EV_... ids proving this outcome"],
          "evidence_backed": true | false
        }
      ],
      "test_data": { "fieldName": "value" },
      "feature_id": "FEAT_... (must be from allowed_feature_ids)",
      "covers_validations": ["VAL_... ids from verified_validations"],
      "covers_obligation_ids": ["OBL_... ids from the packet's COVERAGE OBLIGATIONS section this scenario addresses"],
      "evidence_refs": ["EV_... ids"],
      "unknowns": ["anything this scenario depends on that the evidence does not establish"]
    }
  ],
  "declined": [
    { "behavior": "string", "reason": "why no test was generated for it" }
  ]
}`;

export const SCRIPT_SCHEMA_DESCRIPTION = `{
  "code": "complete JavaScript Playwright spec file contents",
  "test_ids": ["TC001", "TC002"],
  "helpers_used": ["helperName"],
  "fixtures_used": ["fixtureName"],
  "notes": ["anything a reviewer should know"]
}`;

export const CORRECTION_SCHEMA_DESCRIPTION = `{
  "code": "the corrected complete spec file contents",
  "changes": ["what you changed and why"],
  "unresolved": ["issues you could not fix without evidence you do not have"]
}`;
