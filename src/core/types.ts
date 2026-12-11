import type { AppCapability } from '../m02-technology/capabilities';
export type { AppCapability };

/**
 * Core domain model for the Universal AI Application Testing & Intelligence Platform.
 *
 * Design rule that governs this entire file: nothing the platform claims about an
 * application may exist without traceable evidence, and anything the platform does
 * NOT know must be representable as an explicit unknown rather than being omitted
 * (which would read as "absent") or guessed (which would be a hallucination).
 */

// ---------------------------------------------------------------------------
// Evidence primitives
// ---------------------------------------------------------------------------

/** How a piece of information was obtained. Ordered loosely strongest -> weakest. */
export type EvidenceType =
  | 'ast-node' // parsed structurally from source - strongest
  | 'symbol' // a named function/class/route resolved in source
  | 'config' // declared in a configuration/manifest file
  | 'dependency' // declared in a dependency manifest
  | 'file' // the existence/location/extension of a file
  | 'convention' // framework naming or folder convention
  | 'text-match' // regex / textual match where no parser was available
  | 'llm-inference'; // produced by a model; always the weakest, never sufficient alone

/**
 * Whether the platform actually confirmed something.
 *
 * `verified`    - deterministically extracted from source by a parser/analyzer.
 * `inferred`    - derived (possibly by an LLM) from verified facts; needs review.
 * `unknown`     - the platform looked and could not determine the answer.
 * `unavailable` - the source needed to answer is outside the analyzed repository.
 */
export type VerificationStatus = 'verified' | 'inferred' | 'unknown' | 'unavailable';

export interface SourceEvidence {
  evidence_id: string;
  /** Repository-relative POSIX path. */
  file: string;
  /** Function, class, route or element symbol this evidence points at. */
  symbol?: string;
  line_start?: number;
  line_end?: number;
  /** Short, secret-redacted excerpt. Never the whole file. */
  snippet?: string;
  type: EvidenceType;
  /** 0..1 */
  confidence: number;
  verification: VerificationStatus;
  note?: string;
}

/** Something the platform deliberately records as not established. */
export interface KnownUnknown {
  unknown_id: string;
  subject: string;
  reason: string;
  /** What would be needed to resolve it (extra source, runtime observation, etc). */
  resolution_hint?: string;
  /** Where we looked. Proves the gap is a finding, not an oversight. */
  searched: string[];
}

// ---------------------------------------------------------------------------
// Module 01 - Repository inventory
// ---------------------------------------------------------------------------

export type RepositorySourceKind =
  | 'git-github'
  | 'git-gitlab'
  | 'git-bitbucket'
  | 'git-generic'
  | 'zip'
  | 'local-path';

export type FileCategory =
  | 'source'
  | 'config'
  | 'manifest'
  | 'template'
  | 'style'
  | 'test'
  | 'doc'
  | 'data'
  | 'asset'
  | 'build-output'
  | 'unknown';

export type SkipReason =
  | 'excluded-directory'
  | 'dependency-directory'
  | 'build-output'
  | 'vcs-metadata'
  | 'binary'
  | 'too-large'
  | 'generated'
  | 'minified'
  | 'lockfile'
  | 'secret-bearing'
  | 'existing-test-artifact'
  | 'unreadable'
  | 'user-excluded';

export interface FileRecord {
  /** Repository-relative POSIX path. Canonical file identity across all modules. */
  path: string;
  ext: string;
  size: number;
  /** sha256, first 16 hex chars. Enables incremental re-analysis. */
  hash: string;
  lines: number;
  language?: string;
  category: FileCategory;
  /** True when Module 12 found candidate secrets; content is redacted before any LLM sees it. */
  contains_secrets?: boolean;
}

export interface SkippedFileRecord {
  path: string;
  reason: SkipReason;
  detail?: string;
  size?: number;
}

export interface RepositoryInventory {
  run_id: string;
  source: {
    kind: RepositorySourceKind;
    /** Original user-supplied reference (url or path), credentials stripped. */
    reference: string;
    resolved_root: string;
    commit?: string;
    branch?: string;
    ingested_at: string;
  };
  /** Directory the application actually lives in - may be nested inside the archive. */
  root_directory: string;
  files: FileRecord[];
  skipped: SkippedFileRecord[];
  /** Config/manifest files promoted for Module 02. */
  configuration_files: string[];
  /**
   * Routing values (base URLs, mount paths) recovered from configuration
   * files that are themselves excluded as credential-bearing. Only entries
   * whose value is a URL/path and whose key is not credential-shaped are
   * kept - see `m01-ingestion/config-values.ts`. Without these a frontend's
   * composed endpoints (`${BASE_URL}/api/x`) cannot be resolved to anything
   * a backend route could match. Optional: runs predating this lack it.
   */
  configuration_values?: Record<string, string>;
  stats: {
    total_seen: number;
    total_scanned: number;
    total_skipped: number;
    total_bytes_scanned: number;
    by_extension: Record<string, number>;
    by_category: Record<string, number>;
    skipped_by_reason: Record<string, number>;
  };
}

// ---------------------------------------------------------------------------
// Module 02 - Technology registry
// ---------------------------------------------------------------------------

export type TechnologyKind =
  | 'language'
  | 'runtime'
  | 'framework'
  | 'ui-framework'
  | 'library'
  | 'build-tool'
  | 'test-tool'
  | 'database'
  | 'orm'
  | 'service'
  | 'container'
  | 'package-manager';

export interface TechnologyFinding {
  finding_id: string;
  /** Repository-relative directory this finding applies to. '.' means whole repo. */
  scope: string;
  kind: TechnologyKind;
  name: string;
  version?: string;
  /** Normalised display, e.g. "18.x". */
  version_range?: string;
  evidence: SourceEvidence[];
  confidence: number;
  /** Set when the technology implies how UI is rendered - drives Module 04 extractor choice. */
  renders_ui?: boolean;
}

/**
 * A behaviour a project's declared dependencies prove it has, and whether the
 * platform can actually read that package's declarations.
 *
 * `readable: false` is the important case: it means the application does
 * something (validates forms, authenticates with tokens, defers work to a
 * queue) that analysis cannot see, so anything derived from it is incomplete
 * - stated rather than silently absent.
 */
export interface DetectedCapability {
  capability: AppCapability;
  /** The declared package that evidences it. */
  package: string;
  /** Manifest the declaration came from. */
  manifest: string;
  readable: boolean;
  /** What a reader would need to understand, used to describe the gap. */
  reads: string;
  evidence: SourceEvidence;
}

export interface TechnologyRegistry {
  run_id: string;
  findings: TechnologyFinding[];
  /**
   * Capabilities declared by dependency manifests. Drives extraction: an app
   * that validates with Vuelidate needs a different reader than one using
   * HTML `required`, and an unreadable capability becomes an explicit gap.
   * Optional so runs predating this remain readable.
   */
  capabilities?: DetectedCapability[];
  /** Convenience rollups derived from findings. */
  languages: Array<{ name: string; file_count: number; confidence: number }>;
  primary_stack: string[];
  /** Tech referenced but whose source is not in this repo (e.g. an external API). */
  external_dependencies: Array<{ name: string; reason: string; evidence: SourceEvidence[] }>;
  unknowns: KnownUnknown[];
}

// ---------------------------------------------------------------------------
// Module 03 - Application structure & functional modules
// ---------------------------------------------------------------------------

