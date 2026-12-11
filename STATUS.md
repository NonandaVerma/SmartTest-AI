# Implementation Status

An honest account of what is built, what is partial, and what is not there.

A platform whose central claim is "we do not overstate what we know" would be
hard to take seriously if its own documentation overstated what it does. So
this document uses the same standard it applies to generated tests: claims are
backed by something checkable, and gaps are stated rather than omitted.

**Legend**

| | Meaning |
|---|---|
| ✅ **Working** | Implemented, exercised end-to-end, verified against the sample application |
| 🟡 **Partial** | Implemented and functional, with stated limits on coverage or depth |
| 🔵 **Implemented, unexercised** | Code complete, but not triggered by the sample — correctness not demonstrated |
| ⚪ **Placeholder** | Structure exists, behaviour is minimal |
| ❌ **Not implemented** | Deliberately out of Phase 1 scope |

**Nothing in this codebase is mocked or stubbed.** There are no fake return
values, no `TODO: implement`, no hard-coded sample outputs. Where a capability
is weaker than ideal, it is weaker *in a stated way*, not simulated.

---

## Verification basis

Everything marked ✅ was exercised by this run:

```
node dist/cli/index.js generate ./examples/sample-hrms --provider heuristic
```

against a 4-technology fixture (React + ColdFusion + Python + SQL), producing:

- 8 features across 2 modules
- 34 approved specifications, 34/34 traced to scripts
- 6 spec files, all passing static validation
- **`npx playwright test --list` → 34 tests collected in 6 files**

The last line matters most: the real Playwright runner parses, imports and
registers the generated code. That is the strongest verification possible
without a deployed application.

**Not verified anywhere:** that generated tests *pass* against a running
application. That is Phase 2.

---

## 1. Pipeline stages

| Stage | Status | Notes |
|---|---|---|
| 01 Ingestion | ✅ Working | Local dir + zip verified. Git clone **verified against a real private self-hosted GitLab repo**, including page-URL parsing, branch probe and the credential path — see §6 |
| 02 Technology detection | ✅ Working | 15 technologies, 4 scopes, confidence + evidence |
| 03 Module identification | ✅ Working | Verified against a real 57-file ColdFusion repository that previously collapsed into one module at a false 0.97 confidence — see §11. Now assembles a Module → Submodule hierarchy and discounts structural tokens/shared layout, measured rather than hardcoded |
| 04 Deep source analysis | ✅ Working | 7 extractors, flow tracing |
| 05 Functionality registry | ✅ Working | 8 features with per-layer coverage, plus **coverage obligations** — the evidenced testable behaviours generation is driven by, and the id space Module 07's gaps reuse |
| 06 Test intelligence | ✅ Working | Exploration → Gherkin → guardrails, now driven by **coverage obligations rather than a scenario-count target** (zero scenarios is a valid result). LLM-mode failures **block the feature** rather than substituting the deterministic engine — see §7 |
| 07 Spec validation | ✅ Working | Independent re-validation, gap filling, plus claim-level checks: **authorization claims, precondition/state feasibility, obligation redundancy**, and a tightened target-existence match — see §4b |
| 08 Script generation | ✅ Working | Deterministic emitter |
| 09 Script validation | ✅ Working | 10 checks over Babel AST |
| 10 Test case qualification | ✅ Working | Consolidates 06/07/09 into VALID/RELEVANT/EXECUTABLE gates + actionable reasons, plus its own **semantic-consistency checks** (does the specification agree with itself) — see §4b |
| 11 Traceability | ✅ Working | 34/34 mapped |
| 12 Packaging | ✅ Working | Package + 7 reports + HTML |
| — Security | 🟡 Partial | See §5 |

Resume (`--resume`, `--from`, `--until`) ✅ working.

---

## 2. Language extractors

