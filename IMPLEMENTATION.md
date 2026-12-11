# Implementation Documentation

Universal AI Application Testing & Intelligence Platform — Phase 1.

This document describes what was built: architecture, file layout, data model,
module responsibilities, prompts, workflows and interfaces. For an honest
account of what is finished versus partial, see [STATUS.md](./STATUS.md).

---

## 1. Architecture

### 1.1 Shape

A linear, resumable pipeline of eleven stages plus one cross-cutting concern.
Each stage reads its predecessor's artifact from disk and writes exactly one
artifact of its own.

```
source (git / zip / directory)
   │
   ▼
┌──────────────────────────────────────────────────────────────┐
│ 01 Ingestion          → repository inventory + skip manifest │
│ 02 Technology         → technology registry (evidence+conf.) │
│ 03 Modules            → functional module inventory          │
│ 04 Deep analysis      → per-file extraction + traced flows   │
│ 05 Registry           → Application Functionality Registry   │
│ 06 Test intelligence  → explored situations → specifications │
│ 07 Spec validation    → approved / review / rejected         │
│ 08 Script generation  → Playwright JavaScript                │
│ 09 Script validation  → static checks + correction loop      │
│ 10 Traceability       → spec↔script mapping, coverage        │
│ 11 Packaging          → deliverable package + reports        │
└──────────────────────────────────────────────────────────────┘
   │                          ▲
   │     12 Security & Governance (cross-cutting, all stages)
   ▼
runs/<run-id>/playwright-output/
```

### 1.2 The three invariants

Everything in the design serves these.

**I1 — Evidence or nothing.** No claim about the application exists without a
`SourceEvidence` record naming file, symbol and line range. Unknowns are
represented explicitly as `KnownUnknown`, never as absence.

**I2 — The generator is never the approver.** Module 06 guards its own output;
Module 07 independently re-validates against the registry without reading
Module 06's packet or trusting its scores; Module 09 validates the emitted
code against the approved specification.

**I3 — Situation ≠ outcome.** A situation is *reachable* if evidence shows a
user can get into it. An outcome is *established* only if evidence shows what
the application does. The two are classified separately, which is what allows
aggressive edge-case exploration without inventing requirements.

### 1.3 Why the LLM never sees the repository

The model receives an `EvidencePacket`: one feature, its extracted fields,
verified rules, traced endpoints, explicit unknowns, and an allow-list of
evidence ids it may cite. Three consequences:

- It cannot reference a field that was not extracted — it never saw one.
- Citations are checkable: anything outside `allowed_evidence_ids` is a
  deterministic guardrail failure.
- Token cost scales with feature complexity, not repository size.

---

## 2. Technology stack

| Concern | Choice | Reason |
|---|---|---|
| Language | TypeScript 5.6 (strict), Node ≥ 18.17 | Output is Playwright JS; Babel and the TS Compiler API are first-class here |
| Module system | CommonJS | Simplest interop with `@babel/traverse` and `adm-zip` |
| JS/TS parsing | `@babel/parser`, `@babel/traverse` | JSX + TypeScript in one parser, with `errorRecovery` |
| Python parsing | CPython `ast` via subprocess | Only Python can be trusted about Python |
| HTML/template parsing | `node-html-parser` | Tolerant of malformed server-rendered markup |
| Git | `simple-git` | Shallow clone, token auth |
| Archives | `adm-zip` | With explicit zip-slip rejection |
| Schema enforcement | `zod` | Validates every LLM response before any caller sees it |
| CLI | `commander`, `picocolors` | — |
| LLM SDK | `@anthropic-ai/sdk`; `fetch` for others | — |

No runtime dependency on Playwright itself — the platform *generates* a
Playwright package; it does not execute one.

---

## 3. Folder and file layout

```
.
├── src/
│   ├── core/                      Shared domain model and infrastructure
│   │   ├── types.ts        1570   Every domain type. The contract of the system.
│   │   ├── config.ts        354   PlatformConfig, model defaults, RPM/TPM limits, generation mode
│   │   ├── store.ts         248   RunStore: per-stage artifacts, manifest, resume
│   │   ├── qa-decisions.ts  137   QA review-decision persistence, overlay + staleness
│   │   ├── evidence.ts      152   SourceEvidence construction, confidence combination
│   │   ├── languages.ts     248   Extension→language map, file classification
│   │   ├── env.ts           119   .env loading, credential registry
│   │   ├── paths.ts         102   POSIX path normalisation, import resolution
│   │   ├── ids.ts            45   Deterministic + sequential id allocation
│   │   └── logger.ts         81   Levelled, scoped console logger
│   │
│   ├── m01-ingestion/
│   │   ├── index.ts         306   Tree walk, inventory, skip manifest
│   │   ├── filters.ts       224   Exclusion rules, every skip carries a reason
│   │   └── acquire.ts       208   git clone / zip extract / local path
│   │
│   ├── m02-technology/
│   │   ├── index.ts         811   Multi-signal detection, confidence combination
│   │   └── signatures.ts    274   Dependency + convention signature tables
│   │
│   ├── m03-modules/
│   │   ├── index.ts        1178   Clustering, merging, orphan attachment, Module → Submodule assembly
│   │   ├── naming.ts        382   Domain/role token analysis, layer classification
│   │   ├── specificity.ts   141   Document-frequency token specificity (structural vs. identity)
│   │   ├── import-graph.ts  245   Cross-language import graph, hub-file detection
│   │   └── module-discovery.test.ts  384   13 regression tests, incl. the 57-file collapse fixture
│   │
│   ├── m04-analysis/
│   │   ├── index.ts         237   Extractor orchestration, failure isolation
│   │   ├── extractor.ts     116   Extractor interface + registry
│   │   ├── locators.ts      274   Playwright locator derivation and rendering
│   │   ├── flows.ts         422   API binding + cross-file flow tracing
│   │   └── extractors/
│   │       ├── javascript.ts   1113   Babel AST: JSX, handlers, fetch/axios, routes
│   │       ├── coldfusion.ts    645   CFML tag + script syntax
│   │       ├── backend-oop.ts   643   C# / Java / PHP annotations and attributes
│   │       ├── markup.ts        484   HTML/CFM/JSP/PHP/Razor/ERB → DOM
│   │       ├── python.ts        358   AST bridge + declared fallback
│   │       ├── python-ast.py    443   CPython ast → JSON
│   │       ├── sql.ts           186   DDL constraints as validation rules
│   │       └── generic.ts       148   Unknown languages, findings marked inferred
│   │
│   ├── m05-registry/
│   │   ├── index.ts         824   Feature assembly, coverage, states, relationships
│   │   └── features.ts      312   Entity/category inference, naming, risk
│   │
│   ├── m06-test-intelligence/
│   │   ├── index.ts         841   Orchestration, materialisation, value scoring, generation-mode control flow
│   │   ├── exploration.ts   609   Scenario Exploration Engine (8 categories)
│   │   ├── gherkin.ts       279   Gherkin model, rendering, classification
│   │   ├── disciplines.ts   213   Seven testing disciplines, derived from structure
│   │   ├── heuristic-generator.ts 890   Deterministic situation→scenario builder
│   │   ├── guardrails.ts    751   Ten deterministic checks + quality scoring
│   │   ├── packet.ts        378   Evidence packet construction and rendering
│   │   ├── prompts.ts       185   System + user prompt templates
│   │   └── generation-mode.test.ts  328   11 tests: block-not-fallback, permanent-failure short-circuit, QA overrides
│   │
│   ├── m07-spec-validation/index.ts   989   Independent re-validation, gap filling, no silent gap-fill substitution
│   ├── m08-script-generation/
│   │   ├── index.ts         315   Orchestration, file organisation, LLM code-gen failure tracking
│   │   ├── emitter.ts       514   Deterministic Playwright emitter
│   │   ├── scaffold.ts      415   config / package.json / helpers / README
│   │   └── prompts.ts       205   LLM code-gen + correction prompts
│   │
│   ├── m09-script-validation/
│   │   ├── checks.ts        930   Ten static checks over the generated AST
│   │   └── index.ts         267   Correction loop, status derivation
│   │
│   ├── m09b-qualification/
│   │   ├── index.ts         293   VALID/RELEVANT/EXECUTABLE gates, status derivation, QA-decision overlay
│   │   ├── reasons.ts       251   Structured review-reason builders, 14 reason codes
│   │   └── qualification.test.ts  551   17 tests: hard-gate independence, duplicate handling, stale decisions
│   │
│   ├── m10-traceability/index.ts      395   Spec↔script mapping, feature coverage
│   ├── m11-packaging/
│   │   ├── index.ts         729   Package assembly, report generation, generation-report.json
│   │   └── html-report.ts   494   Self-contained themed HTML report
│   │
│   ├── m12-security/
│   │   ├── secrets.ts       219   Detection + redaction
│   │   ├── prompt-safety.ts 151   Injection neutralisation, generated-code safety
│   │   └── audit.ts          72   SecurityContext, audit log
│   │
│   ├── llm/
│   │   ├── provider.ts      521   LlmClient: schema, retry, budget, RPM+TPM pacing, permanent-failure short-circuit
│   │   ├── failures.ts      278   14-category failure classification + credential redaction
│   │   ├── failures.test.ts 182   22 tests: classification correctness, redaction, schema-error cause recovery
│   │   ├── adapters.ts      206   Gemini / Groq / Anthropic / OpenAI-compat
│   │   ├── schemas.ts       288   zod schemas + lenient taxonomy coercion
│   │   └── index.ts          48   Provider factory
│   │
│   ├── ui/                        Local web interface (no build step)
│   │   ├── server.ts        679   HTTP server, routing, SSE, static assets, qualification endpoints
│   │   ├── runs-api.ts      813   Read layer: reshapes artifacts for display, QA decision read/write
│   │   ├── job-runner.ts    297   In-process run execution + event stream, generation-mode request fields
│   │   └── static/
│   │       ├── app.js      1675   Router, views, evidence drill-down, generation-mode settings + blocked-feature panel
│   │       ├── styles.css   446   Light-first theme, responsive
│   │       └── index.html    55   Shell
│   │
│   ├── pipeline/index.ts    625   Stage orchestration, resume, state threading, qualification stage
│   └── cli/index.ts         758   Commands, flags, output formatting, generation-mode flags
│
├── examples/sample-hrms/          Hybrid fixture: React + ColdFusion + Python + SQL
├── scripts/copy-assets.js         Copies python-ast.py into dist/
│
├── README.md                      What it does and why
├── IMPLEMENTATION.md              This document
├── STATUS.md                      What is working, partial or absent
├── ProjectDetail.md               Original architecture + Addendum A (Gherkin) + Addendum C (qualification/generation-mode)
│
└── runs/<run-id>/                 Per-run artifacts and output (generated)
```

