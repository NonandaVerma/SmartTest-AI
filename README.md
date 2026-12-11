# Universal AI Application Testing & Intelligence Platform

Reads an unfamiliar, multi-language enterprise application; works out what it
actually does; and generates Playwright tests grounded in that evidence —
without inventing functionality.

**Phase 1 scope.** Analysis through statically validated scripts. Nothing is
executed; that is Phase 2.

## Documentation

| Document | Read it for |
|---|---|
| **README.md** (this file) | What the platform does and why |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | Architecture, file layout, data model, prompts, workflows |
| [STATUS.md](STATUS.md) | What is working, partial, or absent — honestly |
| [ProjectDetail.md](ProjectDetail.md) | Original architecture specification + Addendum A (scenario intelligence and Gherkin) |

If you are evaluating whether to rely on this, start with
[STATUS.md](STATUS.md) — it states the gaps before the strengths.

---

## The problem this solves

Ask an LLM to "generate Playwright tests for this repository" and you get 500
plausible tests. Some verify things the application does. Others verify an age
restriction nobody implemented, a PDF export that does not exist, or a redirect
to `/dashboard` that was never written.

They all look correct. That is the problem: the failure mode is *plausibility*,
and you only discover which tests were fiction when they fail against a working
application and someone "fixes" them.

This platform treats that as an architectural problem rather than a prompting
one.

## The core rule

> **Every claim must trace to source. Everything unknown stays explicitly unknown.**

Three mechanisms enforce it:

**1. The model never sees the repository.** It receives a per-feature *evidence
packet* — the fields that exist, the rules that were found, the endpoints that
were traced, and an explicit list of what is *not* established. It cannot
reference a field that was not extracted, because it never saw one.

**2. The generator is never the approver.** Module 06 applies deterministic
guardrails to whatever it produced. Module 07 then re-validates independently
against the registry, without reading Module 06's packet or trusting its
scores. Module 09 checks the generated *code* against the approved
specification. A scenario can pass one and fail the next.

**3. Situations and outcomes are classified separately.** A situation is
*reachable* if the evidence shows a user can get into it. An outcome is
*established* only if the evidence shows what the application does about it.
Conflating these is what produces invented requirements.

## What that looks like in output

```gherkin
@normal-workflow @implementation-backed @critical
Scenario: A user completes create employee with valid details
    Given /employees/new is reachable
    When the user enters "Test Name" in "employeeName"
    And the user clicks "Save Employee"
    Then a POST request is issued to /api/employees

@failure-recovery @exploratory @needs-confirmation @high
Scenario: The network fails while the submission is in flight
    Given the network fails for the submission request
    When the user clicks "Save Employee"
    Then the application's response is observed and recorded for review   # [NOT ESTABLISHED]
```

The first becomes a real assertion. The second exercises the situation with
`page.route(...).abort()` and asserts nothing — because no error handling was
found, and asserting one would be inventing a requirement.

---

## Quick start

```bash
npm install && npm run build

# 1. Check your environment
node dist/cli/index.js doctor

# 2. See what it finds, without generating anything
node dist/cli/index.js analyze ./path/to/app

# 3. Full pipeline — works offline, no API key needed
node dist/cli/index.js generate ./path/to/app


## Start the app ui 
npm run build
node dist/cli/index.js ui
```

### Using an API key

```bash
node dist/cli/index.js init-env     # writes a .env template (git-ignored)
# paste your key into .env, then:
node dist/cli/index.js doctor       # confirms it was picked up
node dist/cli/index.js generate ./path/to/app --provider gemini
```

`.env` is read automatically from the project root. Real environment variables
always win over it, so CI secrets are never shadowed by a stray local file.

### Choosing a provider

