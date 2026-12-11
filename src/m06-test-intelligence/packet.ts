import type { PlatformConfig } from '../core/config';
import { formatEvidenceRef } from '../core/evidence';
import { stableId } from '../core/ids';
import type { EvidencePacket, Feature, FunctionalityRegistry, SourceEvidence } from '../core/types';
import { redactSecrets } from '../m12-security/secrets';
import { preferredLocator } from '../m04-analysis/locators';
import type { RepoFileReader } from '../m01-ingestion';

/**
 * Feature-specific evidence packet construction.
 *
 * The packet is the only thing the model sees. That design choice does most of
 * the anti-hallucination work in this platform:
 *
 *  - Scope. The model gets ONE feature, not the registry, so it cannot blend
 *    unrelated functionality into a plausible-sounding scenario.
 *  - Allow-lists. `allowed_evidence_ids` and `allowed_feature_ids` give the
 *    guardrails something deterministic to check citations against.
 *  - Known unknowns are carried IN the packet, stated plainly. The model is
 *    told what is not established, which is far more effective than hoping it
 *    will notice an absence.
 *  - Redaction. Every excerpt passes through secret redaction before it can
 *    reach an external provider.
 */

export interface PacketBuilderOptions {
  registry: FunctionalityRegistry;
  readFile: RepoFileReader;
  config: PlatformConfig;
}

export function buildEvidencePacket(feature: Feature, options: PacketBuilderOptions): EvidencePacket {
  const { registry, config } = options;

  const module = registry.modules.find((m) => m.module_id === feature.module_id);

  const inputs = feature.ui_elements
    .filter((e) => ['input', 'textarea', 'select', 'checkbox', 'radio'].includes(e.kind))
    .map((element) => ({
      name: element.name,
      label: element.label,
      input_type: element.input_type ?? element.kind,
      required: element.required,
      max_length: element.max_length,
      min_length: element.min_length,
      pattern: element.pattern,
      locator: preferredLocator(element),
    }));

  const actions = feature.ui_elements
    .filter((e) => ['button', 'link'].includes(e.kind))
    .map((element) => ({
      text: element.text ?? element.label ?? element.name,
      role: element.role ?? (element.kind === 'button' ? 'button' : 'link'),
      handler: element.handlers[0]?.symbol,
      locator: preferredLocator(element),
    }));

  const endpoints = [
    ...feature.implementation.api_calls.map((call) => ({
      path: call.url,
      method: call.method,
      handler: call.enclosing_symbol,
      dynamic: call.dynamic,
    })),
    ...feature.implementation.routes.map((route) => ({
      path: route.path,
      method: route.method,
      handler: route.handler_symbol,
      dynamic: route.dynamic,
    })),
  ];

  const verifiedValidations = feature.validations.map((rule) => ({
    rule_id: rule.rule_id,
    kind: rule.kind,
    rule: rule.description,
    field: rule.field,
    message: rule.message,
    source: formatEvidenceRef(rule.evidence),
    layer: rule.layer,
  }));

  const { excerpts: sourceExcerpts, overflow: evidenceOverflow } = buildSourceExcerpts(feature, options);

  // The allow-list is what makes citation checking possible. Anything the model
  // cites that is not in here is a guardrail failure, full stop.
  const allowedEvidenceIds = [
    ...feature.source_evidence.map((e) => e.evidence_id),
    ...feature.ui_elements.map((e) => e.evidence.evidence_id),
    ...feature.ui_elements.flatMap((e) => e.locator_hints.map((h) => h.evidence.evidence_id)),
    ...feature.validations.map((v) => v.evidence.evidence_id),
    ...feature.auth_requirements.map((a) => a.evidence.evidence_id),
    ...feature.implementation.api_calls.map((c) => c.evidence.evidence_id),
    ...feature.implementation.routes.map((r) => r.evidence.evidence_id),
    ...feature.implementation.entry_points.map((p) => p.evidence.evidence_id),
  ];

  return {
    packet_id: stableId('PKT', feature.feature_id),
    feature_id: feature.feature_id,
    feature_name: feature.name,
    module_name: module?.name ?? 'Unknown module',
    category: feature.category,
    testability: feature.testability,

    frontend: {
      components: feature.implementation.frontend_components,
      entry_points: feature.implementation.entry_points.map((p) => ({ path: p.path, kind: p.kind })),
      inputs,
      actions,
    },

    backend: {
      endpoints: dedupeEndpoints(endpoints),
      controllers: feature.implementation.backend_controllers,
      services: feature.implementation.services,
      database_entities: feature.implementation.database_entities,
    },

    verified_validations: verifiedValidations,

    auth_requirements: feature.auth_requirements.map((check) => ({
      kind: check.kind,
      subject: check.subject,
      source: formatEvidenceRef(check.evidence),
    })),

    state_models: feature.state_models.map((model) => ({
      field: model.field,
      entity: model.entity,
      states: model.states,
      transitions_known: model.transitions_known,
    })),

    related_features: feature.related_features
      .map((link) => {
        const other = registry.features.find((f) => f.feature_id === link.feature_id);
        return other
          ? {
              feature_id: link.feature_id,
              name: other.name,
              category: other.category,
              relationship: link.relationship,
              detail: link.detail,
            }
          : undefined;
      })
      .filter((link): link is NonNullable<typeof link> => Boolean(link)),

    source_excerpts: sourceExcerpts,
    evidence_overflow: evidenceOverflow,
    known_unknowns: feature.known_unknowns,

    allowed_evidence_ids: [...new Set(allowedEvidenceIds)],
    allowed_feature_ids: [feature.feature_id],

    scenario_budget: resolveScenarioBudget(feature, config),

    coverage_obligations: registry.coverage_obligations
      .filter((o) => o.feature_id === feature.feature_id)
      .map((o) => ({
        obligation_id: o.obligation_id,
        kind: o.kind,
        behavior: o.behavior,
        actionable: o.actionable,
        reason_if_not_actionable: o.reason_if_not_actionable,
      })),
  };
}