export type ArchitecturalLayer =
  | 'frontend'
  | 'backend'
  | 'api'
  | 'data'
  | 'shared'
  | 'config'
  | 'test'
  | 'unknown';

export type GroupingSignal =
  | 'directory'
  | 'file-naming'
  | 'route-definition'
  | 'import-graph'
  | 'call-graph'
  | 'framework-convention'
  | 'config-declaration'
  | 'llm-grouping'
  | 'user-override';

export interface GroupingEvidence {
  signal: GroupingSignal;
  detail: string;
  files: string[];
  weight: number;
}

export type ModuleRelationshipKind =
  | 'imports'
  | 'calls-api'
  | 'renders'
  | 'handles-route'
  | 'shares-database'
  | 'embeds'
  | 'depends-on';

export interface ModuleRelationship {
  from_module: string;
  to_module: string;
  kind: ModuleRelationshipKind;
  detail: string;
  /** True when the two sides are implemented in different technologies. */
  cross_technology: boolean;
  evidence: SourceEvidence[];
  confidence: number;
}

/**
 * A functional area inside a module.
 *
 * Submodules are the groupings that existed before merging. When several
 * clusters merge because their files share infrastructure — admin pages that
 * all include the same sidebar, for instance — the resulting module is a real
 * functional area, but so were the parts. Discarding them loses the structure
 * QA actually reviews: "Admin" is a module, "FAQ Management" inside it is not
 * a separate module, but it is not nothing either.
 *
 * A submodule is always a subset of its parent module's files.
 */
export interface AppSubmodule {
  submodule_id: string;
  name: string;
  files: string[];
  /** Domain tokens that gave this submodule its identity. */
  domain_tokens: string[];
  /** Why this grouping survived as a distinct area within the module. */
  evidence: GroupingEvidence[];
  confidence: number;
}

export interface AppModule {
  module_id: string;
  name: string;
  /** A module may legitimately span several directories and languages. */
  root_directories: string[];
  technologies: string[];
  frameworks: string[];
  files: string[];
  /** Files bucketed by architectural role. */
  layers: Record<ArchitecturalLayer, string[]>;
  /**
   * Functional areas within this module. Empty when the module is cohesive
   * enough that subdividing it would invent structure that is not there.
   */
  submodules: AppSubmodule[];
  /**
   * Structural directory this module sits under, when one was detected, e.g.
   * `admin`. Derived from token frequency, never from a hardcoded list.
   */
  group_token?: string;
  grouping_evidence: GroupingEvidence[];
  confidence: number;
  analysis_status: 'pending' | 'analyzed' | 'partial' | 'failed';
  user_overridden: boolean;
  notes?: string[];
}

export interface ModuleInventory {
  run_id: string;
  project_name: string;
  modules: AppModule[];
  relationships: ModuleRelationship[];
  /** Files that could not be confidently attributed to any module. */
  unassigned_files: string[];
  unknowns: KnownUnknown[];
}

// ---------------------------------------------------------------------------
// Module 04 - Deep source code analysis
// ---------------------------------------------------------------------------

export type UIElementKind =
  | 'form'
  | 'input'
  | 'textarea'
  | 'select'
  | 'option'
  | 'button'
  | 'link'
  | 'checkbox'
  | 'radio'
  | 'table'
  | 'heading'
  | 'label'
  | 'image'
  | 'dialog'
  | 'nav'
  | 'list'
  | 'text';

/**
 * A candidate Playwright locator, carrying the evidence that justifies it.
 * Ordered by `preference` ascending (0 = most robust) following Playwright guidance:
 * test id > role+name > label > placeholder > attribute selector > css/id.
 */
export interface LocatorHint {
  strategy:
    | 'test-id'
    | 'role'
    | 'label'
    | 'placeholder'
    | 'text'
    | 'alt-text'
    | 'title'
    | 'attribute'
    | 'css'
    | 'id';
  /** The value to use, e.g. a role name, label text, or css selector. */
  value: string;
  /** Accessible name, used with `role`. */
  name?: string;
  preference: number;
  evidence: SourceEvidence;
}

export interface UIElement {
  element_id: string;
  kind: UIElementKind;
  /** `name` attribute where present - the most stable cross-framework handle. */
  name?: string;
  dom_id?: string;
  test_id?: string;
  label?: string;
  /** For inputs: text/email/number/password/date... */
  input_type?: string;
  placeholder?: string;
  role?: string;
  href?: string;
  /** Visible text, e.g. a button caption. */
  text?: string;
  required?: boolean;
  max_length?: number;
  min_length?: number;
  min?: string;
  max?: string;
  pattern?: string;
  disabled?: boolean;
  /** Symbols bound to this element's events, e.g. onClick/onSubmit handler names. */
  handlers: Array<{ event: string; symbol: string }>;
  /** Form this element belongs to, when determinable. */
  parent_form?: string;
  locator_hints: LocatorHint[];
  evidence: SourceEvidence;
}

export interface FunctionSymbol {
  symbol_id: string;
  name: string;
  kind: 'function' | 'method' | 'arrow' | 'component' | 'handler' | 'constructor';
  /** Owning class/component where applicable. */
  owner?: string;
  params: Array<{ name: string; type?: string; optional?: boolean }>;
  is_async: boolean;
  is_exported: boolean;
  line_start: number;
  line_end: number;
  /** Names called from inside this function - the raw call graph edge list. */
  calls: string[];
  evidence: SourceEvidence;
}