| Provider | Key | Free-tier reality |
|---|---|---|
| `heuristic` | none | Unlimited, offline, instant. Start here. |
| `gemini` | `GEMINI_API_KEY` | `gemini-3.5-flash-lite`: 500 req/day, 15/min. **Best for large repositories.** |
| `groq` | `GROQ_API_KEY` | `openai/gpt-oss-120b`: very fast (<1s), but **8K tokens/min and 200K/day ≈ 27 features/day** |
| `anthropic` | `ANTHROPIC_API_KEY` | Paid |
| `openai` | `OPENAI_API_KEY` | Paid |
| `local` | none | Any OpenAI-compatible server on localhost |

The platform makes roughly **one call per feature**, averaging ~7,500 tokens.
That is why free-tier *quota* matters more than model capability here: a
stronger model capped at 20 requests/day will leave most of a real run's
features ungenerated.

Requests are paced automatically against both the request-per-minute and
token-per-minute ceilings of the selected model, so you should not see
rate-limit rejections.

**Generation mode is explicit, not inferred from failure.** Choosing a
provider other than `heuristic` puts the run in LLM mode. If a call fails
there — quota, rate limit, an expired key — **that feature is reported as
blocked, not silently generated some other way.** A run that mixes
model-authored and deterministic scenarios only ever does so because a QA
engineer explicitly chose it, feature by feature, after seeing the failure.
See `reports/generation-report.json` for exactly what happened to every
feature and why.

Try it against the bundled hybrid sample (React + ColdFusion + Python + SQL):

```bash
node dist/cli/index.js generate ./examples/sample-hrms
```

## It runs with no API key

The `heuristic` provider is a deterministic generation engine, not a stub. It
drives the same exploration engine, produces the same Gherkin, and is subject
to the same guardrails. It cannot hallucinate, because every field is
constructed from packet data.

That makes it three things: a working offline mode for restricted
environments, the control in any model evaluation, and the operational
definition of "evidence-backed" in this codebase.

```bash
node dist/cli/index.js generate ./app --offline   # nothing leaves the process
```

---

## Pipeline

| # | Stage | Output |
|---|---|---|
| 01 | Ingestion | Repository inventory + manifest of every file scanned **and skipped, with reasons** |
| 02 | Technology detection | Languages, frameworks, versions — each with evidence and confidence |
| 03 | Module identification | Functional areas from directories, naming, imports and routing — assembled into a **Module → Submodule hierarchy**, with discovery confidence recorded, not assumed |
| 04 | Deep source analysis | UI elements, routes, API calls, validations, auth, cross-file flows |
| 05 | Functionality registry | Features, connected end-to-end, with per-layer coverage |
| 06 | Test intelligence | Situation exploration → Gherkin scenarios → guardrails. LLM-mode failures **block the feature**; nothing substitutes for a model silently |
| 07 | Specification validation | Independent re-validation, dedup, gap filling |
| 08 | Script generation | Playwright JavaScript, organised by module |
| 09 | Script validation | Syntax, API usage, **locator provenance**, spec alignment |
| 10 | Test case qualification | Consolidates 06/07/09's results into one VALID/RELEVANT/EXECUTABLE verdict per case, with an actionable reason for every review item |
| 11 | Traceability | Specification-to-script mapping; what is missing |
| 12 | Packaging | The deliverable test package and its reports |
| — | Security & governance | Cross-cutting: secrets, prompt injection, audit |

Resume any stage: `--resume [runId] --from <stage>`.

## Scenario exploration

Generation is not limited to field validation. Eight categories are explored
deliberately:

| Category | Covers |
|---|---|
| `normal-workflow` | How the feature is meant to be used |
| `alternative-workflow` | Cancelling, partial completion, navigating away |
| `negative` | Invalid input, against rules found in the implementation |
| `edge-case` | Repeated submission, boundaries, expired session |
| `cross-feature` | Interactions between features that share data |
| `permission` | Access restrictions the implementation establishes |
| `state-transition` | Moves between discovered status values |
| `failure-recovery` | Network or server failure mid-operation |

Several of these are genuinely executable, not just describable — Playwright
can abort a request, delay a response, return a 500, or start without a
session, and the generated code does exactly that.

## Evidence classification