**~40,400 lines** across 96 files — 37,000 TypeScript (5,000 of it tests,
across 22 test files running 224 automated tests), 2,900 frontend
(JS/CSS/HTML), 511 Python (the AST bridge).

---

## 4. Data model

All types live in `src/core/types.ts`. The ones that carry the design:

### 4.1 Evidence primitives

```ts
interface SourceEvidence {
  evidence_id: string;        // deterministic: stable across identical re-runs
  file: string;               // repo-relative POSIX
  symbol?: string;
  line_start?: number;
  line_end?: number;
  snippet?: string;           // secret-redacted, bounded
  type: 'ast-node' | 'symbol' | 'config' | 'dependency'
      | 'file' | 'convention' | 'text-match' | 'llm-inference';
  confidence: number;         // 0..1
  verification: 'verified' | 'inferred' | 'unknown' | 'unavailable';
}

interface KnownUnknown {
  unknown_id: string;
  subject: string;
  reason: string;
  resolution_hint?: string;
  searched: string[];         // proves the gap is a finding, not an oversight
}
```

`type` is ordered by strength. An `ast-node` finding outranks a `text-match`,
and downstream scoring reflects that. `verification: 'unavailable'` is a
distinct claim from `'unknown'`: the platform knows where the implementation
is, it just is not in this repository.

### 4.2 Stage artifacts

| Stage | Artifact file | Root type |
|---|---|---|
| 01 | `01-repository-inventory.json` | `RepositoryInventory` |
| 02 | `02-technology-registry.json` | `TechnologyRegistry` |
| 03 | `03-module-inventory.json` | `ModuleInventory` |
| 04 | `04-code-analysis.json` | `CodeAnalysisResult` + `bindings` |
| 05 | `05-functionality-registry.json` | `FunctionalityRegistry` |
| 06 | `06-test-intelligence.json` | `TestIntelligenceResult` |
| 07 | `07-spec-validation.json` | `SpecValidationResult` |
| 08 | `08-script-generation.json` | `ScriptGenerationResult` |
| 09 | `09-script-validation.json` | `ScriptValidationResult` |
| 09b | `09b-qualification.json` | `QualificationResult` |
| 10 | `10-traceability.json` | `TraceabilityResult` |
| 11 | `11-package-summary.json` | `PackageSummary` |

The qualification stage is filed as `09b` rather than renumbered into the `10`
slot deliberately: `traceability` and `packaging` keep the artifact filenames
every existing run directory already has on disk. Renumbering them would make
`--resume` on a pre-qualification run look for a file that was never written
under that name, forcing an unnecessary re-run. The *display* position
(`[10/12]`) changed; the filenames of stages that existed before this one did
not.

### 4.3 Feature — the central record

```ts
interface Feature {
  feature_id: string;
  name: string;
  module_id: string;
  category: FeatureCategory;        // create|read|update|delete|auth|…
  description: string;

  implementation: {
    frontend_components: string[];
    entry_points: Array<{ path; kind; evidence }>;
    event_handlers: string[];
    api_calls: ApiCall[];
    routes: RouteDefinition[];
    backend_controllers: string[];
    backend_functions: string[];
    services: string[];
    database_entities: string[];
  };

  ui_elements: UIElement[];         // each with ordered locator_hints
  validations: ValidationRule[];
  auth_requirements: AuthCheck[];
  flows: ImplementationFlow[];
  state_models: StateModel[];       // discovered status fields
  related_features: Array<{ feature_id; relationship; detail }>;

  analysis_coverage: {              // per-layer, independently
    frontend: 'complete'|'partial'|'unavailable'|'unknown';
    api:      …;
    backend:  …;
    database: …;
  };
  overall_status: 'fully_analyzed'|'partially_analyzed'|'surface_only';
  evidence_status: 'verified_static'|'partially_verified'|'inferred';
  known_unknowns: KnownUnknown[];
  testability: 'high'|'medium'|'limited'|'unsupported';
  risk_score: number;
  confidence: number;
}
```

`analysis_coverage` is the field that prevents the most damaging class of
hallucination. A feature whose frontend is fully analysed but whose backend is
in another repository reports `backend: 'unavailable'`, and Module 06 refuses
to generate assertions depending on that layer.

### 4.4 TestSpecification

```ts
interface TestSpecification {
  test_id, feature_id, module_id, title, objective;
  test_type, test_level, priority;

  scenario_category: ScenarioCategory;        // one of eight
  classification: EvidenceClassification;     // one of five
  gherkin: GherkinScenario;                   // the reviewable artifact
  involved_features: string[];                // >1 ⇒ cross-feature
  value_scores?: ScenarioValueScores;

  preconditions: string[];
  steps: TestStep[];
  expected_results: ExpectedResult[];         // each with evidence_backed
  test_data: Record<string,string>;
  covers_validations: string[];
  unknowns: string[];
  open_questions?: string[];
  runtime_setup?: RuntimeSetup;               // abort/delay/error/anonymous/clear

  quality?: TestQualityAssessment;            // Module 06
  decision?: SpecDecision;                    // Module 07
  generation: { provider, model, generated_at, packet_id };
}
```

The load-bearing field is `ExpectedResult.evidence_backed`. `true` emits a hard
`expect()`; `false` emits a `test.info()` annotation. Every guardrail in
Modules 06, 07 and 09 ultimately protects the integrity of that boolean.

### 4.5 LocatorHint

```ts
interface LocatorHint {
  strategy: 'test-id'|'role'|'label'|'placeholder'|'text'
          | 'alt-text'|'title'|'attribute'|'css'|'id';
  value: string;
  name?: string;              // accessible name, with role
  preference: number;         // 0 = most robust
  evidence: SourceEvidence;   // what justifies this selector
}
```

Preference order follows Playwright's resilience guidance:
`test-id (0) → role+name (1) → label (2) → placeholder (3) → text (4) →
[name=] (5) → #id (6) → css (7)`.

Carrying evidence on the locator is what makes Module 09's provenance check
possible.

### 4.6 AppModule / AppSubmodule and TestCaseQualification

```ts
interface AppModule {
  module_id, name, root_directories, technologies, frameworks, files;
  layers: Record<ArchitecturalLayer, string[]>;
  submodules: AppSubmodule[];      // functional areas within the module
  group_token?: string;            // structural directory, e.g. "admin"
  grouping_evidence: GroupingEvidence[];
  confidence: number;              // penalised per *inferred* merge, not per
                                    // merge via a shared structural directory
  analysis_status; user_overridden; notes?: string[];
}

interface AppSubmodule {
  submodule_id, name, files, domain_tokens;
  evidence: GroupingEvidence[];
  confidence: number;
}
```

A module may legitimately have zero submodules — subdividing a genuinely
cohesive area would invent structure that is not there. Submodules only
appear when merging actually absorbed more than one distinct grouping.

```ts
interface TestCaseQualification {
  test_id, feature_id, feature_name, module_id;

  valid: QualityGate;          // critical_failures force rejection regardless
  relevant: QualityGate;       // of any other gate's score — never averaged
  executable: QualityGate;

  status: 'qualified'|'needs-review'|'rejected'|'duplicate';
  duplicate_of?: string;

  // Four independent facts. None is derived from another; §12.3's
  // count-reconciliation rule exists specifically to keep them that way.
  evidence_classification: EvidenceClassification;
  spec_validation_status: SpecDecisionStatus;      // Module 07's own verdict
  script_validation_status: 'approved'|'approved-with-warnings'
                           | 'needs-human-review'|'rejected'|'not-generated';

  reasons: ReviewReason[];
  qa_review: QaReviewState;    // a fifth, human fact — see below
  computed_at: string;
}

interface QualityGate {
  passed: boolean;
  critical_failures: string[];   // non-empty ⇒ passed is always false
  notes: string[];                // non-blocking, still informs needs-review
}

interface ReviewReason {
  code: ReviewReasonCode;         // 14 codes — see §9b
  severity: 'critical'|'major'|'minor';
  title, detail: string;          // built from the actual check + evidence,
                                   // never a fixed per-code template
  missing_evidence: string[];
  existing_evidence: ReviewEvidenceRef[];
  affected_checks: string[];
  suggested_investigation: string[];
  resolution_criteria: string[];
}

interface QaReviewState {
  status: 'not-reviewed'|'under-review'|'confirmed'|'rejected-by-qa'|'deferred';
  reviewer?: string; notes?: string; decided_at?: string;
  confirmed_without_new_evidence?: boolean;
  stale?: boolean;    // set when a re-analysis changed the finding this
                      // decision was made against — the decision is kept,
                      // never silently erased
}
```

`QaReviewState` is read from a file the qualification stage never writes to —
`qa-review-decisions.json`, written only by the UI's decision endpoint — and
is overlaid onto the artifact at read time by `withQaDecisions()`, which both
the pipeline stage and the UI call identically. This is what lets a decision
recorded *after* a run finishes still show up without forcing a recompute.

### 4.7 Generation mode and failure records

