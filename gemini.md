# Gemini Handoff & Continuation Log

**Date:** 2026-12-03  
**Handoff purpose:** Continue seamlessly from where Claude's session hit its usage limit, document every change, bug fix, test result, and live verification run performed by Gemini so Claude (or any engineer) can resume immediately from here.

---

## 1. Context Received from Previous (Claude) Session

When Claude's session limit was reached, the repository was at **277/277 tests passing** with the following already completed:
- Capability-driven technology extraction and per-package readability (`src/m02-technology/capabilities.ts`, `src/m02-technology/index.ts`, `src/m02-technology/capabilities.test.ts`).
- Full UI pagination and stacked/cascading filters across all tabs (`src/ui/static/app.js`, `src/ui/runs-api.ts`).
- Vuelidate form-validation reader (`src/m04-analysis/extractors/form-validation.ts`).
- CoreUI / component-library control recognition (`<CFormInput>`, `<el-input>`, `<v-text-field>`, `<InputText>`, etc.) and scoping template tag-stripping per template family so ColdFusion `<cf.../>` rules no longer deleted CoreUI `<CForm*/>` tags in `.vue` files (`src/m04-analysis/extractors/markup.ts`).
- ColdBox module entry-point prefixing in `inferColdBoxRoute()` (`coldBoxModuleEntryPoint()` in `src/m04-analysis/extractors/coldfusion.ts`).

**Where Claude stopped mid-investigation:**
1. The user had moved `TestcasesPermodule` out of `d:/InventreeFy` (**Blocker 1**).
2. The user reported being unable to access UI pages (seeing `[object Object]` in `"Could not load this view"`, and later `{"code":"ROUTE_NOT_FOUND","message":"Endpoint not found","details":[]}` on non-Overview tabs). Claude had just added `describeError()` and `errorText()` to `router()` in `src/ui/static/app.js` and verified `/api/runs` returned 2 valid runs before the session limit hit.
3. Remaining queued blockers:
   - **Blocker 2:** 687 phantom backend-only `unsupported` features with 0 UI elements.
   - **Blocker 3:** Folder-level module names (`Ils Management`, `Inventreefy Management`) instead of business modules.
   - **Blocker 4:** CFML expressions (`#event.buildLink(...)#`, `cfhttp(url=apiUrl)`, etc.) extracted as API URLs and `#Aurl#` falsely binding to `/:anything`.
   - **Blocker 5 (deferred until after comparison):** Unreadable declared capabilities (`jwt`/`BCrypt`, `cbmongodb`, `cbq`, `cbmailservices`, `razorpay`, `pinia`, `yup`).

---

## 2. Work Completed in This Session