Every scenario is classified by how established its outcome is:

| Classification | Meaning | Action |
|---|---|---|
| `implementation-backed` | Situation and outcome both found in source | Real assertion |
| `requirement-backed` | Outcome established by a supplied requirement | Real assertion |
| `partially-supported` | Reachable; some outcomes established | Hold for confirmation |
| `exploratory` | Reachable; outcome unknown | Investigation item, asserts nothing |
| `unsupported` | Depends on functionality that does not exist | Rejected |

The classification is **re-derived from the outcomes**, never read off the
label — a generator that self-reports its own confidence drifts optimistic;
counting evidence-backed outcomes does not.

Filter to established behaviour only:

```bash
npx playwright test --grep-invert @exploratory
```

## Test case qualification

A scenario passing Module 06's generator and Module 07's independent
validation does not by itself tell a QA engineer whether to trust it. Module
10 answers that directly, against three independent gates:

| Gate | Asks |
|---|---|
| **Valid** | Is this technically and logically correct — no invented fields, rules, or endpoints? |
| **Relevant** | Does it exercise real, distinct behaviour rather than duplicate coverage? |
| **Executable** | Can it be statically implemented — locators resolved, preconditions representable? |

These are hard gates, not a weighted score: a critical failure on one can
never be offset by a strong result on another. The result is one of four
qualification outcomes — `qualified`, `needs-review`, `rejected`,
`duplicate` — kept strictly separate from evidence classification, script
validation status, and any human decision. None of those four facts is ever
derived from another; conflating them is what used to turn "Needs Review"
into a label with no way to act on it.

Every review item carries a structured reason: which check failed, what
evidence is missing, what already exists, and what to go verify — never a
bare status. A human decision (`confirmed` / `rejected-by-qa` / `deferred`)
is recorded separately again, and is flagged **stale** rather than erased if
a later re-analysis changes the finding it was made against.

```bash
curl http://localhost:4000/api/runs/<run-id>/qualifications
```

---

## Multi-language support

A module is not a folder, and a module is not a language. A React form calling
a ColdFusion handler that calls a Python service is one feature, and the
platform traces it as one.

| Technology | Extraction |
|---|---|
| JavaScript / TypeScript / JSX | Babel AST |
| Python | Real `ast` parse via subprocess, with a declared fallback |
| ColdFusion (`.cfc`) | Targeted CFML analysis, tag and script syntax |
| C# / Java / PHP | Annotation and attribute aware |
| HTML / CFM / JSP / Razor / ERB | Server-tag stripping, then DOM parse |
| SQL | DDL constraints as validation rules |
| Anything else | Generic extractor, findings marked `inferred` |

Evidence strength is tracked honestly: an AST-parsed finding outranks a
regex match, and downstream scoring reflects that.

## Locator provenance

Every locator in a generated test must trace to an element found in source.
Module 09 rejects any that cannot — a plausible `#save-employee` that exists
nowhere is the single most common way a generated suite looks right and tests
nothing.

Locators follow Playwright's resilience ordering: test id → role+name → label
→ placeholder → `[name=]` → `#id` → CSS.

## Security

- Secrets detected and redacted before any excerpt can reach a provider
- Credential-bearing files excluded entirely, and recorded as excluded
- Repository text is untrusted input: prompt-injection patterns are neutralised and all content is fenced
- Generated code is checked for shell execution, filesystem writes, embedded credentials and production hosts
- `--offline` refuses any provider that would send source externally
- Full audit log per run

---

## Configuration

```bash
node dist/cli/index.js init-config    # writes uatp.config.json
```

Key options:

| Flag | Purpose |
|---|---|
| `--provider` | `heuristic` (default), `gemini`, `groq`, `anthropic`, `openai`, `local` |
| `--budget <n>` | Scenario budget per feature |
| `--min-testability` | Lowest feature testability to generate for |
| `--app-url <url>` | Base URL written into `playwright.config.js` |
| `--max-cost <usd>` | Hard spend ceiling; the run degrades rather than overspending |
| `--offline` | Nothing leaves the process |
| `--token-env <NAME>` | Env var holding a private-repo token (never a literal) |
| `--resume [runId]` | Resume a previous run |
| `--until <stage>` | Stop after a stage |
| `--generation-mode <llm\|deterministic>` | Which engine authors scenarios; defaults to `deterministic` for the `heuristic` provider and `llm` otherwise |
| `--allow-silent-fallback` | Permit deterministic substitution on LLM failure. **Off by default** — turning it on makes the run's "written by the model" figures unreliable |

## Output

```
runs/<run-id>/
├── artifacts/            # one JSON per stage — the audit trail
├── reports/
│   ├── summary.html      # start here
│   ├── security-report.json
│   └── repository-manifest.json
└── playwright-output/    # the deliverable
    ├── tests/            # Playwright specs, by module
    ├── features/         # the same scenarios in Gherkin — review these first
    ├── helpers/ fixtures/
    └── reports/
        ├── test-cases.json
        ├── open-questions.json       # what this run could not determine
        ├── validation-report.json
        ├── traceability-report.json
        ├── coverage-gaps.json
        └── generation-report.json    # per-feature provenance: model-written vs deterministic vs blocked, and why
```

The artifact trail (`runs/<run-id>/artifacts/`) additionally includes
`03-module-inventory.json` (the Module → Submodule hierarchy, with discovery
evidence) and `09b-qualification.json` (every test case's VALID/RELEVANT/
EXECUTABLE gates, its reasons, and its QA review state).

## What Phase 1 cannot tell you

Stated plainly, because a generated suite that overstates its own authority is
worse than no suite:

- **No test has been executed.** A locator can exist in source and never appear
  in the rendered DOM.
- **Coverage here is scenario coverage, not code coverage.** Nothing was
  instrumented; no claim is made about lines or branches.
- Timing, loading states and async rendering cannot be assessed statically.
- A passing exploratory test does not mean the behaviour is correct.

Phase 2 — execution, runtime verification, failure classification, AI repair —
is designed for but deliberately out of scope.

## Development

```bash
npm run build        # compile + copy assets
npm run typecheck
node dist/cli/index.js stages    # list pipeline stages
node dist/cli/index.js runs      # list previous runs
```

Adding a language means implementing one `Extractor` and registering it.
Nothing downstream changes.


## General Notes 

How are the Playwright test cases actually generated?

Think of it like a strict assembly line where the AI is never allowed to touch the whole codebase or approve its own homework:

Step 1 — Collect the files (No AI): You give it a folder on your computer, a .zip file, or a Git link. It scans the files (and hides passwords/secrets so nothing sensitive ever leaks).
Step 2 — Read the blueprints & build a map (No AI): It reads the files (even across mixed languages like JavaScript, Python, HTML, ColdFusion, SQL databases, etc.) and creates an inventory of only proven facts:
What screens/pages exist.
What buttons and text boxes exist (and their exact labels/IDs).
What rules exist (e.g., "Name is required").
Where data gets sent when you click Submit.
Step 3 — Create a "Fact Sheet" per feature: For each feature (like "Create Employee"), it puts only the proven facts into a sealed evidence packet—plus a list of things it couldn't figure out.
Step 4 — Write the test scenarios (AI or Offline Rule-Engine): Here you have a choice:
Offline mode (default, no AI needed): Built-in rules generate test scenarios directly from the fact sheet.
AI mode (Gemini, Groq, etc.): The AI is given only that small fact sheet—never the raw repository—and asked to write plain-English scenarios (happy path, invalid input, missing permissions, network failure, etc.).
Step 5 — The Strict Bouncers (No AI): Two separate rule-checking stages inspect every scenario written in Step 4:
Did it mention a button name that isn't on the fact sheet? Rejected.
Did it claim a rule or redirect happens without proof? Rejected (or downgraded to "needs human review").
Is it a duplicate of another test? Removed.
Step 6 — Mechanical translation into Playwright code (No AI by default): Once a plain-English scenario passes the bouncers, a deterministic translator (src/m08-script-generation/emitter.ts) converts each step word-for-word into Playwright browser commands using the exact button/field locators found in Step 2:
If a step's outcome is proven, it writes a real check (expect(...)).
If a step's outcome is unknown, it still performs the action (for example, simulating a dropped internet connection) and leaves a comment: "Observe what the app does here — not verified in source."
Step 7 — Final Inspection & Packaging: It double-checks the generated JavaScript files for syntax/safety errors, sorts every test into Qualified / Needs Review / Rejected, and bundles everything into downloadable reports and a clickable web UI.




