import type {
  CodeAnalysisResult,
  FunctionalityRegistry,
  ScriptValidationResult,
  SpecValidationResult,
  TechnologyRegistry,
  TestIntelligenceResult,
  TraceabilityResult,
} from '../core/types';
import type { PackageSummary } from './index';

/**
 * Human-readable run report.
 *
 * Self-contained HTML with no external assets, because it is routinely opened
 * from a filesystem or attached to a ticket. Theme-aware so it is legible in
 * either appearance.
 *
 * Editorial stance: the numbers that matter most are the ones showing what the
 * platform REFUSED to do - scenarios rejected, gaps left open, expectations not
 * asserted. A report that leads with "142 tests generated" invites exactly the
 * quantity-over-validity reading the architecture argues against.
 */

export interface HtmlReportInput {
  summary: PackageSummary;
  registry: FunctionalityRegistry;
  validation: SpecValidationResult;
  traceability: TraceabilityResult;
  scriptValidation: ScriptValidationResult;
  intelligence: TestIntelligenceResult;
  technology: TechnologyRegistry;
  analysis: CodeAnalysisResult;
}

export function buildHtmlReport(input: HtmlReportInput): string {
  const { summary, registry, validation, traceability, scriptValidation, intelligence, technology } = input;

  const rejectedTotal = intelligence.rejected.length + validation.rejected.length;
  const unverifiedExpectations = [...validation.approved, ...validation.needs_review].reduce(
    (total, spec) => total + spec.expected_results.filter((r) => !r.evidence_backed).length,
    0,
  );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Test Generation Report — ${escapeHtml(summary.application_name)}</title>
<style>
:root {
  --bg: #ffffff;
  --surface: #f7f8fa;
  --surface-2: #eef0f4;
  --border: #d9dde5;
  --text: #16191f;
  --text-dim: #5a6372;
  --accent: #2563eb;
  --ok: #15803d;
  --warn: #b45309;
  --bad: #b91c1c;
  --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0f1115;
    --surface: #171a21;
    --surface-2: #1f232c;
    --border: #2b313c;
    --text: #e6e9ef;
    --text-dim: #949cab;
    --accent: #60a5fa;
    --ok: #4ade80;
    --warn: #fbbf24;
    --bad: #f87171;
  }
}
:root[data-theme="dark"] {
  --bg: #0f1115;
  --surface: #171a21;
  --surface-2: #1f232c;
  --border: #2b313c;
  --text: #e6e9ef;
  --text-dim: #949cab;
  --accent: #60a5fa;
  --ok: #4ade80;
  --warn: #fbbf24;
  --bad: #f87171;
}

* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 15px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif;
}
.wrap { max-width: 1100px; margin: 0 auto; padding: 2.5rem 1.25rem 5rem; }

header { border-bottom: 1px solid var(--border); padding-bottom: 1.5rem; margin-bottom: 2rem; }
h1 { font-size: 1.6rem; margin: 0 0 .35rem; letter-spacing: -0.01em; }
.sub { color: var(--text-dim); font-size: .9rem; }
.sub code { font-family: var(--mono); font-size: .85em; }

h2 { font-size: 1.1rem; margin: 2.5rem 0 .75rem; letter-spacing: -0.01em; }
h2:first-of-type { margin-top: 1.5rem; }
p { margin: 0 0 1rem; }
.lede { color: var(--text-dim); font-size: .92rem; max-width: 70ch; }