```ts
type GenerationMode = 'llm' | 'deterministic';

interface GenerationFailure {
  failure_id, feature_id, feature_name, stage, provider, model;
  category: GenerationFailureCategory;   // 14 values — see §6.2d
  message: string;        // provider message, credentials redacted
  guidance: string;       // what to actually do about this category
  attempt, max_attempts: number;
  retryable: boolean;     // worth retrying the same request
  permanent: boolean;     // configuration/entitlement — retrying cannot help
  occurred_at: string;
}

interface FeatureGenerationRecord {
  feature_id, feature_name, module_id;
  requested_mode: GenerationMode;
  actual_mode: GenerationMode | 'none';   // 'none' ⇔ status is 'blocked'
  status: 'generated'|'blocked'|'skipped';
  provider?, model?: string;
  scenarios_generated: number;
  qa_selected_fallback: boolean;  // true only when a human explicitly chose
                                   // deterministic generation for this one
                                   // feature after seeing it fail — never set
                                   // by the platform on its own
  failure?: GenerationFailure;
}
```

`actual_mode` is the field that makes a run's provenance checkable. Before
this pass, a run's "85 of 91 specifications model-authored" figure could not
be verified, because a silent fallback produced output indistinguishable from
a successful model call. `actual_mode: 'none'` plus `status: 'blocked'` is
what a failure looks like now — no specifications, a recorded reason, a
feature awaiting a decision.

---

## 5. Module responsibilities

### Module 01 — Ingestion (`src/m01-ingestion/`)

Acquires the repository and produces a normalised inventory.

- **Sources:** GitHub / GitLab / Bitbucket / generic git (shallow, token auth
  via env var name only, or a session-only UI credential), `.zip` (with
  zip-slip rejection), local directory.
- **Root resolution:** descends through single wrapper directories so archive
  paths do not corrupt every downstream repo-relative path.
- **URL normalisation (`url-parsing.ts`):** a browser "browse this branch"
  page URL (GitHub `tree`/`blob`, modern GitLab `-/tree`/`-/blob`, legacy
  self-hosted GitLab `tree`/`blob` with no `/-/` segment, Bitbucket
  `src/<branch>`) is parsed into `{cleanUrl, branch}` before anything is
  cloned — pasting a page URL and pasting its underlying repo URL now behave
  identically instead of the former failing with a misleading error.
- **Probe before clone (`probeRepository`):** runs `git ls-remote
  --symref --heads` against the normalised URL to list branches and the
  default branch, or resolves a local path/zip instantly — all without a
  full clone. This is what lets the UI show a branch picker or a credential
  prompt *before* committing to an expensive/destructive clone.
- **Error classification (`source-errors.ts`):** every acquisition failure is
  classified into one of nine categories (`AUTH_REQUIRED`,
  `INVALID_CREDENTIALS`, `PERMISSION_DENIED`, `INVALID_URL_FORMAT`,
  `REPO_NOT_FOUND`, `BRANCH_NOT_FOUND`, `NETWORK_UNREACHABLE`,
  `LOCAL_PATH_NOT_FOUND`, `UNKNOWN`) with a human title, plain-language
  message, guidance and `retryable`/`requiresCredentials` flags — never
  guessed when uncertain (`UNKNOWN`). Classification is context-aware: the
  same git error text ("redirect to the sign-in page") is read differently
  depending on whether the URL had already been identified as a page URL,
  since that case's actual fix is "re-check the URL", not "enter
  credentials" a second time.
- **Filtering:** every skip is recorded with a `SkipReason`. Ambiguous
  directories (`vendor`, `build`, `packages`, `bin`) are resolved by peeking at
  their contents rather than by name.
- **Content checks:** binary sniffing and minification detection catch what
  extensions miss.
- **Security:** credential-bearing filenames excluded; files with ≥3 critical
  secret hits excluded whole.

**Output:** `RepositoryInventory` — scanned files with hash/lines/language/
category, plus the complete skip manifest.

### Module 02 — Technology detection (`src/m02-technology/`)

Four independent signals, combined with noisy-OR:

1. Dependency manifests (`package.json`, `requirements.txt`, `pyproject.toml`,
   `pom.xml`, `*.csproj`, `composer.json`, `box.json`, `docker-compose.yml`)
2. File extensions, weighted by count
3. Framework conventions (filenames, path patterns, content patterns)
4. Import statements, which confirm a declared dependency is actually used

Also detects external services referenced by absolute URL — Module 05 needs
these to mark backend coverage `unavailable` rather than missing.

**Output:** `TechnologyRegistry` with per-finding evidence and confidence.

### Module 03 — Module identification (`src/m03-modules/`)

Establishes functional boundaries without assuming one folder = one module or
one module = one language.

1. **Token specificity measurement** (`specificity.ts`) — document frequency
   decides what is structural (`admin` on a quarter of the repository locates
   a file, it does not describe one) versus a real business-domain identity.
   Measured per repository, never a hardcoded list, because a token that is
   structural in one codebase is the whole point in another.
2. **Domain tokens** from path + filename, partitioned into identity vs.
   structural group, with role suffixes (`Controller`, `Service`, `Form`)
   stripped and recorded separately
3. **Hub-file detection** (`import-graph.ts`) — a file depended on by a
   quarter or more of the repository (a shared header, a site-wide layout) is
   discounted everywhere relationships are weighed, so it cannot merge every
   page that includes it into one module
4. **Cluster merging** when domain tokens agree *within the same structural
   group*, or the import graph links groups strongly across groups — merging
   never widens the identity a cluster is matched against, which is what
   stops one merge from making the next one easier
5. **Orphan / singleton attachment** by import relationship, requiring both a
   minimum share of the file's own dependencies *and* a minimum edge count —
   a single `<cfinclude>` of a shared layout file is not evidence of
   ownership
6. **Structural group assembly** — clusters sharing a structural directory
   (`admin/products`, `admin/faq`, `admin/enquiries`) are assembled into one
   module, with each original grouping preserved as an `AppSubmodule` rather
   than discarded
7. **User overrides** are authoritative

Every grouping retains `GroupingEvidence` explaining why. Confidence is
penalised per *inferred* merge (an import-relationship guess), but not per
*structural* merge (a shared directory is direct evidence, not an inference).

**Output:** `ModuleInventory` with modules (each carrying `submodules` and an
optional `group_token`), layer buckets, relationships (including
`cross_technology`), unassigned files.

**Why this exists in this form.** A real 57-file ColdFusion repository
(admin, storefront, events, cart) originally collapsed into one module named
`Admin About Management` at a reported confidence of 0.97 — the more wrong
the grouping got, the more confident it claimed to be, because each merge
added a corroborating signal type to the old confidence formula. Steps 1, 3
and 4 above are the fix; see STATUS.md §11 for the full defect account and
`module-discovery.test.ts` for the regression fixture.

### Module 04 — Deep source analysis (`src/m04-analysis/`)

Per-language extraction behind one interface:

```ts
interface Extractor {
  name: string;
  languages: string[];
  priority: number;
  supports(file: FileRecord): boolean;
  extract(context: ExtractorContext): FileAnalysis;
}
```

| Extractor | Priority | Technique |
|---|---|---|
| `JavaScriptExtractor` | 100 | Babel AST |
| `PythonExtractor` | 95 | CPython `ast` subprocess → JSON |
| `ColdFusionExtractor` | 90 | Targeted CFML analysis |
| `BackendOopExtractor` | 80 | C#/Java/PHP annotations |
| `SqlExtractor` | 70 | DDL constraint parsing |
| `MarkupExtractor` | 60 | Server-tag strip → DOM parse |
| `GenericExtractor` | 0 | Pattern-based, findings `inferred` |

Each produces a `FileAnalysis`: UI elements with locator hints, functions,
classes, routes, API calls, event handlers, validations, DB operations, auth
checks, imports, navigation targets, diagnostics.

**Flow tracing** (`flows.ts`) then binds frontend calls to backend routes on
*normalised URL templates* — which is what lets a React call bind to a
ColdFusion route — and walks the backend call chain toward the data layer.
Every flow records where it stopped and why.

**Output:** `CodeAnalysisResult` + `ApiBinding[]`.

### Module 05 — Functionality registry (`src/m05-registry/`)

Organises and connects Module 04's scattered findings. Five passes:

1. Flows → features (strongest evidence: a traced chain proves both existence
   and implementation)
2. Unflowed API calls and routes → features
3. Navigable pages with UI → features
4. Attach UI elements, validations, auth, entities to the right features
5. Link route declarations to the components they render, by component name

Then post-passes: state model derivation (from CHECK constraints and enum
rules) and inter-feature relationship linking (shared entity / endpoint /
module).

Assesses per-layer `analysis_coverage`, `testability`, `risk_score`, and
records `known_unknowns` — including, specifically, post-submission behaviour
and duplicate handling, the two things LLMs invent most readily.

**Coverage obligations (`obligations.ts`).** Derives, per feature, the set of
behaviours its evidence makes testable — computed once from evidence, before
generation runs. Each `CoverageObligation` carries a stable `obligation_id`,
the behaviour, its evidence refs, a confidence, and whether it is
`actionable` (with the reason when it is not).

Five kinds, all from structure the registry already holds, so they carry the
same meaning in any codebase in any language:

| Kind | Derived from |
|---|---|
| `normal-workflow` | the feature having any observable surface |
| `validation` | one per discovered validation rule — never collapsed into one |
| `auth-boundary` | one per distinct auth check subject |
| `state-transition` | one per transition, only where `transitions_known` |
| `entry-point` | each route beyond the first the feature is reachable by |

This is what lets Module 06 be asked to address specific evidenced
behaviours instead of being given a scenario-count target, and what lets
Module 07 answer "is this covered" by lookup rather than a second derivation
that could disagree — `gap_id` *is* the originating `obligation_id`, one id
space rather than two kept in sync.