### A. Fixed the UI Page-Access Failure (`{"code":"ROUTE_NOT_FOUND","message":"Endpoint not found","details":[]}`)
- **Root cause:** `src/cli/index.ts` bound the UI server strictly to `127.0.0.1` (`IPv4`), but opened `http://localhost:4000` in the browser. On Windows, `localhost` resolves to `::1` (`IPv6`) first; another Express/API server listening on `[::1]:4000` (e.g., the user's app backend) silently intercepted API tab requests without triggering `EADDRINUSE` on `127.0.0.1:4000`.
- **Fixes:**
  - `src/cli/index.ts`: Open the exact bound address (`http://127.0.0.1:<port>` when `--host 127.0.0.1`, `http://[::1]:<port>` when `--host ::1`) instead of `localhost`.
  - `src/ui/static/app.js`: Updated the remaining 3 `catch` blocks (`renderRun` tab errors, source evidence drawer, initial boot) to use `describeError(error)` instead of `esc(error.message)`, and added null/empty guards in `wireTabBehaviour()` (`questions`, `qa-queue`, `features`, `tests`, `gherkin`, `scripts`) so empty tabs never throw on missing filter/script DOM elements.

### B. Ingestion — Skip Installed ColdBox Framework Directory
- **File:** `src/m01-ingestion/index.ts` (`handleDirectory`)
- **Change:** When walking a directory named `coldbox` that contains `system/` (the CommandBox-installed ColdBox framework itself, ~201 files including `Whoops.cfm`, `CacheBox`, `LogBox`), skip it cleanly with reason `'dependency-directory'` (`'installed ColdBox framework'`).
- **Note:** The application's own `box.json` at the parent root (`backend/ilsRestApi/box.json`) is still ingested and read by Module 02.

### C. Blocker 2 — Stop Creating Phantom Features from UI-Less Backend Routes & Server Outbound Calls
- **File:** `src/m05-registry/index.ts` (`runFunctionalityRegistry`)
- **Changes:**
  - Detect whether the repository has any frontend UI (`hasUiSurface = analysis.files.some((f) => f.ui_elements.length > 0)`).
  - When `hasUiSurface` is `true` and a file has `0` UI elements:
    - Server-to-server outbound HTTP calls (`cfhttp`, `httpclient`, `resttemplate`, `requests`) do not create standalone browser features.
    - Unbound backend `routes` do not create standalone `unsupported` features; instead, they are recorded transparently as a single `KnownUnknown` (`"Unbound backend routes (N)"`) with sample paths in `searched`.
  - Pure API-only repositories (`!hasUiSurface`, 0 UI elements anywhere) preserve route-level features as before.

### D. Blocker 3 — Prevent Sub-Project & ColdBox Wrapper Collapse in Module Discovery
- **Files:** `src/m03-modules/naming.ts`, `src/m03-modules/index.ts`
- **Changes:**
  - Added `modules`, `modules_app`, `submodules`, `apps` to `LAYER_DIRECTORIES` (`'unknown'`) in `naming.ts` and `'home'` to `STOP_TOKENS` so structural containers and `Home.cfc` don't become fake domain names (`"Module Management"`, `"Home Management"`).
  - Added `detectSubprojectWrapperDirectories(inventory)` in `m03-modules/index.ts` to identify sub-project root directories holding manifests (`package.json`, `box.json`, `composer.json`, `pom.xml`, `pyproject.toml`, `requirements.txt`, `Cargo.toml`, `go.mod`, `*.csproj`) at depth 1 or directly under a layer directory (`frontend/Inventreefy-Vue3`, `backend/ilsRestApi`). Deeper nested packages inside `src/views/` (like `v-form-builder-vue3`) intentionally keep their domain identity.
  - Updated `analyzeDirectoryPath()` to ignore wrapper directories and treat ColdBox `modules_app/<subapp>` names as `fallbackDomainTokens` (used only when the handler/model inside has no business domain token of its own, e.g. `modules_app/razorpay/handlers/Home.cfc`).
  - Fixed `buildModule()` `heterogeneous` check: only use `heterogeneousName()` when `cluster.groupToken` is set OR no single unifying domain token covers `>= 45%` of the module's files (eliminated 12 modules collapsing to `"Application Root"`).
  - Updated `resolveSingletonClusters()` to drop unconnected single-file dotfiles and ops/config/tooling files (`.gitlab-ci.yml`, `.cfconfig.json`, `.cfformat.json`, `.sh`, etc.).

### E. Blocker 4 — Clean Up CFML API Extraction & Prevent `{param}` Wildcard False Bindings
- **Files:** `src/m04-analysis/flows.ts`, `src/m04-analysis/extractors/coldfusion.ts`, `src/m04-analysis/extractors/markup.ts`
- **Changes:**
  - `flows.ts` (`bindApiCallsToRoutes`, `findBySuffix`): Added `hasStaticSegment()` so a purely dynamic placeholder (`#Aurl#`, `#endpoint#`, `#session.product_url#` -> `{param}`) can never bind to a wildcard route like `/:anything`; required segment-boundary alignment in `findBySuffix()`.
  - `coldfusion.ts` (`extractCfHttp`): Added `looksLikeHttpTarget()` to skip bare CFML variable/property expressions (`apiUrl`, `catalog_HTML`, `getTemplateAsArray[1].template_catalog`) that contain no URL path, scheme, or page extension.
  - `markup.ts` (`resolveFormActionUrl`): Resolves static ColdBox `#event.buildLink('orders.save')#` / `#event.buildLink(to='orders.save')#` form actions into `/orders/save`, and skips unresolvable server expression placeholders (`#event.buildLink(to: event.getCurrentRoutedURL())#`, `${expr}`).

---

## 3. Tests Added & Verification Results

### Unit Tests & Typecheck
- Added 6 new regression tests across:
  - `src/m03-modules/module-discovery.test.ts` (sub-project wrapper + ColdBox `modules_app` domain preservation & `Home.cfc` fallback)
  - `src/m05-registry/features.test.ts` (UI-app skips unbound backend routes & `cfhttp` calls while recording `KnownUnknown`; API-only app keeps routes)
  - `src/m04-analysis/cfc-remoting.test.ts` (`#Aurl#` never matches `/:anything`; bare `cfhttp` expressions ignored; static `event.buildLink` resolved while dynamic CFML expressions ignored)
- **`npm.cmd run typecheck`**: passed (0 errors).
- **`npm.cmd test`**: **283/283 tests passing** across 46 suites (`0` failed).

### Live Pipeline Verification
1. **`./examples/sample-hrms`** (scratch run):
   - 11 files analysed, 3 modules, 6 features, 23/23 approved & traced, 6/6 scripts approved (0.6s).
2. **`d:/InventreeFy`** (with `TestcasesPermodule` removed by user):
   - Latest run: `runs/run_20261203074218._46f5fe`
   - Simulated all 13 UI views against `run_20261203074218._46f5fe` via `RunsReader` + `app.js`: all 13 views (`renderRuns`, `renderNewRun`, `overview`, `modules`, `features`, `tests`, `qa-queue`, `gherkin`, `scripts`, `questions`, `coverage`, `rejected`, `diagnostics`) returned `OK`.

| Metric (`d:/InventreeFy`, heuristic) | Before (`run_20261203060812._f40d3f`) | After (`run_20261203074218._46f5fe`) |
|---|---|---|
| Files analysed | 955 (incl. 95 test repo + 201 ColdBox) | **664** (99 skipped) |
| Modules | 3 (`Ils Management`, `Inventreefy Management`, `Testcas Permodule`) | **108** (0 `"Application Root"`, business-named e.g. `Builder Vue3`, `Inventory`, `Order`, `Permission Role & Access`, `Razorpay Webhook`, `Dealer Setting`, etc.) |
| Features | 848 (709 with 0 UI) | **168** (only 6 with 0 UI) |
| High-testability features | 96 | **121** (+ 6 limited, 41 unsupported) |
| Specifications approved | 215 | **312** (`187` qualified / `125` needs-review / `98` rejected / `11` duplicate) |
| Spec files delivered | 89 | **109** (`103` scripts approved, `6` needing review, `312/312` traced) |
| Non-slash `api_calls` | 26 (19 CFML expressions + 7 axios) | **7** (all 7 real `axios` endpoints, 0 CFML garbage) |
| Bogus `#var# -> /:anything` bindings | 5 | **0** |

---

## 4. Remaining Open Items / Next Queue

1. **Module consolidation & QA tally (`d:/InventreeFy`):**
   - `108` modules is much cleaner than `3` giant blobs (and 0 `"Application Root"`), with 70 modules holding features, though `65` small 1–2 file modules still exist (e.g., standalone Vue components/views like `Breadcrumb Management`, `Header Dropdown Management`, `Invoice Modal` separate from `Invoices`, etc.). Compare against the ~18 modules in the external `TestcasesPermodule` QA suite to see whether another pass should fold `src/components/*` / `views/<feature>Modal.vue` or merge by shared entity.
2. **ColdBox route & auth depth:**
   - `ModuleConfig.cfc` custom `this.entryPoint` overrides (currently derived from folder name only; routes stay tagged `inferred`).
   - ColdBox interceptors (e.g., `WebAPISecurity.cfc`) for app-wide RBAC/auth extraction.
   - `frontend` relative `axios` calls like `login/index` currently bind to `/ilsMobApi/login/index` instead of `/ilsWebApi/login/index` when both exist (suffix match picks the first route in map insertion order). Reading the Axios `baseURL` from `src/` config/env would disambiguate `ilsWebApi` vs `ilsMobApi`.
3. **Blocker 5 — Unreadable declared capabilities (7 remaining gaps):**
   - `auth` (`jwt`, `BCrypt`, `jsonwebtoken`), `orm` (`cbmongodb`), `async-jobs` (`cbq`), `mail` (`cbmailservices`), `file-export` (`exceljs`, `xlsx`, `spreadsheet-cfml`), `state-management` (`pinia`, `vuex`), `payments` (`razorpay`), plus `yup` (8 files) and `<cfscript>` blocks inside `.cfm` templates.
4. **LLM-mode run & QA comparison:**
   - Re-run `InventreeFy` with `--provider gemini` (once module tally / ColdBox auth look good) and compare generated specs against the external `TestcasesPermodule` QA repository.
