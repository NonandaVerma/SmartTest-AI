import { profileFor, resolveGenerationMode, type PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import { SequenceAllocator, stableId } from '../core/ids';
import type {
  CoverageGap,
  EvidencePacket,
  Feature,
  FunctionalityRegistry,
  FeatureGenerationRecord,
  GenerationFailure,
  GuardrailFinding,
  ProviderUsage,
  Testability,
  TestIntelligenceResult,
  TestSpecification,
} from '../core/types';
import type { RepoFileReader } from '../m01-ingestion';
import { LlmBudgetExceededError, estimateTokens, type LlmClient } from '../llm';
import { describeCapacityRisk, probeLocalCapacity, effectiveWindow } from '../llm/local-capacity';
import { classifyLlmFailure, describeFailure, redactProviderMessage } from '../llm/failures';
import { ScenarioGenerationResponseSchema, SCENARIO_SCHEMA_DESCRIPTION, type GeneratedScenario } from '../llm/schemas';
import type { SecurityContext } from '../m12-security/audit';
import { buildEvidencePacket } from './packet';
import { buildScenarioUserPrompt, SCENARIO_SYSTEM_PROMPT } from './prompts';
import { generateScenariosHeuristically } from './heuristic-generator';
import { runGuardrails, stableScenarioId, type GuardrailContext } from './guardrails';
import { exploreSituations, type ExploredSituation } from './exploration';
import { buildTags, gherkinFromSpecification } from './gherkin';
import { deriveDisciplines } from './disciplines';

/**
 * MODULE 06 - AI-Powered Test Intelligence & Valid Test Case Generation
 *
 * Pipeline, in the order the architecture specifies:
 *
 *   Registry → testability filter → evidence packet → scenario generation
 *            → deterministic guardrails → accepted / rejected → coverage gaps
 *
 * Scenario generation and Playwright code generation are deliberately separate
 * stages. This module produces a *test plan*: structured specifications with
 * steps, expected results and the evidence behind them. No code is written
 * here, which keeps the question "is this test valid?" separable from "is this
 * code correct?" - and lets Module 07 answer the first before Module 08 spends
 * tokens on the second.
 */

const TESTABILITY_RANK: Record<Testability, number> = {
  high: 3,
  medium: 2,
  limited: 1,
  unsupported: 0,
};

export interface TestIntelligenceOptions {
  registry: FunctionalityRegistry;
  readFile: RepoFileReader;
  config: PlatformConfig;
  logger: Logger;
  runId: string;
  llm: LlmClient | null;
  /**
   * Stops generation between features.
   *
   * Checked here as well as at stage boundaries because this stage is the
   * long one - one model call per feature, minutes each on a local model - so
   * waiting for it to finish makes a stop take an hour. Stopping between
   * features is safe: specifications accumulate in memory and the artifact is
   * written once at the end, so everything generated before the stop is kept.
   */
  signal?: AbortSignal;
  security: SecurityContext;
}

export async function runTestIntelligence(options: TestIntelligenceOptions): Promise<TestIntelligenceResult> {
  const { registry, config, logger, runId, llm, security } = options;

  // --- Stage 1: feature selection & testability assessment ----------------
  const minimum = TESTABILITY_RANK[config.testIntelligence.minTestability];

  const selected = registry.features.filter((f) => TESTABILITY_RANK[f.testability] >= minimum);
  const excluded = registry.features.filter((f) => TESTABILITY_RANK[f.testability] < minimum);

  logger.info(
    `Selected ${selected.length} of ${registry.features.length} feature(s) for generation ` +
      `(minimum testability: ${config.testIntelligence.minTestability})`,
  );

  for (const feature of excluded) {
    logger.debug(`  excluded ${feature.feature_id} "${feature.name}" — testability ${feature.testability}`);
  }

  // Prioritise by risk so a budget cut-off loses the least important work.
  selected.sort((a, b) => b.risk_score - a.risk_score);

  const allocator = new SequenceAllocator();
  const packets: EvidencePacket[] = [];
  const accepted: TestSpecification[] = [];
  const rejected: TestIntelligenceResult['rejected'] = [];
  const declinedByFeature = new Map<string, Array<{ behavior: string; reason: string }>>();
  const allSituations: ExploredSituation[] = [];

  // --- Generation mode ------------------------------------------------------
  const mode = resolveGenerationMode(config);
  const allowSilentFallback = config.generation?.allowSilentFallback ?? false;
  const retryPasses = Math.max(1, config.generation?.llmRetryPasses ?? 3);
  const deterministicFallback = config.generation?.deterministicFallback ?? true;
  const qaDeterministic = new Set(config.generation?.deterministicFeatureIds ?? []);
  const qaSkipped = new Set(config.generation?.skippedFeatureIds ?? []);

  const generationRecords: FeatureGenerationRecord[] = [];
  const generationFailures: GenerationFailure[] = [];

  if (mode === 'llm') {
    logger.info(
      `Generation mode: LLM (${llm?.providerName ?? config.llm.provider}/${llm?.modelName ?? config.llm.model}), ` +
        `up to ${retryPasses} pass(es). ` +
        (deterministicFallback
          ? 'A feature the model cannot produce after every pass falls back to the deterministic engine, ' +
            'and every test case records which engine wrote it.'
          : 'A feature whose generation fails is reported as blocked, not generated another way.'),
    );
  } else {
    logger.info('Generation mode: deterministic. Scenarios and Gherkin come from the heuristic engine.');
  }

  // Selecting LLM mode without a usable client is a configuration error, not a
  // cue to generate some other way. Saying so once up front beats reporting it
  // separately against every feature.
  if (mode === 'llm' && !llm) {
    logger.warn(
      'LLM generation was selected but no provider client is available. Every feature will be reported as blocked.',
    );
  }

  // --- Pre-flight: what can this model actually read? ----------------------
  //
  // Asked once, before any request is spent. A server that clips an oversized
  // prompt does so silently, so the only way to avoid generating from half the
  // evidence is to measure the ceiling first and refuse to send past it.
  const modelProfile = profileFor(llm?.modelName ?? config.llm.model);
  const localCapacity =
    mode === 'llm' && llm && config.llm.provider === 'local'
      ? await probeLocalCapacity(config.llm.baseUrl ?? 'http://localhost:11434/v1', llm.modelName)
      : undefined;

  // The native Ollama adapter sets the context window on every request, so
  // the server's current default is not the ceiling that applies.
  const callerSetsWindow = config.llm.provider === 'local';

  if (mode === 'llm' && llm) {
    const window = effectiveWindow(localCapacity, modelProfile, callerSetsWindow);
    logger.info(
      `${llm.modelName} can read about ${window.toLocaleString('en-US')} tokens of evidence at a time` +
        (callerSetsWindow
          ? ' (sized automatically per request, limited by the memory free on this machine).'
          : '.'),
    );
  }

  let budgetExhausted = false;
  /** Set once a budget ceiling is hit, so later features cite the same cause. */
  let budgetFailureHint: 'TOKEN_BUDGET_EXHAUSTED' | 'COST_BUDGET_EXHAUSTED' | undefined;

  /**
   * A configuration failure applies to the whole run, not to one feature.
   *
   * Once the provider has rejected the key, asking it forty more times tells
   * nobody anything new, takes forty more round trips, and buries the one line
   * the operator needs under forty copies of itself.
   */
  let fatalFailure: GenerationFailure | undefined;

  /**
   * Features still owed an LLM attempt. Drained each pass; anything that hit a
   * temporary provider failure is put back for the next one.
   */
  let queue = [...selected];
  /** Re-queued features must not have their packet counted twice. */
  const packetBuilt = new Set<string>();
  let currentPassIsLast = retryPasses === 1;

  for (let pass = 1; pass <= retryPasses && queue.length; pass++) {
    currentPassIsLast = pass === retryPasses;
    const thisPass = queue;
    queue = [];

    if (pass > 1) {
      logger.info(
        `Retry pass ${pass} of ${retryPasses}: re-attempting ${thisPass.length} feature(s) ` +
          `whose previous attempt hit a temporary provider failure.`,
      );
      // Give the provider room to recover. Retrying a loaded endpoint
      // immediately reproduces the same failure and spends the quota twice.
      const pauseMs = Math.min(30_000, (config.generation?.retryPassDelayMs ?? 5_000) * pass);
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }

  for (const feature of thisPass) {
    // Between features: the generated work so far is still written.
    if (options.signal?.aborted) {
      logger.warn(
        `Stopped during generation. ${accepted.length} specification(s) already produced have been kept; ` +
          `${queue.length + thisPass.length - thisPass.indexOf(feature)} feature(s) were not attempted.`,
      );
      queue = [];
      break;
    }

    // --- Stage 2: build the feature-scoped evidence packet ----------------
    const packet = buildEvidencePacket(feature, {
      registry,
      readFile: options.readFile,
      config,
    });
    if (!packetBuilt.has(feature.feature_id)) {
      packetBuilt.add(feature.feature_id);
      packets.push(packet);
    }

    security.audit('packet.built', feature.feature_id, {
      excerpts: packet.source_excerpts.length,
      evidence_ids: packet.allowed_evidence_ids.length,
      budget: packet.scenario_budget,
    });

    // --- Stage 3a: explore reachable situations ---------------------------
    // Runs regardless of provider. It gives the deterministic generator its
    // work-list, and gives the model a map of what the evidence says is
    // reachable - which is far more useful than asking it to imagine freely.
    const situations = exploreSituations({
      packet,
      feature,
      otherFeatures: registry.features,
    });

    allSituations.push(...situations);

    const byCategory = situations.reduce<Record<string, number>>((acc, s) => {
      acc[s.category] = (acc[s.category] ?? 0) + 1;
      return acc;
    }, {});
    logger.debug(
      `  ${feature.feature_id} situations: ${Object.entries(byCategory).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}` +
        ` (${situations.filter((s) => !s.outcome_known).length} with unestablished outcomes)`,
    );

    // --- Stage 3b: generate scenarios -------------------------------------
    let generated: { scenarios: GeneratedScenario[]; declined: Array<{ behavior: string; reason: string }> };
    let provider = 'heuristic';
    let model = 'deterministic-v1';

    const baseRecord = {
      feature_id: feature.feature_id,
      feature_name: feature.name,
      module_id: feature.module_id,
      requested_mode: mode,
      generated_at: new Date().toISOString(),
    };

    // A feature QA chose to skip produces nothing, and is reported as skipped
    // rather than quietly contributing zero specifications.
    if (qaSkipped.has(feature.feature_id)) {
      generationRecords.push({
        ...baseRecord,
        actual_mode: 'none',
        status: 'skipped',
        attempts: 0,
        scenarios_generated: 0,
        qa_selected_fallback: false,
      });
      logger.debug(`  ${feature.feature_id} skipped by QA decision`);
      continue;
    }

    // Deterministic generation happens when the run is in deterministic mode,
    // or when QA explicitly chose it for this feature after a failure. The
    // second case is recorded distinctly, because a deliberate mixed run and a
    // silent substitution look identical in the output otherwise.
    const qaChoseDeterministic = qaDeterministic.has(feature.feature_id);

    if (mode === 'deterministic' || qaChoseDeterministic) {
      generated = generateScenariosHeuristically(packet, situations);
      generationRecords.push({
        ...baseRecord,
        actual_mode: 'deterministic',
        status: 'generated',
        provider,
        model,
        attempts: 0,
        scenarios_generated: generated.scenarios.length,
        qa_selected_fallback: qaChoseDeterministic,
      });
    } else {
      // LLM mode. Failure blocks the feature; it does not change how the
      // feature is generated.
      const failure = (error: unknown, hint?: Parameters<typeof classifyLlmFailure>[1]): GenerationFailure => {
        const classified = classifyLlmFailure(error, hint);
        return {
          failure_id: stableId('GENFAIL', feature.feature_id, classified.category),
          feature_id: feature.feature_id,
          feature_name: feature.name,
          stage: 'test-intelligence',
          provider: llm?.providerName ?? config.llm.provider,
          model: llm?.modelName ?? config.llm.model,
          category: classified.category,
          message: redactProviderMessage((error as Error)?.message ?? String(error ?? 'no detail')),
          guidance: classified.guidance,
          attempt: config.llm.maxRetries,
          max_attempts: config.llm.maxRetries,
          retryable: classified.retryable,
          permanent: classified.permanent,
          occurred_at: new Date().toISOString(),
        };
      };

      const block = (record: GenerationFailure): void => {
        generationFailures.push(record);
        generationRecords.push({
          ...baseRecord,
          actual_mode: 'none',
          status: 'blocked',
          provider: record.provider,
          model: record.model,
          attempts: record.attempt,
          scenarios_generated: 0,
          qa_selected_fallback: false,
          failure: record,
        });
        security.audit('llm.generation-blocked', feature.feature_id, {
          provider: record.provider,
          model: record.model,
          category: record.category,
        });
        logger.warn(
          `  ${feature.feature_id} "${feature.name}" blocked — ${describeFailure(record.category)}. ` +
            `No scenarios were generated for it.`,
        );
      };

      if (!llm) {
        block(failure(new Error('No LLM provider client is configured for this run.'), 'RETRY_LIMIT_EXCEEDED'));
        continue;
      }

      // A permanent failure already observed applies here too. Record it
      // against this feature so nothing is silently missing from the report,
      // but do not spend another request rediscovering it.
      if (fatalFailure) {
        block({
          ...fatalFailure,
          failure_id: stableId('GENFAIL', feature.feature_id, fatalFailure.category),
          feature_id: feature.feature_id,
          feature_name: feature.name,
          occurred_at: new Date().toISOString(),
        });
        continue;
      }

      if (budgetExhausted) {
        block(failure(new Error('The run budget was exhausted before this feature.'), budgetFailureHint));
        continue;
      }

      // Checked before the request rather than after, because a server that
      // clips an oversized prompt answers confidently from the part it read.
      // The failed request would still cost quota and the answer would look
      // fine, which is the worst combination available.
      const userPrompt = buildScenarioUserPrompt(packet, situations);
      const promptTokens = estimateTokens(SCENARIO_SYSTEM_PROMPT + userPrompt);
      const capacityRisk = describeCapacityRisk(
        localCapacity,
        modelProfile,
        promptTokens,
        llm.modelName,
        callerSetsWindow,
      );

      if (capacityRisk) {
        const record = failure(new Error(capacityRisk), 'RETRY_LIMIT_EXCEEDED');
        record.category = 'EVIDENCE_TRUNCATED';
        record.retryable = false;
        record.guidance = capacityRisk;

        logger.warn(`  ${feature.feature_id} "${feature.name}": ${capacityRisk}`);

        if (deterministicFallback || allowSilentFallback) {
          generated = generateScenariosHeuristically(packet, situations);
          generationFailures.push(record);
          generationRecords.push({
            ...baseRecord,
            actual_mode: 'deterministic',
            status: 'generated',
            provider: 'heuristic',
            model: 'deterministic-v1',
            attempts: 0,
            scenarios_generated: generated.scenarios.length,
            qa_selected_fallback: false,
            failure: record,
          });
        } else {
          block(record);
          continue;
        }
      } else {
      try {
        const response = await llm.completeStructured(
          {
            template: 'scenario-generation',
            system: SCENARIO_SYSTEM_PROMPT,
            user: userPrompt,
            schemaDescription: SCENARIO_SCHEMA_DESCRIPTION,
          },
          ScenarioGenerationResponseSchema,
          options.signal,
        );
        generated = response.data;
        provider = llm.providerName;
        model = llm.modelName;

        generationRecords.push({
          ...baseRecord,
          actual_mode: 'llm',
          status: 'generated',
          provider,
          model,
          attempts: response.attempts,
          scenarios_generated: generated.scenarios.length,
          qa_selected_fallback: false,
        });

        security.audit('llm.scenarios-generated', feature.feature_id, {
          provider,
          model,
          scenarios: generated.scenarios.length,
          declined: generated.declined.length,
          attempts: response.attempts,
        });
      } catch (error) {
        if (error instanceof LlmBudgetExceededError) {
          budgetExhausted = true;
          budgetFailureHint = /cost/i.test((error as Error).message)
            ? 'COST_BUDGET_EXHAUSTED'
            : 'TOKEN_BUDGET_EXHAUSTED';
        }

        const record = failure(error, budgetExhausted ? budgetFailureHint : undefined);

        if (record.permanent && !fatalFailure) {
          fatalFailure = record;
          logger.warn(
            `${describeFailure(record.category)} affects the whole run. The remaining ` +
              `${selected.length - generationRecords.length - 1} feature(s) are blocked for the same reason ` +
              `without further requests.`,
          );
        }

        // A temporary provider failure is not a verdict on the feature. Put it
        // back for a later pass rather than spending the fallback now - the
        // goal is for the model to write as many specifications as possible,
        // with the deterministic engine as a floor, not a shortcut.
        if (!currentPassIsLast && record.retryable && !record.permanent && !budgetExhausted) {
          queue.push(feature);
          logger.debug(
            `  ${feature.feature_id} "${feature.name}" re-queued after ${describeFailure(record.category)}.`,
          );
          continue;
        }

        // Every LLM pass is spent. Falling back keeps the feature covered, and
        // `generation.mode` on each resulting test case records that the
        // deterministic engine wrote it - which is what makes this honest
        // where `allowSilentFallback` was not.
        if (deterministicFallback || allowSilentFallback) {
          logger.warn(
            `  ${feature.feature_id} "${feature.name}" fell back to the deterministic generator after ` +
              `${retryPasses} LLM pass(es) — ${describeFailure(record.category)}. ` +
              `Its test cases are tagged as deterministic.`,
          );
          generated = generateScenariosHeuristically(packet, situations);
          generationFailures.push(record);
          generationRecords.push({
            ...baseRecord,
            actual_mode: 'deterministic',
            status: 'generated',
            provider: 'heuristic',
            model: 'deterministic-v1',
            attempts: record.attempt,
            scenarios_generated: generated.scenarios.length,
            qa_selected_fallback: false,
            failure: record,
          });
        } else {
          block(record);
          continue;
        }
      }
      }
    }

    if (generated.declined.length) {
      declinedByFeature.set(feature.feature_id, generated.declined);
    }

    // --- Stage 4: structure + Stage 5: guardrails -------------------------
    const featureSpecs: TestSpecification[] = [];

    for (const scenario of generated.scenarios.slice(0, packet.scenario_budget)) {
      const spec = materializeSpecification(scenario, feature, packet, allocator, provider, model);

      const context: GuardrailContext = {
        packet,
        feature,
        // Deduplicate against everything accepted so far, not just this feature,
        // so cross-feature repetition is caught too.
        existing: [...accepted, ...featureSpecs],
        config,
      };

      const quality = runGuardrails(spec, context);
      spec.quality = quality;

      if (quality.band === 'reject') {
        rejected.push({
          specification: spec,
          reasons: quality.critical_failures.length ? quality.critical_failures : quality.findings,
        });
        logger.debug(
          `  rejected ${spec.test_id} "${spec.title}" — ${describeRejection(quality.critical_failures, quality.findings)}`,
        );
        continue;
      }

      featureSpecs.push(spec);
    }

    accepted.push(...featureSpecs);

    logger.debug(
      `  ${feature.feature_id} "${feature.name}": ${featureSpecs.length} accepted, ` +
        `${generated.scenarios.length - featureSpecs.length} rejected, ${generated.declined.length} declined`,
    );
  }
  }

  // --- Stage 6: coverage gap analysis -------------------------------------
  const coverageGaps = analyzeCoverageGaps(registry, selected, accepted, declinedByFeature);

  const providerUsage: ProviderUsage[] = llm ? [llm.usage()] : [heuristicUsage(packets.length)];

  logger.success(
    `Generated ${accepted.length} evidence-backed specification(s) from ${packets.length} feature(s); ` +
      `${rejected.length} rejected by guardrails, ${coverageGaps.length} coverage gap(s) identified`,
  );

  const criticalRejections = rejected.filter((r) => r.reasons.some((f) => f.severity === 'critical'));
  if (criticalRejections.length) {
    const byCheck = criticalRejections.reduce<Record<string, number>>((acc, r) => {
      for (const reason of r.reasons.filter((f) => f.severity === 'critical')) {
        acc[reason.check] = (acc[reason.check] ?? 0) + 1;
      }
      return acc;
    }, {});
    logger.info(
      `Guardrail rejections by check: ${Object.entries(byCheck).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    );
  }

  const blocked = generationRecords.filter((r) => r.status === 'blocked');
  const skipped = generationRecords.filter((r) => r.status === 'skipped');

  if (blocked.length) {
    // Loud, and stated in terms of what it means for the output: the run did
    // not fail, but part of the application has no scenarios and somebody has
    // to decide what to do about that.
    const byCategory = new Map<string, number>();
    for (const record of blocked) {
      const key = record.failure?.category ?? 'UNKNOWN_PROVIDER_ERROR';
      byCategory.set(key, (byCategory.get(key) ?? 0) + 1);
    }
    logger.warn(
      `${blocked.length} of ${selected.length} feature(s) produced no scenarios because generation failed: ` +
        [...byCategory.entries()].map(([c, n]) => `${describeFailure(c as never)} x${n}`).join(', ') +
        '. These are awaiting a decision; they are not reported as generated.',
    );
  }

  return {
    run_id: runId,
    specifications: accepted,
    rejected,
    packets,
    coverage_gaps: coverageGaps,
    provider_usage: providerUsage,
    generation: {
      mode,
      provider: llm?.providerName ?? config.llm.provider,
      model: llm?.modelName ?? config.llm.model,
      silent_fallback_enabled: allowSilentFallback,
      features: generationRecords,
      failures: generationFailures,
      blocked_feature_ids: blocked.map((r) => r.feature_id),
      skipped_feature_ids: skipped.map((r) => r.feature_id),
    },
  };
}

// ---------------------------------------------------------------------------
// Specification construction
// ---------------------------------------------------------------------------

/**
 * Turn a generated scenario into a stored specification.
 *
 * Exported because Module 07's gap-filling produces scenarios too, and the
 * rules applied here - classification re-derivation, Gherkin consistency,
 * value scoring - must be identical no matter which stage produced the
 * scenario. A second implementation would be a second set of rules.
 */
export function materializeSpecification(
  scenario: GeneratedScenario,
  feature: Feature,
  packet: EvidencePacket,
  allocator: SequenceAllocator,
  provider: string,
  model: string,
): TestSpecification {
  const testId = allocator.next('TC');

  const steps = scenario.steps
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((step, index) => ({ ...step, order: index + 1 }));

  const expectedResults = scenario.expected_results.map((result, index) => ({
    result_id: stableId('EXP', testId, String(index)),
    assertion: result.assertion,
    observable: result.observable,
    evidence_refs: result.evidence_refs,
    evidence_backed: result.evidence_backed,
  }));

  // Re-derive the classification rather than trusting what was declared.
  // A model asked to self-assess its own confidence drifts optimistic;
  // counting evidence-backed outcomes does not.
  const backed = expectedResults.filter((r) => r.evidence_backed).length;
  const declared = scenario.classification;

  const derived: TestSpecification['classification'] =
    backed === expectedResults.length && backed > 0
      ? 'implementation-backed'
      : backed > 0
        ? 'partially-supported'
        : 'exploratory';

  // A declaration may be more cautious than the evidence requires, never less.
  const classification = isMoreOptimistic(declared, derived) ? derived : declared;

  const involvedFeatures = scenario.involved_features.length
    ? scenario.involved_features
    : [scenario.feature_id];

  // Disciplines are derived from what the scenario does, never from what the
  // generator claimed. "We have security tests" must not be a loose claim.
  // Computed before the Gherkin, because they become scenario tags.
  const disciplines = deriveDisciplines(
    {
      scenario_category: scenario.scenario_category,
      test_type: scenario.test_type,
      test_level: scenario.test_level,
      steps,
      expected_results: expectedResults,
      covers_validations: scenario.covers_validations,
      classification,
      runtime_setup: scenario.runtime_setup,
      involved_features: involvedFeatures,
      title: scenario.title,
    },
    {
      feature,
      packet,
      crossFeature: scenario.scenario_category === 'cross-feature' || involvedFeatures.length > 1,
    },
  );

  const gherkin: TestSpecification['gherkin'] = scenario.gherkin_steps?.length
    ? {
        feature: feature.name,
        scenario: scenario.title,
        // Disciplines become tags so `--grep @security` works in the delivered
        // package without anyone having to read a report first.
        tags: buildTags(scenario.scenario_category, classification, [scenario.priority, ...disciplines]),
        steps: scenario.gherkin_steps,
      }
    : gherkinFromSpecification(
        {
          title: scenario.title,
          preconditions: scenario.preconditions,
          steps,
          expected_results: expectedResults,
          scenario_category: scenario.scenario_category,
          classification,
        },
        feature.name,
        disciplines,
      );

  const { priority, basis: priorityBasis } = derivePriority(
    scenario.priority,
    feature,
    { scenario_category: scenario.scenario_category, test_disciplines: disciplines },
    classification,
  );

  const spec: TestSpecification = {
    test_id: testId,
    feature_id: scenario.feature_id,
    module_id: feature.module_id,
    title: scenario.title,
    objective: scenario.objective,
    test_type: scenario.test_type,
    test_level: scenario.test_level,
    priority,
    priority_basis: priorityBasis,
    scenario_category: scenario.scenario_category,
    test_disciplines: disciplines,
    classification,
    gherkin,
    involved_features: involvedFeatures,
    preconditions: scenario.preconditions,
    steps,
    expected_results: expectedResults,
    test_data: scenario.test_data,
    evidence_refs: scenario.evidence_refs,
    covers_validations: scenario.covers_validations,
    unknowns: scenario.unknowns,
    open_questions: scenario.open_questions.length ? scenario.open_questions : undefined,
    addresses_gap_ids: scenario.addresses_gap_id ? [scenario.addresses_gap_id] : undefined,
    // Never trust a claimed obligation id blindly - keep only ones the packet
    // actually listed, the same defence the gap-id check applies downstream.
    covers_obligation_ids: scenario.covers_obligation_ids?.length
      ? scenario.covers_obligation_ids.filter((id) => packet.coverage_obligations.some((o) => o.obligation_id === id))
      : undefined,
    runtime_setup: scenario.runtime_setup,
    generation: {
      provider,
      model,
      generated_at: new Date().toISOString(),
      packet_id: packet.packet_id,
    },
  };

  // Computed last, from the fully-built specification, so it reflects
  // everything above rather than an intermediate state.
  spec.stable_id = stableScenarioId(spec);
  spec.value_scores = scoreScenarioValue(spec, feature, packet);
  return spec;
}

const CLASSIFICATION_OPTIMISM: Record<TestSpecification['classification'], number> = {
  'implementation-backed': 4,
  'requirement-backed': 3,
  'partially-supported': 2,
  exploratory: 1,
  unsupported: 0,
};

function isMoreOptimistic(
  declared: TestSpecification['classification'],
  derived: TestSpecification['classification'],
): boolean {
  return CLASSIFICATION_OPTIMISM[declared] > CLASSIFICATION_OPTIMISM[derived];
}

const PRIORITY_RANK: Record<TestSpecification['priority'], number> = {
  critical: 3,
  high: 2,
  medium: 1,
  low: 0,
};
const RANK_TO_PRIORITY: TestSpecification['priority'][] = ['low', 'medium', 'high', 'critical'];

/**
 * Re-derive a priority band from available evidence, the same way
 * classification is re-derived from outcomes rather than trusted off the
 * label - "the model said critical" is not a verified source fact.
 *
 * Unlike classification there is no ground truth to check an assigned
 * priority against (business importance is a judgement call, not something
 * static analysis settles), so this only CAPS a declaration that is clearly
 * more confident than the evidence supports; it never raises one, and it
 * never claims a tie-break preference over a human's judgement when the two
 * roughly agree. The basis is reported alongside the value precisely so a
 * reviewer can tell "the platform checked this" from "the model asserted
 * this and nothing contradicted it" - see TestSpecification.priority_basis.
 */
function derivePriority(
  declared: TestSpecification['priority'],
  feature: Feature,
  scenario: { scenario_category: TestSpecification['scenario_category']; test_disciplines: TestSpecification['test_disciplines'] },
  classification: TestSpecification['classification'],
): { priority: TestSpecification['priority']; basis: 'model-suggested' | 'derived' } {
  // Baseline from the feature's own risk score (Module 05, independent of
  // this scenario or the model that proposed it).
  let rank = feature.risk_score >= 75 ? 3 : feature.risk_score >= 50 ? 2 : feature.risk_score >= 25 ? 1 : 0;

  // A security or permission boundary failing has real consequences even on
  // an otherwise low-risk feature.
  if (scenario.test_disciplines.includes('security') || scenario.scenario_category === 'permission') {
    rank = Math.min(3, rank + 1);
  }

  // An exploratory scenario's outcome is, by definition, not established -
  // confidently calling an unverified investigation "critical" overstates
  // what is actually known about it.
  if (classification === 'exploratory') {
    rank = Math.max(0, rank - 1);
  }

  const derived = RANK_TO_PRIORITY[rank];

  if (PRIORITY_RANK[declared] > PRIORITY_RANK[derived]) {
    return { priority: derived, basis: 'derived' };
  }
  return { priority: declared, basis: 'model-suggested' };
}

/**
 * Score a scenario's VALUE, which is a different question from its validity.
 *
 * Validity (TestQualityAssessment) decides whether a scenario is allowed
 * through. Value decides whether it is worth the budget. Keeping them separate
 * matters: a high-value exploratory scenario should outrank a low-value
 * implementation-backed one when the budget is tight, but it must never be
 * allowed to assert more than its evidence supports.
 */
function scoreScenarioValue(
  spec: TestSpecification,
  feature: Feature,
  packet: EvidencePacket,
): TestSpecification['value_scores'] {
  // How central the scenario is to what the feature does.
  const featureRelevance =
    spec.scenario_category === 'normal-workflow'
      ? 1
      : spec.scenario_category === 'negative' || spec.scenario_category === 'permission'
        ? 0.8
        : spec.scenario_category === 'cross-feature'
          ? 0.75
          : 0.6;

  // Consequence of the behaviour regressing. Risk is a property of the
  // feature; the scenario's category modulates it.
  const businessImpact = Math.min(
    1,
    feature.risk_score * (spec.scenario_category === 'failure-recovery' ? 0.8 : 1) +
      (spec.priority === 'critical' ? 0.2 : spec.priority === 'high' ? 0.1 : 0),
  );

  // Categories beyond the obvious three are, by construction, less likely to
  // duplicate something else.
  const uniqueness =
    spec.scenario_category === 'normal-workflow' ? 0.5 : spec.scenario_category === 'negative' ? 0.7 : 0.9;

  // Can a browser test actually drive and observe it?
  const resolvedTargets = spec.steps.filter((s) => s.target && s.evidence_refs.length).length;
  const totalTargets = spec.steps.filter((s) => s.target && s.action !== 'goto').length;
  const testability =
    totalTargets === 0 ? 0.3 : Math.min(1, resolvedTargets / totalTargets) * (packet.frontend.entry_points.length ? 1 : 0.7);

  const evidenceCompleteness = spec.expected_results.length
    ? spec.expected_results.filter((r) => r.evidence_backed).length / spec.expected_results.length
    : 0;

  // New validation rules covered are the clearest form of new coverage.
  const coverageContribution = Math.min(1, 0.4 + spec.covers_validations.length * 0.3);

  const total =
    (featureRelevance * 0.2 +
      businessImpact * 0.25 +
      uniqueness * 0.1 +
      testability * 0.2 +
      evidenceCompleteness * 0.15 +
      coverageContribution * 0.1) *
    100;

  return {
    feature_relevance: round(featureRelevance),
    business_impact: round(businessImpact),
    uniqueness: round(uniqueness),
    testability: round(testability),
    evidence_completeness: round(evidenceCompleteness),
    coverage_contribution: round(coverageContribution),
    total: Number(total.toFixed(1)),
  };
}

function round(value: number): number {
  return Number(value.toFixed(3));
}

function describeRejection(critical: GuardrailFinding[], findings: GuardrailFinding[]): string {
  const source = critical.length ? critical : findings;
  return source.slice(0, 2).map((f) => f.message).join('; ') || 'score below threshold';
}

// ---------------------------------------------------------------------------
// Coverage gap analysis
// ---------------------------------------------------------------------------

/**
 * Compare generated tests against the behaviours the registry actually
 * discovered. The purpose is to find missing coverage *without* manufacturing
 * arbitrary extra tests - a gap that cannot be covered with available evidence
 * is reported as not actionable rather than filled with a guess.
 */
function analyzeCoverageGaps(
  registry: FunctionalityRegistry,
  selectedFeatures: Feature[],
  specs: TestSpecification[],
  declined: Map<string, Array<{ behavior: string; reason: string }>>,
): CoverageGap[] {
  const gaps: CoverageGap[] = [];

  const specsByFeature = new Map<string, TestSpecification[]>();
  for (const spec of specs) {
    const list = specsByFeature.get(spec.feature_id) ?? [];
    list.push(spec);
    specsByFeature.set(spec.feature_id, list);
  }

  const coveredValidations = new Set(specs.flatMap((s) => s.covers_validations));

  for (const feature of registry.features) {
    const featureSpecs = specsByFeature.get(feature.feature_id) ?? [];
    const wasSelected = selectedFeatures.some((f) => f.feature_id === feature.feature_id);

    // Whole feature untested.
    if (!featureSpecs.length) {
      gaps.push({
        gap_id: stableId('GAP', feature.feature_id, 'feature'),
        feature_id: feature.feature_id,
        behavior: feature.name,
        kind: 'feature-untested',
        evidence_refs: feature.source_evidence.slice(0, 3).map((e) => e.evidence_id),
        actionable: wasSelected && feature.testability !== 'unsupported',
        reason_if_not_actionable: wasSelected
          ? 'Generation produced no scenario that survived the guardrails for this feature.'
          : `Feature testability is "${feature.testability}", below the configured minimum.`,
      });
      continue;
    }

    // Individual validation rules untested.
    for (const rule of feature.validations) {
      if (coveredValidations.has(rule.rule_id)) continue;

      const declinedReason = declined
        .get(feature.feature_id)
        ?.find((d) => d.behavior.toLowerCase().includes(rule.description.toLowerCase().slice(0, 20)));

      // A rule can only be exercised through a field the UI exposes.
      const hasMatchingField = feature.ui_elements.some((element) => {
        if (!rule.field) return false;
        const haystack = `${element.name ?? ''} ${element.label ?? ''}`.toLowerCase();
        return haystack.includes(rule.field.toLowerCase());
      });

      gaps.push({
        gap_id: stableId('GAP', feature.feature_id, rule.rule_id),
        feature_id: feature.feature_id,
        behavior: rule.description,
        kind: 'validation-untested',
        evidence_refs: [rule.evidence.evidence_id],
        actionable: hasMatchingField,
        reason_if_not_actionable: hasMatchingField
          ? undefined
          : (declinedReason?.reason ??
            `No UI field in this feature could be matched to the rule's field "${rule.field ?? 'unknown'}", so no browser test can exercise it.`),
      });
    }

    // Entry points with no navigation coverage.
    const navigatedPaths = new Set(
      featureSpecs.flatMap((s) => s.steps.filter((step) => step.action === 'goto').map((step) => step.target)),
    );
    for (const entry of feature.implementation.entry_points) {
      if (navigatedPaths.has(entry.path)) continue;
      gaps.push({
        gap_id: stableId('GAP', feature.feature_id, entry.path),
        feature_id: feature.feature_id,
        behavior: `Entry point ${entry.path} is never opened by a test`,
        kind: 'entry-point-untested',
        evidence_refs: [entry.evidence.evidence_id],
        actionable: true,
      });
    }

    // Access restrictions with no permission test.
    if (feature.auth_requirements.length) {
      const hasAuthTest = featureSpecs.some((s) => s.test_type === 'auth' || s.test_level === 'permission');
      if (!hasAuthTest) {
        gaps.push({
          gap_id: stableId('GAP', feature.feature_id, 'auth'),
          feature_id: feature.feature_id,
          behavior: `Access restriction on ${feature.name} is not covered by a permission test`,
          kind: 'auth-untested',
          evidence_refs: feature.auth_requirements.map((a) => a.evidence.evidence_id).slice(0, 3),
          // Permission tests need two sessions with different rights; the
          // platform cannot know those exist.
          actionable: false,
          reason_if_not_actionable:
            'A permission test requires credentials for both a permitted and a denied role, which are not established by static analysis.',
        });
      }
    }
  }

  return gaps;
}

function heuristicUsage(packetCount: number): ProviderUsage {
  return {
    provider: 'heuristic',
    model: 'deterministic-v1',
    calls: packetCount,
    input_tokens: 0,
    output_tokens: 0,
    estimated_cost_usd: 0,
    failures: 0,
    repairs: 0,
  };
}

export { buildEvidencePacket, renderPacketForPrompt } from './packet';
export { runGuardrails, scenarioSignature, signatureSimilarity, stableScenarioId, resolveTargetLocator } from './guardrails';
export { generateScenariosHeuristically } from './heuristic-generator';
export { buildGapFillPrompt, buildScenarioUserPrompt, SCENARIO_SYSTEM_PROMPT } from './prompts';
export { exploreSituations, CATEGORY_DESCRIPTIONS } from './exploration';
export type { ExploredSituation } from './exploration';
export {
  buildGherkin,
  buildTags,
  classifyScenario,
  CLASSIFICATION_POLICY,
  gherkinFromSpecification,
  renderFeatureFile,
  renderGherkin,
  UNVERIFIED_MARKER,
} from './gherkin';
