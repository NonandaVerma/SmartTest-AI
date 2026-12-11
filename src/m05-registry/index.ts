import type { Logger } from '../core/logger';
import { dedupeEvidence, makeUnknown } from '../core/evidence';
import { stableId } from '../core/ids';
import type {
  AnalysisCoverage,
  ApiCall,
  AppModule,
  AuthCheck,
  CodeAnalysisResult,
  Feature,
  FeatureCategory,
  FeatureImplementation,
  FileAnalysis,
  FunctionalityRegistry,
  ImplementationFlow,
  KnownUnknown,
  ModuleInventory,
  RepositoryInventory,
  RouteDefinition,
  SourceEvidence,
  StateModel,
  Testability,
  UIElement,
  ValidationRule,
} from '../core/types';
import type { ApiBinding } from '../m04-analysis';
import {
  buildFeatureDescription,
  buildFeatureName,
  featureKey,
  inferCategory,
  inferEntity,
  isWriteOperation,
  scoreRisk,
  selectRelevantUiElements,
} from './features';
import { deriveCoverageObligations } from './obligations';

/**
 * MODULE 05 - Application Functionality Registry
 *
 * Module 04 extracts information; Module 05 organises and connects it. The
 * output is the single source of truth every downstream AI module reads from.
 *
 * The design commitment that matters most here is per-layer coverage tracking.
 * A feature whose frontend is fully analysed but whose backend lives in another
 * repository is recorded as `backend: unavailable` rather than being dropped or
 * - far worse - being completed by inference. Module 06 reads that field and
 * refuses to generate assertions that depend on the unavailable layer.
 */

export interface RegistryOptions {
  inventory: RepositoryInventory;
  moduleInventory: ModuleInventory;
  analysis: CodeAnalysisResult;
  bindings: ApiBinding[];
  logger: Logger;
  runId: string;
}

/** Everything collected about one candidate feature before it is finalised. */
interface FeatureDraft {
  key: string;
  module: AppModule;
  category: FeatureCategory;
  entity?: string;
  components: Set<string>;
  entryPoints: Map<string, { path: string; kind: Feature['implementation']['entry_points'][number]['kind']; evidence: SourceEvidence }>;
  handlers: Set<string>;
  apiCalls: Map<string, ApiCall>;
  routes: Map<string, RouteDefinition>;
  controllers: Set<string>;
  backendFunctions: Set<string>;
  services: Set<string>;
  entities: Set<string>;
  uiElements: Map<string, UIElement>;
  validations: Map<string, ValidationRule>;
  authChecks: Map<string, AuthCheck>;
  flows: ImplementationFlow[];
  evidence: SourceEvidence[];
  /** Files that contributed, used for coverage assessment. */
  contributingFiles: Set<string>;
  /** Set when a binding told us the backend is outside this repository. */
  externalBackend: boolean;
  unresolvedCallNotes: Set<string>;
}

