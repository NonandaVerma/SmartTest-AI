import type { PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import { slugify, stableId } from '../core/ids';
import type {
  EvidencePacket,
  Feature,
  FunctionalityRegistry,
  GeneratedScript,
  GenerationFailure,
  ProviderUsage,
  ScriptGenerationResult,
  SpecValidationResult,
  TestSpecification,
} from '../core/types';
import { LlmBudgetExceededError, type LlmClient } from '../llm';
import { classifyLlmFailure, describeFailure, redactProviderMessage } from '../llm/failures';
import { ScriptGenerationResponseSchema } from '../llm/schemas';
import { emitSpecFile } from './emitter';
import { buildScriptPrompt, SCRIPT_SYSTEM_PROMPT } from './prompts';
import {
  buildAuthHelper,
  buildCommonHelper,
  buildPackageJson,
  buildPlaywrightConfig,
  buildReadme,
  buildTestDataFixture,
} from './scaffold';

/**
 * MODULE 08 - Playwright Test Script Generation
 *
 * Converts APPROVED specifications into Playwright JavaScript. The input is the
 * approved specification list, never the repository - which is what keeps this
 * stage cheap, deterministic and auditable.
 *
 * Files are organised by module (tests/<module>/<feature>.spec.js) rather than
 * emitted as one enormous file, because the deliverable has to be usable by the
 * developers who own those modules.
 *
 * Generator choice: the deterministic emitter runs by default even when an LLM
 * is configured, because by this point every locator is already resolved and a
 * model adds variance without adding information. The LLM path is used when
 * explicitly requested, and Module 09 validates both identically.
 */

export interface ScriptGenerationOptions {
  validation: SpecValidationResult;
  registry: FunctionalityRegistry;
  packets: EvidencePacket[];
  config: PlatformConfig;
  logger: Logger;
  runId: string;
  llm: LlmClient | null;
  /** Use the LLM for code generation instead of the deterministic emitter. */
  useLlmForCode?: boolean;
}

export async function runScriptGeneration(options: ScriptGenerationOptions): Promise<ScriptGenerationResult> {
  const { validation, registry, packets, config, logger, runId, llm } = options;

  // Specs needing review still get scripts; Module 09 and 10 carry the flag
  // forward so a reviewer sees them, rather than silently dropping work.
  const specs = [...validation.approved, ...validation.needs_review];

  if (!specs.length) {
    logger.warn('No approved specifications to generate scripts from.');
    return emptyResult(runId, registry, config, llm);
  }

  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));
  const moduleById = new Map(registry.modules.map((m) => [m.module_id, m]));
  const packetByFeature = new Map(packets.map((p) => [p.feature_id, p]));

  // Group by feature: one spec file per feature keeps files small and makes the
  // traceability report readable.
  const byFeature = new Map<string, TestSpecification[]>();
  for (const spec of specs) {
    const list = byFeature.get(spec.feature_id) ?? [];
    list.push(spec);
    byFeature.set(spec.feature_id, list);
  }

  const scripts: GeneratedScript[] = [];
  const usedPaths = new Set<string>();
  let llmFailures = 0;
  const codeFailures: GenerationFailure[] = [];

  for (const [featureId, featureSpecs] of byFeature) {
    const feature = featureById.get(featureId);
    if (!feature) {
      logger.warn(`Skipping ${featureSpecs.length} spec(s) for unknown feature ${featureId}.`);
      continue;
    }

    const module = moduleById.get(feature.module_id);
    const moduleSlug = slugify(module?.name ?? 'general');
    const featureSlug = slugify(feature.name);

    const relativePath = uniquePath(`tests/${moduleSlug}/${featureSlug}.spec.js`, usedPaths);
    const packet = packetByFeature.get(featureId);

    let code: string;
    let testIds: string[];
    let helpersUsed: string[];
    let fixturesUsed: string[];
    let provider = 'deterministic';
    let model = 'emitter-v1';

    const useLlm = options.useLlmForCode && llm && !llm.budgetExhausted();

    if (useLlm) {
      try {
        const response = await llm!.completeStructured(
          {
            template: 'script-generation',
            system: SCRIPT_SYSTEM_PROMPT,
            user: buildScriptPrompt(featureSpecs, feature, packet, module?.name ?? 'General'),
          },
          ScriptGenerationResponseSchema,
        );

        code = response.data.code;
        testIds = response.data.test_ids;
        helpersUsed = response.data.helpers_used;
        fixturesUsed = response.data.fixtures_used;
        provider = llm!.providerName;
        model = llm!.modelName;
      } catch (error) {
        llmFailures++;

        const classified = classifyLlmFailure(
          error,
          error instanceof LlmBudgetExceededError ? 'TOKEN_BUDGET_EXHAUSTED' : undefined,
        );
        codeFailures.push({
          failure_id: stableId('CODEFAIL', featureId, classified.category),
          feature_id: featureId,
          feature_name: feature?.name ?? featureId,
          stage: 'script-generation',
          provider: llm!.providerName,
          model: llm!.modelName,
          category: classified.category,
          message: redactProviderMessage((error as Error)?.message ?? String(error ?? 'no detail')),
          guidance: classified.guidance,
          attempt: config.llm.maxRetries,
          max_attempts: config.llm.maxRetries,
          retryable: classified.retryable,
          permanent: classified.permanent,
          occurred_at: new Date().toISOString(),
        });

        logger.warn(
          `LLM script generation failed for ${featureId} — ${describeFailure(classified.category)}. ` +
            `The deterministic emitter produced this file; it is recorded as such.`,
        );

        const emitted = emitSpecFile({
          specs: featureSpecs,
          feature,
          packet,
          moduleName: module?.name ?? 'General',
          config,
        });
        ({ code, testIds, helpersUsed, fixturesUsed } = emitted);
        reportUnresolved(emitted.unresolvedTargets, relativePath, logger);
      }
    } else {
      const emitted = emitSpecFile({
        specs: featureSpecs,
        feature,
        packet,
        moduleName: module?.name ?? 'General',
        config,
      });
      ({ code, testIds, helpersUsed, fixturesUsed } = emitted);
      reportUnresolved(emitted.unresolvedTargets, relativePath, logger);
    }

    scripts.push({
      script_id: stableId('SCRIPT', relativePath),
      relative_path: relativePath,
      module_id: feature.module_id,
      module_slug: moduleSlug,
      test_ids: testIds,
      code,
      helpers_used: helpersUsed,
      fixtures_used: fixturesUsed,
      generation: {
        provider,
        model,
        generated_at: new Date().toISOString(),
        attempt: 1,
      },
    });
  }

  // --- Scaffolding, emitted only where the scripts actually need it -------
  const needsAuth = scripts.some((s) => s.helpers_used.includes('ensureAuthenticated'));
  const usesCommonHelper = scripts.some((s) => /helpers\/common\.js/.test(s.code));
  const hasTestData = specs.some((s) => Object.keys(s.test_data).length > 0);

  const helpers: ScriptGenerationResult['helpers'] = [];
  if (needsAuth) {
    helpers.push({ relative_path: 'helpers/auth.js', code: buildAuthHelper(registry) });
  }
  if (usesCommonHelper) {
    helpers.push({ relative_path: 'helpers/common.js', code: buildCommonHelper() });
  }

  const fixtures: ScriptGenerationResult['fixtures'] = [];
  if (hasTestData) {
    fixtures.push({ relative_path: 'fixtures/test-data.js', code: buildTestDataFixture(specs) });
  }

  const result: ScriptGenerationResult = {
    run_id: runId,
    scripts,
    helpers,
    fixtures,
    config: {
      relative_path: 'playwright.config.js',
      code: buildPlaywrightConfig({ config, specs, needsAuth }),
    },
    package_manifest: {
      relative_path: 'package.json',
      code: buildPackageJson({ applicationName: registry.application_name, needsAuth }),
    },
    provider_usage: llm ? [llm.usage()] : [deterministicUsage(scripts.length)],
    llm_code_failures: codeFailures,
  };

  logger.success(
    `Generated ${scripts.length} spec file(s) implementing ${specs.length} test(s)` +
      `${helpers.length ? `, ${helpers.length} helper(s)` : ''}` +
      `${fixtures.length ? `, ${fixtures.length} fixture file(s)` : ''}`,
  );

  if (llmFailures) {
    logger.warn(`\ LLM script generation(s) failed; those files came from the deterministic emitter.`);
  }

  return result;
}

