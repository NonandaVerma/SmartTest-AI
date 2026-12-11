import type { EvidencePacket, Feature, TestSpecification } from '../core/types';
import { describeLocator, renderLocator } from '../m04-analysis/locators';
import { CORRECTION_SCHEMA_DESCRIPTION, SCRIPT_SCHEMA_DESCRIPTION } from '../llm/schemas';
import type { ScriptValidationIssue } from '../core/types';

/**
 * Prompts for LLM-based script generation and for the Module 09 repair loop.
 *
 * The decisive design choice is that the model is handed *resolved locators*
 * rather than source code. It never has to decide what selector to use, which
 * removes the single largest source of broken generated tests - a plausible
 * `#save-employee` that exists nowhere in the application.
 */

export const SCRIPT_SYSTEM_PROMPT = `You convert approved test specifications into Playwright JavaScript.

You are NOT designing tests. The specifications have already been generated and independently validated against the application's implementation. Your job is faithful translation.

ABSOLUTE RULES:

1. LOCATORS: Use ONLY the exact Playwright locator expression given for each target. Never write your own selector. Never guess an id, class or CSS path. If a step has no locator, emit a comment explaining that it needs manual completion — do not invent one.

2. ASSERTIONS: Implement an expect() ONLY for expected results marked evidence_backed: true. For results marked false, emit:
     test.info().annotations.push({ type: 'unverified-expectation', description: '<the assertion>' });
   Never convert an unverified expectation into an assertion. Never add an assertion the specification does not contain.

3. COMPLETENESS: Every step in the specification must appear in the generated code, in order. Do not merge, skip or reorder steps.

4. IDENTIFIERS: The test title must begin with the specification's test_id, exactly as given.

5. NO ADDITIONS: Do not add setup, teardown, waits, retries, navigation or assertions that the specification does not call for. Do not add a test that is not in the specification list.

6. NO HARDCODED ENVIRONMENT: Never write an absolute URL, hostname, credential, token or production reference. Relative paths only; the baseURL comes from configuration.

7. SAFETY: Never use child_process, fs writes, eval, or any network call outside the page under test.

STYLE:
- ES modules: import { expect, test } from '@playwright/test';
- One test.describe block per feature.
- async ({ page }) => { ... } signature.
- await every Playwright call.
- Comment each step with its specification step number.

Return ONLY the JSON object matching the schema. The "code" field contains the complete file contents.`;

export function buildScriptPrompt(
  specs: TestSpecification[],
  feature: Feature,
  packet: EvidencePacket | undefined,
  moduleName: string,
): string {
  const sections: string[] = [];

  sections.push(`Generate one Playwright spec file for the feature below.`);
  sections.push('');
  sections.push(`MODULE: ${moduleName}`);
  sections.push(`FEATURE: ${feature.name} (${feature.feature_id})`);
  sections.push(
    `REQUIRES AUTHENTICATION: ${feature.auth_requirements.length ? 'yes — import { ensureAuthenticated } from \'../../helpers/auth.js\' and call it in test.beforeEach' : 'no'}`,
  );
  sections.push('');

  // --- Resolved locator table --------------------------------------------
  sections.push('## RESOLVED LOCATORS');
  sections.push('Use these expressions verbatim. Any target not listed here has NO locator.');
  sections.push('');

  const seen = new Set<string>();
  for (const element of feature.ui_elements) {
    const hint = element.locator_hints[0];
    if (!hint) continue;

    for (const key of [element.name, element.label, element.text].filter(Boolean)) {
      const normalized = key!.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);

      sections.push(
        `- target "${key}" → ${renderLocator(hint)}   [${describeLocator(hint)}, from ${hint.evidence.file}${hint.evidence.line_start ? `:${hint.evidence.line_start}` : ''}]`,
      );
    }
  }

  if (!seen.size) sections.push('- (none — every step will need manual completion)');
  sections.push('');

  // --- Entry points -------------------------------------------------------
  sections.push('## ENTRY POINTS');
  if (feature.implementation.entry_points.length) {
    for (const entry of feature.implementation.entry_points) {
      sections.push(`- ${entry.path}`);
    }
  } else {
    sections.push('- none established; do not emit a page.goto() with an invented URL');
  }
  sections.push('');

  // --- Observable endpoints ----------------------------------------------
  sections.push('## ENDPOINTS (for request-issued assertions)');
  const endpoints = [
    ...feature.implementation.api_calls.map((c) => `${c.method} ${c.url}${c.dynamic ? ' (runtime-built)' : ''}`),
    ...feature.implementation.routes.map((r) => `${r.method} ${r.path}`),
  ];
  sections.push(endpoints.length ? endpoints.map((e) => `- ${e}`).join('\n') : '- none');
  sections.push('');

  // --- The specifications themselves --------------------------------------
  sections.push('## APPROVED SPECIFICATIONS');
  sections.push('```json');
  sections.push(
    JSON.stringify(
      specs.map((spec) => ({
        test_id: spec.test_id,
        title: spec.title,
        objective: spec.objective,
        test_type: spec.test_type,
        test_level: spec.test_level,
        priority: spec.priority,
        preconditions: spec.preconditions,
        steps: spec.steps.map((step) => ({
          order: step.order,
          action: step.action,
          target: step.target,
          value: step.value,
          description: step.description,
        })),
        expected_results: spec.expected_results.map((result) => ({
          assertion: result.assertion,
          observable: result.observable,
          evidence_backed: result.evidence_backed,
        })),
        unknowns: spec.unknowns,
        covers_validations: spec.covers_validations,
      })),
      null,
      2,
    ),
  );
  sections.push('```');
  sections.push('');

  if (packet?.known_unknowns.length) {
    sections.push('## NOT ESTABLISHED (never assert these)');
    for (const unknown of packet.known_unknowns) {
      sections.push(`- ${unknown.subject}: ${unknown.reason}`);
    }
    sections.push('');
  }

  sections.push('## REQUIRED OUTPUT SCHEMA');
  sections.push(SCRIPT_SCHEMA_DESCRIPTION);

  return sections.join('\n');
}