**Evidence attachment is category-aware.** `selectRelevantUiElements` no
longer treats every button on a page as belonging to every feature found
there. Where a feature's category has a known action vocabulary
(`CATEGORY_ACTION_VERBS`, shared with Module 06 from one definition so the
two stages cannot disagree), a button must match it to be attached.
Categories with no safe generic vocabulary (read/search/navigation/report)
keep the previous behaviour, and the function still falls back to every
interactable element rather than returning nothing.

**Output:** `FunctionalityRegistry` (now including `coverage_obligations`).

### Module 06 — Test intelligence (`src/m06-test-intelligence/`)

See §7 for the exploration engine and §8 for Gherkin. Pipeline:

```
registry → testability filter → evidence packet → situation exploration
        → scenario generation (LLM or deterministic — see §6.2d)
        → materialisation (classification re-derived, Gherkin built, value scored)
        → ten deterministic guardrails
        → accepted / rejected → coverage gaps
```

**Generation mode is resolved once per run** (`resolveGenerationMode()`),
never per feature. In LLM mode, a provider failure blocks that feature —
`actual_mode: 'none'`, `status: 'blocked'`, zero scenarios — rather than
falling through to the deterministic generator. The one escape hatch,
`generation.allowSilentFallback`, is off by default and explicitly logged
whenever it substitutes, because a run with it on cannot report truthfully
which specifications a model authored. A feature QA explicitly marks for
deterministic generation after seeing it fail is recorded with
`qa_selected_fallback: true`, distinguishing a deliberate mixed run from a
silent one.

Once a *permanent* failure is confirmed (an invalid key, for instance), the
remaining features in the run are blocked for the same reason without
spending another request rediscovering it — see §6.2d.

**Output:** `TestIntelligenceResult`, including `generation: GenerationReport`
(§4.7).

### Module 07 — Specification validation (`src/m07-spec-validation/`)

Independent re-validation. Does not read Module 06's packet and does not trust
its scores — it rebuilds its own evidence index from the registry.

Twelve checks: feature existence, evidence resolution, target existence,
expected results (per observable kind), validation-rule ownership,
precondition achievability, **authorization claims**, unsupported business
rules, duplicates (run-wide), **obligation redundancy**, relevance,
classification policy.

**Target existence — the containment fix.** Matching a step target against the
feature's source elements previously used two-way substring containment. The
*target contains element name* direction is unsound: any invented control
wearing a real control's name as a prefix matched, so a hallucinated "Sign in
with Google" resolved against a real "Sign In" (likewise "Save and Publish"
vs "Save", "Delete All Permanently" vs "Delete"). Now, when a target contains
a known element name but adds words of its own, those extra words must
themselves appear in the feature's UI vocabulary. `TARGET_FILLER_WORDS`
excepts grammatical filler and element-kind nouns ("the", "with", "button",
"field") — never domain vocabulary, which is precisely what must not be waved
through. Found by the adversarial hallucination suite (§18.2), not by
inspection.

**Authorization claims (`validateAuthorizationClaims`).** A specification must
not name a role or permission the implementation never declares. The existing
`no-unsupported-business-rules` check could not cover this: it only asks
whether the feature enforces *any* access control, so an invented role passed
as long as some unrelated permission existed. A quoted token is read as a
subject only when a role-flavoured keyword introduces it (`role`/`permission`/
`scope`/`holding`/`as a`/`without`), so a quoted field value is not mistaken
for one. Comparison is against `AuthCheck.subject` values actually found in
source, with relaxed both-ways containment so `admin` still matches an
evidenced `role:admin`. Naming an unevidenced subject is `critical`; a
permission-boundary scenario on a feature with no access control at all is
`major` — the control may live in middleware this feature does not own, so
"cannot confirm" is the honest verdict rather than "definitely invented".

**Precondition achievability, extended twice.** Beyond entry-point and auth
preconditions: (a) a precondition asserting pre-existing data is achievable
only if something could create it — setup steps within the scenario, or a
`create`-category feature in the same module; (b) a precondition requiring an
entity *state* is achievable only if an evidenced transition reaches it, since
knowing a status field's legal values (from a CHECK constraint or enum) does
not establish how a record gets into one. The required state is identified by
a requirement phrase (`can be in`, `must be in`, `has status`, …) rather than
by every state the text mentions, because preconditions commonly recite the
whole discovered value set before naming the one they need.

**Obligation redundancy (`obligationRedundancyCheck`).** Distinct from
semantic-duplicate detection: two specifications can differ enough in action/
outcome signature to pass that check and still claim the same
`covers_obligation_ids` in the same `scenario_category` + `test_type`, adding
no distinct coverage. Reported as `major` — a reviewable judgement call, never
an automatic rejection. Only fires when obligation ids are actually claimed,
so the deterministic engine (which does not claim them) is never penalised for
an absence it was never asked to fill.

Then: coverage recomputation against Module 05's obligation ids, targeted
gap-fill generation (re-guarded, so gap filling cannot become a back door),
final traceability.

**Output:** `SpecValidationResult`.

### Module 08 — Script generation (`src/m08-script-generation/`)

Approved specifications → Playwright JavaScript, organised as
`tests/<module-slug>/<feature-slug>.spec.js`.

The deterministic emitter is the default even when an LLM is configured: by
this point every locator is resolved, so a model adds variance without adding
information. The LLM path exists and is validated identically.

Emits: spec files, `playwright.config.js`, `package.json`, `helpers/auth.js`
(only when a feature enforces access control), `helpers/common.js`,
`fixtures/test-data.js`, `README.md`. Conditional emission — nothing claims
capability the tests do not have.

**Output:** `ScriptGenerationResult`.

### Module 09 — Script validation (`src/m09-script-validation/`)

Parses the generated code with Babel and runs ten checks:

| Check | Catches |
|---|---|
| `syntax` | Unparseable output |
| `imports` | Missing/unknown imports |
| `test-structure` | Non-async callbacks, missing `{ page }`, unawaited actions |
| `playwright-api` | Nonexistent Page/BrowserContext methods, unknown matchers |
| `locator-evidence` | **Selectors with no source provenance** |
| `assertion-evidence` | Assertions beyond the spec; unverified expectations asserted |
| `spec-alignment` | Missing tests, unapproved extras |
| `step-completeness` | Dropped or reordered steps |
| `hardcoded-assumption` | Absolute URLs, unestablished navigation paths |
| `duplicate-script` | Same test id in two files |
| `safety` | Shell execution, fs writes, embedded credentials, production hosts |

**Correction loop:** bounded by `maxCorrectionAttempts`. A correction is kept
only if it strictly reduces blocking issues — a "fix" trading three criticals
for four is rejected. The correction prompt includes the original specification
precisely so the model cannot satisfy the validator by deleting assertions.

Every report carries explicit Phase 1 limitations.

**Output:** `ScriptValidationResult` + possibly-corrected scripts.

### Module 09b — Test case qualification (`src/m09b-qualification/`)

Consumes Modules 06, 07 and 09's results; re-grades nothing and duplicates no
check. Its only job is turning three independent assessments into one answer
a QA engineer can act on.

```
spec-validation + script-validation + registry
        → semantic-consistency checks (this module's own, see below)
        → VALID / RELEVANT / EXECUTABLE gates, built from M07's checks
          plus the semantic ones
        → status derivation (hard gates — see below)
        → structured review reasons (reasons.ts, 14 codes)
        → QA-decision overlay (qa-review-decisions.json, never baked in)
```

**Semantic consistency (`semantic-consistency.ts`).** Modules 06, 07 and 09
all check a specification against the *implementation*. None asks whether the
specification is coherent *with itself* — and a specification can pass every
evidence check while describing the wrong test entirely. Five deterministic
text/structure checks, not an LLM judging another LLM:

| Check emitted | Catches |
|---|---|
| `title-action-alignment` | a title claiming delete/cancel with no step performing it; a title claiming an empty/blank/missing field contradicted by fill steps supplying real values |
| `action-sequence-completeness` | an expected result claiming `request-issued` or `response-status` with no click/press anywhere that could trigger it |
| `positive-scenario-data-validity` | a `positive` scenario whose own fill values violate a constraint the implementation declares on that same field (required blank, over `max_length`, under `min_length`, failing `pattern`) — such a test fails on a validation rejection rather than verifying success |

Deliberately conservative: the data-validity check runs only for
`test_type === 'positive'` (a negative or boundary test violating a
constraint is the entire point), and only against constraints source actually
declares. Two false positives were found by running these against real output
and fixed — a quoted permission name (`"employee.delete"`) read as a delete
claim, and a UI-presence smoke check that legitimately names a feature
without performing it.

**Gate assignment** — which check belongs to which dimension:

| Gate | Checks |
|---|---|
| **Valid** | `feature-exists-in-registry`, `evidence-references-resolve`, `expected-results-supported`, `has-verifiable-outcome`, `validation-rules-belong-to-feature`, `no-unsupported-business-rules`, `authorization-claim-supported`, `classification-policy`, `title-action-alignment`, `action-sequence-completeness`, `positive-scenario-data-validity` |
| **Relevant** | `not-duplicate`, `scenario-relevant`, `obligation-not-redundant` |
| **Executable** | `targets-exist-in-implementation`, `preconditions-achievable` |

**Status derivation is hard-gated, not scored:**

```
!valid.passed                      → rejected
duplicate_of set                   → duplicate
!relevant.passed (critical)        → rejected
spec_validation_status=='rejected' → rejected
!executable.passed                 → needs-review   (not rejected — an
                                                       executability problem
                                                       is a review matter,
                                                       matching M07's own
                                                       'major' severity choice)
spec_validation_status=='approved' → qualified
else                                → needs-review
```

**Script validation deliberately does not participate in these gates.** A
rejected script never downgrades a qualified specification, and an approved
script never upgrades an unsupported one — `script_validation_status` is
reported alongside `status`, never folded into it. This is the literal
reading of the architecture's own example: "Specification qualified + script
needs review → specification qualified, script requires review."