| Extractor | Status | What it does | Known limits |
|---|---|---|---|
| **JavaScript / TypeScript** | ✅ Working | Full Babel AST: JSX elements, handlers, fetch/axios, Express routes, React Router, ORM calls, schema + imperative validations | Dynamic JSX (`{cond && <Input/>}`) partially handled; HOC-wrapped components may not resolve |
| **Markup** (HTML/CFM/JSP/PHP/ERB/Razor) | ✅ Working | Server-tag stripping → DOM parse → elements, forms, inline handlers, inline AJAX | Line mapping is approximate after stripping; deeply nested labels may be missed |
| **SQL** | ✅ Working | CREATE TABLE, column constraints, ALTER TABLE, CHECK → enum states | No stored procedures, triggers, views |
| **ColdFusion** (`.cfc`) | 🟡 Partial | Both tag and script syntax; functions, cfhttp, cfquery, cfthrow, cfargument, auth, ColdBox routes | **Targeted source analysis, not a parser.** Evidence tagged `text-match`. ColdBox routing is convention-derived and marked `inferred` |
| **Python** | ✅ Working | Real CPython `ast` via subprocess: functions, classes, Flask/FastAPI/Django routes, `requests` calls, ORM operations, Django/DRF model field constraints, `raise`-based validations | Requires `python3`/`python` on PATH. Falls back to regex when absent, declared in diagnostics and downgraded in confidence |
| **C# / Java / PHP** | 🟡 Partial | Classes, methods, route attributes/annotations, validation attributes, auth annotations, inline SQL, ORM entities | **Not Roslyn/JDT.** Regex-driven; generics and nested types may confuse brace matching. Evidence tagged `text-match` |
| **Generic fallback** | ✅ Working | Endpoint-ish literals, route shapes, error messages, function declarations | Intentionally weak. All findings `inferred`, confidence ≤ 0.45 |

**Not implemented:** Go, Rust, Ruby, Elixir, Kotlin-specific, Swift, Scala —
these fall through to the generic extractor.

**Python AST bridge — verified.** Confirmed running against Python 3.14 on the
sample: both `.py` files were handled by the `python-ast` extractor with status
`ok`, yielding 2 Flask routes, 11 validation rules (from `raise ValueError`
guards and Django model field declarations) and 3 ORM operations.

The regex fallback path is implemented for machines without a Python
interpreter, and is correctly declared in diagnostics when it engages — but
that path has **not** been exercised here.

---

## 3. Scenario exploration — per category

This is where the honest reporting matters most, because the eight probes are
*all implemented* but not all *fire* on the sample.

| Category | Status | On the sample | Why |
|---|---|---|---|
| `normal-workflow` | ✅ Working | 12 scenarios | — |
| `negative` | ✅ Working | 5 scenarios | One per verified validation rule |
| `edge-case` | ✅ Working | 3 scenarios | Boundary + whitespace + session expiry |
| `permission` | ✅ Working | 6 scenarios | Anonymous access + role denial |
| `failure-recovery` | ✅ Working | 6 scenarios | Network abort + server error |
| `state-transition` | ✅ Working | 2 scenarios | From the SQL `CHECK (status IN …)` constraint |
| `alternative-workflow` | 🔵 Implemented, unexercised | 0 scenarios | Probes fire only with a cancel control, or a required/optional split on a feature whose packet retains both. The sample has no cancel button |
| `cross-feature` | 🔵 Implemented, unexercised | 0 scenarios | Requires **two** features with resolvable shared database entities. On the sample only `Create Employee` resolves to `employees`; `Delete Employee`'s route never binds, so the shared-entity link cannot be established |

The last row is worth being precise about. It is not a bug — it is the
platform correctly declining to claim a relationship it cannot evidence. The
sample's ColdBox routing config is absent, so `DELETE /api/employees/:id` does
not resolve to `EmployeeGateway.deleteById`, and the chain to the `employees`
table is never traced. The gap is recorded in `known_unknowns`.

Cross-feature exploration would fire on a repository where both sides of a
shared entity are traceable. That has not been demonstrated.

---

## 3b. Testing disciplines

Seven disciplines, derived from scenario structure rather than declared.
Verified on the sample (31 tests):

| Discipline | Status | Tests | Notes |
|---|---|---|---|
| `functional` | ✅ Working | 16 | |
| `security` | ✅ Working | 13 | Fires only where an access control or server-side rule exists |
| `regression` | ✅ Working | 11 | Correctly excludes exploratory scenarios |
| `ui-ux` | ✅ Working | 11 | |
| `role-based-access` | ✅ Working | 6 | Requires auth evidence in source |
| `api` | ✅ Working | 4 | Requires a request assertion |
| `end-to-end` | 🔵 Implemented, unexercised | 0 | Needs a cross-feature span or a flow reaching the data layer; neither occurs on the sample (see §8.2) |