/**
 * Correction prompt for the Module 09 repair loop.
 *
 * Deliberately gives the model the ORIGINAL specification alongside the broken
 * code. Without it, a model asked to "fix the validation errors" will often
 * satisfy the validator by deleting the failing assertion - producing a script
 * that passes validation and tests nothing.
 */
export function buildCorrectionPrompt(
  code: string,
  issues: ScriptValidationIssue[],
  specs: TestSpecification[],
  feature: Feature,
): string {
  const sections: string[] = [];

  sections.push('The generated Playwright script below failed static validation. Correct it.');
  sections.push('');
  sections.push('## VALIDATION FAILURES');
  for (const issue of issues) {
    sections.push(
      `- [${issue.severity}] ${issue.check}${issue.line ? ` (line ${issue.line})` : ''}: ${issue.message}` +
        `${issue.fix_hint ? `\n    FIX: ${issue.fix_hint}` : ''}`,
    );
  }
  sections.push('');

  sections.push('## CURRENT CODE');
  sections.push('```javascript');
  sections.push(code);
  sections.push('```');
  sections.push('');

  // --- Locators, repeated so the model does not re-invent them ------------
  sections.push('## AVAILABLE LOCATORS (the only ones permitted)');
  const seen = new Set<string>();
  for (const element of feature.ui_elements) {
    const hint = element.locator_hints[0];
    if (!hint) continue;
    for (const key of [element.name, element.label, element.text].filter(Boolean)) {
      if (seen.has(key!.toLowerCase())) continue;
      seen.add(key!.toLowerCase());
      sections.push(`- "${key}" → ${renderLocator(hint)}`);
    }
  }
  if (!seen.size) sections.push('- (none)');
  sections.push('');

  sections.push('## THE APPROVED SPECIFICATION THIS SCRIPT MUST IMPLEMENT');
  sections.push('```json');
  sections.push(
    JSON.stringify(
      specs.map((spec) => ({
        test_id: spec.test_id,
        title: spec.title,
        steps: spec.steps.map((s) => ({ order: s.order, action: s.action, target: s.target, value: s.value })),
        expected_results: spec.expected_results.map((r) => ({
          assertion: r.assertion,
          observable: r.observable,
          evidence_backed: r.evidence_backed,
        })),
      })),
      null,
      2,
    ),
  );
  sections.push('```');
  sections.push('');

  sections.push('## CORRECTION RULES');
  sections.push('1. Fix the reported failures without removing any step the specification requires.');
  sections.push('2. Do NOT delete an assertion to make validation pass. If an assertion cannot be implemented');
  sections.push('   with the available locators, replace it with a test.info() annotation and list it in "unresolved".');
  sections.push('3. Do NOT invent a locator. Use only the expressions listed above.');
  sections.push('4. Do NOT add anything the specification does not contain.');
  sections.push('5. If a failure cannot be fixed with the evidence available, leave the code as correct as you can');
  sections.push('   and report it in "unresolved" so it escalates to human review.');
  sections.push('');
  sections.push('## REQUIRED OUTPUT SCHEMA');
  sections.push(CORRECTION_SCHEMA_DESCRIPTION);

  return sections.join('\n');
}