function reportUnresolved(unresolved: string[], path: string, logger: Logger): void {
  if (!unresolved.length) return;
  logger.warn(
    `${path}: ${unresolved.length} target(s) had no derivable locator and need manual completion: ` +
      unresolved.slice(0, 5).join(', '),
  );
}

function uniquePath(candidate: string, used: Set<string>): string {
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }

  // Two features in one module can slug to the same name; disambiguate rather
  // than overwrite, so no test silently disappears.
  const extension = '.spec.js';
  const base = candidate.slice(0, -extension.length);

  for (let i = 2; i < 100; i++) {
    const next = `${base}-${i}${extension}`;
    if (!used.has(next)) {
      used.add(next);
      return next;
    }
  }

  used.add(candidate);
  return candidate;
}

function emptyResult(
  runId: string,
  registry: FunctionalityRegistry,
  config: PlatformConfig,
  llm: LlmClient | null,
): ScriptGenerationResult {
  return {
    run_id: runId,
    scripts: [],
    helpers: [],
    fixtures: [],
    config: {
      relative_path: 'playwright.config.js',
      code: buildPlaywrightConfig({ config, specs: [], needsAuth: false }),
    },
    package_manifest: {
      relative_path: 'package.json',
      code: buildPackageJson({ applicationName: registry.application_name, needsAuth: false }),
    },
    provider_usage: llm ? [llm.usage()] : [deterministicUsage(0)],
    llm_code_failures: [],
  };
}

function deterministicUsage(count: number): ProviderUsage {
  return {
    provider: 'deterministic',
    model: 'emitter-v1',
    calls: count,
    input_tokens: 0,
    output_tokens: 0,
    estimated_cost_usd: 0,
    failures: 0,
    repairs: 0,
  };
}

export { emitSpecFile } from './emitter';
export { buildReadme } from './scaffold';
export type { Feature };