export interface ClassSymbol {
  symbol_id: string;
  name: string;
  kind: 'class' | 'component' | 'controller' | 'service' | 'model' | 'repository' | 'interface';
  extends?: string;
  implements?: string[];
  methods: string[];
  line_start: number;
  line_end: number;
  evidence: SourceEvidence;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'UNKNOWN';

/** A server-side route the application exposes. */
export interface RouteDefinition {
  route_id: string;
  path: string;
  method: HttpMethod;
  handler_symbol?: string;
  controller?: string;
  framework?: string;
  /** True when the path contains runtime-computed segments we could not resolve. */
  dynamic: boolean;
  requires_auth?: boolean | 'unknown';
  evidence: SourceEvidence;
}

/** A client-side (or service-to-service) call out to an endpoint. */
export interface ApiCall {
  call_id: string;
  url: string;
  method: HttpMethod;
  mechanism:
    | 'fetch'
    | 'axios'
    | 'xhr'
    | 'jquery-ajax'
    | 'form-action'
    | 'cfhttp'
    | 'requests'
    | 'httpclient'
    | 'resttemplate'
    | 'curl'
    | 'unknown';
  /** True when the URL is built at runtime; path is then a best-effort template. */
  dynamic: boolean;
  enclosing_symbol?: string;
  /** Request body field names where statically determinable. */
  body_fields?: string[];
  evidence: SourceEvidence;
}

export interface EventHandlerBinding {
  binding_id: string;
  element_ref?: string;
  event: string;
  handler_symbol: string;
  evidence: SourceEvidence;
}

export type ValidationKind =
  | 'required'
  | 'format'
  | 'length'
  | 'range'
  | 'uniqueness'
  | 'enum'
  | 'type'
  | 'comparison'
  | 'custom';

export interface ValidationRule {
  rule_id: string;
  kind: ValidationKind;
  /** Human-readable, derived from the code - NOT invented. */
  description: string;
  field?: string;
  /**
   * The table or model the rule constrains, where the source names one.
   * Carried explicitly rather than parsed back out of `description`, because
   * Module 05 uses it to work out which features touch which data.
   */
  entity?: string;
  /** e.g. { max: 100 } for a length rule. */
  params?: Record<string, string | number | boolean>;
  /** The literal error/message string found in source, if any. */
  message?: string;
  enclosing_symbol?: string;
  /** Where in the stack the rule lives - matters for which test layer can observe it. */
  layer: ArchitecturalLayer;
  evidence: SourceEvidence;
}

export interface DbOperation {
  operation_id: string;
  verb: 'select' | 'insert' | 'update' | 'delete' | 'upsert' | 'unknown';
  entities: string[];
  enclosing_symbol?: string;
  evidence: SourceEvidence;
}

export interface AuthCheck {
  check_id: string;
  kind: 'authentication' | 'authorization' | 'role' | 'permission' | 'ownership';
  /** Role/permission name found in source, when present. */
  subject?: string;
  enclosing_symbol?: string;
  evidence: SourceEvidence;
}

export interface ImportRecord {
  /** The raw specifier as written. */
  specifier: string;
  /** Resolved repository-relative path when it resolves inside the repo. */
  resolved_path?: string;
  external: boolean;
  symbols: string[];
  line: number;
}

/** A navigable address in the app: a client route or a page template. */
export interface NavigationTarget {
  nav_id: string;
  path: string;
  kind: 'client-route' | 'page-template' | 'link' | 'redirect';
  component?: string;
  dynamic: boolean;
  evidence: SourceEvidence;
}

export interface FileAnalysis {
  file: string;
  language: string;
  extractor: string;
  status: 'ok' | 'partial' | 'failed' | 'skipped';
  ui_elements: UIElement[];
  functions: FunctionSymbol[];
  classes: ClassSymbol[];
  routes: RouteDefinition[];
  api_calls: ApiCall[];
  event_handlers: EventHandlerBinding[];
  validations: ValidationRule[];
  db_operations: DbOperation[];
  auth_checks: AuthCheck[];
  imports: ImportRecord[];
  navigation: NavigationTarget[];
  /**
   * Calls this file makes to symbols it imported from elsewhere.
   *
   * The edge that lets a flow cross the service layer. A component holds the
   * UI and calls `getThemes()`; the request itself lives in
   * `services/api.js`. Without this edge the two never join, and a UI whose
   * data access is centralised - which is how essentially every SPA is
   * built - produces no traceable flow at all.
   */
  outbound_calls?: OutboundCall[];
  diagnostics: string[];
}

/** A call from one file into a symbol imported from another. */
export interface OutboundCall {
  /** The imported symbol being invoked, e.g. `getThemes`. */
  symbol: string;
  /** The module specifier it was imported from, as written. */
  module: string;
  /** The function in THIS file that makes the call, when inside one. */
  enclosing_symbol?: string;
  line: number;
}

/** A traced path from a UI entry point through to a data operation. */
export interface ImplementationFlow {
  flow_id: string;
  steps: Array<{
    layer: ArchitecturalLayer;
    file: string;
    symbol?: string;
    description: string;
    evidence?: SourceEvidence;
  }>;
  /** True when the chain crosses a technology boundary (e.g. React -> ColdFusion). */
  cross_technology: boolean;
  /** Where the trace stopped and why, when it could not reach the data layer. */
  terminated_reason?: string;
  completeness: 'complete' | 'partial' | 'broken';
}

export interface CodeAnalysisResult {
  run_id: string;
  files: FileAnalysis[];
  flows: ImplementationFlow[];
  stats: {
    files_analyzed: number;
    files_failed: number;
    by_extractor: Record<string, number>;
    ui_elements: number;
    functions: number;
    routes: number;
    api_calls: number;
    validations: number;
  };
  unknowns: KnownUnknown[];
}

// ---------------------------------------------------------------------------
// Module 05 - Application functionality registry
// ---------------------------------------------------------------------------

export type FeatureCategory =
  | 'create'
  | 'read'
  | 'update'
  | 'delete'
  | 'search'
  | 'authentication'
  | 'authorization'
  | 'navigation'
  | 'workflow'
  | 'report'
  | 'upload'
  | 'export'
  | 'other';

export type AnalysisCoverage = 'complete' | 'partial' | 'unavailable' | 'unknown';

/**
 * A status field with a discovered set of values.
 *
 * Recovered from CHECK constraints, enum columns and comparison literals, so
 * the state list is evidence, not assumption. Transitions are a different
 * matter: which moves are legal is almost never declared, so `transitions` is
 * populated only where source shows one state being set while another is
 * required, and `transitions_known` says whether the machine is complete.
 */
export interface StateModel {
  field: string;
  entity?: string;
  states: string[];
  transitions: Array<{ from: string; to: string; trigger?: string; evidence: SourceEvidence }>;
  /** False when states are known but the legal moves between them are not. */
  transitions_known: boolean;
  evidence: SourceEvidence[];
}

export interface FeatureImplementation {
  frontend_components: string[];
  /** Named UI entry point(s) a test would interact with. */
  entry_points: Array<{ path: string; kind: NavigationTarget['kind']; evidence: SourceEvidence }>;
  event_handlers: string[];
  api_calls: ApiCall[];
  routes: RouteDefinition[];
  backend_controllers: string[];
  backend_functions: string[];
  services: string[];
  database_entities: string[];
}

export interface Feature {
  feature_id: string;
  name: string;
  module_id: string;
  category: FeatureCategory;
  description: string;
  implementation: FeatureImplementation;
  ui_elements: UIElement[];
  validations: ValidationRule[];
  auth_requirements: AuthCheck[];
  flows: ImplementationFlow[];
  /** Status fields with discovered value sets; drives state-transition scenarios. */
  state_models: StateModel[];
  /** Features this one depends on or shares data with; drives cross-feature scenarios. */
  related_features: Array<{
    feature_id: string;
    relationship: 'shares-entity' | 'calls' | 'same-module' | 'shares-endpoint';
    detail: string;
  }>;
  source_evidence: SourceEvidence[];
  /** Per-layer completeness, so downstream modules know what is NOT known. */
  analysis_coverage: {
    frontend: AnalysisCoverage;
    api: AnalysisCoverage;
    backend: AnalysisCoverage;
    database: AnalysisCoverage;
  };
  overall_status: 'fully_analyzed' | 'partially_analyzed' | 'surface_only';
  evidence_status: 'verified_static' | 'partially_verified' | 'inferred';
  known_unknowns: KnownUnknown[];
  /** Assessed in Module 06; stored here so the registry stays the single source of truth. */
  testability: Testability;
  /** 0..1, business-criticality heuristic used only for prioritisation. */
  risk_score: number;
  confidence: number;
}

export type Testability = 'high' | 'medium' | 'limited' | 'unsupported';

export interface FunctionalityRegistry {
  run_id: string;
  application_name: string;
  modules: AppModule[];
  features: Feature[];
  /** Resolved frontend-call -> backend-route links, including cross-technology ones. */
  api_bindings: Array<{
    binding_id: string;
    call: ApiCall;
    route?: RouteDefinition;
    resolution: 'resolved' | 'unresolved-external' | 'unresolved-internal';
    cross_technology: boolean;
    note?: string;
  }>;
  relationships: ModuleRelationship[];
  unknowns: KnownUnknown[];
  /** Testable behaviours derived from evidence, before generation runs - see CoverageObligation. */
  coverage_obligations: CoverageObligation[];
  stats: {
    modules: number;
    features: number;
    verified_features: number;
    partially_analyzed_features: number;
    validations: number;
  };
}

// ---------------------------------------------------------------------------
// Module 06 - AI test intelligence
// ---------------------------------------------------------------------------

/** The bounded, feature-scoped context handed to the LLM. Never the whole repo. */
export interface EvidencePacket {
  packet_id: string;
  feature_id: string;
  feature_name: string;
  module_name: string;
  category: FeatureCategory;
  testability: Testability;
  frontend: {
    components: string[];
    entry_points: Array<{ path: string; kind: string }>;
    inputs: Array<{
      name?: string;
      label?: string;
      input_type?: string;
      required?: boolean;
      max_length?: number;
      min_length?: number;
      pattern?: string;
      locator: LocatorHint | null;
    }>;
    actions: Array<{ text?: string; role?: string; handler?: string; locator: LocatorHint | null }>;
  };
  backend: {
    endpoints: Array<{ path: string; method: HttpMethod; handler?: string; dynamic: boolean }>;
    controllers: string[];
    services: string[];
    database_entities: string[];
  };
  verified_validations: Array<{
    rule_id: string;
    kind: ValidationKind;
    rule: string;
    field?: string;
    message?: string;
    source: string;
    layer: ArchitecturalLayer;
  }>;
  auth_requirements: Array<{ kind: string; subject?: string; source: string }>;
  /** Discovered status fields; drives state-transition exploration. */
  state_models: Array<{ field: string; entity?: string; states: string[]; transitions_known: boolean }>;
  /** Other features sharing data with this one; drives cross-feature exploration. */
  related_features: Array<{ feature_id: string; name: string; category: string; relationship: string; detail: string }>;
  /** Redacted source excerpts with line ranges, so the model can cite precisely. */
  source_excerpts: Array<{ file: string; symbol?: string; lines: string; code: string }>;
  /**
   * What the excerpt budget left out, stated rather than silently dropped.
   *
   * A feature whose evidence exceeds `maxExcerptLinesPerPacket` used to have
   * the lower-ranked remainder disappear with no trace in the artifact - the
   * model received a partial view and nothing downstream could tell. This is
   * populated unconditionally; `truncated: false` is itself the (explicit)
   * statement that nothing was cut.
   */
  evidence_overflow: {
    truncated: boolean;
    /** Every candidate excerpt considered, before the budget was applied. */
    total_candidates: number;
    /** How many were actually included in `source_excerpts`. */
    included_count: number;
    /** What was ranked lower and did not fit, identified so a reviewer can look it up directly. */
    excluded: Array<{ file: string; symbol?: string; lines: string; rank: number }>;
  };
  known_unknowns: KnownUnknown[];
  /** Ids the model is permitted to cite. Anything outside this set is a guardrail failure. */
  allowed_evidence_ids: string[];
  allowed_feature_ids: string[];
  /** Hard cap on scenarios for this packet. */
  scenario_budget: number;
  /**
   * This feature's testable behaviours (Module 05), so the model generates in
   * response to a specific, evidenced obligation rather than an arbitrary
   * target count. `actionable: false` entries are included so the model is
   * told explicitly which behaviours it must NOT attempt to cover, and why.
   */
  coverage_obligations: Array<{
    obligation_id: string;
    kind: CoverageObligationKind;
    behavior: string;
    actionable: boolean;
    reason_if_not_actionable?: string;
  }>;
}

export type TestType = 'positive' | 'negative' | 'boundary' | 'ui' | 'navigation' | 'auth' | 'integration' | 'exploratory';

/**
 * The kind of situation a scenario explores.
 *
 * Ordinary test generation stops at the first three. The rest are where the
 * interesting defects live: a user double-clicking Save, a department being
 * deleted while an employee form is open, a leave request being approved after
 * it was already rejected. The exploration engine works through these
 * deliberately so coverage is not accidentally limited to field validation.
 */
export type ScenarioCategory =
  | 'normal-workflow'
  | 'alternative-workflow'
  | 'negative'
  | 'edge-case'
  | 'cross-feature'
  | 'permission'
  | 'state-transition'
  | 'failure-recovery';

/**
 * How well-established a scenario's EXPECTED OUTCOME is.
 *
 * This is the distinction that makes edge-case exploration safe. An
 * interesting situation can be identified from a feature's dependencies
 * without the application's response to it being known. Conflating the two -
 * "the app should reject duplicate submissions" when no duplicate check
 * exists - is precisely the hallucination this platform exists to prevent.
 *
 *   implementation-backed - behaviour AND outcome found in source
 *   requirement-backed    - outcome established by a supplied requirement
 *   partially-supported   - the situation is reachable, the outcome is not established
 *   exploratory           - a legitimate question about behaviour, with no known answer
 *   unsupported           - depends on functionality that does not exist
 */
export type EvidenceClassification =
  | 'implementation-backed'
  | 'requirement-backed'
  | 'partially-supported'
  | 'exploratory'
  | 'unsupported';

/**
 * The kind of testing a scenario performs.
 *
 * A separate axis from ScenarioCategory. Category answers "what situation is
 * this?"; discipline answers "what kind of testing is this?". One scenario is
 * usually several disciplines at once — signing in with a wrong password is
 * Functional, Security and Role-Based Access simultaneously — so this is a
 * set, not an enum.
 *
 * The distinction matters operationally: teams staff and schedule by
 * discipline ("who owns API testing?", "run the security suite before
 * release"), while they reason about coverage by category.
 *
 *   functional         A feature works as implemented
 *   end-to-end         A complete task start to finish, usually crossing features
 *   role-based-access  Each user sees only what they are permitted to
 *   ui-ux              Screens, controls and states render correctly
 *   api                The backend returns the expected data
 *   security           No basic security gap is present
 *   regression         Previously working behaviour still works
 */
export type TestDiscipline =
  | 'functional'
  | 'end-to-end'
  | 'role-based-access'
  | 'ui-ux'
  | 'api'
  | 'security'
  | 'regression';

export type GherkinKeyword = 'Given' | 'When' | 'Then' | 'And' | 'But';

export interface GherkinStep {
  keyword: GherkinKeyword;
  text: string;
  /** Evidence ids proving this precondition/action/outcome. */
  evidence_refs: string[];
  /**
   * Only meaningful on Then/And-after-Then steps. False means the outcome is
   * a question, not a requirement, and must not become a hard assertion.
   */
  evidence_backed?: boolean;
}

/**
 * A Gherkin scenario used as an INTERMEDIATE artifact.
 *
 * The platform generates and validates Gherkin, then translates it into plain
 * Playwright JavaScript. No Cucumber runtime is introduced - the benefit is the
 * structure (a situation with preconditions, actions and outcomes) and the
 * readability for non-engineers reviewing what will be tested.
 */
export interface GherkinScenario {
  feature: string;
  scenario: string;
  /** @normal-workflow, @edge-case, @exploratory, @cross-feature … */
  tags: string[];
  steps: GherkinStep[];
  /** Present when the scenario is a Scenario Outline. */
  examples?: { headers: string[]; rows: string[][] };
}

/**
 * Per-scenario scoring used for prioritisation and budget allocation.
 * Deliberately separate from TestQualityAssessment, which decides validity.
 * These decide what is worth generating; that decides what is allowed through.
 */
export interface ScenarioValueScores {
  /** How central this is to the feature's purpose. 0..1 */
  feature_relevance: number;
  /** Consequence if the behaviour regressed. 0..1 */
  business_impact: number;
  /** How much this differs from already-generated scenarios. 0..1 */
  uniqueness: number;
  /** Whether a browser test can actually drive and observe it. 0..1 */
  testability: number;
  /** How much of the scenario is backed by evidence. 0..1 */
  evidence_completeness: number;
  /** New behaviour covered that nothing else covers. 0..1 */
  coverage_contribution: number;
  /** Weighted total, 0..100. */
  total: number;
}
export type TestLevel = 'smoke' | 'critical-functional' | 'negative' | 'boundary' | 'permission' | 'integration' | 'regression';
export type TestPriority = 'critical' | 'high' | 'medium' | 'low';

/**
 * Runtime conditions a Playwright test can create for itself.
 *
 * Restricted to things the browser automation layer actually controls. A
 * condition the test cannot establish would produce a scenario that reads well
 * and never runs, which is worse than not generating it.
 */
export interface RuntimeSetup {
  kind:
    | 'abort-request' // network failure during submission
    | 'delay-request' // slow response, to test repeated clicks
    | 'error-response' // server returns an error status
    | 'anonymous-session' // no authentication, to test access control
    | 'clear-session'; // session expires mid-interaction
  /** URL fragment to intercept, for the request-shaping kinds. */
  target?: string;
  /** Milliseconds, for delay-request. */
  delay_ms?: number;
  /** HTTP status, for error-response. */
  status?: number;
  /** Why this condition is being simulated, for the generated comment. */
  rationale: string;
}

export interface TestStep {
  order: number;
  action: 'goto' | 'fill' | 'click' | 'select' | 'check' | 'uncheck' | 'upload' | 'press' | 'wait' | 'expect';
  /** Element name/label/role-name, resolved to a locator in Module 08. */
  target?: string;
  value?: string;
  description: string;
  /** Evidence ids proving the target exists. */
  evidence_refs: string[];
}

export interface ExpectedResult {
  result_id: string;
  assertion: string;
  /** What kind of observable the assertion depends on - drives feasibility checks. */
  observable: 'request-issued' | 'element-visible' | 'element-state' | 'text-content' | 'url' | 'response-status' | 'unknown';
  evidence_refs: string[];
  /**
   * Critical field. When false the assertion is an unverified expectation and must
   * not be emitted as a hard assertion in generated code.
   */
  evidence_backed: boolean;
}

export interface TestSpecification {
  /**
   * Sequential display number (TC001, TC002, ...), allocated fresh within
   * this run. This is a listing position, not an identity - re-running the
   * same repository allocates these to whatever scenarios are generated in
   * whatever order that run happens to produce them.
   */
  test_id: string;
  /**
   * Content-derived identity: the same scenario gets the same stable_id
   * across independent runs, which is what makes diffing two runs or
   * recognising "this is the case I reviewed before" possible at all.
   * Optional only because artifacts from before this field existed lack it -
   * every specification this platform now produces has one.
   */
  stable_id?: string;
  feature_id: string;
  module_id: string;
  title: string;
  objective: string;
  test_type: TestType;
  test_level: TestLevel;
  priority: TestPriority;
  /**
   * Whether `priority` is the model's unverified claim or was capped by a
   * deterministic check against the feature's own risk score. There is no
   * ground truth for business importance the way there is for a technical
   * classification, so this never promotes a priority, only caps one that
   * is clearly more confident than the evidence supports - and says which
   * happened, so a model-assigned value is never read as a verified fact.
   * Optional so artifacts from before this field existed remain readable.
   */
  priority_basis?: 'model-suggested' | 'derived';
  /** Which kind of situation this explores. */
  scenario_category: ScenarioCategory;
  /** What kinds of testing this performs. Usually several at once. */
  test_disciplines: TestDiscipline[];
  /** How established this scenario's expected outcome is. */
  classification: EvidenceClassification;
  /** Human-readable Given/When/Then form; the reviewable artifact. */
  gherkin: GherkinScenario;
  /** Features this scenario spans. Length > 1 means cross-feature. */
  involved_features: string[];
  /** Prioritisation scores; does not affect validity. */
  value_scores?: ScenarioValueScores;
  preconditions: string[];
  steps: TestStep[];
  expected_results: ExpectedResult[];
  test_data: Record<string, string>;
  evidence_refs: string[];
  /** Validation rule ids this test exercises; drives coverage analysis. */
  covers_validations: string[];
  unknowns: string[];
  /**
   * For exploratory scenarios: the question the test is asking, which the
   * evidence cannot answer. Carried into the report so a human can answer it.
   */
  open_questions?: string[];
  /**
   * Coverage-gap ids this specification explicitly claims to address.
   *
   * Only populated during gap-fill. Replaces a fragile substring match on the
   * scenario title that previously produced 0 of 9 detected fulfilments in a
   * real run — the model's own claim here is still not trusted blindly: a gap
   * is only credited as fulfilled if this id matches a gap actually requested
   * (checked in Module 07) and the specification survives guardrails/
   * validation like any other.
   */
  addresses_gap_ids?: string[];
  /**
   * CoverageObligation ids this specification addresses — populated during
   * ordinary generation (not just gap-fill), so coverage state can be
   * computed by matching against the same obligation id the prompt was
   * given, rather than re-deriving "is this covered" from validation-rule
   * overlap alone. The model's claim here is checked the same way
   * `addresses_gap_ids` is: trusted only once the obligation id is confirmed
   * to exist and the specification survives guardrails/validation.
   */
  covers_obligation_ids?: string[];
  /**
   * A runtime condition the test must establish before acting.
   *
   * These are the edge cases Playwright can genuinely create - aborting a
   * request, delaying it, starting without a session. Including them is what
   * lets the platform test "the network fails during submission" rather than
   * only describing it.
   */
  runtime_setup?: RuntimeSetup;
  /** Populated by Module 06 scoring. */
  quality?: TestQualityAssessment;
  /** Populated by Module 07. */
  decision?: SpecDecision;
  generation: {
    provider: string;
    model: string;
    generated_at: string;
    packet_id: string;
  };
}

export interface GuardrailFinding {
  check: string;
  severity: 'critical' | 'major' | 'minor';
  message: string;
  detail?: string;
}

export interface TestQualityAssessment {
  dimensions: {
    feature_existence: number;
    implementation_evidence: number;
    expected_result_correctness: number;
    feasibility: number;
    ui_api_alignment: number;
    non_duplication: number;
  };
  /** 0..100 weighted total. */
  score: number;
  /** A critical failure forces rejection regardless of score. */
  critical_failures: GuardrailFinding[];
  findings: GuardrailFinding[];
  band: 'strong' | 'accept-with-review' | 'needs-investigation' | 'reject';
}

export interface TestIntelligenceResult {
  run_id: string;
  specifications: TestSpecification[];
  rejected: Array<{ specification: TestSpecification; reasons: GuardrailFinding[] }>;
  packets: EvidencePacket[];
  coverage_gaps: CoverageGap[];
  provider_usage: ProviderUsage[];
  /** How each feature's scenarios were produced, and what failed. */
  generation: GenerationReport;
}

// ---------------------------------------------------------------------------
// Generation mode, provenance and failure
// ---------------------------------------------------------------------------

/**
 * How scenarios are authored. This is a QA decision, never the platform's.
 *
 * The platform used to answer an LLM failure by silently running the
 * deterministic generator instead. The output was indistinguishable from a
 * successful model run, so a report saying "85 of 91 specifications were
 * model-authored" could not be trusted. Mode is now explicit, and a failure
 * blocks the affected feature rather than changing how it was generated.
 */
export type GenerationMode = 'llm' | 'deterministic';

export type GenerationFailureCategory =
  | 'RATE_LIMIT_EXCEEDED'
  | 'QUOTA_EXHAUSTED'
  | 'INVALID_API_KEY'
  | 'AUTHENTICATION_FAILED'
  | 'MODEL_UNAVAILABLE'
  | 'NETWORK_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'PROVIDER_UNAVAILABLE'
  | 'INVALID_JSON_RESPONSE'
  | 'SCHEMA_VALIDATION_FAILED'
  | 'RETRY_LIMIT_EXCEEDED'
  | 'TOKEN_BUDGET_EXHAUSTED'
  | 'COST_BUDGET_EXHAUSTED'
  // The answer was cut off mid-sentence at the output ceiling, or the prompt
  // was clipped before the model read it. Distinct from INVALID_JSON_RESPONSE,
  // which these used to be reported as - that blamed the model for a limit the
  // caller set, and sent operators to replace a model that was working fine.
  | 'RESPONSE_TRUNCATED'
  | 'EVIDENCE_TRUNCATED'
  | 'UNKNOWN_PROVIDER_ERROR';

/**
 * What happened to one feature's generation.
 *
 * `blocked` is the state that did not previously exist: the feature has no
 * scenarios, the run did not fail, and a QA engineer has to decide what to do.
 * It is deliberately distinct from `skipped`, which is a decision somebody
 * already made.
 */
export type FeatureGenerationStatus = 'generated' | 'blocked' | 'skipped';

export interface GenerationFailure {
  failure_id: string;
  feature_id: string;
  feature_name: string;
  /** Pipeline stage that was running, e.g. `test-intelligence`. */
  stage: string;
  provider: string;
  model: string;
  category: GenerationFailureCategory;
  /** Provider message with credentials removed. Never raw. */
  message: string;
  /** What QA should do about this category of failure. */
  guidance: string;
  attempt: number;
  max_attempts: number;
  /** Whether retrying the same request could plausibly succeed. */
  retryable: boolean;
  /** Configuration or entitlement problems that retrying cannot fix. */
  permanent: boolean;
  occurred_at: string;
  provider_request_id?: string;
}

export interface FeatureGenerationRecord {
  feature_id: string;
  feature_name: string;
  module_id?: string;
  /** The mode QA selected for the run. */
  requested_mode: GenerationMode;
  /** What actually produced the scenarios. `none` when nothing did. */
  actual_mode: GenerationMode | 'none';
  status: FeatureGenerationStatus;
  provider?: string;
  model?: string;
  attempts: number;
  scenarios_generated: number;
  /**
   * True only when a QA engineer explicitly chose deterministic generation for
   * this feature after an LLM failure. Never set by the platform on its own —
   * this is what separates a deliberate mixed run from a silent fallback.
   */
  qa_selected_fallback: boolean;
  failure?: GenerationFailure;
  generated_at: string;
}

export interface GenerationReport {
  /** Mode selected for the run. */
  mode: GenerationMode;
  provider: string;
  model: string;
  /** False when the run was configured to stop rather than substitute. */
  silent_fallback_enabled: boolean;
  features: FeatureGenerationRecord[];
  failures: GenerationFailure[];
  /** Features awaiting a QA decision. */
  blocked_feature_ids: string[];
  /** Features QA explicitly chose not to generate. */
  skipped_feature_ids: string[];
}

export interface CoverageGap {
  gap_id: string;
  feature_id: string;
  behavior: string;
  kind: 'feature-untested' | 'validation-untested' | 'entry-point-untested' | 'auth-untested' | 'state-transition-untested';
  evidence_refs: string[];
  /** Whether enough evidence exists to generate a test for this gap. */
  actionable: boolean;
  reason_if_not_actionable?: string;
}

// ---------------------------------------------------------------------------
// Module 05 - Coverage obligations
//
// A behaviour the implementation establishes as testable, independent of
// whether anything currently tests it. Derived once, from evidence, before
// generation runs - so Module 06 can be asked to address a known obligation
// rather than "produce N scenarios". Coverage *state* (covered/uncovered) is
// computed later by matching specifications against `obligation_id`; this
// type only records that the behaviour exists and is or isn't actionable.
// `CoverageGap` (above) remains the downstream "still uncovered" view over
// this same id space - the two are not independent schemes.
// ---------------------------------------------------------------------------

export type CoverageObligationKind =
  | 'normal-workflow'
  | 'validation'
  | 'auth-boundary'
  | 'state-transition'
  | 'entry-point';

export interface CoverageObligation {
  obligation_id: string;
  feature_id: string;
  module_id: string;
  kind: CoverageObligationKind;
  /** What behaviour this obligation is - e.g. "Submitting valid data succeeds", "Field 'email' must be a valid format". */
  behavior: string;
  evidence_refs: string[];
  /** 0..1; carried from the evidence it was derived from, not re-estimated. */
  confidence: number;
  /** Whether enough evidence exists to actually generate a test for this obligation. */
  actionable: boolean;
  reason_if_not_actionable?: string;
}

export interface ProviderUsage {
  provider: string;
  model: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  estimated_cost_usd: number;
  failures: number;
  repairs: number;
}

// ---------------------------------------------------------------------------
// Module 07 - Specification validation
// ---------------------------------------------------------------------------

export type SpecDecisionStatus = 'approved' | 'approved-with-review' | 'needs-investigation' | 'rejected' | 'duplicate';

export interface SpecDecision {
  status: SpecDecisionStatus;
  /** Independent re-check, not the generator's own score. */
  validation_score: number;
  checks: Array<{
    check: string;
    passed: boolean;
    severity: 'critical' | 'major' | 'minor';
    message: string;
  }>;
  duplicate_of?: string;
  /** Human-readable rationale shown in the final report. */
  rationale: string;
  decided_at: string;
}

export interface SpecValidationResult {
  run_id: string;
  approved: TestSpecification[];
  needs_review: TestSpecification[];
  rejected: TestSpecification[];
  duplicates: Array<{ test_id: string; duplicate_of: string; similarity: number }>;
  coverage_gaps: CoverageGap[];
  /** Gaps Module 07 asked Module 06 to fill, and whether that succeeded. */
  regeneration_requests: Array<{ gap_id: string; requested: boolean; fulfilled: boolean; note?: string }>;
  traceability: Array<{ feature_id: string; test_ids: string[] }>;
}

// ---------------------------------------------------------------------------
// Module 08 - Playwright script generation
// ---------------------------------------------------------------------------

export interface GeneratedScript {
  script_id: string;
  /** Path relative to the generated test package root, e.g. tests/employees/create.spec.js */
  relative_path: string;
  module_id: string;
  module_slug: string;
  /** Test ids implemented in this file. */
  test_ids: string[];
  code: string;
  helpers_used: string[];
  fixtures_used: string[];
  generation: {
    provider: string;
    model: string;
    generated_at: string;
    attempt: number;
  };
  /** Populated by Module 09. */
  validation?: ScriptValidationReport;
}

export interface ScriptGenerationResult {
  run_id: string;
  scripts: GeneratedScript[];
  helpers: Array<{ relative_path: string; code: string }>;
  fixtures: Array<{ relative_path: string; code: string }>;
  config: { relative_path: string; code: string };
  package_manifest: { relative_path: string; code: string };
  provider_usage: ProviderUsage[];
  /**
   * LLM code-generation failures, when that option was enabled.
   *
   * Unlike scenario generation, a failure here does not block the feature: the
   * deterministic emitter is the normal path for script generation rather than
   * a substitute for the model's judgement, and each script already records
   * which produced it. Withholding the script would discard an approved
   * specification, which costs more than it protects. The failures are
   * recorded so the choice stays visible rather than silent.
   */
  llm_code_failures: GenerationFailure[];
}

// ---------------------------------------------------------------------------
// Module 09 - Generated script quality validation
// ---------------------------------------------------------------------------

export interface ScriptValidationIssue {
  issue_id: string;
  check:
    | 'syntax'
    | 'playwright-api'
    | 'test-structure'
    | 'locator-evidence'
    | 'assertion-evidence'
    | 'step-completeness'
    | 'spec-alignment'
    | 'imports'
    | 'hardcoded-assumption'
    | 'duplicate-script'
    | 'safety';
  severity: 'critical' | 'major' | 'minor' | 'info';
  message: string;
  test_id?: string;
  line?: number;
  /** Machine-usable instruction handed back to the LLM in the correction loop. */
  fix_hint?: string;
}

export interface ScriptValidationReport {
  script_id: string;
  status: 'approved' | 'approved-with-warnings' | 'needs-human-review' | 'rejected';
  issues: ScriptValidationIssue[];
  attempts: number;
  /** Static-only caveats that Phase 1 cannot settle. */
  limitations: string[];
  validated_at: string;
}

export interface ScriptValidationResult {
  run_id: string;
  reports: ScriptValidationReport[];
  approved_script_ids: string[];
  needs_review_script_ids: string[];
  rejected_script_ids: string[];
}

// ---------------------------------------------------------------------------
// Module 09b - Consolidated test case qualification
// ---------------------------------------------------------------------------

/**
 * Whether a candidate test case is fit to ship as a trusted regression test.
 *
 * This is deliberately a different axis from `EvidenceClassification`: a case
 * can be `implementation-backed` (a source fact) and still be `needs-review`
 * (an executability problem found afterward, e.g. the generated script was
 * rejected). Conflating the two is what made the UI say "Needs Review" with no
 * way to tell whether that meant "we don't trust the claim" or "we trust the
 * claim but the script has a problem".
 */
export type QualificationStatus = 'qualified' | 'needs-review' | 'rejected' | 'duplicate';

/**
 * A human decision, independent of the automated qualification above.
 *
 * Never overwrites `QualificationStatus` — a human marking a case `confirmed`
 * does not retroactively make its evidence `implementation-backed`. If the
 * repository is re-analysed and the automated result changes, this field is
 * preserved and flagged stale rather than silently carried forward as though
 * it still applies to the new evidence.
 */
export type QaReviewStatus = 'not-reviewed' | 'under-review' | 'confirmed' | 'rejected-by-qa' | 'deferred';

export type ReviewReasonCode =
  | 'OUTCOME_NOT_ESTABLISHED'
  | 'BACKEND_FLOW_UNRESOLVED'
  | 'PRECONDITION_UNVERIFIED'
  | 'LOCATOR_UNRESOLVED'
  | 'AUTH_REQUIREMENT_UNKNOWN'
  | 'CROSS_MODULE_LINK_MISSING'
  | 'SOURCE_ANALYSIS_INCOMPLETE'
  | 'SCRIPT_VALIDATION_FAILED'
  | 'ASSERTION_NOT_SUPPORTED'
  | 'DUPLICATE_CANDIDATE'
  | 'FEATURE_OWNERSHIP_UNCERTAIN'
  | 'GHERKIN_SPEC_INCONSISTENT'
  /**
   * Not in the original 12 — added because `scenario-relevant` (M07) has no
   * home among them. A smoke test with ten steps, or a scenario against a
   * feature with no interactable UI, is neither an evidence problem nor a
   * duplicate; it needs its own code rather than being forced into one that
   * doesn't describe it.
   */
  | 'SCENARIO_NOT_RELEVANT'
  /**
   * The request DOES resolve to a backend handler, but only through a
   * framework naming/folder convention rather than a declared route.
   * Deliberately distinct from BACKEND_FLOW_UNRESOLVED ("no handler found"):
   * conflating "guessed which handler" with "found no handler" loses exactly
   * the distinction a reviewer needs, since the first is confirmed by reading
   * one routing config and the second may not be answerable at all.
   */
  | 'BACKEND_ROUTE_INFERRED'
  /**
   * Master Prompt 2, Workstream E: the title/objective claims an action
   * (delete, cancel, an empty field) that the scenario's own steps or test
   * data contradict or never perform. Distinct from GHERKIN_SPEC_INCONSISTENT
   * (Gherkin text vs. spec steps) — this is the spec's own claim vs. its own
   * steps/data, checked before Gherkin is ever generated.
   */
  | 'SCENARIO_SEMANTICALLY_INCONSISTENT';

/** A source citation attached to a review reason. Absent fields mean unknown, never guessed. */
export interface ReviewEvidenceRef {
  evidence_id?: string;
  file?: string;
  line_start?: number;
  line_end?: number;
  symbol?: string;
  note: string;
}

export interface ReviewReason {
  code: ReviewReasonCode;
  severity: 'critical' | 'major' | 'minor';
  title: string;
  /**
   * What is wrong and why, built from the actual check result and evidence —
   * never a generic template. See the worked example in the product brief:
   * naming the endpoint, the handler, and what specifically to confirm,
   * rather than "backend behavior unknown."
   */
  detail: string;
  missing_evidence: string[];
  existing_evidence: ReviewEvidenceRef[];
  affected_checks: string[];
  suggested_investigation: string[];
  resolution_criteria: string[];
}

/**
 * One of the three mandatory quality dimensions (VALID / RELEVANT /
 * EXECUTABLE). All three are hard gates: a high score on one can never
 * compensate for a critical failure on another.
 */
export interface QualityGate {
  passed: boolean;
  /** Non-empty only when `passed` is false; forces the gate regardless of score. */
  critical_failures: string[];
  /** Non-blocking observations that still inform `needs-review`. */
  notes: string[];
}

export interface QaReviewState {
  status: QaReviewStatus;
  reviewer?: string;
  notes?: string;
  decided_at?: string;
  /**
   * True when QA confirmed the case without supplying new source evidence.
   * Keeps a human sign-off distinguishable from an automated re-verification,
   * per the architecture's auditability requirement.
   */
  confirmed_without_new_evidence?: boolean;
  /**
   * Set when a later re-analysis changed the automated result this decision
   * was made against. The decision is kept, not erased — but a reviewer
   * should know it may no longer apply.
   */
  stale?: boolean;
}

/**
 * Provenance for a single test case: which engine, and which model if any.
 */
export interface GenerationProvenance {
  mode: GenerationMode;
  /** Provider id, e.g. "gemini" or "heuristic". */
  provider: string;
  /** Model id, or the deterministic engine's version. */
  model: string;
}

export interface TestCaseQualification {
  test_id: string;
  feature_id: string;
  feature_name: string;
  module_id: string;