**Two signals are pulled directly from other modules' existing output,
nothing new computed:** a feature in a module below 0.55 confidence (Module
03's own low-confidence threshold) gets a `FEATURE_OWNERSHIP_UNCERTAIN`
reason; a feature whose `api_calls` resolve to an `api_binding` with
`resolution !== 'resolved'` gets a `BACKEND_FLOW_UNRESOLVED` reason naming the
actual unresolved endpoint.

**Guardrail-rejected scenarios are not simply absent.** Scenarios Module 06's
guardrails rejected before Module 07 ever saw them never became test cases,
but a QA engineer auditing "what was rejected and why" needs them, so they
appear in the qualification report with `status: 'rejected'` and reasons built
from the original `GuardrailFinding`.

**Output:** `QualificationResult` — see §4.6.

### Module 10 — Traceability (`src/m10-traceability/`)

Per approved specification: is there a script, does it implement every step,
does it implement every evidence-backed assertion?

Step representation is counted by extracting the *specific test block's* body
via brace matching (skipping past the `({ page })` destructuring), so a file
with five tests does not credit one test's steps to another.

Reports missing scripts, partial mappings, unapproved extras, duplicate
coverage, and per-feature behaviour/validation coverage — with an explicit
disclaimer that this is scenario coverage, not code coverage.

**Output:** `TraceabilityResult`.

### Module 11 — Packaging (`src/m11-packaging/`)

Assembles the deliverable. Rejected scripts are withheld (they would break the
suite); review-flagged scripts ship flagged.

Writes `features/**/*.feature`, the six JSON reports, a self-contained themed
HTML report, and run-level reports (security, repository manifest, technology,
analysis diagnostics).

### Module 12 — Security & governance (`src/m12-security/`)

- **Secrets** (`secrets.ts`): 12 rule families, placeholder suppression,
  value masking, redaction applied at the last point before content can leave
- **Prompt injection** (`prompt-safety.ts`): 11 patterns neutralised in place
  (not deleted — removal would change what the model sees about the
  implementation); all repository content fenced as untrusted data
- **Generated-code safety**: shell execution, fs writes, `eval`, external URLs,
  embedded credentials, production hosts
- **Audit** (`audit.ts`): `SecurityContext` collects findings and events; every
  run emits `security-report.json` including the LLM data policy actually in
  force

---

## 6. LLM integration

### 6.1 Layering

```
Module 06/07/08/09
       │  completeStructured(request, zodSchema)
       ▼
   LlmClient            schema validation · repair retry · budget · usage
       │  complete(request, signal)
       ▼
  ProviderAdapter       Gemini │ Groq │ Anthropic │ OpenAI │ local
```

`LlmClient` enforces, for every call regardless of provider:

- **Schema validation.** A response that does not satisfy its zod schema is a
  failed call. The model is re-prompted with its own output and the specific
  validation errors, bounded by `maxRetries`.
- **Budget.** Checked before each call against `maxTotalTokens` and
  `maxCostUsd`. On exhaustion the pipeline degrades to the deterministic
  engine rather than stopping or overspending.
- **Pacing.** Both request-rate and token-rate gates, per §6.2b.
- **Tiered backoff.** Capacity rejections (429/503/quota) back off
  4s→8s→16s→32s capped at 45 s; transport failures use 1s→2s→4s capped at 8 s.
  A server-supplied `retryDelay`/`Retry-After` overrides both. After a capacity
  error the pacing window is pushed out, so a retry does not immediately
  consume another request from an exhausted budget.
- **Usage accounting.** Per-provider calls, tokens, estimated cost, failures,
  repairs — reported in the run summary.

The repair prompt carries an explicit instruction not to invent content to
satisfy the schema: *"if a required field has no evidence, omit the entire
item rather than fabricating a value."*

### 6.2 Providers

| Provider | Adapter | Key env | Default model | Notes |
|---|---|---|---|---|
| `heuristic` | — (returns `null`) | — | `deterministic-v1` | Deterministic engine; nothing leaves the process |
| `gemini` | `GeminiAdapter` | `GEMINI_API_KEY` | `gemini-3.5-flash-lite` | `responseMimeType: application/json` |
| `groq` | `OpenAiCompatibleAdapter.forGroq` | `GROQ_API_KEY` | `openai/gpt-oss-120b` | Base URL `https://api.groq.com/openai/v1` |
| `anthropic` | `AnthropicAdapter` | `ANTHROPIC_API_KEY` | `claude-sonnet-5` | `@anthropic-ai/sdk` |
| `openai` | `OpenAiCompatibleAdapter.forOpenAi` | `OPENAI_API_KEY` | `gpt-4.1` | `response_format: json_object` |
| `local` | `OpenAiCompatibleAdapter.forLocal` | optional | `local-model` | Ollama / LM Studio / vLLM; `isLocal: true` |

`createLlmClient` returns `null` for `heuristic` deliberately — the heuristic
path is a separate engine, not a fake model, and the distinction is visible in
every report.

**Groq needs no bespoke adapter.** It exposes an OpenAI-compatible endpoint, so
only the base URL and key differ. Its distinguishing property is a tight
*token* ceiling rather than a request ceiling — see §6.2b.

### 6.2a Default-model selection rationale

Defaults are chosen for **free-tier quota**, not raw capability, because the
platform makes roughly one call per feature at ~7,500 tokens each.

- **Gemini** defaults to `-flash-lite` (500 req/day) over standard Flash
  (20 req/day). A 40-feature repository exhausts the latter before it finishes.
- **Groq** defaults to the *largest* model, `openai/gpt-oss-120b`, because all
  three usable Groq models share identical quotas — so there is no quota
  argument for a weaker one, and schema adherence directly reduces repair calls.

Groq's prompt-guard and safeguard models are deliberately **not offered**: they
are safety classifiers (22M–86M parameters), not generative models, and cannot
produce the required JSON.

### 6.2b Rate limiting — two independent gates

`LlmClient` constructor and `waitForSlot(estimatedTokens)`
(`src/llm/provider.ts`).

**Request gate.** Minimum interval derived from `MODEL_RPM_LIMITS`, paced at
**85% of the stated ceiling** — free-tier limits are enforced over a sliding
window, so pacing at exactly the documented rate still produces rejections.

**Token gate.** A rolling 60-second window of actual spend, sourced from
`MODEL_TPM_LIMITS`, also at 85%. Before each call the client forecasts the
cost as `estimateTokens(system + user) + averageOutputTokens`, where the
latter is an exponential moving average of observed responses (seeded at
2,500, updated `0.7·old + 0.3·new`). If the forecast would exceed the window,
it waits until the oldest entry ages out.

Both gates apply; whichever binds first wins.

**Why the token gate exists.** Groq's free tier permits 30 requests/minute but
only 8,000 tokens/minute. A single evidence packet plus its response averages
~7,500 tokens, so the real throughput is about **one call per minute**. Pacing
on RPM alone would issue 30 requests and have almost all rejected.

| Model | RPM | TPM | Binding constraint |
|---|---|---|---|
| `gemini-3.5-flash-lite` | 15 | 250,000 | **RPM** (~4.7 s apart) |
| `openai/gpt-oss-120b` | 30 | 8,000 | **TPM** (~1 call/min) |

### 6.2c Observed free-tier capacity

Measured against a real 44-feature ColdFusion repository that consumed
**403,042 tokens across 54 calls** (~7,464 tokens/call):

| Provider | Daily ceiling | Features per day | Verdict |
|---|---|---|---|
| `gemini-3.5-flash-lite` | 500 req/day | ~500 | Completes the run |
| `groq` / `gpt-oss-120b` | 200,000 tokens/day | **~27** | Exhausts mid-run — remaining features are now blocked, not silently substituted (§6.2d) |

Groq is markedly faster per call (sub-second versus several seconds), so it
suits smaller repositories; Gemini's request budget suits larger ones.

### 6.2d Explicit generation mode and failure classification

**The decision of how scenarios get authored belongs to the QA engineer, and
the platform never changes it mid-run.** `resolveGenerationMode()`
(`src/core/config.ts`) derives `'llm' | 'deterministic'` once, from either an
explicit `generation.mode` or the selected provider (`heuristic` ⇒
deterministic). Everything downstream reads that one value.

**Failure classification** (`src/llm/failures.ts`) maps a thrown provider
error onto one of 14 categories, each carrying `retryable`, `permanent` and
human-readable `guidance`:

```
RATE_LIMIT_EXCEEDED · QUOTA_EXHAUSTED · INVALID_API_KEY · AUTHENTICATION_FAILED
MODEL_UNAVAILABLE · NETWORK_TIMEOUT · NETWORK_ERROR · PROVIDER_UNAVAILABLE
INVALID_JSON_RESPONSE · SCHEMA_VALIDATION_FAILED · RETRY_LIMIT_EXCEEDED
TOKEN_BUDGET_EXHAUSTED · COST_BUDGET_EXHAUSTED · UNKNOWN_PROVIDER_ERROR
```

Two defects surfaced by running this against a real, deliberately invalid
Gemini key (not by a mocked test):

1. **Every failure was reported as `SCHEMA_VALIDATION_FAILED`.** The retry
   loop in `LlmClient.completeStructured` funnels every exhausted attempt
   through one `LlmSchemaError`, which discarded the actual underlying cause.
   Fixed by carrying the last underlying message (`LlmSchemaError.underlying`)
   and checking it — and a new `LlmProviderError` thrown for failures the
   client itself can already classify — before ever concluding "schema
   problem".
2. **Permanent failures were retried anyway**, spending the retry budget (up
   to 3× per feature) confirming something already known. Fixed: `LlmClient`
   now classifies before deciding whether to retry at all, and
   `runTestIntelligence` short-circuits every remaining feature in the run
   once a `permanent: true` failure is confirmed, rather than rediscovering it
   per feature.

**Credential redaction** (`redactProviderMessage()`) strips vendor key
shapes, bearer tokens, and echoed key/token query parameters before a
provider message is stored or displayed — verified against 0 leaks across 39
real blocked-feature records in a live run.

**Verified live:** a run against a 39-feature repository with an invalid
Gemini key produced 39 `INVALID_API_KEY` blocks, **zero** specifications, and
exactly **one** provider call total (not 117) — confirming both the
block-don't-substitute behaviour and the permanent-failure short-circuit.

### 6.3 Prompts

Four templates, all in version control:

| Template | File | Purpose |
|---|---|---|
| `scenario-generation` | `m06/prompts.ts` | Explore situations → Gherkin scenarios |
| `coverage-gap-fill` | `m06/prompts.ts` | Targeted generation for a specific gap |
| `script-generation` | `m08/prompts.ts` | Specifications → Playwright JS |
| `script-correction` | `m08/prompts.ts` | Repair loop |

**Scenario system prompt structure** (`SCENARIO_SYSTEM_PROMPT`):

1. *What good work looks like* — contrasts field-level tests against
   situational ones, with concrete examples
2. *The eight categories* to explore
3. **The central distinction** — situation reachability vs outcome
   establishment, with a worked example
4. *Classification* — five levels, and the statement that exploratory output
   is valuable rather than a failure
5. *Eleven hard rules* — fields, actions, validation, business rules,
   evidence-backed outcomes, navigation, states, cross-feature, unknowns,
   citations, budget
6. *Gherkin* formatting
7. *Declining* is correct
8. *Output* — JSON only

**User prompt** = fenced evidence packet + candidate situations grouped by
category (each stating whether its outcome is established) + schema.

Candidate situations are given as **leads, not a finished list** — the model
sees which categories are reachable and which outcomes are known, and is free
to find what the probes missed.

**Script-generation prompt** hands the model *resolved locator expressions*
rather than source code. It never decides what selector to use, which removes
the largest source of broken generated tests.

**Correction prompt** includes the original specification alongside the broken
code, plus an explicit rule: *do not delete an assertion to make validation
pass.*

---

## 7. Scenario Exploration Engine

`src/m06-test-intelligence/exploration.ts` (609 lines).

Eight probes, each returning `ExploredSituation[]`:

```ts
interface ExploredSituation {
  situation_id: string;
  category: ScenarioCategory;
  premise: string;              // what the user does or encounters
  derivation: string;           // why evidence says it is reachable
  evidence_refs: string[];
  outcome_known: boolean;       // ← the honest bit
  known_outcome?: string;
  open_question?: string;
  covers_validations: string[];
  involved_feature_ids: string[];
  runtime_setup?: RuntimeSetup;
  importance: number;
}
```

| Probe | Derives situations from | Outcome known when |
|---|---|---|
| `normal-workflow` | Inputs + submit control + write endpoint | A non-dynamic endpoint was traced |
| `alternative-workflow` | Cancel control; required vs optional split; multiple entry points | Rarely — cancel semantics are seldom declared |
| `negative` | Each verified validation rule | Always (the rule *is* the outcome evidence) |
| `edge-case` | maxLength; submit+write endpoint; required rules; auth | Boundaries: yes. Double-submit: only if a uniqueness rule exists |
| `cross-feature` | Features sharing a database entity | Create→read: partly. Delete→read: never (cascade is schema-level) |
| `permission` | Auth checks, named roles | Never — what a guard *does* on failure is rarely visible |
| `state-transition` | `StateModel.states` | Declared transitions: yes. Illegal moves: only if `transitions_known` |
| `failure-recovery` | Submit control + write endpoint | Never — error handling was not found |

### Runtime conditions

Five conditions Playwright can genuinely create, so these are real tests rather
than descriptions:

| `RuntimeSetup.kind` | Emitted code |
|---|---|
| `abort-request` | `page.route(…, route => route.abort('failed'))` |
| `delay-request` | `page.route(…, async route => { await delay; route.continue() })` |
| `error-response` | `page.route(…, route => route.fulfill({ status: 500, … }))` |
| `anonymous-session` | `page.context().clearCookies()` / `clearPermissions()` |
| `clear-session` | cookies + storage cleared *between* fill and submit |

Interception is emitted before any navigation — a route registered after
`goto()` never sees the requests that page load already issued.

---

## 8. Gherkin

`src/m06-test-intelligence/gherkin.ts` (276 lines).

Used as an **intermediate artifact**. No Cucumber runtime is introduced: the
platform generates Gherkin, validates *that*, then translates it to plain
Playwright JavaScript.

Two reasons it earns its place:

- **Structure.** A scenario is a situation (preconditions / actions /
  outcomes), not a list of clicks. That framing is what makes exploration
  across workflows, state transitions and cross-feature interactions possible.
- **Reviewability.** A QA lead can read a `.feature` file and say "that's
  wrong — the department isn't reassigned, it's blocked". They cannot do that
  with a Playwright script. Since the platform depends on humans resolving what
  evidence could not establish, the reviewable artifact is load-bearing.

**One convention beyond standard Gherkin:** a `Then` step whose outcome is not
evidence-backed renders with an inline `# [NOT ESTABLISHED]` marker, so an
unverified expectation can never be mistaken for a requirement by someone
skimming.

```gherkin
@failure-recovery @exploratory @needs-confirmation @high
Scenario: The network fails while the submission is in flight
    Given /employees/new is reachable
    And the network fails for the submission request
    When the user enters "Test Name" in "employeeName"
    And the user clicks "Save Employee"
    Then the application's response is observed and recorded   # [NOT ESTABLISHED]
```

Tags are generated: `@<category> @<classification>`, plus
`@needs-confirmation` for exploratory and partially-supported scenarios, plus
priority. This makes `--grep-invert @exploratory` a working filter for
"established behaviour only".

Gherkin is also embedded as a block comment above each generated test.

---

## 8b. Testing disciplines

`src/m06-test-intelligence/disciplines.ts` (213 lines).

A separate axis from `ScenarioCategory`. Category answers *"what situation is
this?"*; discipline answers *"what kind of testing is this?"*. One scenario is
usually several at once — signing in with a wrong password is functional,
security and role-based-access simultaneously — so this is a set, not an enum.

| Discipline | Derived when |
|---|---|
| `functional` | Drives the feature and checks an outcome |
| `end-to-end` | Spans features, or walks a complete flow reaching the data layer |
| `role-based-access` | An access restriction exists in source AND the scenario exercises it |
| `ui-ux` | Asserts on element visibility or state |
| `api` | Asserts on a request to a traced endpoint |
| `security` | Exercises an access control or a server/data-layer validation rule |
| `regression` | Classification is implementation-backed or requirement-backed |

Three design decisions:

**Derived, never declared.** The model may suggest disciplines, but they are
recomputed from the finished scenario's structure. A declared discipline the
scenario does not perform is dropped — so "we have security tests" cannot be
claimed loosely.

**Security requires evidence of a control.** Static analysis can establish that
a control *exists* and that a test exercises it. It cannot establish that an
application is *vulnerable*. The prompt forbids probing for a weakness the
packet gives no evidence of: a fabricated security finding has real
consequences and is worse than no test.

**Regression excludes exploratory.** An exploratory test asserts nothing, so
re-running it can never reveal that something broke. Including them would make
the suite look stronger than it is.

`applicableDisciplines()` reports which disciplines a feature *could* support
and why the others cannot. A feature with no auth check has no
role-based-access gap — it has no access control to test, and reporting a gap
would push someone to write a test for a rule that does not exist.

Disciplines become Gherkin tags, so the delivered package supports:

```bash
npx playwright test --grep @security
npx playwright test --grep-invert @exploratory
```

## 9. Guardrails

### Module 06 — ten deterministic checks (`guardrails.ts`)

| # | Check | Severity when failed |
|---|---|---|
| 1 | Feature exists in the packet allow-list | critical |
| 2 | Cited evidence ids and rule ids resolve | critical |
| 3 | Expected results supported per observable kind | critical |
| 4 | Feasibility (reachable page, resolvable elements, observable outcome) | major |
| 5 | UI/API alignment — every target exists in source | critical |
| 6 | Semantic deduplication | major |
| 7 | Invented business rules (6 pattern families) | critical |
| 8 | Known-unknown violations | critical |
| 9 | Classification honesty | critical |
| 10 | Cross-feature claims (relationship + cascade assertions) | critical |

**Scoring.** Six weighted dimensions summing to 1.0, producing 0–100 and a
band. The architectural rule is enforced structurally: `assessQuality` bands on
`critical_failures` *before* it looks at the score, so a weighted score can
never override a critical failure.

**Deduplication** is semantic, not textual — it compares feature id, normalised
action+target+value-class sequences, and outcome observables. "Create employee
successfully" and "Save a new employee" collapse; a boundary test and a
positive test with identical steps do not.

### Module 09 — code-level checks

See §5. The decisive one is `locator-evidence`: every locator in the generated
script must correspond to one derived from source, compared on a canonical
form with a relaxed fallback.

---

## 9b. Test case qualification

See §5's Module 09b entry and §4.6 for the data model. Summarised here because
it is the one place in the pipeline that sits across three modules' output at
once:

| Reason code | Derived from |
|---|---|
| `OUTCOME_NOT_ESTABLISHED` | M07 `has-verifiable-outcome` / `classification-policy` |
| `ASSERTION_NOT_SUPPORTED` | M07 `expected-results-supported` / `no-unsupported-business-rules` |
| `LOCATOR_UNRESOLVED` | M07 `targets-exist-in-implementation` |
| `PRECONDITION_UNVERIFIED` | M07 `preconditions-achievable` (non-auth message) |
| `AUTH_REQUIREMENT_UNKNOWN` | M07 `preconditions-achievable` (auth-specific message) |
| `SOURCE_ANALYSIS_INCOMPLETE` | M07 `feature-exists-in-registry` / `evidence-references-resolve` / `validation-rules-belong-to-feature` |
| `DUPLICATE_CANDIDATE` | M07 `not-duplicate` |
| `SCENARIO_NOT_RELEVANT` | M07 `scenario-relevant` — added beyond the architecture's original 12 codes because this check had no home among them |
| `SCRIPT_VALIDATION_FAILED` | M09's `ScriptValidationIssue[]`, critical/major only |
| `FEATURE_OWNERSHIP_UNCERTAIN` | M03's own module confidence, < 0.55 |
| `BACKEND_FLOW_UNRESOLVED` | M05's `api_bindings`, `resolution !== 'resolved'` |
| `CROSS_MODULE_LINK_MISSING` | Not currently emitted — no M07 check exists yet to derive it from. Left unimplemented rather than invented |
| `GHERKIN_SPEC_INCONSISTENT` | Not currently emitted — same reasoning |

The last two are stated rather than silently absent: adding a check to
produce them would be expanding Module 07's validation surface, which is out
of this module's remit (§6.1: *consume* existing mechanisms' results, don't
compete with them).