| Capability | Status | Notes |
|---|---|---|
| Derived, not declared | ✅ Working | Declared disciplines the scenario does not perform are dropped |
| Security requires evidence of a control | ✅ Working | Prompt forbids probing for unevidenced weaknesses |
| Regression excludes exploratory | ✅ Working | |
| `applicableDisciplines()` | ✅ Working | Reports which disciplines a feature cannot support, and why |
| Gherkin tags | ✅ Working | `--grep @security` works in the delivered package |
| UI filter + overview breakdown | ✅ Working | |

## 3c. Web interface

| Capability | Status | Notes |
|---|---|---|
| Server, routing, static assets | ✅ Working | Node `http`, no framework, no build step |
| Run list / project picker | ✅ Working | Discovers bundled examples and previously analysed sources |
| New analysis form | ✅ Working | Engine picker reflects which keys are actually present |
| Live progress (SSE) | ✅ Working | Stage tracker + streaming log; replays buffer on reconnect |
| Overview / Features / Tests tabs | ✅ Working | |
| **Modules tab** (module-centric review) | ✅ Working | Project → Module → Submodule → Feature → Test case, qualification breakdown at every level, every count a sum of what's underneath it — verified against a real run |
| **QA Review Queue tab** | ✅ Working | Flat, cross-module, priority-sorted list of every `needs-review` case; opens the same test-case drawer as the Tests tab |
| **Qualification + QA review section in test-case drawer** | ✅ Working | Three gates with pass/fail + critical failures, structured reasons, and a Confirm/Reject/Defer/Under-review form that posts to the decision endpoint — verified end-to-end including a persisted decision surviving a page reload |
| **Connect-to-source flow** (probe, branch picker, credential modal, error card) | ✅ Working | A source must be explicitly confirmed before a run can start; verified against a real private self-hosted GitLab repo end-to-end, including the credential-required path |
| Gherkin / Scripts / Questions tabs | ✅ Working | |
| Coverage / Refused / Diagnostics tabs | ✅ Working | |
| **Evidence drill-down** | ✅ Working | Click any evidence reference → real source lines, range highlighted |
| Path-traversal guard | ✅ Working | Verified: `../../../etc/passwd` is refused |
| Package download (zip) | ✅ Working | |
| Run deletion | ✅ Working | |
| Light/dark theme, responsive | ✅ Working | Light default; breakpoints at 1000/760/520px |
| Authentication | ❌ Not implemented | Localhost-only by design; `--allow-remote` requires an explicit flag |
| Concurrent runs | ❌ Not implemented | One run at a time — the pipeline is CPU-bound |
| Cancelling a running job | ❌ Not implemented | A started run must finish or fail |

**Known limitation:** runs execute in-process, so a CPU-heavy stage blocks the
event loop and progress arrives in bursts at stage boundaries rather than
smoothly. Acceptable for a local single-user tool; not for a hosted one.

## 4. Evidence classification and Gherkin

| Capability | Status | Notes |
|---|---|---|
| Five-level classification | ✅ Working | 11 implementation-backed, 23 exploratory on the sample |
| Classification **re-derived**, not trusted | ✅ Working | A declared label more optimistic than its outcomes is overridden |
| Gherkin generation | ✅ Working | `.feature` files emitted per feature |
| `# [NOT ESTABLISHED]` markers | ✅ Working | On every non-evidence-backed `Then` |
| Gherkin embedded in generated tests | ✅ Working | Block comment above each `test()` |
| Tag-based filtering | ✅ Working | `--grep-invert @exploratory` → 11 of 34 |
| `open-questions.json` | ✅ Working | Every exploratory scenario's question |
| `requirement-backed` classification | ⚪ Placeholder | The level exists and is handled, but **no requirements source can be supplied in Phase 1**. A scenario claiming it is flagged as unconfirmable |

### Runtime conditions

| Condition | Status | Generated code |
|---|---|---|
| `abort-request` | ✅ Working | `page.route(…, route => route.abort('failed'))` |
| `error-response` | ✅ Working | `route.fulfill({ status: 500, … })` |
| `anonymous-session` | ✅ Working | `page.context().clearCookies()` |
| `clear-session` | ✅ Working | Cookies + storage cleared between fill and submit |
| `delay-request` | 🔵 Implemented, unexercised | Emitted only for double-submit situations, which need a uniqueness rule on a feature whose submit control resolves — did not co-occur on the sample |

All five emit syntactically valid Playwright that the runner accepts. Whether
they produce useful *results* is a runtime question (Phase 2).