.grid { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }
.stat {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: .85rem .95rem;
}
.stat .n { font-size: 1.5rem; font-weight: 600; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.stat .l { font-size: .74rem; color: var(--text-dim); text-transform: uppercase; letter-spacing: .05em; margin-top: .15rem; }
.stat.ok .n { color: var(--ok); }
.stat.warn .n { color: var(--warn); }
.stat.bad .n { color: var(--bad); }

.scroll { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
table { width: 100%; border-collapse: collapse; font-size: .86rem; }
th, td { text-align: left; padding: .5rem .7rem; border-bottom: 1px solid var(--border); vertical-align: top; }
th { background: var(--surface-2); font-weight: 600; font-size: .76rem; text-transform: uppercase; letter-spacing: .04em; color: var(--text-dim); white-space: nowrap; }
tbody tr:last-child td { border-bottom: none; }
td.mono, code { font-family: var(--mono); font-size: .85em; }

.tag { display: inline-block; padding: .1rem .45rem; border-radius: 4px; font-size: .72rem; font-weight: 600; white-space: nowrap; }
.tag.ok { background: color-mix(in srgb, var(--ok) 15%, transparent); color: var(--ok); }
.tag.warn { background: color-mix(in srgb, var(--warn) 15%, transparent); color: var(--warn); }
.tag.bad { background: color-mix(in srgb, var(--bad) 15%, transparent); color: var(--bad); }
.tag.dim { background: var(--surface-2); color: var(--text-dim); }

.note {
  background: var(--surface);
  border-left: 3px solid var(--accent);
  border-radius: 0 6px 6px 0;
  padding: .85rem 1rem;
  margin: 1rem 0;
  font-size: .89rem;
}
.note.warn { border-left-color: var(--warn); }
.note strong { display: block; margin-bottom: .3rem; }

ul.clean { margin: 0 0 1rem; padding-left: 1.2rem; }
ul.clean li { margin-bottom: .35rem; font-size: .89rem; }

footer { margin-top: 4rem; padding-top: 1.25rem; border-top: 1px solid var(--border); color: var(--text-dim); font-size: .82rem; }
</style>
</head>
<body>
<div class="wrap">

<header>
  <h1>${escapeHtml(summary.application_name)}</h1>
  <div class="sub">
    Phase 1 test generation · run <code>${escapeHtml(summary.run_id)}</code> · ${escapeHtml(formatDate(summary.generated_at))}<br>
    Stack: ${technology.primary_stack.map((t) => `<code>${escapeHtml(t)}</code>`).join(' · ') || 'undetermined'}
  </div>
</header>

<div class="note warn">
  <strong>No test in this package has been executed.</strong>
  Every script was generated from static source analysis and validated statically. A locator
  can exist in source and never appear in the rendered DOM. Treat the first run as a
  verification pass, against a development or staging environment.
</div>

<h2>What was delivered</h2>
<div class="grid">
  <div class="stat ok"><div class="n">${summary.counts.tests_delivered}</div><div class="l">Tests delivered</div></div>
  <div class="stat"><div class="n">${summary.counts.scripts_generated}</div><div class="l">Spec files</div></div>
  <div class="stat"><div class="n">${summary.counts.features}</div><div class="l">Features discovered</div></div>
  <div class="stat"><div class="n">${summary.counts.modules}</div><div class="l">Modules</div></div>
  <div class="stat"><div class="n">${summary.counts.files_scanned.toLocaleString()}</div><div class="l">Files analysed</div></div>
</div>

<h2>What was refused</h2>
<p class="lede">
  These numbers matter more than the delivery count. Each one is a case where the platform
  had enough information to produce something plausible and declined to, because the
  evidence did not support it.
</p>
<div class="grid">
  <div class="stat ${rejectedTotal ? 'warn' : ''}"><div class="n">${rejectedTotal}</div><div class="l">Scenarios rejected</div></div>
  <div class="stat ${unverifiedExpectations ? 'warn' : ''}"><div class="n">${unverifiedExpectations}</div><div class="l">Expectations not asserted</div></div>
  <div class="stat ${validation.coverage_gaps.length ? 'warn' : ''}"><div class="n">${validation.coverage_gaps.length}</div><div class="l">Coverage gaps left open</div></div>
  <div class="stat"><div class="n">${registry.unknowns.length}</div><div class="l">Recorded unknowns</div></div>
  <div class="stat"><div class="n">${summary.counts.files_skipped.toLocaleString()}</div><div class="l">Files skipped</div></div>
</div>

${renderRejectionBreakdown(intelligence, validation)}

${renderScenarioExploration(validation)}

${renderOpenQuestions(validation)}

<h2>Coverage by feature</h2>
<p class="lede">${escapeHtml(traceability.coverage_disclaimer)}</p>
<div class="scroll">
<table>
  <thead><tr>
    <th>Feature</th><th>Testability</th><th>Behaviours</th><th>Validations</th><th>Status</th>
  </tr></thead>
  <tbody>
${traceability.feature_coverage
  .slice()
  .sort((a, b) => statusRank(a.status) - statusRank(b.status) || a.feature_name.localeCompare(b.feature_name))
  .slice(0, 60)
  .map(
    (row) => `    <tr>
      <td>${escapeHtml(row.feature_name)}<br><code style="color:var(--text-dim)">${escapeHtml(row.feature_id)}</code></td>
      <td><span class="tag ${testabilityClass(row.testability)}">${escapeHtml(row.testability)}</span></td>
      <td>${row.behaviors_covered} / ${row.behaviors_total}</td>
      <td>${row.validations_covered} / ${row.validations_total}</td>
      <td><span class="tag ${coverageClass(row.status)}">${escapeHtml(row.status)}</span></td>
    </tr>`,
  )
  .join('\n')}
  </tbody>
</table>
</div>
${traceability.feature_coverage.length > 60 ? `<p class="lede">Showing 60 of ${traceability.feature_coverage.length} features. Full data in <code>reports/traceability-report.json</code>.</p>` : ''}

<h2>Specification → script traceability</h2>
<div class="grid">
  <div class="stat ok"><div class="n">${traceability.summary.specs_mapped}</div><div class="l">Fully mapped</div></div>
  <div class="stat ${traceability.rows.filter((r) => r.mapping === 'partial').length ? 'warn' : ''}"><div class="n">${traceability.rows.filter((r) => r.mapping === 'partial').length}</div><div class="l">Partially mapped</div></div>
  <div class="stat ${traceability.missing_scripts.length ? 'bad' : ''}"><div class="n">${traceability.missing_scripts.length}</div><div class="l">Missing script</div></div>
  <div class="stat ${traceability.unsupported_extra_tests.length ? 'bad' : ''}"><div class="n">${traceability.unsupported_extra_tests.length}</div><div class="l">Unapproved extras</div></div>
</div>

${
  traceability.rows.filter((r) => r.mapping !== 'mapped').length
    ? `<div class="scroll">
<table>
  <thead><tr><th>Test</th><th>Feature</th><th>Script</th><th>Steps</th><th>Assertions</th><th>Mapping</th></tr></thead>
  <tbody>
${traceability.rows
  .filter((r) => r.mapping !== 'mapped')
  .slice(0, 40)
  .map(
    (row) => `    <tr>
      <td class="mono">${escapeHtml(row.test_id)}</td>
      <td>${escapeHtml(row.feature_name)}</td>
      <td class="mono">${escapeHtml(row.script_path ?? '—')}</td>
      <td>${row.steps_represented} / ${row.steps_in_spec}</td>
      <td>${row.assertions_represented} / ${row.assertions_in_spec}</td>
      <td><span class="tag ${row.mapping === 'mapped' ? 'ok' : row.mapping === 'partial' ? 'warn' : 'bad'}">${escapeHtml(row.mapping)}</span></td>
    </tr>`,
  )
  .join('\n')}
  </tbody>
</table>
</div>`
    : '<p class="lede">Every approved specification is fully represented by a generated script.</p>'
}

<h2>Script validation</h2>
<div class="grid">
  <div class="stat ok"><div class="n">${scriptValidation.approved_script_ids.length}</div><div class="l">Approved</div></div>
  <div class="stat ${scriptValidation.needs_review_script_ids.length ? 'warn' : ''}"><div class="n">${scriptValidation.needs_review_script_ids.length}</div><div class="l">Need review</div></div>
  <div class="stat ${scriptValidation.rejected_script_ids.length ? 'bad' : ''}"><div class="n">${scriptValidation.rejected_script_ids.length}</div><div class="l">Rejected</div></div>
</div>
${renderIssueBreakdown(scriptValidation)}

<h2>Before you run these</h2>
<ul class="clean">
${summary.prerequisites.map((p) => `  <li>${escapeHtml(p)}</li>`).join('\n')}
</ul>

<h2>What this run could not establish</h2>
<ul class="clean">
${summary.limitations.map((l) => `  <li>${escapeHtml(l)}</li>`).join('\n')}
</ul>

${renderUnknowns(registry)}

<footer>
  Generated by the Universal AI Application Testing &amp; Intelligence Platform (Phase 1).<br>
  Machine-readable detail: <code>reports/test-cases.json</code>,
  <code>reports/validation-report.json</code>,
  <code>reports/traceability-report.json</code>,
  <code>reports/coverage-gaps.json</code>,
  <code>reports/evidence-index.json</code>.
</footer>

</div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function renderRejectionBreakdown(
  intelligence: TestIntelligenceResult,
  validation: SpecValidationResult,
): string {
  const byCheck = new Map<string, number>();

  for (const entry of intelligence.rejected) {
    for (const reason of entry.reasons.filter((r) => r.severity === 'critical')) {
      byCheck.set(reason.check, (byCheck.get(reason.check) ?? 0) + 1);
    }
  }
  for (const spec of validation.rejected) {
    for (const check of spec.decision?.checks.filter((c) => !c.passed && c.severity === 'critical') ?? []) {
      byCheck.set(check.check, (byCheck.get(check.check) ?? 0) + 1);
    }
  }

  if (!byCheck.size) return '';

  const rows = [...byCheck.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(
      ([check, count]) =>
        `    <tr><td class="mono">${escapeHtml(check)}</td><td>${count}</td><td>${escapeHtml(describeCheck(check))}</td></tr>`,
    )
    .join('\n');

  return `<div class="scroll" style="margin-top:1rem">
<table>
  <thead><tr><th>Guardrail</th><th>Rejections</th><th>What it prevents</th></tr></thead>
  <tbody>
${rows}
  </tbody>
</table>
</div>`;
}

/**
 * Coverage across the eight exploration categories.
 *
 * Shown because the shape of the coverage matters more than the count. A suite
 * that is 100% normal-workflow is a suite that will not catch the defects that
 * reach production.
 */
function renderScenarioExploration(validation: SpecValidationResult): string {
  const specs = [...validation.approved, ...validation.needs_review];
  if (!specs.length) return '';

  const CATEGORIES: Array<[string, string]> = [
    ['normal-workflow', 'How the feature is meant to be used'],
    ['alternative-workflow', 'Other legitimate paths: cancelling, partial completion'],
    ['negative', 'Invalid input, against rules found in the implementation'],
    ['edge-case', 'Reachable but unusual: repeat submission, boundaries, expiry'],
    ['cross-feature', 'Interactions between features that share data'],
    ['permission', 'Access restrictions the implementation establishes'],
    ['state-transition', 'Moves between discovered status values'],
    ['failure-recovery', 'Network or server failure mid-operation'],
  ];

  const byCategory = specs.reduce<Record<string, { total: number; backed: number }>>((acc, spec) => {
    const entry = acc[spec.scenario_category] ?? { total: 0, backed: 0 };
    entry.total++;
    if (spec.classification === 'implementation-backed') entry.backed++;
    acc[spec.scenario_category] = entry;
    return acc;
  }, {});

  const rows = CATEGORIES.map(([category, description]) => {
    const entry = byCategory[category];
    const count = entry?.total ?? 0;

    return (
      `    <tr>` +
      `<td class="mono">${escapeHtml(category)}</td>` +
      `<td>${count ? `<span class="tag ${count ? 'ok' : 'dim'}">${count}</span>` : '<span class="tag dim">—</span>'}</td>` +
      `<td>${entry?.backed ?? 0}</td>` +
      `<td>${escapeHtml(description)}</td>` +
      `</tr>`
    );
  }).join('\n');

  const byClassification = specs.reduce<Record<string, number>>((acc, spec) => {
    acc[spec.classification] = (acc[spec.classification] ?? 0) + 1;
    return acc;
  }, {});

  return `<h2>Scenario exploration</h2>
<p class="lede">
  Scenarios are explored across eight categories of situation, not just field validation.
  The second column counts scenarios whose expected outcome is established by the source —
  those become real assertions. The rest investigate behaviour the evidence could not settle.
</p>
<div class="grid">
  <div class="stat ok"><div class="n">${byClassification['implementation-backed'] ?? 0}</div><div class="l">Implementation-backed</div></div>
  <div class="stat ${byClassification['partially-supported'] ? 'warn' : ''}"><div class="n">${byClassification['partially-supported'] ?? 0}</div><div class="l">Partially supported</div></div>
  <div class="stat"><div class="n">${byClassification['exploratory'] ?? 0}</div><div class="l">Exploratory</div></div>
</div>
<div class="scroll" style="margin-top:1rem">
<table>
  <thead><tr><th>Category</th><th>Scenarios</th><th>Assertable</th><th>What it covers</th></tr></thead>
  <tbody>
${rows}
  </tbody>
</table>
</div>`;
}

/**
 * The open questions. Arguably the most actionable output the platform
 * produces: each one, if answered, converts an exploratory scenario into a
 * real regression test.
 */
function renderOpenQuestions(validation: SpecValidationResult): string {
  const specs = [...validation.approved, ...validation.needs_review];
  const withQuestions = specs.filter((spec) => spec.open_questions?.length);

  if (!withQuestions.length) return '';

  const rows = withQuestions
    .slice(0, 25)
    .map(
      (spec) =>
        `    <tr>` +
        `<td class="mono">${escapeHtml(spec.test_id)}</td>` +
        `<td>${escapeHtml(spec.title)}</td>` +
        `<td>${escapeHtml(spec.open_questions!.join(' '))}</td>` +
        `</tr>`,
    )
    .join('\n');

  return `<h2>Open questions</h2>
<p class="lede">
  Situations the analysis established are reachable, whose outcome it could not determine.
  Each is a specific question about application behaviour. Answer one and its scenario can
  be promoted from an investigation item to a regression test.
</p>
<div class="scroll">
<table>
  <thead><tr><th>Test</th><th>Situation</th><th>What is not established</th></tr></thead>
  <tbody>
${rows}
  </tbody>
</table>
</div>
${withQuestions.length > 25 ? `<p class="lede">Showing 25 of ${withQuestions.length}. Full list in <code>reports/open-questions.json</code>.</p>` : ''}`;
}

function renderIssueBreakdown(scriptValidation: ScriptValidationResult): string {
  const byCheck = new Map<string, { critical: number; major: number; minor: number }>();

  for (const report of scriptValidation.reports) {
    for (const issue of report.issues) {
      const entry = byCheck.get(issue.check) ?? { critical: 0, major: 0, minor: 0 };
      if (issue.severity === 'critical') entry.critical++;
      else if (issue.severity === 'major') entry.major++;
      else entry.minor++;
      byCheck.set(issue.check, entry);
    }
  }

  if (!byCheck.size) {
    return '<p class="lede">No static validation issues were found in the generated scripts.</p>';
  }

  const rows = [...byCheck.entries()]
    .sort((a, b) => b[1].critical - a[1].critical || b[1].major - a[1].major)
    .map(
      ([check, counts]) =>
        `    <tr><td class="mono">${escapeHtml(check)}</td>` +
        `<td>${counts.critical ? `<span class="tag bad">${counts.critical}</span>` : '—'}</td>` +
        `<td>${counts.major ? `<span class="tag warn">${counts.major}</span>` : '—'}</td>` +
        `<td>${counts.minor ? `<span class="tag dim">${counts.minor}</span>` : '—'}</td></tr>`,
    )
    .join('\n');

  return `<div class="scroll" style="margin-top:1rem">
<table>
  <thead><tr><th>Check</th><th>Critical</th><th>Major</th><th>Minor</th></tr></thead>
  <tbody>
${rows}
  </tbody>
</table>
</div>`;
}

function renderUnknowns(registry: FunctionalityRegistry): string {
  if (!registry.unknowns.length) return '';

  const items = registry.unknowns
    .slice(0, 20)
    .map((u) => `  <li><strong>${escapeHtml(u.subject)}</strong> — ${escapeHtml(u.reason)}</li>`)
    .join('\n');

  return `<h2>Recorded unknowns</h2>
<p class="lede">
  Things the platform looked for and could not determine. These are findings, not omissions —
  nothing downstream asserts behaviour that depends on them.
</p>
<ul class="clean">
${items}
</ul>
${registry.unknowns.length > 20 ? `<p class="lede">Showing 20 of ${registry.unknowns.length}.</p>` : ''}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function describeCheck(check: string): string {
  return (
    {
      'feature-existence': 'Tests for features that do not exist in the registry',
      'implementation-evidence': 'Tests citing evidence that was never extracted',
      'expected-result': 'Invented expected outcomes, e.g. an unverified redirect',
      'ui-api-alignment': 'Interaction with elements not found in source',
      'invented-business-rule': 'Business rules nobody implemented',
      'known-unknown-violation': 'Assertions contradicting a recorded unknown',
      'non-duplication': 'Redundant scenarios',
      feasibility: 'Tests that could not be executed as written',
      'targets-exist-in-implementation': 'Interaction with elements absent from the feature',
      'expected-results-supported': 'Expected results the registry does not support',
      'no-unsupported-business-rules': 'Business rules absent from the implementation',
      'evidence-references-resolve': 'Citations to evidence records that do not exist',
      'validation-rules-belong-to-feature': 'Claims to cover rules from other features',
      'not-duplicate': 'Semantically equivalent scenarios',
    }[check] ?? 'Scenario failed this validation check'
  );
}

function testabilityClass(testability: string): string {
  return { high: 'ok', medium: 'ok', limited: 'warn', unsupported: 'dim' }[testability] ?? 'dim';
}

function coverageClass(status: string): string {
  return { covered: 'ok', partial: 'warn', uncovered: 'bad', 'not-testable': 'dim' }[status] ?? 'dim';
}

function statusRank(status: string): number {
  return { uncovered: 0, partial: 1, covered: 2, 'not-testable': 3 }[status] ?? 4;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  } catch {
    return iso;
  }
}

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