---

## 10. Configuration

`PlatformConfig` (`src/core/config.ts`), snapshotted into every run manifest.

```jsonc
{
  "workspaceDir": "runs",
  "ingestion": {
    "maxFileSizeBytes": 1500000,
    "maxFiles": 50000,
    "excludeGlobs": [],
    "includeExistingTests": false
  },
  "analysis": {
    "maxFilesPerModule": 2000,
    "maxFlowDepth": 8,
    "enablePythonAst": true,
    "externalParserTimeoutMs": 15000
  },
  "testIntelligence": {
    "scenarioBudgetPerFeature": 8,
    "minTestability": "limited",
    "emitExploratoryItems": true,
    "maxExcerptLinesPerPacket": 240,
    "weights": {
      "feature_existence": 0.20,
      "implementation_evidence": 0.25,
      "expected_result_correctness": 0.20,
      "feasibility": 0.15,
      "ui_api_alignment": 0.10,
      "non_duplication": 0.10
    },
    "acceptThreshold": 90,
    "reviewThreshold": 75,
    "investigateThreshold": 50
  },
  "scriptGeneration": {
    "maxCorrectionAttempts": 2,
    "softAssertUnverified": true
  },
  "llm": {
    "provider": "heuristic",
    "model": "deterministic-v1",
    "temperature": 0.1,
    "maxOutputTokens": 8000,
    "maxTotalTokens": 2000000,
    "maxCostUsd": 25,
    "requestTimeoutMs": 120000,
    "maxRetries": 3
  },
  "generation": {
    "mode": undefined,                        // derived from llm.provider if unset
    "allowSilentFallback": false,              // see §6.2d — off by default, deliberately
    "deterministicFeatureIds": [],             // QA-chosen per-feature overrides
    "skippedFeatureIds": []
  },
  "security": {
    "redactSecrets": true,
    "offlineOnly": false,
    "neutralizePromptInjection": true,
    "auditLog": true
  }
}
```