---

## 4b. Test case qualification

| Capability | Status | Notes |
|---|---|---|
| VALID / RELEVANT / EXECUTABLE hard gates | ✅ Working | A critical failure on one gate rejects regardless of the other two — verified: a critical validity failure rejects even with perfect relevance/executability, and vice versa is not possible by construction |
| Script validation stays independent of spec qualification | ✅ Working | Verified both directions: a rejected script does not downgrade a qualified spec; an approved script does not upgrade an unsupported one |
| 4 qualification statuses, never folded with evidence classification | ✅ Working | `qualified` / `needs-review` / `rejected` / `duplicate` kept separate from `EvidenceClassification`, `spec_validation_status`, `script_validation_status` |
| 14 structured review reason codes | ✅ Working | 12 from the architecture + `SCENARIO_NOT_RELEVANT` and `SCENARIO_SEMANTICALLY_INCONSISTENT` (each justified: an M07/M09b check had no home among the original 12) |
| Reasons built from actual check data | ✅ Working | Never a fixed template — the message, evidence, and suggested investigation are derived from the specific check and feature |
| Guardrail-rejected scenarios surfaced too | ✅ Working | Scenarios Module 06 rejected before Module 07 ever saw them still appear in the qualification report, not silently absent |
| Module confidence feeds `FEATURE_OWNERSHIP_UNCERTAIN` | ✅ Working | A feature in a module below 0.55 confidence (Module 03's own threshold) gets this reason automatically |
| Unresolved API bindings feed `BACKEND_FLOW_UNRESOLVED` | ✅ Working | Uses Module 05's existing `api_bindings` resolution state; no new analysis |
| QA review decisions, persisted separately | ✅ Working | Recorded in `qa-review-decisions.json`, never baked into the automated artifact |
| Stale-decision detection | ✅ Working | Verified: a decision recorded against one automated result is flagged `stale: true` when a later recompute changes the finding underneath it, while the decision itself is preserved, not erased |
| UI surfacing (review queue, module-wise org) | ✅ Working | Modules tab, QA Review Queue tab, and the qualification/QA-review section in the test-case drawer — see §3c |
| **Coverage obligations drive generation** | ✅ Working | Module 05 derives the evidenced testable behaviours per feature (5 kinds, stable ids); Module 06's prompt carries them — actionable ones to address, non-actionable ones with reasons so the model is told what *not* to attempt. Replaces the scenario-count target; zero scenarios is a valid result. `gap_id` *is* the originating `obligation_id`, so coverage state is a lookup, not a second derivation |
| **Semantic consistency** (spec vs. itself) | ✅ Working | 5 deterministic checks in Module 09b: delete/cancel claims without a performing step, empty-field claims contradicted by filled data, request/response claims with no triggering action, and positive scenarios whose own data violates a declared field constraint. Verified live: 0 false positives on the sample after fixing 2 found during verification |
| **Authorization claim verification** | ✅ Working | A named role/permission must exist in source. Critical when unevidenced; `major` (review, not rejection) when a permission scenario runs on a feature with no access control found, since the control may live in middleware the feature does not own |
| **Precondition & state feasibility** | ✅ Working | Pre-existing-data preconditions require a demonstrable way to create that data; required entity states require an evidenced transition into them. Knowing a status field's legal values does not establish how a record reaches one |
| **Obligation redundancy** | ✅ Working | Catches same-coverage-different-wording cases that pass the action/outcome signature duplicate check. Reported as `major` — a reviewable judgement call, never an automatic rejection |
| **Adversarial hallucination suite** | ✅ Working | 11 tests inventing a social login, OTP step, success toast, redirect, persistence outcome, uniqueness rule, form field, modal, role and evidence id; each asserts it cannot reach the approved suite, plus an honest baseline proving refusal rather than blanket rejection. **Found a real hole on its first run** — see §11 |

Verified with 17 dedicated tests plus a live run reconciling exactly against
ground truth: 39 qualified + 56 needs-review + 20 rejected + 29 duplicate =
144, matching the spec-validation artifact's total specification count.

---

## 5. Security and governance

| Capability | Status | Notes |
|---|---|---|
| Secret detection | ✅ Working | 12 rule families, placeholder suppression |
| Secret redaction before prompts | ✅ Working | Applied at the last point before content can leave |
| Credential-file exclusion | ✅ Working | By filename convention and by density |
| Prompt-injection neutralisation | ✅ Working | 11 patterns, neutralised in place |
| Untrusted-content fencing | ✅ Working | All repository content fenced in prompts |
| Generated-code safety review | ✅ Working | Shell, fs, eval, external URLs, credentials, prod hosts |
| Audit log | ✅ Working | Per-run `security-report.json` |
| `--offline` enforcement | ✅ Working | Config validation rejects remote providers |
| Zip-slip rejection | ✅ Working | Entries outside the root are refused |
| Token via env var name only | ✅ Working | Never accepted as a literal |
| **Encryption at rest** | ❌ Not implemented | Artifacts are plain JSON on local disk |
| **Multi-tenant isolation** | ❌ Not implemented | Single-user CLI; no tenancy model |
| **User permissions / RBAC** | ❌ Not implemented | No user model |
| **Data retention policies** | ❌ Not implemented | Run directories persist until deleted manually |

The last four are genuine gaps against Module 12 as specified. They are
meaningful only in a hosted, multi-user deployment, which Phase 1 is not — but
they are absent, not partial.

---

## 6. Ingestion sources

| Source | Status | Notes |
|---|---|---|
| Local directory | ✅ Working | Verified |
| `.zip` archive | ✅ Working | Extraction + zip-slip rejection implemented and unit-exercised through the same code path |
| GitHub / GitLab / Bitbucket / generic git | ✅ Working | `simple-git` shallow clone with host-specific token auth. **Verified against a real self-hosted GitLab (`git.lucidloc.com`)**, both a public-to-this-account repo and a private one via the credential modal |
| Browser "browse this branch" page URLs | ✅ Working | GitHub `tree`/`blob`, modern GitLab `-/tree`/`-/blob`, **legacy self-hosted GitLab `tree`/`blob` with no `/-/` segment**, Bitbucket `src/<branch>` — parsed into clone URL + branch before use. Added after a real report: pasting a GitLab CE branch-browse page URL produced a sign-in redirect that read exactly like a permissions failure and was not one |
| Probe-before-clone + branch picker | ✅ Working | `git ls-remote` resolves branches and the default branch without a full clone; verified end-to-end via `/api/source/probe` |
| Private repo via session-only credential | ✅ Working | Credential modal (host override, username, token) verified against the real GitLab instance above; credential never persisted or logged |
| Source-acquisition error classification | ✅ Working | 9 categories with plain-language message + guidance; verified against the exact captured error text from the real GitLab-redirect report, plus 8 other scenarios |
| **Secure local agent** | ❌ Not implemented | The spec lists this as an input method; there is no agent component |

---

## 7. LLM providers

| Provider | Status | Notes |
|---|---|---|
| `heuristic` | ✅ Working | Fully exercised |
| `gemini` | ✅ **Verified live** | Full 11-stage run on a real 44-feature ColdFusion repository: 54 calls, 8 failures, **85 of 91 specifications model-authored** |
| `groq` | ✅ **Verified live** | Adapter smoke-tested end-to-end through `LlmClient`: valid JSON, correct enum, first attempt, 0.7 s. **Not yet used for a full pipeline run** |
| `anthropic` | 🔵 Implemented, unexercised live | SDK integration complete; no API key available in this environment. Its key-requirement path is now unit-tested; the SDK client is built in the constructor, so its request/response handling is **not** reachable without injecting the SDK and remains unverified |
| `openai` | 🔵 Implemented, unexercised live | OpenAI-compatible `/chat/completions` with `response_format: json_object`. Request shape, auth header, token-count fallback and all three error paths are now unit-tested against a stubbed `fetch` — but **no live call has ever been made**, so vendor acceptance of the wire format is still unproven |
| `local` | 🔵 Implemented, unexercised live | Same adapter as OpenAI, default `http://localhost:11434/v1`. Unit-tested for the keyless case specifically (no `authorization` header sent, `isLocal` set so Module 12 can record that no source left the machine) |

**The LLM path is now verified end to end.** The schema-enforcement,
repair-retry, budget, pacing and usage-accounting layers (`LlmClient`) all ran
under load during the Gemini run — 16 repair attempts were recorded and
recovered from.

**Generation mode is explicit; silent fallback has been removed.** The figure
above (85 of 91 specifications model-authored, 8 calls failed) describes the
*pre-fix* behaviour, where an LLM failure silently called the deterministic
generator — meaning a run's reported provenance could not be trusted. That
path no longer exists for the default case:

| Capability | Status | Notes |
|---|---|---|
| Explicit `generation.mode` (`llm` \| `deterministic`) | ✅ Working | Derived from the provider unless set explicitly; recorded in the run config |
| LLM failure blocks the feature | ✅ Working | Verified live with a deliberately invalid Gemini key: 39/39 features blocked, **0 specifications produced**, zero silent substitution |
| 14-category failure classification | ✅ Working | `src/llm/failures.ts`; verified correct against real Gemini error payloads |
| Permanent failures stop retrying | ✅ Working | An invalid-key rejection is not retried — verified: 1 provider call total across 39 features, not 117 |
| Per-feature provenance (`actual_mode`, `qa_selected_fallback`) | ✅ Working | A deliberately mixed run (QA chooses deterministic generation for specific blocked features) is distinguishable from a uniform run |
| `--allow-silent-fallback` escape hatch | ✅ Working, off by default | Reproduces the old behaviour when explicitly enabled; the run is marked `silent_fallback_enabled: true` wherever it is reported |
| `reports/generation-report.json` | ✅ Working | Per-feature actual mode, blocked features with reason + guidance, script-level provenance |

**Two real defects were found and fixed during this verification, not before
it** — both are the kind that only surface under a genuine failure, not a
mocked one. See §11.

### Rate limiting

| Capability | Status | Notes |
|---|---|---|
| Request-per-minute pacing | ✅ Working | 85% of stated ceiling; sourced from `MODEL_RPM_LIMITS` |
| Token-per-minute pacing | ✅ Working | Rolling 60 s window; forecast = prompt size + EMA of observed output |
| Tiered backoff | ✅ Working | Capacity errors 4→8→16→32 s; transport 1→2→4 s |
| `Retry-After` honoured | ✅ Working | Server hint overrides the heuristic |
| Daily-quota (RPD/TPD) awareness | ❌ **Not implemented** | The platform paces per-minute only. A daily cap is discovered by hitting it, after which calls fail and features fall back |

**Measured impact of pacing.** Before it existed, a Gemini run against the same
repository produced **12 successes and 115 failures** (32 of 132 specs
model-authored). After switching to a `-lite` model and adding pacing:
**45 successes, 8 failures, 85 of 91 model-authored**.

### Model-comparison evaluation

❌ **Not implemented.** The architecture calls for comparing providers against
a shared evaluation dataset. The deterministic engine is designed to serve as
the control, and `ProviderUsage` captures the metrics, but there is no
evaluation harness, no labelled dataset and no comparison report.

---

## 8. Known weaknesses

Stated plainly, in rough order of how much they would matter in production.

**1. CFML and C#/Java/PHP extraction is regex-based.**
It works, and findings are correctly marked `text-match` with lower
confidence — but a real Roslyn or JDT bridge would extract more and extract it
more reliably. The `Extractor` interface is designed so this can be swapped
without touching anything downstream.

**2. Backend route binding is fragile for convention-routed frameworks.**
When a framework derives routes from configuration the platform cannot see
(ColdBox, some Rails/Django setups), the frontend call never binds to the
backend handler. The consequence is visible on the sample: features report
`backend: unavailable`, flows terminate partial, and cross-feature exploration
cannot fire. This is handled *honestly* — the gap is recorded — but it is the
single biggest limiter on how much the platform can establish.

The converse case is now reported too. Where a convention *does* produce a
match, the binding reports `resolution: 'resolved'` — indistinguishable from a
route read out of a routing table — so a guessed handler used to reach a
reviewer looking exactly as solid as a declared one. A resolved-by-convention
binding now raises `BACKEND_ROUTE_INFERRED`, kept deliberately separate from
`BACKEND_FLOW_UNRESOLVED`: "guessed which handler" and "found no handler" need
different investigation. The distinction is read from the route's own evidence
(`type: 'convention'` / `verification: 'inferred'`), so every convention-routed
framework is covered without naming any of them.

**3. Feature naming is heuristic.**
Entity extraction from URLs and symbol names is rule-based. It produces good
names most of the time (`Create Employee`, `View Payroll Run`) but can produce
generic ones (`Interact with Employee`) when no verb or entity signal is
strong. Names are cosmetic — they do not affect test validity — but they affect
how readable the output is.

**4. `analysis_coverage` granularity is coarse.**
Four layers, four states. A feature with three of five backend functions
resolved reports `partial`, same as one with one of five.

**5. No incremental analysis.**
File hashes are computed and stored, and ids are deterministic specifically to
make diffing possible — but nothing consumes them yet. Re-running on a changed
repository re-analyses everything.

**6. Deduplication is per-run.**
Two runs of the same repository produce independent test ids. There is no
notion of a persistent test suite that evolves.

**7. The HTML report does not render flows or module graphs.**
It reports counts, coverage tables and open questions. A visual of the traced
flows would make partial analysis much easier to interpret.

---

## 9. Phase 2 — deliberately not implemented

All ❌ by design:

- Playwright test execution
- Browser and environment management
- Runtime DOM and selector verification
- Actual assertion verification
- Application-bug vs test-bug classification
- Execution traces, screenshots, videos
- Flaky-test detection
- Runtime code coverage
- AI-based test repair from execution failures
- Automated regression scheduling

The Phase 1 design anticipates these: `ScriptValidationReport.limitations`
states exactly what runtime verification would settle, and every unverified
expectation is annotated with what Phase 2 would need to confirm.

---

## 10. Summary

| | Count |
|---|---|
| Pipeline stages working end-to-end | 12 of 12 |
| Language extractors working or partial | 7 |
| Scenario categories implemented | 8 of 8 |
| Scenario categories firing on the sample | 6 of 8 |
| Testing disciplines implemented | 7 of 7 |
| Testing disciplines firing on the sample | 6 of 7 |
| Web interface | Working, 11 views, evidence drill-down verified |
| LLM providers implemented | 5 (+ deterministic engine) |
| **LLM providers verified with a live generation call** | **2** (`gemini` full run, `groq` smoke test) |
| Deterministic guardrails | 10 (Module 06) + 10 (Module 07) + 10 (Module 09) |
| Test case qualification gates | 3 (Valid / Relevant / Executable), 14 structured reason codes |
| Automated tests | 232, all passing (including a 11-case adversarial hallucination battery, §18.2) |
| Lines of code | ~29,000+ across 70+ files |
| Mocked or stubbed components | **0** |

**The honest one-line summary:** the full Phase 1 pipeline, now 12 stages,
works end-to-end with a working UI, verified against both the deterministic
engine and a live Gemini run on a real 44-feature repository, including a
deliberately invalid-key run that confirmed LLM failures block rather than
silently substitute. The connect-to-source flow (page-URL parsing, branch
picker, credential modal, error classification) and the module-centric
review UI (Modules tab, QA Review Queue, qualification/QA-review drawer
section) are now both complete and verified against real repositories and
real runs — the two outstanding items from the previous pass. Remaining
gaps: three LLM providers still have no live call; the LLM has never been
used for Playwright *code* generation (`useLlmForCode` is off by default and
untested); daily-quota awareness is absent; two of eight exploration
categories and one of seven disciplines were not triggered by available test
data; three extractors are regex-based rather than parser-based.

For a code-level audit of the actual execution path — including one confirmed
correctness defect — see [findings.md](findings.md).

---

## 11. Defects found and fixed during development

Recorded because a platform claiming to find problems in other people's code
should be willing to show the ones found in its own. All were caught by
running the pipeline and inspecting output, not by assumption.

| Defect | Symptom | Cause |
|---|---|---|
| Traceability reported 0/11 mapped | Every step looked unimplemented | Brace-matching started at the `({ page })` destructuring, so the "test body" was `{ page }` |
| Feature named `Delete $Id` | URL interpolation leaked into a feature name | Entity extraction did not strip `${...}` before tokenising |
| Features named `Delete Remove`, `Create Calculate` | A verb became the entity | Fallback returned `tokens[0]` when every token was an action word |
| `database_entities: ["form"]` | `form.get()` classified as a database SELECT | `/^[A-Z]/i` — the `i` flag made the capitalisation test match everything |
| Form fields silently dropped | `department`, `hireDate` missing from packets | Entity-relevance filter excluded optional fields not containing the entity name |
| State models never derived | `CHECK (status IN (...))` truncated and unattached | Regex matched the first `)`, and the rule description omitted the table name |
| Evidence drawer permanently open | UI showed as "half cut" | `.drawer { display: flex }` overrode the `hidden` attribute |
| `page.context().clearCookies()` flagged invalid | False critical in script validation | Checker modelled `Page` but not `BrowserContext` |
| Excess-assertion false positive | One expectation, two `expect()` calls | A `request-issued` claim legitimately checks both method and URL |
| **57 files collapsed into 1 module at 0.97 confidence** | A real ColdFusion app's admin, storefront, events and cart areas all reported as `Admin About Management` | A single shared token (`admin`) was treated as a business domain rather than measured; merging also widened the match surface it was tested against, so each merge made the next more likely — a snowball bounded only by the whole repository. Confidence scoring then rewarded the over-merging it produced, since each merge added a corroborating signal type |
| LLM provider failures misclassified as schema errors | A rejected API key reported as "the model did not follow the output contract" | The retry loop funnelled every failure type through one `LlmSchemaError`, discarding the actual cause. Found by running a deliberately invalid Gemini key live, not by a mocked test |
| Permanent provider failures retried anyway | An invalid key was retried 3× per feature — up to 117 doomed requests on one run | Nothing distinguished a configuration error (unfixable by retrying) from a transient one before this pass. Fixed by classifying before deciding whether to retry, and short-circuiting the remaining features in a run once a permanent failure is confirmed |
| Source files corrupted by a PowerShell round-trip | Em-dashes, arrows, and six UI emoji icons rendered as `â€"`-style garbage in several files | `Get-Content`/`Set-Content` on Windows PowerShell 5.1 silently re-interprets UTF-8 through the system codepage. Found from a user screenshot; fixed by reversing the exact corruption path per affected sequence and verifying every file's remaining non-ASCII content was either already-correct text or further corruption, never both |
| A private GitLab repo clone failed with no credential prompt ever appearing | User reported pasting a real, working repository URL from their browser and getting `fatal: unable to update url base from redirection ... redirect: http://git.lucidloc.com/users/sign_in` — indistinguishable, to a QA user, from a genuine permissions failure | The pasted URL was GitLab's "browse this branch" **page** URL (`.../tree/developer`), not a clonable repository URL. Git attempted it as a protocol request anyway, and GitLab's server answered with a redirect to its sign-in page as its generic catch-all for anything it cannot parse as a git request — regardless of whether the user was ever actually unauthenticated. Fixed by parsing page URLs into `{cleanUrl, branch}` before cloning (`url-parsing.ts`), and by making error classification context-aware (`wasPageUrl`) so the same raw error text is never presented as a credentials problem when the real cause was the URL shape |
| An invented UI control was approved whenever its name contained a real control's name | A deliberately hallucinated "Sign in with Google" button resolved cleanly against the real "Sign In" button and reached the approved suite. The same hole passed "Save and Publish" against a real "Save", and "Delete All Permanently" against a real "Delete" — the single most dangerous failure mode the platform exists to prevent, since the generated test then looks correct and tests nothing | `targets-exist-in-implementation` matched a target against source elements with two-way substring containment. The `target contains element` direction is unsound: a longer, invented target wearing a real control's name as a prefix always matched. Fixed by requiring the *extra* words such a target introduces to themselves appear in the feature's own UI vocabulary (grammatical filler and element-kind nouns excepted), so an invention that adds domain vocabulary found nowhere in source no longer resolves. **Found by the new §18.2 adversarial hallucination battery on its first run** — not by inspection, and not by any existing test |
| Overview page threw `(tabPath \|\| "overview").split is not a function` on the bare `/run/:id` URL | Visiting a run with no tab segment in the hash (e.g. straight after the fix above, or any direct link) failed to load, while `/run/:id/tests` etc. worked fine | The hash router calls every handler as `handler(...match.slice(1), query)`. The bare-route regex had only **one** capture group, so `query` (a `URLSearchParams` object) landed in `renderRun`'s `tabPath` parameter instead of its own — truthy, so the `\|\| 'overview'` fallback never triggered, and `URLSearchParams` has no `.split`. Fixed by adding an empty capture group (`/^\/run\/([^/]+)()$/`) so the bare route always yields the same two-argument shape as the nested-path route |

The CFML module-discovery collapse and the two LLM-failure defects are worth
noting specifically: all three were found by running the real thing — a real
57-file repository, a real rejected API key — not by a unit test with a
convenient fixture. The encoding corruption is the odd one out: self-inflicted
by the agent doing this work, not a platform defect, and is recorded here for
the same reason the others are — a corrected mistake stays more useful to the
reader than a hidden one.