/**
 * Scenario budget per feature.
 *
 * The architecture is explicit that test count should follow implementation
 * complexity, risk and coverage gaps - not a fixed number. So the configured
 * default is a baseline that gets adjusted by what the feature actually
 * contains, and capped so one elaborate form cannot consume the whole run.
 */
function resolveScenarioBudget(feature: Feature, config: PlatformConfig): number {
  const base = config.testIntelligence.scenarioBudgetPerFeature;

  // Every discovered validation deserves coverage, so the budget must at least
  // accommodate them plus a positive path.
  const validationFloor = feature.validations.length + 1;

  const riskBonus = feature.risk_score >= 0.7 ? 2 : feature.risk_score >= 0.5 ? 1 : 0;

  // Limited evidence means fewer things can be asserted; generating more
  // scenarios there just produces more unverifiable tests.
  const evidencePenalty = feature.testability === 'limited' ? -2 : 0;

  return Math.max(1, Math.min(20, Math.max(base + riskBonus + evidencePenalty, validationFloor)));
}

function dedupeEndpoints(
  endpoints: EvidencePacket['backend']['endpoints'],
): EvidencePacket['backend']['endpoints'] {
  const seen = new Set<string>();
  return endpoints.filter((endpoint) => {
    const key = `${endpoint.method}::${endpoint.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Collect the source excerpts the model needs to reason precisely, under a hard
 * line budget. Excerpts are ranked so that the most decision-relevant code
 * (validations, handlers, UI) survives truncation.
 */
function buildSourceExcerpts(
  feature: Feature,
  options: PacketBuilderOptions,
): { excerpts: EvidencePacket['source_excerpts']; overflow: EvidencePacket['evidence_overflow'] } {
  const { readFile, config } = options;
  const budget = config.testIntelligence.maxExcerptLinesPerPacket;

  const ranked: Array<{ evidence: SourceEvidence; rank: number }> = [];

  // Validations first: they are the basis of every negative and boundary test,
  // and misreading them is the most expensive mistake the model can make.
  for (const rule of feature.validations) ranked.push({ evidence: rule.evidence, rank: 0 });
  for (const element of feature.ui_elements.slice(0, 15)) ranked.push({ evidence: element.evidence, rank: 1 });
  for (const call of feature.implementation.api_calls) ranked.push({ evidence: call.evidence, rank: 2 });
  for (const route of feature.implementation.routes) ranked.push({ evidence: route.evidence, rank: 2 });
  for (const check of feature.auth_requirements) ranked.push({ evidence: check.evidence, rank: 3 });
  for (const evidence of feature.source_evidence) ranked.push({ evidence, rank: 4 });

  ranked.sort((a, b) => a.rank - b.rank || b.evidence.confidence - a.evidence.confidence);

  const excerpts: EvidencePacket['source_excerpts'] = [];
  const excluded: EvidencePacket['evidence_overflow']['excluded'] = [];
  const seen = new Set<string>();
  const skipped = new Set<string>();
  let linesUsed = 0;
  let totalCandidates = 0;

  // Recording what the budget left out requires knowing about it even after
  // `break` would otherwise stop the loop early, so the budget check moves
  // inside the loop body rather than gating it - every ranked candidate is
  // visited once, either included or explicitly recorded as excluded.
  for (const { evidence, rank } of ranked) {
    const start = evidence.line_start;
    if (start === undefined) continue;

    const end = evidence.line_end ?? start;
    const key = `${evidence.file}:${start}-${end}`;
    if (seen.has(key) || skipped.has(key)) continue;

    totalCandidates++;

    if (linesUsed >= budget) {
      skipped.add(key);
      excluded.push({
        file: evidence.file,
        symbol: evidence.symbol,
        lines: end !== start ? `${start}-${end}` : String(start),
        rank,
      });
      continue;
    }

    seen.add(key);

    let code: string;
    try {
      code = readLineRange(readFile, evidence.file, start, end, budget - linesUsed);
    } catch {
      // A file that disappeared between stages should not abort packet building.
      continue;
    }

    if (!code.trim()) continue;

    // Redaction happens here, at the last point before content can leave.
    const { redacted } = config.security.redactSecrets ? redactSecrets(code) : { redacted: code };

    const lineCount = redacted.split('\n').length;
    linesUsed += lineCount;

    excerpts.push({
      file: evidence.file,
      symbol: evidence.symbol,
      lines: end !== start ? `${start}-${end}` : String(start),
      code: redacted,
    });
  }

  return {
    excerpts,
    overflow: {
      truncated: excluded.length > 0,
      total_candidates: totalCandidates,
      included_count: excerpts.length,
      excluded,
    },
  };
}

function readLineRange(
  readFile: RepoFileReader,
  file: string,
  start: number,
  end: number,
  remainingBudget: number,
): string {
  const content = readFile(file);
  const lines = content.split('\n');

  // A little surrounding context makes the excerpt readable without blowing
  // the budget on whole functions.
  const from = Math.max(0, start - 2);
  const to = Math.min(lines.length, Math.min(end + 2, from + Math.max(3, remainingBudget)));

  return lines.slice(from, to).join('\n');
}

/** Render a packet as the prompt-facing text block. */
export function renderPacketForPrompt(packet: EvidencePacket): string {
  const sections: string[] = [];

  sections.push(`FEATURE: ${packet.feature_name}`);
  sections.push(`FEATURE_ID: ${packet.feature_id}`);
  sections.push(`MODULE: ${packet.module_name}`);
  sections.push(`CATEGORY: ${packet.category}`);
  sections.push(`TESTABILITY: ${packet.testability}`);
  sections.push(`SCENARIO_BUDGET: ${packet.scenario_budget} (do not exceed)`);
  sections.push('');

  sections.push('## COVERAGE OBLIGATIONS (generate against these, not an arbitrary count)');
  const actionableObligations = packet.coverage_obligations.filter((o) => o.actionable);
  const blockedObligations = packet.coverage_obligations.filter((o) => !o.actionable);
  if (actionableObligations.length) {
    for (const o of actionableObligations) {
      sections.push(`- [${o.obligation_id}] (${o.kind}) ${o.behavior}`);
    }
  } else {
    sections.push('- NONE ACTIONABLE. Do not generate scenarios merely to produce output; zero is an acceptable result here.');
  }
  if (blockedObligations.length) {
    sections.push('  (not actionable - do not attempt these):');
    for (const o of blockedObligations) {
      sections.push(`  - [${o.obligation_id}] ${o.behavior} — ${o.reason_if_not_actionable ?? 'insufficient evidence'}`);
    }
  }
  sections.push(
    'Every scenario you propose should address one or more of the obligation ids above. ' +
      'Set `covers_obligation_ids` to the ids it addresses. A scenario addressing no listed ' +
      'obligation needs a clear justification in its objective, not a generic variation on one already listed.',
  );
  sections.push('');

  sections.push('## ENTRY POINTS (where a test can start)');
  if (packet.frontend.entry_points.length) {
    for (const entry of packet.frontend.entry_points) {
      sections.push(`- ${entry.path} (${entry.kind})`);
    }
  } else {
    sections.push('- NONE ESTABLISHED. Do not invent a URL. Use the "goto" step only if an entry point is listed.');
  }
  sections.push('');

  sections.push('## UI COMPONENTS');
  sections.push(packet.frontend.components.length ? packet.frontend.components.map((c) => `- ${c}`).join('\n') : '- none');
  sections.push('');

  sections.push('## INPUT FIELDS (these are the ONLY fields that exist)');
  if (packet.frontend.inputs.length) {
    for (const input of packet.frontend.inputs) {
      const constraints = [
        input.required ? 'required' : undefined,
        input.max_length !== undefined ? `maxLength=${input.max_length}` : undefined,
        input.min_length !== undefined ? `minLength=${input.min_length}` : undefined,
        input.pattern ? `pattern=${input.pattern}` : undefined,
      ]
        .filter(Boolean)
        .join(', ');

      sections.push(
        `- target="${input.name ?? input.label ?? 'unnamed'}" type=${input.input_type ?? 'text'}` +
          `${constraints ? ` [${constraints}]` : ''}` +
          `${input.locator ? ` locator=${input.locator.strategy}:${input.locator.value}` : ' locator=NONE'}` +
          `${input.locator ? ` evidence=${input.locator.evidence.evidence_id}` : ''}`,
      );
    }
  } else {
    sections.push('- none');
  }
  sections.push('');

  sections.push('## ACTIONS (buttons and links that exist)');
  if (packet.frontend.actions.length) {
    for (const action of packet.frontend.actions) {
      sections.push(
        `- target="${action.text ?? 'unnamed'}" role=${action.role ?? 'unknown'}` +
          `${action.handler ? ` handler=${action.handler}()` : ''}` +
          `${action.locator ? ` locator=${action.locator.strategy}:${action.locator.value} evidence=${action.locator.evidence.evidence_id}` : ' locator=NONE'}`,
      );
    }
  } else {
    sections.push('- none');
  }
  sections.push('');

  sections.push('## BACKEND');
  if (packet.backend.endpoints.length) {
    for (const endpoint of packet.backend.endpoints) {
      sections.push(`- ${endpoint.method} ${endpoint.path}${endpoint.dynamic ? ' (built at runtime)' : ''}${endpoint.handler ? ` → ${endpoint.handler}()` : ''}`);
    }
  } else {
    sections.push('- no endpoints established');
  }
  if (packet.backend.controllers.length) sections.push(`- controllers: ${packet.backend.controllers.join(', ')}`);
  if (packet.backend.services.length) sections.push(`- services: ${packet.backend.services.join(', ')}`);
  if (packet.backend.database_entities.length) {
    sections.push(`- database entities: ${packet.backend.database_entities.join(', ')}`);
  }
  sections.push('');

  sections.push('## VERIFIED VALIDATION RULES (the ONLY rules that exist)');
  if (packet.verified_validations.length) {
    for (const rule of packet.verified_validations) {
      sections.push(
        `- [${rule.rule_id}] ${rule.rule}` +
          `${rule.field ? ` (field: ${rule.field})` : ''}` +
          ` — kind=${rule.kind}, enforced at ${rule.layer}, source: ${rule.source}` +
          `${rule.message ? ` message="${rule.message}"` : ''}`,
      );
    }
  } else {
    sections.push('- NONE FOUND. Do not generate validation tests for this feature.');
  }
  sections.push('');

  sections.push('## AUTHENTICATION / AUTHORIZATION');
  if (packet.auth_requirements.length) {
    for (const auth of packet.auth_requirements) {
      sections.push(`- ${auth.kind}${auth.subject ? ` requires "${auth.subject}"` : ''} — source: ${auth.source}`);
    }
  } else {
    sections.push('- no access restriction found in source. Do not assume one exists.');
  }
  sections.push('');

  sections.push('## DISCOVERED STATES');
  if (packet.state_models.length) {
    for (const model of packet.state_models) {
      sections.push(
        `- ${model.field}${model.entity ? ` on ${model.entity}` : ''}: [${model.states.join(', ')}]` +
          ` — legal transitions between these values are ${model.transitions_known ? 'established' : 'NOT established'}`,
      );
    }
  } else {
    sections.push('- no status field with a discovered value set');
  }
  sections.push('');

  sections.push('## RELATED FEATURES (for cross-feature situations)');
  if (packet.related_features.length) {
    for (const related of packet.related_features) {
      sections.push(`- ${related.name} [${related.feature_id}] (${related.category}) — ${related.detail}`);
    }
    sections.push(
      'You may describe a situation spanning these features, but you may NOT assert what happens ' +
        'to the other feature unless the evidence establishes it.',
    );
  } else {
    sections.push('- none share data with this feature');
  }
  sections.push('');

  sections.push('## KNOWN UNKNOWNS (NOT established — never assert these)');
  if (packet.known_unknowns.length) {
    for (const unknown of packet.known_unknowns) {
      sections.push(`- ${unknown.subject}: ${unknown.reason}`);
    }
  } else {
    sections.push('- none recorded');
  }
  sections.push('');

  sections.push('## SOURCE EXCERPTS');
  for (const excerpt of packet.source_excerpts) {
    sections.push(`### ${excerpt.file}:${excerpt.lines}${excerpt.symbol ? ` (${excerpt.symbol})` : ''}`);
    sections.push('```');
    sections.push(excerpt.code);
    sections.push('```');
  }
  if (packet.evidence_overflow.truncated) {
    const { included_count, total_candidates, excluded } = packet.evidence_overflow;
    sections.push('');
    sections.push(
      `NOTE: this packet's excerpt budget included ${included_count} of ${total_candidates} evidence locations for ` +
        'this feature. The following were NOT included above and must not be assumed absent from the implementation ' +
        '- only treat them as unknown, never as "not found":',
    );
    for (const item of excluded.slice(0, 20)) {
      sections.push(`- ${item.file}:${item.lines}${item.symbol ? ` (${item.symbol})` : ''}`);
    }
    if (excluded.length > 20) sections.push(`- …and ${excluded.length - 20} more`);
  }
  sections.push('');

  sections.push('## CITATION ALLOW-LIST');
  sections.push(`allowed_feature_ids: ${packet.allowed_feature_ids.join(', ')}`);
  sections.push(`allowed_evidence_ids (${packet.allowed_evidence_ids.length}): ${packet.allowed_evidence_ids.join(', ')}`);

  return sections.join('\n');
}