  valid: QualityGate;
  relevant: QualityGate;
  executable: QualityGate;

  status: QualificationStatus;
  duplicate_of?: string;

  // Each of these is an independent fact, preserved separately rather than
  // folded into `status` — see the count-reconciliation rule in the product
  // brief: an evidence classification, a qualification outcome, a script
  // validation outcome and a QA decision are never interchangeable.
  evidence_classification: EvidenceClassification;
  /**
   * The fifth independent fact. Deliberately not folded into
   * `evidence_classification`: a deterministic test case can be exploratory,
   * and a model-written one can be implementation-backed. They answer
   * different questions.
   */
  generation: GenerationProvenance;
  spec_validation_status: SpecDecisionStatus;
  spec_validation_score: number;
  script_validation_status: 'approved' | 'approved-with-warnings' | 'needs-human-review' | 'rejected' | 'not-generated';

  reasons: ReviewReason[];
  qa_review: QaReviewState;

  computed_at: string;
}

/** What a QA engineer submits when recording a decision. Never includes automated fields. */
export interface QaDecisionInput {
  status: QaReviewStatus;
  reviewer?: string;
  notes?: string;
  confirmed_without_new_evidence?: boolean;
}

export interface QualificationResult {
  run_id: string;
  qualifications: TestCaseQualification[];
  summary: {
    qualified: number;
    needs_review: number;
    rejected: number;
    duplicate: number;
  };
}

// ---------------------------------------------------------------------------
// Module-wise test case organization (Project -> Module -> Submodule ->
// Feature -> Test Case). Built entirely from artifacts modules 03/06/07/09b
// already produced — no independent counting, so these numbers cannot drift
// from the records they summarize.
// ---------------------------------------------------------------------------

export interface QualificationCounts {
  qualified: number;
  needs_review: number;
  rejected: number;
  duplicate: number;
  total: number;
}

export interface TestCaseCatalogueRow {
  test_id: string;
  title: string;
  priority: TestPriority;
  status: QualificationStatus;
  evidence_classification: EvidenceClassification;
  generation_mode: GenerationMode;
  script_validation_status: TestCaseQualification['script_validation_status'];
  scenario_category: ScenarioCategory;
  test_disciplines: TestDiscipline[];
  qa_review_status: QaReviewStatus;
}

export interface FeatureCatalogueEntry {
  feature_id: string;
  feature_name: string;
  testability: Testability;
  /** Modules this feature touches beyond its primary owner — never duplicated into them. */
  related_module_ids: string[];
  counts: QualificationCounts;
  test_cases: TestCaseCatalogueRow[];
}

export interface SubmoduleCatalogueEntry {
  submodule_id: string;
  submodule_name: string;
  counts: QualificationCounts;
  features: FeatureCatalogueEntry[];
}

export interface ModuleCatalogueEntry {
  module_id: string;
  module_name: string;
  confidence: number;
  group_token?: string;
  counts: QualificationCounts;
  by_scenario_category: Record<string, number>;
  by_discipline: Record<string, number>;
  submodules: SubmoduleCatalogueEntry[];
  /** Features that did not resolve to any submodule — the module is their direct parent. */
  features: FeatureCatalogueEntry[];
}

export interface ModuleTestCatalogue {
  run_id: string;
  modules: ModuleCatalogueEntry[];
  /** The sum of every module's counts — reconciliation, not a separate computation. */
  totals: QualificationCounts;
}

export interface QaReviewQueueItem {
  test_id: string;
  title: string;
  feature_id: string;
  feature_name: string;
  module_id: string;
  module_name: string;
  priority: TestPriority;
  reason_count: number;
  top_reason_codes: ReviewReasonCode[];
  qa_review_status: QaReviewStatus;
}

export interface QaReviewQueue {
  run_id: string;
  /** Sorted by priority, then by how many critical reasons the case carries. */
  items: QaReviewQueueItem[];
}

// ---------------------------------------------------------------------------
// Module 10 - Coverage & traceability
// ---------------------------------------------------------------------------

export interface TraceabilityRow {
  test_id: string;
  feature_id: string;
  feature_name: string;
  module_id: string;
  spec_status: SpecDecisionStatus;
  script_id?: string;
  script_path?: string;
  script_status?: ScriptValidationReport['status'];
  steps_in_spec: number;
  steps_represented: number;
  assertions_in_spec: number;
  assertions_represented: number;
  mapping: 'mapped' | 'missing-script' | 'partial' | 'unmapped-extra';
}

export interface TraceabilityResult {
  run_id: string;
  rows: TraceabilityRow[];
  feature_coverage: Array<{
    feature_id: string;
    feature_name: string;
    module_id: string;
    testability: Testability;
    behaviors_total: number;
    behaviors_covered: number;
    validations_total: number;
    validations_covered: number;
    status: 'covered' | 'partial' | 'uncovered' | 'not-testable';
  }>;
  /** Scripts that implement no approved spec. */
  unsupported_extra_tests: Array<{ script_id: string; test_id: string; reason: string }>;
  missing_scripts: string[];
  duplicate_coverage: Array<{ test_ids: string[]; reason: string }>;
  summary: {
    specs_approved: number;
    specs_mapped: number;
    scripts_total: number;
    scripts_approved: number;
    features_total: number;
    features_covered: number;
    validations_total: number;
    validations_covered: number;
  };
  /** Explicit statement that this is scenario coverage, not line coverage. */
  coverage_disclaimer: string;
}

// ---------------------------------------------------------------------------
// Module 12 - Security & governance
// ---------------------------------------------------------------------------

export interface SecretFinding {
  finding_id: string;
  file: string;
  line: number;
  rule: string;
  /** Never the secret itself. */
  masked_preview: string;
  severity: 'critical' | 'high' | 'medium';
  action: 'file-excluded' | 'content-redacted';
}

export interface PromptInjectionFinding {
  finding_id: string;
  file: string;
  line: number;
  pattern: string;
  excerpt: string;
  action: 'neutralized' | 'flagged';
}

export interface AuditEvent {
  event_id: string;
  at: string;
  actor: string;
  action: string;
  target?: string;
  detail?: Record<string, unknown>;
}

export interface SecurityReport {
  run_id: string;
  secrets: SecretFinding[];
  prompt_injection: PromptInjectionFinding[];
  /** Files whose contents were never sent to any external provider. */
  withheld_files: string[];
  llm_data_policy: {
    provider: string;
    sends_source_excerpts: boolean;
    redaction_applied: boolean;
    max_excerpt_lines: number;
  };
  audit_events: AuditEvent[];
}

// ---------------------------------------------------------------------------
// Pipeline wiring
// ---------------------------------------------------------------------------

export type StageName =
  | 'ingestion'
  | 'technology'
  | 'modules'
  | 'analysis'
  | 'registry'
  | 'test-intelligence'
  | 'spec-validation'
  | 'script-generation'
  | 'script-validation'
  | 'qualification'
  | 'traceability'
  | 'packaging';

export interface StageRecord {
  stage: StageName;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  started_at?: string;
  finished_at?: string;
  duration_ms?: number;
  artifact?: string;
  error?: string;
  summary?: Record<string, unknown>;
}

export interface RunManifest {
  run_id: string;
  created_at: string;
  updated_at: string;
  application_name: string;
  source_reference: string;
  config_snapshot: Record<string, unknown>;
  stages: StageRecord[];
  phase: 1;
  platform_version: string;
}