How does the offline heuristic mode write English Gherkin and test cases without an AI?

It works like Mad Libs (fill-in-the-blank sentence templates) + a fixed QA checklist.

A computer doesn’t need AI to write English sentences if a human programmer already wrote the sentence templates and told it where to plug in the names from the fact sheet. Here is the exact 3-step recipe it follows:

Step A: Run a fixed checklist of "What could happen?" (exploration.ts)

The app asks 8 standard testing questions about the feature's fact sheet:

Normal workflow: Does this feature have input boxes and a Submit/Save button? → Create a "happy path" situation.
Negative: Did we find any validation rules (like "required" or "min length 5")? → Create one "invalid input" situation for each rule.
Edge cases: Are there number/text limits, or could the user submit twice or let their login expire? → Create boundary / whitespace / expired-session situations.
Permissions: Did we find a login or role check (like "Admin only")? → Create "not logged in" and "wrong role" situations.
Failure recovery: Does clicking submit call a backend URL? → Create "internet cuts out" and "server crashes (500 error)" situations.
Alternative / State-transition / Cross-feature: Checks for Cancel buttons, status rules (like Pending → Approved), or two features sharing the same database table.
Step B: Fill in the test recipe from the fact sheet (heuristic-generator.ts)

For each situation above, fixed rules build the exact list of steps using only items from the fact sheet:

Which page to open? → Uses the page URL from the fact sheet (e.g., /employees/new).
What to type? → Loops through the form's input fields (employeeName, email, etc.). For a happy path, it picks a valid sample value; for a negative test, it picks a value that breaks that specific rule (e.g., blank text for a "required" rule).
What to click? → Picks the submit button text found in source (e.g., "Save Employee").
What to expect? →
If the fact sheet proves a backend call happens, it adds: A POST request is issued to /api/employees.
If the outcome isn't proven (like when the internet cuts out), it leaves the expected result as unknown rather than guessing.
Step C: Turn the steps into English Gherkin sentences (gherkin.ts)

Finally, a template formatter converts each structured step into plain-English Given / When / Then lines:

Precondition → Given /employees/new is reachable
Fill action → When the user enters "Test Name" in "employeeName"
Click action → And the user clicks "Save Employee"
Proven outcome → Then a POST request is issued to /api/employees
Unproven outcome → Then the application's response is observed and recorded for review   # [NOT ESTABLISHED]

And from that exact same structured step list, the Playwright translator (emitter.ts) generates the .spec.js code!

So why bother having AI mode at all if offline mode already works?
Offline (heuristic) mode can only follow the fixed templates its programmers wrote—so it is 100% predictable and cannot hallucinate, but it is mechanical (broad, shallow, and uses generic sample values).
AI mode reads the same fact sheet and uses its language understanding to write smarter, more realistic test data and more nuanced scenarios—while still being blocked by the app's strict rules if it ever tries to invent something that isn't on the fact sheet.


1. What does it actually understand vs. what does it miss?

Think of the app as having translators for different languages. Some translators are fluent, some only know basic phrases, and for everything else, it just points at words that look familiar.