Validated at load: weights must sum to 1.0; thresholds must be strictly
ordered; `offlineOnly` is incompatible with a remote provider.

**Scenario budget** is not a fixed number. The configured value is a baseline
adjusted per feature by validation count (floor), risk (bonus) and limited
evidence (penalty), clamped to 1–20.

---

## 11. CLI

```
uatp ui                    Start the local web interface (port 4000)
uatp generate [source]     Full pipeline (default command)
uatp analyze <source>      Stop after the registry — discovery only
uatp doctor                Pre-flight: credentials, parsers, configuration
uatp init-env              Write a .env template for API keys
uatp init-config           Write a default config file
uatp runs                  List previous runs
uatp show [runId]          Show a run summary
uatp stages                List pipeline stages
```

Key flags: `--provider`, `--model`, `--api-key-env`, `--base-url`, `--app-url`,
`--budget`, `--max-tokens`, `--max-cost`, `--min-testability`, `--llm-code`,
`--offline`, `--include-tests`, `--exclude`, `--module-overrides`, `--resume`,
`--from`, `--until`, `--log-level`, `--token-env`, `--branch`,
`--generation-mode <llm|deterministic>`, `--allow-silent-fallback` (off by
default — see §6.2d before turning it on).

Credentials are accepted only as environment variable *names*, never values —
nothing sensitive reaches shell history or the process list.

### Credential loading

`src/core/env.ts` loads `.env` from the project root (searching upward up to
six levels) before any command parses its options. Two rules:

1. **A variable already set in the real environment always wins.** CI and
   container secrets must not be silently overridden by a stray `.env` left in
   a working copy.
2. **Values are never logged.** The loader reports which *keys* it applied;
   `doctor` reports a key's length, never any part of it.

An empty `KEY=` is treated as the template placeholder and skipped, so a
freshly generated `.env` does not report a key as "loaded" while every check
for it fails.

`.env` is git-ignored by the repository's root `.gitignore`, alongside `runs/`
— which can contain excerpts of whatever repository was analysed.

---

## 11b. Web interface

`src/ui/` (4,787 lines — 1,908 TypeScript server/API, 2,879 frontend).
Started with `uatp ui`; opens on
`http://localhost:4000`.

### Architecture

```
browser (vanilla JS, no build step)
   │  fetch /api/*          ·  EventSource /api/jobs/:id/events
   ▼
server.ts        Node http — routing, SSE, static assets, same-origin guard
   ├── runs-api.ts     read layer over run artifacts
   └── job-runner.ts   in-process pipeline execution + event stream
```

**No framework, no build step.** Routing is a hash router; views are functions
returning HTML strings. The data is read-only JSON from a pipeline that already
did the hard work, so the complexity a framework manages — shared mutable
state, fine-grained reactivity — is not present. `npm run build` copies three
files.

**No database.** `runs-api.ts` reshapes the same stage artifacts the CLI reads,
so the UI and the CLI can never disagree.

**Runs execute in-process**, not in a child process, so the UI observes exactly
the code path the CLI does. The honest trade: a CPU-heavy stage blocks the
event loop, so progress arrives in bursts at stage boundaries rather than
smoothly. Stage-level granularity is what a user needs; this would not be
acceptable for a multi-user server, which this is not.

### Endpoints

| Method | Path | Returns |
|---|---|---|
| GET | `/api/meta` | version, stages, available providers, busy flag |
| GET | `/api/sources` | projects available to analyse (examples + recent) |
| GET | `/api/runs` | run summary cards |
| POST | `/api/runs` | starts a run, returns a job id |
| DELETE | `/api/runs/:id` | deletes a run and its artifacts |
| GET | `/api/runs/:id` | overview: counts, stack, modules, submodule totals, qualification summary |
| GET | `/api/runs/:id/features` | discovered features |
| GET | `/api/runs/:id/features/:fid` | full feature detail with evidence |
| GET | `/api/runs/:id/tests` | specifications with Gherkin, disciplines and per-test qualification |
| GET | `/api/runs/:id/rejected` | scenarios refused, with reasons |
| GET | `/api/runs/:id/scripts` | generated code + validation reports |
| GET | `/api/runs/:id/feature-files` | the `.feature` files |
| GET | `/api/runs/:id/traceability` | spec-to-script mapping |
| GET | `/api/runs/:id/qualifications` | VALID/RELEVANT/EXECUTABLE gates, reasons, QA state per test case |
| POST | `/api/runs/:id/qualifications/:testId/decision` | record a QA review decision — writes `qa-review-decisions.json`, never the pipeline artifact |
| GET | `/api/runs/:id/module-catalogue` | Project → Module → Submodule → Feature → Test case, every count a sum of what's underneath it |
| GET | `/api/runs/:id/qa-review-queue` | flat, prioritised list of every `needs-review` test case across all modules |
| POST | `/api/source/probe` | probes a source (local path, zip, or git URL/credential) without cloning — returns branches + default branch, or a classified error |
| GET | `/api/runs/:id/gaps` | coverage gaps |
| GET | `/api/runs/:id/questions` | open questions |
| GET | `/api/runs/:id/diagnostics` | incomplete extraction, skipped files |
| GET | `/api/runs/:id/source` | **a source excerpt — evidence drill-down** |
| GET | `/api/runs/:id/download` | the package as a zip |
| GET | `/api/jobs/:id/events` | SSE progress stream |

### Connect-to-source flow

The "New analysis" form no longer accepts a source string at face value — it
must be **confirmed** via `/api/source/probe` before the run can start.
Submitting while unconfirmed is refused client-side with an explicit message,
not a silent no-op.

```
user enters source → Connect → POST /api/source/probe
   │
   ├─ local path / zip           → confirmed instantly, no network
   ├─ git URL, branches resolved → branch picker (defaults to the remote's
   │                                default branch; any branch selectable)
   ├─ classified failure requiring
   │  credentials (AUTH_REQUIRED)  → credential modal: host (auto-detected
   │                                 or overridable, for self-hosted
   │                                 instances), username, token — titled
   │                                 explicitly as "this source needs
   │                                 permission to access" rather than a
   │                                 generic error
   └─ any other classified failure → error card: human title, plain-language
                                      message, guidance, and the raw
                                      technical detail behind a collapsed
                                      <details> rather than inline
```

A credential entered here is **session-only** — held in page state for the
run's submission payload, never written to disk, never logged. The same
classification used here (`source-errors.ts`) is also what a failed *actual*
clone (not just the probe) reports back, so a probe success does not
guarantee the subsequent real clone cannot still fail for an unrelated reason
(e.g. the remote going down between probe and clone) — that failure path
reuses the identical error-card rendering.

### Module-centric review UI

Built on top of `module-catalogue.ts` (Module 11b: `buildModuleTestCatalogue`,
`buildQaReviewQueue`), which re-derives every count from the qualification
artifact rather than inventing a second tally:

- **Modules tab** — Project → Module → Submodule → Feature → Test case, each
  level showing a qualification breakdown (qualified / needs-review /
  rejected / duplicate) that is always the sum of the level beneath it.
  Module detail groups its features by submodule, with an "other features"
  section for anything that resolved to the module but not a specific
  submodule.
- **QA Review Queue tab** — a flat, cross-module list of every `needs-review`
  test case, sorted by priority then reason count, each row opening the same
  test-case detail drawer used by the Tests tab.
- **Test-case detail drawer** — extended with a qualification section (the
  three gates, their pass/fail state and critical failures, plus every
  structured reason: code, severity, detail, missing evidence, suggested
  investigation, resolution criteria) and a QA review form (notes +
  Confirm/Reject/Defer/Under-review, posting to the decision endpoint above).
  A decision recorded against one automated finding that a later recompute
  changed is shown with a `stale` badge — the old decision is never silently
  dropped or treated as still-current without saying so.

### Evidence drill-down

The endpoint that justifies building a UI at all. Any evidence reference in any
view is clickable; clicking opens the real source file with the exact line
range highlighted.

Guarded three ways: the run id must match the generated-id pattern, the
resolved path must stay inside the analysed repository root, and the file must
appear in that run's inventory. A read endpoint accepting arbitrary paths is
not something to leave running on localhost regardless of how narrow the
audience is.

### Security posture

Binds to `127.0.0.1` with **no authentication** — it is a local developer tool.
`--host` beyond localhost requires `--allow-remote`, because binding wider
exposes read access to every analysed repository plus the ability to start
runs. Cross-origin requests are refused; no CORS headers are emitted.

### Visual design

The palette encodes the platform's central distinction. `implementation-backed`
(green) and `exploratory` (purple) are never styled alike, and `[NOT
ESTABLISHED]` markers are always visually distinct. A reader skimming must not
be able to mistake a question for a requirement.

Light theme by default (white surfaces, `#1a56db` blue, near-black text); dark
is opt-in and remembered. Responsive at 1000 / 760 / 520px.

## 12. APIs

Beyond the UI's HTTP surface (§11b), the platform is a CLI plus a programmatic
entry point:

```ts
import { runPipeline } from './pipeline';
import { loadConfig } from './core/config';
import { createLogger } from './core/logger';

const result = await runPipeline({
  source: './path/to/app',
  config: loadConfig(),
  logger: createLogger('info'),
});
// result.runId, result.store, result.summary, result.completedStages
```

Individual stages are exported and independently callable
(`runIngestion`, `runTechnologyDetection`, `runModuleIdentification`,
`runCodeAnalysis`, `runFunctionalityRegistry`, `runTestIntelligence`,
`runSpecValidation`, `runScriptGeneration`, `runScriptValidation`,
`runQualification`, `runTraceability`, `runPackaging`).

---

## 13. Database schemas

**The platform uses no database.** All state is filesystem JSON under
`runs/<run-id>/`. This is deliberate for Phase 1: artifacts are diffable,
inspectable without tooling, and trivially resumable.

The platform *reads* database schemas from analysed applications. The SQL
extractor converts DDL into validation rules:

| DDL construct | Produces |
|---|---|
| `NOT NULL` without `DEFAULT` | `required` rule |
| `VARCHAR(n)` / `CHAR(n)` | `length` rule with `max: n` |
| `UNIQUE` (column or table level) | `uniqueness` rule |
| `CHECK (x IN (…))` | `enum` rule → feeds `StateModel.states` |
| `CHECK (other)` | `custom` rule |
| `CREATE TABLE` | `DbOperation` recording the entity |
| `ALTER TABLE … ADD CONSTRAINT` | `uniqueness` / `custom` rule |

Each rule carries its `entity` (table), which Module 05 uses to work out which
features touch which data — the basis for cross-feature exploration.

ORM models are also read: Django field declarations (`null`, `blank`,
`max_length`, `unique`, `EmailField`), JPA/Hibernate annotations, EF Core
`DbSet<T>`, Eloquent models.

---

## 14. Workflows

### 14.1 Full generation

```bash
npm run build
node dist/cli/index.js generate ./examples/sample-hrms
```

Stage by stage: acquire → inventory → detect technologies → cluster modules
into a Module → Submodule hierarchy → extract per file → trace flows →
assemble registry → filter by testability → build packet → explore situations
→ generate scenarios (LLM or deterministic, per the resolved generation mode)
→ guard → validate independently → fill gaps → emit Playwright → validate
statically → correct → **qualify** (VALID/RELEVANT/EXECUTABLE gates + review
reasons) → map traceability → package.

### 14.2 Discovery only

```bash
node dist/cli/index.js analyze ./app
```

Stops after Module 05. The right first command against an unfamiliar
repository: see what was found before spending tokens on it. Prints modules,
feature testability distribution and recorded unknowns.

### 14.3 Resume

```bash
node dist/cli/index.js generate --resume                    # latest run
node dist/cli/index.js generate --resume run_… --from registry
```

Completed stages are rehydrated from their artifacts rather than re-derived, so
downstream stages see exactly the bytes that were validated.

### 14.4 Offline

```bash
node dist/cli/index.js generate ./app --offline
```

Refuses any provider that would transmit source. The deterministic engine
produces the full pipeline output.

### 14.5 Using the generated package

```bash
cd runs/<run-id>/playwright-output
npm install && npx playwright install --with-deps chromium
export PLAYWRIGHT_BASE_URL=http://localhost:3000

npx playwright test                              # everything
npx playwright test --grep-invert @exploratory   # established behaviour only
npx playwright test --grep @edge-case            # one category
```

---

## 15. Output structure

```
runs/<run-id>/
├── run-manifest.json              Stage status, timings, config snapshot
├── source/                        Cloned or extracted repository
├── artifacts/                     One JSON per stage (§4.2)
├── reports/
│   ├── summary.html               Self-contained, theme-aware
│   ├── summary.json
│   ├── security-report.json       Secrets, injection, withheld files, audit
│   ├── repository-manifest.json   Every file scanned AND skipped
│   ├── technology-report.json
│   └── analysis-diagnostics.json  Where extraction was incomplete
└── playwright-output/             ← the deliverable
    ├── package.json
    ├── playwright.config.js
    ├── README.md
    ├── .gitignore
    ├── tests/<module>/<feature>.spec.js
    ├── features/<module>/<feature>.feature
    ├── helpers/auth.js, common.js
    ├── fixtures/test-data.js
    └── reports/
        ├── test-cases.json         Full provenance per test
        ├── open-questions.json     What this run could not determine
        ├── validation-report.json  Accept/reject rationale, all three stages
        ├── traceability-report.json
        ├── coverage-gaps.json
        ├── evidence-index.json     Feature → source evidence
        └── generation-report.json  Per-feature provenance: model-written vs
                                     deterministic vs blocked, and why (§4.7)
```

`artifacts/` additionally carries `09b-qualification.json` (§4.6) and, once a
QA decision has been recorded through the UI, `qa-review-decisions.json` —
the latter is never written by the pipeline itself.

---

## 16. Verification performed

Against `examples/sample-hrms` (React + ColdFusion + Python + SQL, 11 files):

| Check | Result |
|---|---|
| Pipeline completes, exit 0 | ✅ |
| Technologies detected | 15 across 4 scopes |
| Modules identified | 2, spanning 3 languages |
| Features discovered | 8 |
| Specifications approved | 34 |
| Scripts generated | 6 files |
| Script validation | 6 approved, 0 review, 0 rejected |
| Traceability | 34/34 fully mapped |
| **`npx playwright test --list`** | **34 tests collected in 6 files** |
| `--grep-invert @exploratory` | 11 tests (the implementation-backed subset) |

The Playwright collection check is the strongest available Phase 1 verification:
it proves the generated code parses, imports correctly, and registers with the
real test runner.

Not verified: that the tests pass against a running application. That requires
a deployed instance and is Phase 2 scope.

### Since the master prompt — module discovery, generation mode, qualification

Verified against a real 57-file ColdFusion repository (Halloween Shop) and a
dedicated 13-test suite (`module-discovery.test.ts`):

| Check | Before | After |
|---|---|---|
| Modules discovered | 1 | 16 |
| Submodules | 0 | 28 |
| Largest module | 57 files | 23 files |
| Reported confidence (largest module) | 0.97 | 0.69–0.87, inversely tracking merge count |
| Module relationships recorded | 0 | 18 |

Verified live with a deliberately invalid Gemini API key (39-feature run):

| Check | Result |
|---|---|
| Specifications produced | **0** (all 39 features blocked, none substituted) |
| Failure category | `INVALID_API_KEY` on all 39 — correctly classified, not `SCHEMA_VALIDATION_FAILED` |
| Provider calls made | **1** (permanent-failure short-circuit, not 39 or 117) |
| Credential leakage across 39 blocked-feature messages | **0** |

Verified against the same repository's deterministic-mode artifacts for the
qualification engine:

| Check | Result |
|---|---|
| Qualification counts vs. ground truth | 39 qualified + 56 needs-review + 20 rejected + 29 duplicate = 144, exactly matching `07-spec-validation.json`'s total specification count |
| Script-independence (rejected script, qualified spec) | Verified: spec stays `qualified`, script stays `rejected`, both reported |
| QA decision round-trip through the live UI | Verified: posted, re-fetched, correct; found and fixed a real bug where the UI read a stale snapshot instead of overlaying the decision at read time |
| Automated tests (qualification + generation-mode + failures + module discovery) | 66 of 66 passing |

A corrected defect from this phase: source files edited via PowerShell
`Get-Content`/`Set-Content` had several non-ASCII characters (em-dashes,
arrows, UI emoji) silently mis-encoded through the system codepage. Found from
a user screenshot, fixed across 7 affected files by reversing the exact
corruption path per distinct sequence (11 found), and verified clean by an
automated full-UTF-8-round-trip scan rather than by eye.