export function runFunctionalityRegistry(options: RegistryOptions): FunctionalityRegistry {
  const { inventory, moduleInventory, analysis, bindings, logger, runId } = options;

  const analysisByFile = new Map(analysis.files.map((a) => [a.file, a]));
  const moduleOfFile = new Map<string, AppModule>();
  for (const module of moduleInventory.modules) {
    for (const file of module.files) moduleOfFile.set(file, module);
  }

  const bindingByCallId = new Map(bindings.map((b) => [b.call.call_id, b]));
  const drafts = new Map<string, FeatureDraft>();
  const unknowns: KnownUnknown[] = [...analysis.unknowns];

  // A browser-test platform should not fabricate standalone UI features out of
  // unbound backend routes or server-to-server HTTP calls when the repository
  // has a frontend UI surface. Pure API repositories (no UI anywhere) keep
  // route-level features so they remain visible in the registry.
  const hasUiSurface = analysis.files.some((f) => f.ui_elements.length > 0);
  const boundRouteIds = new Set(bindings.map((b) => b.route?.route_id).filter(Boolean));
  const skippedUnboundRoutes: Array<{ path: string; file: string }> = [];

  const ensureDraft = (module: AppModule, category: FeatureCategory, entity: string | undefined): FeatureDraft => {
    const key = featureKey(module.module_id, category, entity);
    let draft = drafts.get(key);
    if (!draft) {
      draft = {
        key,
        module,
        category,
        entity,
        components: new Set(),
        entryPoints: new Map(),
        handlers: new Set(),
        apiCalls: new Map(),
        routes: new Map(),
        controllers: new Set(),
        backendFunctions: new Set(),
        services: new Set(),
        entities: new Set(),
        uiElements: new Map(),
        validations: new Map(),
        authChecks: new Map(),
        flows: [],
        evidence: [],
        contributingFiles: new Set(),
        externalBackend: false,
        unresolvedCallNotes: new Set(),
      };
      drafts.set(key, draft);
    }
    return draft;
  };

  // --- Pass 1: flows are the strongest feature evidence --------------------
  // A traced UI → API → backend chain establishes that a feature exists and
  // how it is implemented, which no single-file finding can do alone.
  for (const flow of analysis.flows) {
    const startFile = flow.steps[0]?.file;
    if (!startFile) continue;

    const module = moduleOfFile.get(startFile);
    if (!module) continue;

    const apiStep = flow.steps.find((s) => s.layer === 'api');
    const backendStep = flow.steps.find((s) => s.layer === 'backend');
    const dataStep = flow.steps.find((s) => s.layer === 'data');

    const endpointMatch = apiStep?.description.match(/^(\w+)\s+(\S+)/);
    const method = endpointMatch?.[1] as ApiCall['method'] | undefined;
    const path = endpointMatch?.[2];

    const handlerSymbol = backendStep?.symbol ?? flow.steps[1]?.symbol;
    const componentName = startFile.split('/').pop()?.replace(/\.[^.]+$/, '');

    const category = inferCategory(handlerSymbol, method, componentName, path);
    const entity = inferEntity(path, handlerSymbol, componentName, backendStep?.file.split('/').pop(), startFile);

    const draft = ensureDraft(module, category, entity);
    draft.flows.push(flow);

    for (const step of flow.steps) {
      draft.contributingFiles.add(step.file);
      if (step.evidence) draft.evidence.push(step.evidence);

      if (step.layer === 'frontend' && step.symbol) draft.handlers.add(step.symbol);
      if (step.layer === 'backend' && step.symbol) draft.backendFunctions.add(step.symbol);
      if (step.layer === 'data') for (const entityName of extractEntitiesFromDescription(step.description)) {
        draft.entities.add(entityName);
      }
    }

    if (componentName) draft.components.add(componentName);
    if (backendStep) draft.controllers.add(fileBaseName(backendStep.file));
    if (dataStep) draft.services.add(fileBaseName(dataStep.file));

    if (flow.completeness === 'partial' && flow.terminated_reason) {
      draft.unresolvedCallNotes.add(flow.terminated_reason);
      if (/outside this repository|external/i.test(flow.terminated_reason)) draft.externalBackend = true;
    }
  }

  // --- Pass 2: API calls and routes not covered by a flow ------------------
  for (const fileAnalysis of analysis.files) {
    const module = moduleOfFile.get(fileAnalysis.file);
    if (!module) continue;

    const isServerSideOutbound = (mechanism: ApiCall['mechanism']) =>
      mechanism === 'cfhttp' || mechanism === 'httpclient' || mechanism === 'resttemplate' || mechanism === 'requests';

    for (const call of fileAnalysis.api_calls) {
      // Outbound server-to-server HTTP calls inside UI-less backend files are
      // implementation hops, not standalone browser features.
      if (hasUiSurface && fileAnalysis.ui_elements.length === 0 && isServerSideOutbound(call.mechanism)) {
        continue;
      }

      const binding = bindingByCallId.get(call.call_id);
      const handlerSymbol = binding?.route?.handler_symbol ?? call.enclosing_symbol;
      const componentName = fileBaseName(fileAnalysis.file);

      const category = inferCategory(handlerSymbol, call.method, componentName, call.url);
      const entity = inferEntity(call.url, handlerSymbol, componentName, undefined, fileAnalysis.file);

      const draft = ensureDraft(module, category, entity);
      draft.apiCalls.set(call.call_id, call);
      draft.contributingFiles.add(fileAnalysis.file);
      draft.evidence.push(call.evidence);
      draft.components.add(componentName);
      if (call.enclosing_symbol) draft.handlers.add(call.enclosing_symbol);

      if (binding?.route && binding.routeFile) {
        draft.routes.set(binding.route.route_id, binding.route);
        draft.contributingFiles.add(binding.routeFile);
        draft.evidence.push(binding.route.evidence);
        draft.controllers.add(fileBaseName(binding.routeFile));
        if (binding.route.handler_symbol) draft.backendFunctions.add(binding.route.handler_symbol);
      } else if (binding?.resolution === 'unresolved-external') {
        draft.externalBackend = true;
        if (binding.note) draft.unresolvedCallNotes.add(binding.note);
      } else if (binding?.note) {
        draft.unresolvedCallNotes.add(binding.note);
      }
    }

    // Routes with no matching frontend call are kept as features only in
    // API-only repositories (or when the file itself carries UI). In a UI
    // application, UI-less unbound backend routes cannot be driven by Playwright;
    // creating standalone features for them floods the registry with phantom
    // `unsupported` entries, so we record them as a known gap instead.
    for (const route of fileAnalysis.routes) {
      if (boundRouteIds.has(route.route_id)) continue;

      if (hasUiSurface && fileAnalysis.ui_elements.length === 0) {
        skippedUnboundRoutes.push({ path: `${route.method} ${route.path}`, file: fileAnalysis.file });
        continue;
      }

      const category = inferCategory(route.handler_symbol, route.method, route.controller, route.path);
      const entity = inferEntity(route.path, route.handler_symbol, undefined, route.controller, fileAnalysis.file);

      const draft = ensureDraft(module, category, entity);
      draft.routes.set(route.route_id, route);
      draft.contributingFiles.add(fileAnalysis.file);
      draft.evidence.push(route.evidence);
      draft.controllers.add(fileBaseName(fileAnalysis.file));
      if (route.handler_symbol) draft.backendFunctions.add(route.handler_symbol);
    }
  }

  // --- Pass 3: navigable pages with UI, even without an outbound call ------
  for (const fileAnalysis of analysis.files) {
    const module = moduleOfFile.get(fileAnalysis.file);
    if (!module || !fileAnalysis.ui_elements.length) continue;

    const componentName = fileBaseName(fileAnalysis.file);

    // A page that only displays data is a real, testable "View" feature.
    const hasOnlyDisplay = fileAnalysis.api_calls.every((c) => c.method === 'GET');
    if (fileAnalysis.api_calls.length && !hasOnlyDisplay) {
      // Already covered by passes 1-2; just attach the UI below.
    }

    const category = inferCategory(undefined, undefined, componentName);
    const entity = inferEntity(undefined, undefined, componentName, undefined, fileAnalysis.file);

    const effectiveCategory: FeatureCategory =
      category === 'other' && fileAnalysis.ui_elements.some((e) => e.kind === 'form') ? 'create' : category;

    const draft = ensureDraft(module, effectiveCategory, entity);
    draft.components.add(componentName);
    draft.contributingFiles.add(fileAnalysis.file);

    for (const navigation of fileAnalysis.navigation) {
      if (navigation.kind === 'link') continue;
      draft.entryPoints.set(navigation.path, {
        path: navigation.path,
        kind: navigation.kind,
        evidence: navigation.evidence,
      });
    }
  }

  // --- Pass 4: attach UI elements, validations and auth to their features --
  for (const draft of drafts.values()) {
    for (const file of draft.contributingFiles) {
      const fileAnalysis = analysisByFile.get(file);
      if (!fileAnalysis) continue;

      for (const element of selectRelevantUiElements(fileAnalysis.ui_elements, draft.entity, draft.category)) {
        draft.uiElements.set(element.element_id, element);
        draft.evidence.push(element.evidence);
      }

      for (const rule of fileAnalysis.validations) {
        if (!isRelevantValidation(rule, draft)) continue;
        draft.validations.set(rule.rule_id, rule);
        draft.evidence.push(rule.evidence);
      }

      for (const check of fileAnalysis.auth_checks) {
        draft.authChecks.set(check.check_id, check);
        draft.evidence.push(check.evidence);
      }

      for (const operation of fileAnalysis.db_operations) {
        for (const entity of operation.entities) draft.entities.add(entity);
      }

      for (const navigation of fileAnalysis.navigation) {
        if (navigation.kind === 'link') continue;
        if (draft.entryPoints.has(navigation.path)) continue;
        draft.entryPoints.set(navigation.path, {
          path: navigation.path,
          kind: navigation.kind,
          evidence: navigation.evidence,
        });
      }
    }
  }

  // --- Pass 5: link route declarations to the components they render ------
  attachEntryPointsByComponent(drafts, analysis.files);

  // --- Validation rules declared at the data layer apply across features ---
  attachSchemaValidations(drafts, analysis.files, moduleOfFile);

  // --- Finalise ------------------------------------------------------------
  const features: Feature[] = [];
  for (const draft of drafts.values()) {
    const feature = finalizeFeature(draft);
    if (!feature) continue;
    features.push(feature);
  }

  // --- Post-pass: state models and inter-feature relationships ------------
  // Both need the complete feature set, so they cannot be done per-draft.
  for (const feature of features) {
    feature.state_models = deriveStateModels(feature, analysis.files);
  }
  linkRelatedFeatures(features);

  features.sort((a, b) => b.risk_score - a.risk_score || a.name.localeCompare(b.name));

  if (skippedUnboundRoutes.length) {
    unknowns.push(
      makeUnknown({
        subject: `Unbound backend routes (${skippedUnboundRoutes.length})`,
        reason:
          `${skippedUnboundRoutes.length} backend route(s) had no matching frontend call or UI surface, ` +
          'so no standalone browser features were created for them.',
        resolution_hint:
          'These may be consumed by external/mobile clients, dynamic URL expressions, or convention routes that did not bind statically.',
        searched: skippedUnboundRoutes.slice(0, 15).map((r) => `${r.path} (${r.file})`),
      }),
    );
  }

  // Record modules that produced no features - a real finding, not a silence.
  for (const module of moduleInventory.modules) {
    if (features.some((f) => f.module_id === module.module_id)) continue;
    unknowns.push(
      makeUnknown({
        subject: `Implemented features in module "${module.name}"`,
        reason:
          'Analysis of this module produced no UI entry points, API calls or route definitions, so no feature could be established.',
        resolution_hint:
          'The module may be a shared library, configuration, or built with a technology that has no dedicated extractor yet.',
        searched: module.files.slice(0, 15),
      }),
    );
  }

  const registryBindings = bindings.map((binding) => ({
    binding_id: stableId('BIND', binding.callFile, binding.call.call_id),
    call: binding.call,
    route: binding.route,
    resolution: binding.resolution,
    cross_technology: binding.crossTechnology,
    note: binding.note,
  }));

  const stats = {
    modules: 0, // replaced below, once empty groups are excluded

    features: features.length,
    verified_features: features.filter((f) => f.evidence_status === 'verified_static').length,
    partially_analyzed_features: features.filter((f) => f.overall_status !== 'fully_analyzed').length,
    validations: features.reduce((total, f) => total + f.validations.length, 0),
  };

  logger.success(
    `Registry built: ${stats.features} feature(s) across ${stats.modules} module(s); ` +
      `${stats.verified_features} fully evidence-backed, ${stats.partially_analyzed_features} partially analysed`,
  );

  const byTestability = features.reduce<Record<string, number>>((acc, f) => {
    acc[f.testability] = (acc[f.testability] ?? 0) + 1;
    return acc;
  }, {});
  logger.debug(`Testability: ${Object.entries(byTestability).map(([k, v]) => `${v} ${k}`).join(', ')}`);

  const coverageObligations = features.flatMap((f) => deriveCoverageObligations(f));
  logger.debug(
    `Coverage obligations: ${coverageObligations.length} derived (` +
      `${coverageObligations.filter((o) => o.actionable).length} actionable)`,
  );

  // A file group that produced no feature is not a functional module: it
  // yields no test case, no coverage obligation and nothing to review, but it
  // still inflates the module count and every module-wise tally built on it.
  // Measured on a real application: 38 of 108 modules held zero features.
  //
  // Dropped from `modules` but NOT discarded - the names are recorded as a
  // known unknown, because "we grouped these files and got nothing testable
  // from them" is a finding a reviewer should see, not something to hide.
  const featureModuleIds = new Set(features.map((f) => f.module_id));
  const productiveModules = moduleInventory.modules.filter((m) => featureModuleIds.has(m.module_id));
  const emptyModules = moduleInventory.modules.filter((m) => !featureModuleIds.has(m.module_id));
  stats.modules = productiveModules.length;

  if (emptyModules.length) {
    logger.debug(`${emptyModules.length} module(s) produced no feature and are reported as a gap rather than listed`);
    unknowns.push(
      makeUnknown({
        subject: `File groups that produced no testable feature (${emptyModules.length})`,
        reason:
          `${emptyModules.length} group(s) of files were identified as candidate modules but yielded no feature: ` +
          `${emptyModules.slice(0, 12).map((m) => m.name).join(', ')}` +
          `${emptyModules.length > 12 ? `, and ${emptyModules.length - 12} more` : ''}. ` +
          'They are excluded from the module list so counts reflect what is actually testable.',
        resolution_hint:
          'Usually shared infrastructure (layout components, config, scripts) with no interactable surface. ' +
          'If one of these is a real functional area, its UI or routes were not extracted.',
        searched: emptyModules.flatMap((m) => m.root_directories).slice(0, 15),
      }),
    );
  }

  return {
    run_id: runId,
    application_name: moduleInventory.project_name,
    modules: productiveModules,
    features,
    api_bindings: registryBindings,
    relationships: moduleInventory.relationships,
    unknowns,
    coverage_obligations: coverageObligations,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Finalisation
// ---------------------------------------------------------------------------

function finalizeFeature(draft: FeatureDraft): Feature | undefined {
  const apiCalls = [...draft.apiCalls.values()];
  const routes = [...draft.routes.values()];
  const uiElements = [...draft.uiElements.values()];

  // A feature needs at least one observable surface. A bag of validations with
  // no UI, no endpoint and no flow is not something a test can exercise.
  const hasSubstance = apiCalls.length > 0 || routes.length > 0 || uiElements.length > 0 || draft.flows.length > 0;
  if (!hasSubstance) return undefined;

  const primaryEndpoint = apiCalls[0] ?? undefined;
  const primaryRoute = routes[0] ?? undefined;

  const implementation: FeatureImplementation = {
    frontend_components: [...draft.components].sort(),
    entry_points: [...draft.entryPoints.values()],
    event_handlers: [...draft.handlers].sort(),
    api_calls: apiCalls,
    routes,
    backend_controllers: [...draft.controllers].sort(),
    backend_functions: [...draft.backendFunctions].sort(),
    services: [...draft.services].sort(),
    database_entities: [...draft.entities].sort(),
  };

  const coverage = assessCoverage(draft, implementation);
  const overallStatus = deriveOverallStatus(coverage);
  const evidence = dedupeEvidence(draft.evidence);
  const evidenceStatus = deriveEvidenceStatus(evidence, coverage);

  const knownUnknowns = buildKnownUnknowns(draft, coverage);
  const testability = assessTestability(draft, implementation, uiElements, coverage);

  const method = primaryEndpoint?.method ?? primaryRoute?.method;
  const validations = [...draft.validations.values()];

  const name = buildFeatureName(draft.category, draft.entity);

  return {
    feature_id: stableId('FEAT', draft.module.module_id, draft.category, draft.entity ?? ''),
    name,
    module_id: draft.module.module_id,
    category: draft.category,
    description: buildFeatureDescription({
      category: draft.category,
      entity: draft.entity,
      endpoint: primaryEndpoint
        ? { method: primaryEndpoint.method, path: primaryEndpoint.url }
        : primaryRoute
          ? { method: primaryRoute.method, path: primaryRoute.path }
          : undefined,
      componentName: implementation.frontend_components[0],
      handlerSymbol: implementation.event_handlers[0] ?? implementation.backend_functions[0],
    }),
    implementation,
    ui_elements: uiElements,
    validations,
    auth_requirements: [...draft.authChecks.values()],
    flows: draft.flows,
    // Both are filled by post-passes that need the complete feature set.
    state_models: [],
    related_features: [],
    source_evidence: evidence.slice(0, 40),
    analysis_coverage: coverage,
    overall_status: overallStatus,
    evidence_status: evidenceStatus,
    known_unknowns: knownUnknowns,
    testability,
    risk_score: scoreRisk({
      category: draft.category,
      hasAuth: draft.authChecks.size > 0,
      validationCount: validations.length,
      writesToDatabase: isWriteOperation(method, draft.category) && draft.entities.size > 0,
      crossTechnology: draft.flows.some((f) => f.cross_technology),
    }),
    confidence: computeConfidence(evidence, coverage),
  };
}

function assessCoverage(draft: FeatureDraft, implementation: FeatureImplementation): Feature['analysis_coverage'] {
  const frontend: AnalysisCoverage =
    implementation.frontend_components.length && draft.uiElements.size
      ? 'complete'
      : implementation.frontend_components.length
        ? 'partial'
        : 'unknown';

  const api: AnalysisCoverage =
    implementation.api_calls.length || implementation.routes.length
      ? implementation.api_calls.length && implementation.routes.length
        ? 'complete'
        : 'partial'
      : 'unknown';

  // External backends are `unavailable` - a different claim from `unknown`.
  // The platform knows exactly where the implementation is; it just is not here.
  const backend: AnalysisCoverage = draft.externalBackend
    ? 'unavailable'
    : implementation.backend_functions.length && implementation.backend_controllers.length
      ? 'complete'
      : implementation.backend_controllers.length || implementation.backend_functions.length
        ? 'partial'
        : implementation.api_calls.length
          ? 'unavailable'
          : 'unknown';

  const database: AnalysisCoverage = implementation.database_entities.length
    ? draft.flows.some((f) => f.completeness === 'complete')
      ? 'complete'
      : 'partial'
    : backend === 'unavailable'
      ? 'unavailable'
      : 'unknown';

  return { frontend, api, backend, database };
}

function deriveOverallStatus(coverage: Feature['analysis_coverage']): Feature['overall_status'] {
  const values = Object.values(coverage);
  if (values.every((v) => v === 'complete')) return 'fully_analyzed';
  if (values.filter((v) => v === 'complete' || v === 'partial').length >= 2) return 'partially_analyzed';
  return 'surface_only';
}

function deriveEvidenceStatus(
  evidence: SourceEvidence[],
  coverage: Feature['analysis_coverage'],
): Feature['evidence_status'] {
  const verified = evidence.filter((e) => e.verification === 'verified');
  const verifiedRatio = evidence.length ? verified.length / evidence.length : 0;

  if (verifiedRatio >= 0.7 && coverage.frontend !== 'unknown') return 'verified_static';
  if (verifiedRatio >= 0.35) return 'partially_verified';
  return 'inferred';
}

function buildKnownUnknowns(draft: FeatureDraft, coverage: Feature['analysis_coverage']): KnownUnknown[] {
  const unknowns: KnownUnknown[] = [];
  const files = [...draft.contributingFiles].slice(0, 10);

  if (coverage.backend === 'unavailable') {
    unknowns.push(
      makeUnknown({
        subject: 'Server-side behaviour for this feature',
        reason:
          'The backend implementation is not present in the analysed source, so the response, side effects and error handling are not established.',
        resolution_hint: 'Ingest the backend repository, or restrict tests to client-observable behaviour.',
        searched: files,
      }),
    );
  }

  if (coverage.database === 'unknown' || coverage.database === 'unavailable') {
    unknowns.push(
      makeUnknown({
        subject: 'Persistence behaviour for this feature',
        reason: 'No database operation could be traced, so it is not established what is stored or changed.',
        resolution_hint: 'Trace requires access to the data-access layer source.',
        searched: files,
      }),
    );
  }

  // Success behaviour (redirect, toast, list refresh) is the single most common
  // thing an LLM invents, so it is recorded explicitly as not established
  // whenever nothing in the source demonstrates it.
  const hasNavigationAfterAction =
    draft.flows.some((f) => f.steps.some((s) => /redirect|navigat/i.test(s.description))) ||
    draft.entryPoints.size > 1;

  if (!hasNavigationAfterAction && ['create', 'update', 'delete'].includes(draft.category)) {
    unknowns.push(
      makeUnknown({
        subject: 'Post-submission behaviour',
        reason:
          'No redirect, success message or UI state change following this operation was found in the analysed source.',
        resolution_hint:
          'Do not assert a success outcome. Phase 2 runtime observation would establish the actual behaviour.',
        searched: files,
      }),
    );
  }

  // Duplicate handling: the canonical example of an invented business rule.
  const hasUniquenessRule = [...draft.validations.values()].some((v) => v.kind === 'uniqueness');
  if (!hasUniquenessRule && draft.category === 'create') {
    unknowns.push(
      makeUnknown({
        subject: 'Duplicate-record behaviour',
        reason: 'No uniqueness constraint or duplicate check was found for this creation operation.',
        resolution_hint:
          'Treat duplicate handling as an exploratory investigation item, not as an established requirement.',
        searched: files,
      }),
    );
  }

  for (const note of draft.unresolvedCallNotes) {
    unknowns.push(
      makeUnknown({
        subject: 'Implementation chain completeness',
        reason: note,
        searched: files,
      }),
    );
  }

  return unknowns;
}

/**
 * Testability gate.
 *
 * This is the first filter in the architecture: features below `high` are not
 * presented to the LLM as established functionality. The decisive question is
 * not "do we know a lot about this" but "can a browser test actually drive it
 * and observe a result".
 */
function assessTestability(
  draft: FeatureDraft,
  implementation: FeatureImplementation,
  uiElements: UIElement[],
  coverage: Feature['analysis_coverage'],
): Testability {
  const hasEntryPoint = implementation.entry_points.length > 0;
  const interactable = uiElements.filter((e) =>
    ['input', 'textarea', 'select', 'button', 'checkbox', 'radio'].includes(e.kind),
  );
  const hasLocators = interactable.filter((e) => e.locator_hints.length > 0);

  // Nothing to click or fill means no browser test, whatever else we know.
  if (!uiElements.length && !implementation.api_calls.length) return 'unsupported';
  if (!hasLocators.length && !uiElements.some((e) => e.kind === 'link' || e.kind === 'form')) {
    return implementation.api_calls.length ? 'limited' : 'unsupported';
  }

  const hasCompleteFlow = draft.flows.some((f) => f.completeness === 'complete');
  const hasObservableRequest = implementation.api_calls.length > 0;

  if (hasEntryPoint && hasLocators.length >= 1 && (hasCompleteFlow || (hasObservableRequest && coverage.api !== 'unknown'))) {
    return 'high';
  }

  if (hasLocators.length >= 1 && (hasObservableRequest || coverage.frontend === 'complete')) {
    // Drivable, but the entry URL or the server side is not fully established.
    return hasEntryPoint ? 'high' : 'medium';
  }

  if (hasLocators.length || implementation.api_calls.length) return 'limited';

  return 'unsupported';
}

function computeConfidence(evidence: SourceEvidence[], coverage: Feature['analysis_coverage']): number {
  if (!evidence.length) return 0.2;

  const average = evidence.reduce((total, e) => total + e.confidence, 0) / evidence.length;
  const completeLayers = Object.values(coverage).filter((v) => v === 'complete').length;
  const unavailableLayers = Object.values(coverage).filter((v) => v === 'unavailable' || v === 'unknown').length;

  const adjusted = average + completeLayers * 0.04 - unavailableLayers * 0.05;
  return Number(Math.min(0.97, Math.max(0.15, adjusted)).toFixed(3));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Decide whether a validation rule belongs to this feature.
 *
 * Over-attaching is the risk: pulling every rule in a file onto every feature
 * would let Module 06 generate negative tests for fields the feature does not
 * even have.
 */
function isRelevantValidation(rule: ValidationRule, draft: FeatureDraft): boolean {
  // Rule inside a function we know is part of this feature.
  if (rule.enclosing_symbol) {
    if (draft.handlers.has(rule.enclosing_symbol) || draft.backendFunctions.has(rule.enclosing_symbol)) return true;
  }

  // Rule about a field this feature's UI actually contains.
  if (rule.field) {
    const field = rule.field.toLowerCase();
    for (const element of draft.uiElements.values()) {
      const candidates = [element.name, element.dom_id, element.label].filter(Boolean).map((v) => v!.toLowerCase());
      if (candidates.some((c) => c === field || c.includes(field) || field.includes(c))) return true;
    }
  }

  // Rule about this feature's entity.
  if (draft.entity && rule.field?.toLowerCase().includes(draft.entity.toLowerCase())) return true;

  // Data-layer rules apply when the feature writes to that entity.
  if (rule.layer === 'data' && draft.entity) {
    return [...draft.entities].some((e) => e.toLowerCase().includes(draft.entity!.toLowerCase()));
  }

  // Rules with no enclosing symbol and no field are file-scoped; attach only
  // when this feature is the file's sole feature, which the caller cannot know
  // here - so be conservative and skip.
  return false;
}

/**
 * Recover status fields and their discovered value sets.
 *
 * Sources, strongest first: a SQL CHECK ... IN (...) constraint, an enum-kind
 * validation rule, and `choices=`-style declarations. All three are
 * declarations, so the VALUE SET is evidence.
 *
 * The legal TRANSITIONS between those values almost never are. Applications
 * encode them in scattered conditionals, and inferring them would mean
 * inventing a workflow. So `transitions_known` is false unless explicit
 * transition evidence was found, and the exploration engine uses that flag to
 * decide whether an invalid-transition scenario is a test or a question.
 */
function deriveStateModels(feature: Feature, analyses: FileAnalysis[]): StateModel[] {
  const models = new Map<string, StateModel>();

  const candidateRules = [
    ...feature.validations,
    // A status column on an entity this feature writes is relevant even when
    // the rule was not attached to the feature directly.
    ...analyses
      .flatMap((a) => a.validations)
      .filter(
        (rule) =>
          rule.kind === 'enum' &&
          rule.field &&
          feature.implementation.database_entities.some((entity) =>
            rule.description.toLowerCase().includes(entity.toLowerCase()),
          ),
      ),
  ];

  for (const rule of candidateRules) {
    if (rule.kind !== 'enum' && !isStatusField(rule.field)) continue;

    const states = extractStateValues(rule.description);
    if (states.length < 2) continue;

    const field = rule.field ?? 'status';
    const existing = models.get(field);

    if (existing) {
      for (const state of states) {
        if (!existing.states.includes(state)) existing.states.push(state);
      }
      existing.evidence.push(rule.evidence);
      continue;
    }

    models.set(field, {
      field,
      entity: feature.implementation.database_entities[0],
      states,
      transitions: [],
      transitions_known: false,
      evidence: [rule.evidence],
    });
  }

  return [...models.values()];
}

function isStatusField(field: string | undefined): boolean {
  return Boolean(field && /^(?:status|state|stage|phase|workflow_?state|approval_?status)$/i.test(field));
}

/** Pull quoted values out of `status IN ('active', 'inactive')` and friends. */
function extractStateValues(description: string): string[] {
  const inClause = description.match(/\bin\s*\(([^)]+)\)/i);
  const source = inClause?.[1] ?? description;

  const quoted = [...source.matchAll(/['"]([^'"]{1,40})['"]/g)].map((m) => m[1].trim());
  const unique = [...new Set(quoted)].filter((value) => value && !/^\d+$/.test(value));

  return unique.slice(0, 12);
}

/**
 * Link features that touch the same data or endpoints.
 *
 * This is what makes cross-feature exploration possible: "deleting a department
 * that has employees" is only visible once both features are known to operate
 * on the same entity. Relationships are recorded with the reason, so a
 * cross-feature scenario can cite why the two were considered connected.
 */
function linkRelatedFeatures(features: Feature[]): void {
  for (const feature of features) {
    const related: Feature['related_features'] = [];

    const myEntities = new Set(feature.implementation.database_entities.map((e) => e.toLowerCase()));
    const myEndpoints = new Set(
      [
        ...feature.implementation.api_calls.map((c) => c.url),
        ...feature.implementation.routes.map((r) => r.path),
      ].map((p) => p.toLowerCase()),
    );

    for (const other of features) {
      if (other.feature_id === feature.feature_id) continue;

      const sharedEntities = other.implementation.database_entities.filter((entity) =>
        myEntities.has(entity.toLowerCase()),
      );

      if (sharedEntities.length) {
        related.push({
          feature_id: other.feature_id,
          relationship: 'shares-entity',
          detail: `Both operate on ${sharedEntities.join(', ')}`,
        });
        continue;
      }

      const sharedEndpoints = [
        ...other.implementation.api_calls.map((c) => c.url),
        ...other.implementation.routes.map((r) => r.path),
      ].filter((path) => myEndpoints.has(path.toLowerCase()));

      if (sharedEndpoints.length) {
        related.push({
          feature_id: other.feature_id,
          relationship: 'shares-endpoint',
          detail: `Both use ${sharedEndpoints[0]}`,
        });
        continue;
      }

      // Same-module is the weakest link and is only worth recording when
      // nothing stronger exists, otherwise every feature relates to every other.
      if (other.module_id === feature.module_id && related.length < 3) {
        related.push({
          feature_id: other.feature_id,
          relationship: 'same-module',
          detail: 'Part of the same functional module',
        });
      }
    }

    // Stronger relationships first, bounded so packets stay small.
    const rank = { 'shares-entity': 0, 'shares-endpoint': 1, calls: 2, 'same-module': 3 };
    feature.related_features = related.sort((a, b) => rank[a.relationship] - rank[b.relationship]).slice(0, 8);
  }
}

/**
 * Attach route declarations to the features that implement them.
 *
 * Client-side routing tables declare the URL in one file and the component in
 * another (`routes.jsx` says `/employees/new` renders `EmployeeForm`, while the
 * form itself lives elsewhere). Without this join no feature ever gets an entry
 * point, which means no test can emit a `goto` step and every feature is capped
 * at "medium" testability — the whole suite then depends on a URL the user has
 * to supply by hand.
 *
 * The link is the component name, which is the only thing both files share.
 */
function attachEntryPointsByComponent(drafts: Map<string, FeatureDraft>, analyses: FileAnalysis[]): void {
  // component name -> the routes that render it
  const routesByComponent = new Map<string, Array<{ target: NavigationTargetLike; file: string }>>();

  for (const analysis of analyses) {
    for (const navigation of analysis.navigation) {
      if (!navigation.component) continue;
      const key = navigation.component.toLowerCase();
      const list = routesByComponent.get(key) ?? [];
      list.push({ target: navigation, file: analysis.file });
      routesByComponent.set(key, list);
    }
  }

  if (!routesByComponent.size) return;

  for (const draft of drafts.values()) {
    for (const component of draft.components) {
      const matches = routesByComponent.get(component.toLowerCase());
      if (!matches) continue;

      for (const { target, file } of matches) {
        if (draft.entryPoints.has(target.path)) continue;

        draft.entryPoints.set(target.path, {
          path: target.path,
          kind: target.kind,
          evidence: target.evidence,
        });
        // The routing file becomes part of this feature's evidence trail, so a
        // reviewer can see where the URL came from.
        draft.contributingFiles.add(file);
        draft.evidence.push(target.evidence);
      }
    }
  }
}

interface NavigationTargetLike {
  path: string;
  kind: Feature['implementation']['entry_points'][number]['kind'];
  component?: string;
  evidence: SourceEvidence;
}

/**
 * Database-layer constraints (NOT NULL, UNIQUE, VARCHAR(n)) are enforced for
 * every feature that writes the entity, regardless of which file declared them.
 */
function attachSchemaValidations(
  drafts: Map<string, FeatureDraft>,
  analyses: FileAnalysis[],
  moduleOfFile: Map<string, AppModule>,
): void {
  void moduleOfFile;

  const schemaRules = analyses
    .flatMap((a) => a.validations)
    .filter((v) => v.layer === 'data' && v.field);

  if (!schemaRules.length) return;

  for (const draft of drafts.values()) {
    if (!isWriteOperation(undefined, draft.category)) continue;
    if (!draft.entity && !draft.entities.size) continue;

    const featureEntities = new Set(
      [...draft.entities, draft.entity].filter(Boolean).map((e) => e!.toLowerCase()),
    );

    for (const rule of schemaRules) {
      // The rule's description carries the table name from the SQL extractor.
      const mentionsEntity = [...featureEntities].some((entity) =>
        rule.description.toLowerCase().includes(entity),
      );

      // Or the rule's field matches a UI element this feature drives.
      const matchesField = [...draft.uiElements.values()].some((element) => {
        const name = (element.name ?? element.dom_id ?? '').toLowerCase();
        return name && rule.field && (name === rule.field.toLowerCase() || name.includes(rule.field.toLowerCase()));
      });

      if (!mentionsEntity && !matchesField) continue;

      draft.validations.set(rule.rule_id, rule);
      draft.evidence.push(rule.evidence);

      // A feature whose form fields match the columns of a table is operating
      // on that table. This is weaker than tracing a query, but it is real
      // evidence rather than assumption, and it is often the only link
      // available when the backend lives behind an unresolved route.
      //
      // It matters because cross-feature exploration depends on knowing which
      // features share data: without it, "deleting a record another feature
      // reads" can never be discovered.
      if (matchesField && rule.entity) draft.entities.add(rule.entity);
    }
  }
}

function extractEntitiesFromDescription(description: string): string[] {
  const match = description.match(/\bon\s+(.+)$/);
  if (!match) return [];
  return match[1]
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== 'an unnamed entity');
}

function fileBaseName(filePath: string): string {
  return filePath.split('/').pop()?.replace(/\.[^.]+$/, '') ?? filePath;
}