| Level of Understanding | Languages & Tools | What it can actually read |
| --- | --- | --- |
| Fluent (Real grammar reader) | JavaScript / TypeScript / React / Next.js / Express / NestJS / Axios / Zod / Yup / Joi / Formik, HTML & templates (CFM, JSP, PHP, ERB, Razor), Python (Flask, FastAPI, Django, SQLAlchemy, Pydantic, Requests), SQL (`CREATE TABLE`, `CHECK` rules) | Understands exact structure: buttons, input fields, click handlers, API URLs, form validations, database constraints. |
| Basic / Pattern-based (Reads common patterns, not full grammar) | ColdFusion (`.cfc`) & ColdBox, C# (.NET), Java (Spring), PHP (Laravel/Symfony) | Looks for standard patterns (like `[Required]`, `@PostMapping`, `<cffunction>`, auth tags). Can miss custom tricks, hidden conventions, or complex code. |
| Name-only / Blind (Recognizes the name, not the rules) | Rust, Go, Ruby, specialized libraries (LangChain, LangGraph, NumPy, Pandas, Seaborn, `cbjwt`, `cbsocket`, Redis, MongoDB queries, Vector DBs, etc.) | Can see in the project's shopping list (`package.json`, `requirements.txt`) that you installed Redis, MongoDB, or jQuery—but does NOT understand how they behave, validate data, or build flows. |


Important distinction:

In signatures.ts, the app recognizes the names of ~70+ tools (React, Vue, Next.js, NestJS, jQuery, Axios, MSSQL, MySQL, MongoDB, Redis, etc.) just to tell you "This project uses X."
Recognizing a library's name is NOT the same as understanding its rules. For example, it knows how to read React JSX and Axios API calls deeply, whereas for Rust, LangGraph, cbjwt, or a Vector DB, it has no special rules at all. For unknown languages like Rust or Go, it uses a simple fallback scanner (generic.ts) that only hunts for text that looks like a web link (/api/...) or an error message.


2. So what happens when the blueprint is incomplete?

You asked: "If the blueprint lacks info because we couldn't trace a package/framework, aren't the generated test cases incomplete?"

Yes, 100% — and the platform actually documents this exact problem in STATUS.md.

For example, when the creators tested it on a ColdFusion + ColdBox sample app:

ColdBox connects URLs to backend code using hidden naming conventions instead of writing them in one clear table.
Because the app couldn't trace that hidden convention, the blueprint couldn't link the frontend button to the backend database!
As a result, some test categories (like cross-feature tests) could not be generated at all.

The key difference is how this app handles that gap compared to normal AI:

Normal AI: Silently guesses what the missing library probably does and writes fake, confident-looking tests.
This app:
Stamps everything with a trust label: Facts from a fluent reader (like JavaScript/Python) get high trust; guesses from the generic text scanner get marked "inferred / low confidence."
Stops & flags broken chains: If a button clicks an endpoint whose backend handler couldn't be traced (e.g., because of a library it doesn't understand), it marks the backend as unavailable, attaches a warning (BACKEND_FLOW_UNRESOLVED), and sends the test to the QA Review Queue for a human to check.
Writes a "What I Missed" report: Instead of pretending you have 100% test coverage, it outputs coverage-gaps.json and open-questions.json saying: "I couldn't trace how this connects to the backend / I couldn't read rules from this technology."


3. Does this mean it's useless for unsupported libraries like LangChain, Redis, or Rust?

Not completely useless, just narrower:

Playwright tests are browser (UI) tests, so they mainly care about what a user sees and clicks in the browser (forms, buttons, pages, API requests leaving the browser).
If your frontend is React / HTML and your backend uses LangGraph + a Vector DB + Redis, the app can still read your React buttons, forms, and API calls—it just won't understand the inner AI/Vector-DB/Redis logic happening behind the scenes on the server.
So the UI tests it generates will cover what's visible on the screen and what API gets called, while leaving the server's internal behavior marked as [NOT ESTABLISHED] for a human QA tester to verify.
And if a company relies heavily on a missing technology (say, Rust or cbjwt), the codebase is designed so a developer can plug in one new "translator" (Extractor) for that technology without rewriting the rest of the app.












