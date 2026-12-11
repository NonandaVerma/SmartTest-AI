/*
 * Front end for the Test Intelligence Platform.
 *
 * No framework and no build step: a hash router, a fetch wrapper, and render
 * functions that return HTML strings. The data is read-only JSON produced by a
 * pipeline that already did the hard work, so the complexity a framework
 * manages — shared mutable state, fine-grained reactivity — is not present here.
 *
 * The design principle throughout: make the platform's honesty visible.
 * Established facts and open questions are never styled alike, and every claim
 * carries a route back to the source line that justifies it.
 */

/**
 * A readable description of anything that can be thrown.
 *
 * Errors reach here as Error objects, API error payloads, strings, and
 * occasionally objects with no message at all. Taking `.message` blindly
 * turns the last two into "[object Object]".
 */
/** An error payload may carry a string, an object, or nothing at all. */
function errorText(body, status) {
  const error = body?.error;
  if (typeof error === 'string' && error) return error;
  if (error) return typeof error === 'object' ? JSON.stringify(error) : String(error);
  return `Request failed (${status})`;
}

function describeError(error) {
  if (!error) return 'An unknown error occurred.';
  if (typeof error === 'string') return error;

  const message = error.message;
  if (typeof message === 'string' && message) return message;
  if (message) return JSON.stringify(message);

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

const api = {
  async get(path) {
    const res = await fetch(path, { headers: { accept: 'application/json' } });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(errorText(body, res.status));
    }
    return res.json();
  },
  async post(path, payload) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errorText(body, res.status));
    return body;
  },
  async del(path) {
    const res = await fetch(path, { method: 'DELETE' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errorText(body, res.status));
    return body;
  },
};

const state = { meta: null, cache: new Map(), activeStream: null };
const view = document.getElementById('view');

// ---------------------------------------------------------------- utilities

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const num = (value) => (value ?? 0).toLocaleString();

function when(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  const mins = Math.round((Date.now() - date.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function toast(message, ms = 3200) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

/** Visual class per evidence classification. Deliberately never uniform. */
function classTag(classification) {
  const map = {
    'implementation-backed': ['ok', 'Evidence-backed'],
    'requirement-backed': ['ok', 'Requirement-backed'],
    'partially-supported': ['warn', 'Partly supported'],
    exploratory: ['explore', 'Exploratory'],
    unsupported: ['bad', 'Unsupported'],
  };
  const [cls, label] = map[classification] || ['', classification];
  return `<span class="tag ${cls}">${esc(label)}</span>`;
}

/**
 * Which engine authored a test case.
 *
 * Shown anywhere a test is listed or described. A run is routinely mixed - the
 * model writes most cases and the deterministic engine covers what it could
 * not - and the two carry different warranties, so a reader must never have to
 * guess which they are looking at.
 */
function generationTag(mode, provider, model) {
  const llm = mode === 'llm';
  const label = llm ? 'AI' : 'Rule-based';
  const title = llm
    ? `Written by the AI model ${model || provider || ''}`.trim()
    : 'Derived from source evidence by the deterministic engine, not written by a model';
  return `<span class="tag ${llm ? 'gen-llm' : 'gen-det'}" title="${esc(title)}">${esc(label)}</span>`;
}

/**
 * How a provider reports being usable.
 *
 * A hosted provider needs a key; a local server needs to be running and to
 * have a model pulled. Saying "key not set" about a local server sends
 * somebody looking for a key that was never required.
 */
function providerReadiness(provider) {
  if (provider.id === 'local') {
    return provider.ready ? ' — running' : ' — not running';
  }
  return provider.ready ? ' — key detected' : ' — key not set';
}

const DISCIPLINE_LABELS = {
  functional: 'Functional',
  'end-to-end': 'End-to-End',
  'role-based-access': 'Role Access',
  'ui-ux': 'UI/UX',
  api: 'API',
  security: 'Security',
  regression: 'Regression',
};

const DISCIPLINE_DESCRIPTIONS = {
  functional: 'Checks that a feature works as implemented.',
  'end-to-end': 'Checks a complete task from start to finish, usually across features.',
  'role-based-access': 'Checks that each user sees only what they are permitted to.',
  'ui-ux': 'Checks that screens, controls and states display correctly.',
  api: 'Checks that the backend receives and returns the expected data.',
  security: 'Exercises an access control or server-side validation the implementation enforces.',
  regression: 'Evidence-backed behaviour worth re-running after every change.',
};

/** Security and role-access are visually distinct — they are what people look for. */
function disciplineTags(disciplines) {
  if (!disciplines?.length) return '<span class="tag">—</span>';
  const emphasis = { security: 'bad', 'role-based-access': 'warn', 'end-to-end': 'blue', api: 'blue' };

  return `<div class="pill-row">${disciplines
    .map((d) => `<span class="tag ${emphasis[d] || 'outline'}" title="${esc(DISCIPLINE_DESCRIPTIONS[d] || '')}">${esc(DISCIPLINE_LABELS[d] || d)}</span>`)
    .join('')}</div>`;
}

function testabilityTag(value) {
  const cls = value === 'high' ? 'ok' : value === 'medium' ? 'accent' : value === 'limited' ? 'warn' : '';
  return `<span class="tag ${cls}">${esc(value)}</span>`;
}

function coverageTag(value) {
  const cls = value === 'complete' ? 'ok' : value === 'partial' ? 'warn' : value === 'unavailable' ? 'bad' : '';
  return `<span class="tag ${cls}">${esc(value)}</span>`;
}

/** An evidence reference that opens the source drawer when clicked. */
function evidenceLink(runId, evidence, label) {
  if (!evidence || !evidence.file) return '';
  const lines = evidence.line_start
    ? `:${evidence.line_start}${evidence.line_end && evidence.line_end !== evidence.line_start ? `-${evidence.line_end}` : ''}`
    : '';
  const text = label || `${evidence.file}${lines}`;
  return `<span class="ev-link" data-source="${esc(runId)}" data-file="${esc(evidence.file)}"
    data-start="${evidence.line_start || ''}" data-end="${evidence.line_end || ''}"
    title="View source">${esc(text)}</span>`;
}

function empty(icon, title, detail) {
  return `<div class="empty"><div class="big">${icon}</div><div><strong>${esc(title)}</strong></div>
    ${detail ? `<div style="margin-top:.4rem">${esc(detail)}</div>` : ''}</div>`;
}

function bar(segments) {
  const total = segments.reduce((sum, s) => sum + s.value, 0) || 1;
  return `<div class="bar">${segments
    .filter((s) => s.value > 0)
    .map((s) => `<span class="b-${s.cls}" style="width:${(s.value / total) * 100}%" title="${esc(s.label)}: ${s.value}"></span>`)
    .join('')}</div>`;
}

// ------------------------------------------------------------------- router

const routes = [
  [/^\/?$/, renderRuns],
  [/^\/new$/, renderNewRun],
  [/^\/job\/([^/]+)$/, renderJob],
  // The rest-of-path form (`.+`) is what lets a tab address a nested page —
  // `modules/MOD_X`, later `modules/MOD_X/FEAT_Y` — without a new route per
  // level. `renderRun` splits it back into [tab, ...rest] itself.
  [/^\/run\/([^/]+)\/(.+)$/, renderRun],
  [/^\/run\/([^/]+)()$/, renderRun],
  
];

async function router() {
  // Leaving a page must tear down its event stream, or a background run keeps
  // pushing updates into a view that no longer exists.
  if (state.activeStream) { state.activeStream.close(); state.activeStream = null; }

  const hash = location.hash.replace(/^#/, '') || '/';
  const [pathname, queryString] = hash.split('?');
  const query = new URLSearchParams(queryString || '');

  for (const [pattern, handler] of routes) {
    const match = pattern.exec(pathname);
    if (!match) continue;

    document.querySelectorAll('.topnav a').forEach((a) => a.classList.remove('active'));
    const navKey = pathname === '/new' ? 'new' : 'runs';
    document.querySelector(`.topnav a[data-nav="${navKey}"]`)?.classList.add('active');

    view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading…</div>';
    try {
      await handler(...match.slice(1), query);
    } catch (error) {
      // Render what actually went wrong. `esc(error.message)` alone printed
      // "[object Object]" whenever the thrown value was not a plain Error,
      // which hid every real cause behind the least useful string possible.
      view.innerHTML = `<div class="note warn"><strong>Could not load this view</strong>
        ${esc(describeError(error))}
        ${error?.stack ? `<details style="margin-top:.5rem"><summary>Technical detail</summary>
          <pre style="white-space:pre-wrap;font-size:.75rem">${esc(String(error.stack))}</pre></details>` : ''}
      </div>`;
      // Also leave it in the console, where a developer looks first.
      console.error('View failed:', error);
    }
    return;
  }

  view.innerHTML = empty('🧭', 'Page not found', 'Check the URL, or go back to the analyses list.');
}

// -------------------------------------------------------------- runs list

async function renderRuns() {
  const [{ runs }, { sources }] = await Promise.all([
    api.get('/api/runs'),
    api.get('/api/sources').catch(() => ({ sources: [] })),
  ]);

  if (!runs.length) {
    // An empty list is the first thing most people see. Offering something
    // concrete to click beats an empty state plus a blank text box.
    view.innerHTML = `
      <div class="page-head"><div><h1>Analyses</h1>
        <div class="sub">Nothing analysed yet. Pick a project below, or point the platform anywhere.</div></div></div>

      ${sources.length ? `
        <h2>Available projects</h2>
        <div class="cards">${sources.map(sourceCard).join('')}</div>
        <div style="margin-top:1.5rem;text-align:center">
          <a class="btn" href="#/new">Analyse something else</a>
        </div>`
        : `${empty('🔍', 'No analyses yet', 'Point the platform at a repository to see what it finds.')}
           <div style="text-align:center"><a class="btn btn-primary" href="#/new">Start an analysis</a></div>`}`;
    return;
  }

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Analyses</h1>
        <div class="sub">${runs.length} run${runs.length === 1 ? '' : 's'} · artifacts in <span class="mono">${esc(state.meta?.workspace || 'runs/')}</span></div>
      </div>
      <div class="actions"><a class="btn btn-primary" href="#/new">New analysis</a></div>
    </div>
    <div class="cards">${runs.map(runCard).join('')}</div>

    ${sources.filter((s) => s.kind === 'example').length ? `
      <h2 style="margin-top:2rem">Available projects</h2>
      <div class="cards">${sources.filter((s) => s.kind === 'example').map(sourceCard).join('')}</div>` : ''}`;
}

/** A project you can analyse, as opposed to an analysis you already ran. */
function sourceCard(source) {
  return `<a class="card" href="#/new?source=${encodeURIComponent(source.path)}">
    <div class="card-head">
      <div style="flex:1;min-width:0">
        <div class="card-title truncate">${esc(source.label)}</div>
        <div class="card-sub truncate">${esc(source.path)}</div>
      </div>
      <span class="tag ${source.kind === 'example' ? 'accent' : ''}">${source.kind === 'example' ? 'Sample' : 'Recent'}</span>
    </div>
    <div style="font-size:.78rem;color:var(--text-faint);margin-top:.5rem">
      ${source.file_count !== undefined ? `${num(source.file_count)} files` : esc(source.detail)}
      ${source.languages?.length ? ` · ${esc(source.languages.join(' · '))}` : ''}
    </div>
    <div style="margin-top:.75rem"><span class="btn btn-sm btn-primary">Analyse this</span></div>
  </a>`;
}

function runCard(run) {
  const statusTag = {
    completed: '<span class="tag ok">Complete</span>',
    running: '<span class="tag accent"><span class="spinner"></span> Running</span>',
    failed: `<span class="tag bad">Failed at ${esc(run.failed_stage || '?')}</span>`,
    partial: `<span class="tag warn">${run.stages_completed}/${run.stages_total} stages</span>`,
  }[run.status];

  const metrics = run.counts
    ? `<div class="card-metrics">
        <div class="card-metric"><span class="n">${num(run.counts.features)}</span><span class="l">Features</span></div>
        <div class="card-metric"><span class="n">${num(run.counts.tests)}</span><span class="l">Tests</span></div>
        <div class="card-metric"><span class="n">${num(run.counts.scripts)}</span><span class="l">Files</span></div>
        <div class="card-metric"><span class="n" style="color:var(--explore)">${num(run.counts.exploratory)}</span><span class="l">Exploratory</span></div>
      </div>`
    : '';

  return `<a class="card" href="#/run/${esc(run.run_id)}">
    <div class="card-head">
      <div style="flex:1;min-width:0">
        <div class="card-title truncate">${esc(run.application_name)}</div>
        <div class="card-sub truncate">${esc(run.source_reference || run.run_id)}</div>
      </div>
      ${statusTag}
    </div>
    <div style="font-size:.78rem;color:var(--text-faint)">
      ${when(run.created_at)}${run.primary_stack.length ? ` · ${esc(run.primary_stack.slice(0, 4).join(' · '))}` : ''}
    </div>
    ${metrics}
  </a>`;
}

// --------------------------------------------------------------- new run

async function renderNewRun(query) {
  const meta = state.meta || (await loadMeta());
  const { sources } = await api.get('/api/sources').catch(() => ({ sources: [] }));
  const preset = query?.get('source') || '';

  view.innerHTML = `
    <div class="page-head"><div>
      <h1>New analysis</h1>
      <div class="sub">Point the platform at an application. Nothing is executed — it reads source and generates tests.</div>
    </div></div>

    <form class="form" id="run-form">
      <div class="field">
        <label for="source">Source</label>
        <div class="hint">A local folder path, a git URL, or a .zip archive. The platform only reads — it never writes to your project.</div>
        <div class="connect-row">
          <input type="text" id="source" name="source" required value="${esc(preset)}"
                 placeholder="D:\\projects\\my-app   or   https://github.com/org/repo">
          <button type="button" class="btn" id="connect-btn">Connect</button>
        </div>
        ${sources.length ? `
          <div class="pill-row" style="margin-top:.5rem">
            ${sources.slice(0, 8).map((s) => `
              <button type="button" class="btn btn-sm source-pick" data-path="${esc(s.path)}">
                ${esc(s.label)}${s.file_count !== undefined ? ` <span style="color:var(--text-faint)">· ${num(s.file_count)} files</span>` : ''}
              </button>`).join('')}
          </div>` : ''}

        <div id="connect-status" class="connect-status"></div>
      </div>

      <div class="field">
        <label for="generationMode">How scenarios are written</label>
        <div class="hint">
          This choice is yours and the platform will not change it part-way through a run.
        </div>
        <select id="generationMode" name="generationMode">
          <option value="llm">AI model — richer scenarios, hosted or on this machine</option>
          <option value="deterministic" selected>Deterministic engine — offline, no model needed</option>
        </select>
      </div>

      <div class="field hidden" id="provider-field">
        <label for="provider">Provider</label>
        <select id="provider" name="provider">
          ${meta.providers.filter((p) => p.id !== 'heuristic').map((p) => `
            <option value="${esc(p.id)}" ${p.ready ? '' : 'disabled'}>
              ${esc(p.label)}${providerReadiness(p)}
            </option>`).join('')}
        </select>
        <div class="hint" id="provider-note" style="margin-top:.35rem"></div>
      </div>

      <div class="field hidden" id="model-field">
        <label for="model">Model</label>
        <div class="hint" id="model-note"></div>
        <select id="model" name="model"></select>
      </div>

      <div class="note hidden" id="fallback-notice" style="margin-bottom:1rem">
        <strong>If the model fails on a feature, it is tried again before anything else happens.</strong>
        Most failures are temporary — the provider is busy — so the feature goes back in the queue and
        is retried later in the run. Only if every attempt fails does the deterministic engine write
        that feature instead, and those test cases are labelled <em>Rule-based</em> everywhere they
        appear, so you can always tell which engine wrote what.
      </div>

      <div class="note hidden" id="deterministic-notice" style="margin-bottom:1rem">
        <strong>Scenarios and Gherkin will come from the deterministic engine.</strong>
        It cannot invent behaviour, runs offline, and sends nothing off this machine — but it
        explores a narrower set of situations than a model does.
      </div>

      <div class="field-row">
        <div class="field">
          <label for="budget">Scenarios per feature</label>
          <div class="hint">A baseline, adjusted by complexity and risk.</div>
          <input type="number" id="budget" name="budget" min="1" max="20" value="8">
        </div>
        <div class="field">
          <label for="minTestability">Minimum testability</label>
          <div class="hint">Features below this are not sent for generation.</div>
          <select id="minTestability" name="minTestability">
            <option value="limited" selected>Limited and above</option>
            <option value="medium">Medium and above</option>
            <option value="high">High only</option>
          </select>
        </div>
      </div>

      <div class="field">
        <label for="appUrl">Application base URL <span style="font-weight:400;color:var(--text-faint)">(optional)</span></label>
        <div class="hint">Written into playwright.config.js. You can set it later instead.</div>
        <input type="text" id="appUrl" name="appUrl" placeholder="http://localhost:3000">
      </div>

      <details class="acc">
        <summary>Advanced</summary>
        <div>
          <div class="field" style="margin-top:.75rem">
            <label for="until">Stop after stage</label>
            <div class="hint">Useful for a first look: stop at the registry to see what was discovered before generating.</div>
            <select id="until" name="until">
              <option value="">Run the full pipeline</option>
              ${meta.stages.map((s) => `<option value="${esc(s.stage)}">${s.index}. ${esc(s.title)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="exclude">Exclude paths</label>
            <div class="hint">Comma-separated. Added to the built-in exclusions.</div>
            <input type="text" id="exclude" name="exclude" placeholder="legacy/**, vendor/**">
          </div>
          <label class="check"><input type="checkbox" id="includeTests" name="includeTests">
            <span>Analyse the repository's existing test files</span></label>
          <label class="check"><input type="checkbox" id="useLlmForCode" name="useLlmForCode">
            <span>Use the model for code generation too <span style="color:var(--text-faint)">(the deterministic emitter is usually better here — locators are already resolved)</span></span></label>
        </div>
      </details>

      <div style="display:flex;gap:.6rem;margin-top:1.5rem">
        <button type="submit" class="btn btn-primary" id="submit-btn">Start analysis</button>
        <a class="btn" href="#/">Cancel</a>
      </div>
      <div id="form-error" class="note warn hidden" style="margin-top:1rem"></div>
    </form>

    <div id="credential-overlay" class="scrim hidden"></div>
    <div id="credential-modal-wrap" class="modal-wrap hidden">
      <div class="modal">
        <div class="modal-head">
          <div class="modal-title">This repository requires access</div>
          <div class="modal-sub" id="credential-modal-url"></div>
        </div>
        <form id="credential-form">
          <div class="modal-body">
            <div class="note" id="credential-modal-message"></div>
            <div class="field">
              <label for="cred-host">Host</label>
              <select id="cred-host">
                <option value="git-github">GitHub</option>
                <option value="git-gitlab">GitLab</option>
                <option value="git-bitbucket">Bitbucket</option>
                <option value="git-generic">Self-hosted / other</option>
              </select>
            </div>
            <div class="field">
              <label for="cred-username">Username or email <span style="font-weight:400;color:var(--text-faint)">(optional for GitHub)</span></label>
              <input type="text" id="cred-username" autocomplete="username">
            </div>
            <div class="field">
              <label for="cred-token">Personal access token</label>
              <div class="hint">
                GitHub and GitLab Cloud no longer accept an account password here — use a token with
                repository read access instead.
              </div>
              <input type="password" id="cred-token" autocomplete="current-password" required>
            </div>
            <div id="credential-error" class="note warn hidden"></div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" id="credential-cancel">Cancel</button>
            <button type="submit" class="btn btn-primary" id="credential-submit">Connect</button>
          </div>
        </form>
      </div>
    </div>`;

  const modeSelect = document.getElementById('generationMode');
  const providerField = document.getElementById('provider-field');
  const providerSelect = document.getElementById('provider');
  const note = document.getElementById('provider-note');

  const modelField = document.getElementById('model-field');
  const modelSelect = document.getElementById('model');

  const fallbackNotice = document.getElementById('fallback-notice');
  const deterministicNotice = document.getElementById('deterministic-notice');

  const modelNote = document.getElementById('model-note');

  const updateProvider = () => {
    const provider = meta.providers.find((p) => p.id === providerSelect.value);
    note.textContent = provider ? provider.note : '';

    const models = provider?.models ?? [];
    const isLocal = provider?.id === 'local';

    // The model list is always shown for a chosen provider, even when empty:
    // hiding it on a local server with nothing pulled looks like the page is
    // broken, rather than like there is nothing to choose.
    modelField.classList.toggle('hidden', modeSelect.value !== 'llm' || !provider);

    if (isLocal) {
      modelNote.textContent = models.length
        ? 'These are the models your local server is serving right now. Nothing leaves this machine, ' +
          'and there is no per-day limit — but a local model is slower, and a large repository can take hours.'
        : 'No models found. Start your local server and pull a model (for example: ollama pull qwen3.5:4b), ' +
          'then reload this page.';
    } else {
      modelNote.textContent =
        'Free-tier quota matters more than capability here: the platform makes roughly one call per ' +
        'feature, so a model capped at 20 requests/day will leave most of a real repository ungenerated.';
    }

    modelSelect.innerHTML = models.length
      ? models
          .map(
            (m) => `<option value="${esc(m.id)}" ${m.recommended ? 'selected' : ''}>
          ${esc(m.label)}${m.quota ? ` — ${esc(m.quota)}` : ''}${m.recommended ? '  (recommended)' : ''}
        </option>`,
          )
          .join('')
      : '<option value="" disabled selected>No models available</option>';
  };

  const updateMode = () => {
    const usingLlm = modeSelect.value === 'llm';

    providerField.classList.toggle('hidden', !usingLlm);
    fallbackNotice.classList.toggle('hidden', !usingLlm);
    deterministicNotice.classList.toggle('hidden', usingLlm);

    // Saying "no key is configured" before the run starts beats discovering it
    // forty features in, when every one of them is blocked for the same reason.
    const ready = meta.providers.some((p) => p.id !== 'heuristic' && p.ready);
    if (usingLlm && !ready) {
      note.textContent =
        'No hosted provider key was found and no local model server is running. Add a key to .env and ' +
        'restart, start a local server, or use the deterministic engine.';
    }

    updateProvider();
  };

  providerSelect.addEventListener('change', updateProvider);
  modeSelect.addEventListener('change', updateMode);
  updateMode();

  // ----------------------------------------------------- connect source
  //
  // A clone attempted blind cannot tell a QA engineer "this needs a token" or
  // "pick a branch" until AFTER it has already failed in a confusing way (a
  // private repo with no credential, or a URL copied straight from a browser
  // tab that names a branch in its path, both produce a raw git/protocol
  // error otherwise). This step answers both questions first, without doing
  // a full clone, so the real run only ever starts against a source that is
  // confirmed reachable.
  const sourceInput = document.getElementById('source');
  const connectBtn = document.getElementById('connect-btn');
  const connectStatus = document.getElementById('connect-status');
  const submitBtn = document.getElementById('submit-btn');

  // The one piece of state this whole flow exists to produce: a branch and
  // credential (if any) the user has explicitly confirmed, carried untouched
  // into the run payload — never re-derived or guessed at submit time.
  let connection = { confirmed: false, branch: undefined, credential: undefined };

  const guessHost = (url) => {
    const lower = url.toLowerCase();
    if (lower.includes('github.com')) return 'git-github';
    if (lower.includes('gitlab')) return 'git-gitlab';
    if (lower.includes('bitbucket')) return 'git-bitbucket';
    return 'git-generic';
  };

  const setConnected = (label) => {
    connection.confirmed = true;
    submitBtn.disabled = false;
    submitBtn.title = '';
  };

  const setUnconfirmed = () => {
    connection = { confirmed: false, branch: undefined, credential: undefined };
    submitBtn.disabled = true;
    submitBtn.title = 'Connect to the source first.';
  };

  const renderBranchPicker = (result) => {
    const branches = result.branches && result.branches.length ? result.branches : [];
    const selected = result.detectedBranch || result.defaultBranch || branches[0];
    connection.branch = selected;

    const detectedNote = result.detectedBranch
      ? `<div class="hint">Detected branch "<strong>${esc(result.detectedBranch)}</strong>" from the URL you pasted.</div>`
      : '';

    connectStatus.innerHTML = `
      <div class="note" style="border-color:var(--ok, var(--border))">
        <strong>Connected</strong> — ${esc(result.cleanUrl || '')}
        ${branches.length ? `
          <div class="branch-pick" style="margin-top:.5rem">
            <label for="branch-pick" style="margin:0">Branch</label>
            <select id="branch-pick">
              ${branches.map((b) => `<option value="${esc(b)}" ${b === selected ? 'selected' : ''}>${esc(b)}${b === result.defaultBranch ? ' (default)' : ''}</option>`).join('')}
            </select>
          </div>` : ''}
        ${detectedNote}
      </div>`;

    const branchPick = document.getElementById('branch-pick');
    if (branchPick) branchPick.addEventListener('change', () => { connection.branch = branchPick.value; });

    setConnected();
  };

  const renderLocalConnected = (kind) => {
    connectStatus.innerHTML = `<div class="note"><strong>Connected</strong> — ${kind === 'zip' ? 'archive found' : 'local path found'}.</div>`;
    setConnected();
  };

  const renderSourceError = (result) => {
    connectStatus.innerHTML = `
      <div class="source-error-card">
        <div class="title">⚠ ${esc(result.title)}</div>
        <div>${esc(result.message)}</div>
        <div class="guidance">${esc(result.guidance)}</div>
        ${result.technical ? `
          <details>
            <summary>Technical details</summary>
            <pre>${esc(result.technical)}</pre>
          </details>` : ''}
      </div>`;
  };

  const doProbe = async (credential) => {
    const source = sourceInput.value.trim();
    if (!source) return;

    setUnconfirmed();
    connectBtn.disabled = true;
    connectBtn.innerHTML = '<span class="spinner"></span> Connecting…';
    connectStatus.innerHTML = '';

    try {
      const result = await api.post('/api/source/probe', { source, credential });

      if (!result.ok) {
        if (result.requiresCredentials) {
          openCredentialModal(source, result);
        } else {
          renderSourceError(result);
        }
        return;
      }

      connection.credential = credential;

      if (result.kind === 'git') {
        renderBranchPicker(result);
      } else {
        renderLocalConnected(result.kind);
      }
      closeCredentialModal();
    } catch (error) {
      renderSourceError({ title: 'Could not reach the platform', message: error.message, guidance: 'Retry in a moment.' });
    } finally {
      connectBtn.disabled = false;
      connectBtn.textContent = 'Connect';
    }
  };

  connectBtn.addEventListener('click', () => doProbe(connection.credential));
  sourceInput.addEventListener('input', setUnconfirmed);
  setUnconfirmed();

  // --------------------------------------------------- credential modal
  const credOverlay = document.getElementById('credential-overlay');
  const credWrap = document.getElementById('credential-modal-wrap');
  const credForm = document.getElementById('credential-form');
  const credUrlLabel = document.getElementById('credential-modal-url');
  const credMessage = document.getElementById('credential-modal-message');
  const credError = document.getElementById('credential-error');
  const credHost = document.getElementById('cred-host');
  const credUsername = document.getElementById('cred-username');
  const credToken = document.getElementById('cred-token');

  function openCredentialModal(source, result) {
    credUrlLabel.textContent = source;
    credMessage.textContent = `${result.message} ${result.guidance}`.trim();
    credHost.value = guessHost(source);
    credError.classList.add('hidden');
    credOverlay.classList.remove('hidden');
    credWrap.classList.remove('hidden');
    credToken.focus();
  }

  function closeCredentialModal() {
    credOverlay.classList.add('hidden');
    credWrap.classList.add('hidden');
    credError.classList.add('hidden');
  }

  document.getElementById('credential-cancel').addEventListener('click', closeCredentialModal);
  credOverlay.addEventListener('click', closeCredentialModal);

  credForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = document.getElementById('credential-submit');
    submit.disabled = true;
    submit.innerHTML = '<span class="spinner"></span> Connecting…';

    const credential = { username: credUsername.value.trim() || undefined, token: credToken.value, host: credHost.value };

    try {
      const result = await api.post('/api/source/probe', { source: sourceInput.value.trim(), credential });

      if (!result.ok) {
        credError.textContent = `${result.title}: ${result.message}`;
        credError.classList.remove('hidden');
        return;
      }

      connection.credential = credential;
      if (result.kind === 'git') renderBranchPicker(result);
      else renderLocalConnected(result.kind);
      closeCredentialModal();
    } catch (error) {
      credError.textContent = error.message;
      credError.classList.remove('hidden');
    } finally {
      submit.disabled = false;
      submit.textContent = 'Connect';
    }
  });

  document.querySelectorAll('.source-pick').forEach((button) => {
    button.addEventListener('click', () => {
      sourceInput.value = button.dataset.path;
      doProbe();
    });
  });

  if (sourceInput.value.trim()) doProbe();

  document.getElementById('run-form').addEventListener('submit', async (event) => {
    event.preventDefault();

    const button = document.getElementById('submit-btn');
    const errorBox = document.getElementById('form-error');
    errorBox.classList.add('hidden');

    if (!connection.confirmed) {
      errorBox.textContent = 'Connect to the source before starting analysis.';
      errorBox.classList.remove('hidden');
      return;
    }

    button.disabled = true;
    button.innerHTML = '<span class="spinner"></span> Starting…';

    const exclude = document.getElementById('exclude').value.trim();

    const usingLlm = modeSelect.value === 'llm';

    const payload = {
      source: sourceInput.value.trim(),
      // Carried from the confirmed connect step — never re-derived here, so
      // the run uses exactly the branch and credential the user saw and
      // approved, not a fresh guess.
      branch: connection.branch,
      credential: connection.credential,
      // Mode is sent explicitly rather than inferred from the provider, so the
      // run records what was chosen instead of what was guessed.
      generationMode: modeSelect.value,
      provider: usingLlm ? providerSelect.value : 'heuristic',
      model: !usingLlm || modelField.classList.contains('hidden') ? undefined : modelSelect.value || undefined,
      budget: Number(document.getElementById('budget').value) || undefined,
      minTestability: document.getElementById('minTestability').value,
      appUrl: document.getElementById('appUrl').value.trim() || undefined,
      until: document.getElementById('until').value || undefined,
      includeTests: document.getElementById('includeTests').checked,
      useLlmForCode: document.getElementById('useLlmForCode').checked,
      excludeGlobs: exclude ? exclude.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    };

    try {
      const job = await api.post('/api/runs', payload);
      location.hash = `#/job/${job.job_id}`;
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.classList.remove('hidden');
      button.disabled = false;
      button.textContent = 'Start analysis';
    }
  });
}

// --------------------------------------------------------- live job view

async function renderJob(jobId) {
  const meta = state.meta || (await loadMeta());
  const job = await api.get(`/api/jobs/${jobId}`);

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Analysing</h1>
        <div class="sub mono">${esc(job.source)}</div>
      </div>
      <div class="actions">
        <span id="job-status">${jobStatusTag(job.status)}</span>
        <button class="btn btn-sm" id="job-stop" ${job.status === 'running' ? '' : 'hidden'}>Stop run</button>
      </div>
    </div>

    <div class="split">
      <div class="panel">
        <div class="panel-title">Pipeline</div>
        <div class="stage-list" id="stage-list">
          ${meta.stages.map((s) => `
            <div class="stage-row" data-stage="${esc(s.stage)}">
              <span class="stage-dot"></span>
              <span>${s.index}. ${esc(s.title)}</span>
            </div>`).join('')}
        </div>
      </div>

      <div class="panel">
        <div class="panel-title">Output</div>
        <div class="log" id="job-log"></div>
      </div>
    </div>

    <div id="job-result" style="margin-top:1rem"></div>`;

  const logEl = document.getElementById('job-log');
  const statusEl = document.getElementById('job-status');
  const resultEl = document.getElementById('job-result');
  const stopBtn = document.getElementById('job-stop');

  stopBtn?.addEventListener('click', async () => {
    // Disabled immediately so a second click cannot queue a second request,
    // but the status only changes to "Stopped" when the run actually stops -
    // claiming otherwise would be a lie while the model is still working.
    stopBtn.disabled = true;
    stopBtn.textContent = 'Stopping…';
    statusEl.innerHTML = jobStatusTag('stopping');

    try {
      await api.post(`/api/jobs/${jobId}/stop`, {});
    } catch (error) {
      stopBtn.disabled = false;
      stopBtn.textContent = 'Stop run';
      toast(`Could not stop the run: ${error.message}`);
    }
  });

  const applyEvent = (event) => {
    if (event.type === 'stage') {
      document.querySelectorAll('.stage-row').forEach((row) => {
        if (row.classList.contains('active')) { row.classList.remove('active'); row.classList.add('done'); }
      });
      document.querySelector(`.stage-row[data-stage="${event.stage}"]`)?.classList.add('active');

      const line = document.createElement('div');
      line.className = 'stage';
      line.textContent = `[${event.stage_index}/${event.stage_total}] ${event.stage_title}`;
      logEl.appendChild(line);
    } else if (event.type === 'log') {
      const line = document.createElement('div');
      line.className = `lv-${event.level}`;
      line.textContent = event.message;
      logEl.appendChild(line);
    } else if (event.type === 'done') {
      const stopped = event.status === 'cancelled';
      document.querySelector('.stage-row.active')?.classList.replace('active', stopped ? 'failed' : 'done');
      statusEl.innerHTML = jobStatusTag(stopped ? 'cancelled' : 'completed');
      stopBtn?.setAttribute('hidden', '');

      resultEl.innerHTML = stopped
        ? `<div class="note warn"><strong>Run stopped</strong>
            Everything finished before you stopped it has been kept, and the local model has been released.
            ${event.run_id ? `<a class="btn btn-sm" style="margin-top:.5rem" href="#/run/${esc(event.run_id)}">View what was produced</a>` : ''}</div>`
        : `<div class="note"><strong>Analysis complete</strong>
            <a class="btn btn-primary btn-sm" style="margin-top:.5rem" href="#/run/${esc(event.run_id)}">View results</a></div>`;
      refreshBusy();
    } else if (event.type === 'error') {
      document.querySelector('.stage-row.active')?.classList.replace('active', 'failed');
      statusEl.innerHTML = jobStatusTag('failed');
      stopBtn?.setAttribute('hidden', '');
      resultEl.innerHTML = `<div class="note warn"><strong>Analysis failed</strong>${esc(event.message)}</div>`;
      refreshBusy();
    }

    logEl.scrollTop = logEl.scrollHeight;
  };

  // Finished jobs render from the buffer; live ones subscribe for the rest.
  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
    job.events.forEach(applyEvent);
    return;
  }

  const stream = new EventSource(`/api/jobs/${jobId}/events`);
  state.activeStream = stream;

  stream.onmessage = (message) => {
    try { applyEvent(JSON.parse(message.data)); } catch { /* keep-alive frames */ }
  };
  stream.onerror = () => {
    // The server closes the stream when the job ends; that is not an error.
    stream.close();
    state.activeStream = null;
  };
}

function jobStatusTag(status) {
  return {
    queued: '<span class="tag">Queued</span>',
    running: '<span class="tag accent"><span class="spinner"></span> Running</span>',
    completed: '<span class="tag ok">Complete</span>',
    failed: '<span class="tag bad">Failed</span>',
    stopping: '<span class="tag warn"><span class="spinner"></span> Stopping</span>',
    // Deliberate, so it must not wear the colour of a failure.
    cancelled: '<span class="tag warn">Stopped</span>',
  }[status] || `<span class="tag">${esc(status)}</span>`;
}

// ---------------------------------------------------------------- run view

const TABS = [
  ['overview', 'Overview'],
  ['modules', 'Modules'],
  ['features', 'Features'],
  ['tests', 'Test cases'],
  ['qa-queue', 'QA Review Queue'],
  ['gherkin', 'Gherkin'],
  ['scripts', 'Scripts'],
  ['questions', 'Open questions'],
  ['coverage', 'Coverage'],
  ['rejected', 'Refused'],
  ['diagnostics', 'Diagnostics'],
];

async function renderRun(runId, tabPath, query) {
  // `tabPath` can be a bare tab ("modules") or a nested address
  // ("modules/MOD_X", later "modules/MOD_X/FEAT_Y") — split once here so
  // every renderer below just receives whatever ids follow its own tab.
  const [active, ...rest] = (tabPath || 'overview').split('/');
  const overview = await cached(`overview:${runId}`, () => api.get(`/api/runs/${runId}`));

  const counts = overview.card.counts || {};

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>${esc(overview.card.application_name)}</h1>
        <div class="sub mono">${esc(overview.card.source_reference || runId)} · ${when(overview.card.created_at)}</div>
      </div>
      <div class="actions">
        <a class="btn btn-sm" href="/api/runs/${esc(runId)}/download">Download package</a>
        <button class="btn btn-sm btn-danger" id="delete-run">Delete</button>
      </div>
    </div>

    <div class="tabs">
      ${TABS.map(([key, label]) => {
        const count = { features: counts.features, tests: counts.tests, scripts: counts.scripts }[key];
        return `<a href="#/run/${esc(runId)}/${key}" class="${key === active ? 'active' : ''}">${esc(label)}${
          count !== undefined ? `<span class="count">${count}</span>` : ''
        }</a>`;
      }).join('')}
    </div>

    <div id="tab-body"><div class="loading"><span class="spinner"></span> Loading…</div></div>`;

  document.getElementById('delete-run').addEventListener('click', async () => {
    if (!confirm(`Delete this analysis and all its artifacts?\n\n${overview.card.application_name}\n${runId}\n\nThis cannot be undone.`)) return;
    try {
      await api.del(`/api/runs/${runId}`);
      state.cache.clear();
      toast('Analysis deleted');
      location.hash = '#/';
    } catch (error) {
      toast(error.message);
    }
  });

  const body = document.getElementById('tab-body');
  const renderers = {
    overview: () => renderOverview(runId, overview),
    modules: () => renderModules(runId, rest),
    features: () => renderFeatures(runId),
    tests: () => renderTests(runId, query),
    'qa-queue': () => renderQaQueue(runId),
    gherkin: () => renderGherkinTab(runId),
    scripts: () => renderScripts(runId),
    questions: () => renderQuestions(runId),
    coverage: () => renderCoverage(runId),
    rejected: () => renderRejected(runId),
    diagnostics: () => renderDiagnostics(runId),
  };

  try {
    body.innerHTML = await renderers[active]();
    wireTabBehaviour(runId, active);
  } catch (error) {
    body.innerHTML = `<div class="note warn"><strong>Could not load this tab</strong>${esc(describeError(error))}</div>`;
  }
}

// ----------------------------------------------------------------- overview

function renderOverview(runId, data) {
  const parts = [];
  const gen = data.generation;

  if (!data.registry) {
    parts.push(`<div class="note warn"><strong>This run did not reach the registry stage</strong>
      ${data.card.status === 'failed' ? `It failed at <span class="mono">${esc(data.card.failed_stage)}</span>.` : 'It was stopped early.'}</div>`);
  }

  parts.push(`<div class="stats">
    <div class="stat"><div class="n">${num(data.ingestion?.files_scanned)}</div><div class="l">Files analysed</div></div>
    <div class="stat"><div class="n">${num(data.registry?.stats.modules)}</div><div class="l">Modules</div></div>
    <div class="stat"><div class="n">${num(data.registry?.total_submodules)}</div><div class="l">Submodules</div></div>
    <div class="stat"><div class="n">${num(data.registry?.stats.features)}</div><div class="l">Features</div></div>
  </div>`);

  // Qualification (Module 09b) is the authoritative "is this test case
  // trustworthy" verdict — re-derived from Modules 06/07/09, never the same
  // number as "approved" below, which is M07's own, narrower verdict before
  // script readiness and relevance/executability gates are folded in.
  const qual = data.qualification;
  if (qual) {
    parts.push(`<div class="stats" style="margin-top:.5rem">
      <div class="stat ok"><div class="n">${num(qual.qualified)}</div><div class="l">Qualified</div></div>
      <div class="stat warn"><div class="n">${num(qual.needs_review)}</div><div class="l">Needs review</div></div>
      <div class="stat ${qual.rejected ? 'bad' : ''}"><div class="n">${num(qual.rejected)}</div><div class="l">Rejected</div></div>
      <div class="stat"><div class="n">${num(qual.duplicate)}</div><div class="l">Duplicate</div></div>
    </div>
    <p class="lede" style="margin-top:.4rem">
      Qualification combines VALID/RELEVANT/EXECUTABLE gates across Modules 06, 07 and 09 — a
      critical failure on one can never be offset by strength on another.
      <a href="#/run/${esc(runId)}/qa-queue">Review the ${num(qual.needs_review)} case(s) needing a decision →</a>
    </p>`);
  }

  // The platform's central caveat, stated before anything else is read.
  parts.push(`<div class="note warn">
    <strong>No test here has been executed.</strong>
    Everything was generated from static source analysis and validated statically. A locator can
    exist in source and never appear in the rendered DOM. Treat the first run as a verification
    pass, against a development or staging environment.</div>`);

  if (data.technology) {
    parts.push(`<h2>Technology</h2>
      <div class="panel">
        <div class="pill-row" style="margin-bottom:.75rem">
          ${data.technology.primary_stack.map((t) => `<span class="tag accent">${esc(t)}</span>`).join('') || '<span class="tag">undetermined</span>'}
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Technology</th><th>Kind</th><th>Version</th><th>Scope</th><th class="num">Confidence</th></tr></thead>
          <tbody>${data.technology.findings.slice(0, 20).map((f) => `
            <tr><td><strong>${esc(f.name)}</strong></td><td>${esc(f.kind)}</td>
                <td class="mono">${esc(f.version || '—')}</td><td class="mono">${esc(f.scope)}</td>
                <td class="num">${(f.confidence * 100).toFixed(0)}%</td></tr>`).join('')}
          </tbody></table></div>
      </div>`);
  }

  if (data.registry) {
    parts.push(`<h2>Modules</h2>
      <p class="lede">The full Module → Submodule → Feature hierarchy, with per-module qualification
        breakdowns, is on the <a href="#/run/${esc(runId)}/modules">Modules</a> page.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Module</th><th>Technologies</th><th class="num">Submodules</th><th class="num">Files</th><th class="num">Features</th><th class="num">Confidence</th></tr></thead>
        <tbody>${data.registry.modules.map((m) => `
          <tr><td><a href="#/run/${esc(runId)}/modules/${esc(m.module_id)}"><strong>${esc(m.name)}</strong></a><br><span class="mono" style="color:var(--text-faint);font-size:.73rem">${esc(m.root_directories.join(', '))}</span></td>
              <td>${m.technologies.map((t) => `<span class="tag">${esc(t)}</span>`).join(' ')}</td>
              <td class="num">${m.submodule_count || '—'}</td>
              <td class="num">${m.file_count}</td><td class="num">${m.feature_count}</td>
              <td class="num">${(m.confidence * 100).toFixed(0)}%</td></tr>`).join('')}
        </tbody></table></div>`);
  }

  if (gen) {
    const categories = Object.entries(gen.by_category || {}).sort((a, b) => b[1] - a[1]);
    parts.push(`<h2>Scenario exploration</h2>
      <p class="lede">Scenarios are explored across eight categories of situation, not just field validation.</p>
      <div class="panel">
        ${bar([
          { cls: 'ok', value: gen.by_classification?.['implementation-backed'] || 0, label: 'Evidence-backed' },
          { cls: 'warn', value: gen.by_classification?.['partially-supported'] || 0, label: 'Partly supported' },
          { cls: 'explore', value: gen.by_classification?.exploratory || 0, label: 'Exploratory' },
        ])}
        <div style="display:flex;gap:1.25rem;margin:.6rem 0 1rem;font-size:.8rem;flex-wrap:wrap">
          <span><span class="tag ok">${gen.by_classification?.['implementation-backed'] || 0}</span> become real assertions</span>
          <span><span class="tag explore">${gen.by_classification?.exploratory || 0}</span> investigate, assert nothing</span>
          <span style="color:var(--text-faint)">${gen.unverified_expectations} expectation(s) deliberately not asserted</span>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Category</th><th class="num">Scenarios</th></tr></thead>
          <tbody>${categories.map(([key, value]) => `<tr><td class="mono">${esc(key)}</td><td class="num">${value}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>`);

    const byDiscipline = gen.by_discipline || {};
    const DISCIPLINE_ORDER = ['functional', 'end-to-end', 'role-based-access', 'ui-ux', 'api', 'security', 'regression'];

    parts.push(`<h2>Testing disciplines</h2>
      <p class="lede">What kind of testing each scenario performs. A scenario counts under every
      discipline it covers, so these total more than the test count. A discipline showing zero means
      the implementation gave no evidence to support it — not that it was overlooked.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Discipline</th><th class="num">Tests</th><th>What it checks</th></tr></thead>
        <tbody>${DISCIPLINE_ORDER.map((d) => {
          const count = byDiscipline[d] || 0;
          return `<tr>
            <td><span class="tag ${count ? (d === 'security' ? 'bad' : d === 'role-based-access' ? 'warn' : 'blue') : ''}">${esc(DISCIPLINE_LABELS[d])}</span></td>
            <td class="num">${count || '—'}</td>
            <td style="font-size:.82rem;color:var(--text-dim)">${esc(DISCIPLINE_DESCRIPTIONS[d])}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>`);
  }

  if (data.traceability) {
    const s = data.traceability.summary;
    parts.push(`<h2>Traceability</h2>
      <div class="stats">
        <div class="stat ok"><div class="n">${s.specs_mapped}/${s.specs_approved}</div><div class="l">Specs mapped</div></div>
        <div class="stat ${data.traceability.missing_scripts.length ? 'bad' : ''}"><div class="n">${data.traceability.missing_scripts.length}</div><div class="l">Missing script</div></div>
        <div class="stat ${data.traceability.partial ? 'warn' : ''}"><div class="n">${data.traceability.partial}</div><div class="l">Partial</div></div>
        <div class="stat"><div class="n">${s.validations_covered}/${s.validations_total}</div><div class="l">Rules covered</div></div>
      </div>
      <p class="lede">${esc(data.traceability.disclaimer)}</p>`);
  }

  if (data.summary?.prerequisites?.length) {
    parts.push(`<h2>Before you run these</h2>
      <div class="panel"><ul style="margin:0;padding-left:1.2rem">
        ${data.summary.prerequisites.map((p) => `<li style="margin-bottom:.35rem">${esc(p)}</li>`).join('')}
      </ul></div>`);
  }

  if (data.registry?.unknowns?.length) {
    parts.push(`<h2>Recorded unknowns</h2>
      <p class="lede">Things the platform looked for and could not determine. These are findings, not omissions — nothing downstream asserts behaviour that depends on them.</p>
      ${data.registry.unknowns.slice(0, 12).map((u) => `
        <div class="note"><strong>${esc(u.subject)}</strong>${esc(u.reason)}</div>`).join('')}`);
  }

  parts.push(renderGenerationPanel(data));

  const usage = (data.provider_usage || []).filter((u) => u.calls > 0);
  if (usage.length) {
    parts.push(`<h2>Engine usage</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>Provider</th><th>Model</th><th class="num">Calls</th><th class="num">Tokens</th><th class="num">Cost</th><th class="num">Repairs</th></tr></thead>
        <tbody>${usage.map((u) => `<tr><td>${esc(u.provider)}</td><td class="mono">${esc(u.model)}</td>
          <td class="num">${u.calls}</td><td class="num">${num(u.input_tokens + u.output_tokens)}</td>
          <td class="num">$${u.estimated_cost_usd.toFixed(3)}</td><td class="num">${u.repairs}</td></tr>`).join('')}
        </tbody></table></div>`);
  }

  return parts.join('');
}

/**
 * How this run's scenarios were produced, and what stopped being produced.
 *
 * A provider failure is not a test-case quality problem, so it is reported
 * separately from rejections and reviews. The distinction matters: a rejected
 * scenario means the platform examined it and found it unsupported; a blocked
 * feature means nobody examined it at all.
 */
function renderGenerationPanel(data) {
  const generation = data.generation_provenance;
  if (!generation) return '';

  const blocked = generation.blocked_features || [];
  const skipped = generation.skipped_features || [];
  const summary = generation.summary || {};

  const modeLabel =
    generation.mode === 'llm'
      ? `AI model — ${esc(generation.provider)}/${esc(generation.model)}`
      : 'Deterministic engine';

  const rows = [
    ['Mode', modeLabel],
    ['Features generated', num(summary.generated || 0)],
    ['Written by the model', num(summary.generated_by_llm || 0)],
    ['Written deterministically', num(summary.generated_deterministically || 0)],
  ];

  // Only shown when it happened: a zero here would imply the option was
  // considered and declined, which is not the same as never arising.
  if (summary.qa_selected_deterministic) {
    rows.push(['Switched to deterministic by you', num(summary.qa_selected_deterministic)]);
  }

  let html = `<h2>Generation</h2>
    <div class="table-wrap"><table>
      <tbody>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${v}</td></tr>`).join('')}</tbody>
    </table></div>`;

  if (generation.silent_fallback_enabled) {
    html += `<div class="note warn">
      <strong>Deterministic substitution was enabled for this run.</strong>
      Where a model request failed, the deterministic engine produced the scenarios instead.
      Treat this run's "written by the model" figure as unreliable.
    </div>`;
  }

  if (blocked.length) {
    html += `<h3 style="margin-top:1.25rem">${num(blocked.length)} feature${blocked.length === 1 ? '' : 's'} could not be generated</h3>
      <p class="lede">
        These failed before any test case was produced, so there is nothing to review for them.
        A provider error is not a quality judgement about the feature.
      </p>
      ${blocked
        .map(
          (item) => `
        <div class="note warn">
          <strong>${esc(item.feature_name || item.feature_id)}</strong>
          <div style="margin:.3rem 0"><span class="badge">${esc(item.category || 'UNKNOWN')}</span>
            ${item.retryable ? '<span class="badge">retryable</span>' : ''}
            ${item.permanent ? '<span class="badge">needs configuration change</span>' : ''}</div>
          <div>${esc(item.guidance || '')}</div>
          ${item.message ? `<details style="margin-top:.4rem"><summary>Provider message</summary>
            <pre class="mono" style="white-space:pre-wrap;margin-top:.4rem">${esc(item.message)}</pre></details>` : ''}
        </div>`,
        )
        .join('')}
      <div class="note">
        <strong>What you can do.</strong> Fix the cause above and re-run; or re-run choosing the
        deterministic engine, which will record those features as deterministically generated
        rather than presenting them as model output.
      </div>`;
  }

  if (skipped.length) {
    html += `<h3 style="margin-top:1.25rem">${num(skipped.length)} feature${skipped.length === 1 ? '' : 's'} skipped</h3>
      <p class="lede">Excluded from generation by choice. They are not counted as covered.</p>
      <ul>${skipped.map((s) => `<li>${esc(s.feature_name || s.feature_id)}</li>`).join('')}</ul>`;
  }

  return html;
}

// ----------------------------------------------------------------- features

async function renderFeatures(runId) {
  const { features } = await cached(`features:${runId}`, () => api.get(`/api/runs/${runId}/features`));
  if (!features.length) return empty('📦', 'No features discovered', 'The run may not have reached the registry stage.');

  // Grouped by submodule so related features are read together, the way a QA
  // suite is organised — a flat list of several hundred is not navigable.
  const groups = new Map();
  for (const f of features) {
    const key = `${f.module_name} › ${f.submodule_name || 'Other'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);

  const row = (f) => `
    <tr class="clickable" data-feature="${esc(f.feature_id)}"
        data-search="${esc((f.name + ' ' + f.module_name + ' ' + (f.submodule_name || '') + ' ' + f.category + ' ' + f.source_files.join(' ')).toLowerCase())}"
        data-module="${esc(f.module_name)}"
        data-group="${esc(`${f.module_name} › ${f.submodule_name || 'Other'}`)}"
        data-testability="${esc(f.testability)}">
      <td><strong>${esc(f.name)}</strong>
          <div style="font-size:.76rem;color:var(--text-faint)">${esc(f.category)}${f.entry_points.length ? ` · <span class="mono">${esc(f.entry_points[0])}</span>` : ''}</div></td>
      <td style="font-size:.82rem">${esc(f.submodule_name || 'Other')}</td>
      <td>${testabilityTag(f.testability)}</td>
      <td><div class="pill-row">${coverageTag(f.analysis_coverage.frontend)}${coverageTag(f.analysis_coverage.backend)}</div></td>
      <td class="num">${f.counts.validations}</td>
      <td class="num">${f.test_count}</td>
    </tr>`;

  return `
    <div class="filters">
      <input type="text" id="feature-search" placeholder="Search features…" style="min-width:220px">
      <select id="feature-module">${optionsFrom(features.map((f) => f.module_name), 'All modules')}</select>
      <select id="feature-group">${optionsFrom(features.map((f) => `${f.module_name} › ${f.submodule_name || 'Other'}`), 'All submodules')}</select>
      <select id="feature-testability">
        <option value="">All testability</option>
        <option value="high">High</option><option value="medium">Medium</option>
        <option value="limited">Limited</option><option value="unsupported">Unsupported</option>
      </select>
      <span class="spacer" id="feature-count">${features.length} features</span>
    </div>
    <p class="lede">Grouped by submodule. ${ordered.length} group(s) across ${new Set(features.map((f) => f.module_name)).size} module(s).</p>
    <div class="table-wrap"><table id="feature-table">
      <thead><tr><th>Feature</th><th>Submodule</th><th>Testability</th><th>Coverage</th>
        <th class="num">Rules</th><th class="num">Tests</th></tr></thead>
      <tbody>${ordered.flatMap(([, list]) => list.map(row)).join('')}</tbody>
    </table></div>
    <div id="feature-pager"></div>`;
}

// --------------------------------------------------------------- pagination

/**
 * Client-side pagination over already-rendered rows.
 *
 * Every list view loads its data in one request and renders every row, which
 * produced pages that could only be read by scrolling for a long time. The
 * data is already here, so paging is a presentation concern - no refetch, no
 * server changes, and filtering stays instant.
 *
 * Filters and paging have to cooperate: a filter marks a row
 * `data-filtered="1"` rather than hiding it directly, so this remains the one
 * thing deciding what is visible. Otherwise the two fight and rows vanish.
 */
function wirePagination({ rowSelector, navId, pageSize = 5, countEl, noun = 'rows' }) {
  const rows = [...document.querySelectorAll(rowSelector)];
  const nav = document.getElementById(navId);
  if (!nav) return { refresh() {} };

  let page = 1;

  const matching = () => rows.filter((r) => r.dataset.filtered !== '1');

  function render() {
    const visible = matching();
    const pages = Math.max(1, Math.ceil(visible.length / pageSize));
    page = Math.min(Math.max(1, page), pages);

    for (const row of rows) row.style.display = 'none';
    const from = (page - 1) * pageSize;
    for (const row of visible.slice(from, from + pageSize)) row.style.display = '';

    if (countEl) countEl.textContent = `${visible.length} ${noun}`;

    nav.innerHTML = visible.length
      ? `<div class="pager">
          <button type="button" class="btn btn-sm" data-page="first" ${page === 1 ? 'disabled' : ''}>« First</button>
          <button type="button" class="btn btn-sm" data-page="prev" ${page === 1 ? 'disabled' : ''}>‹ Prev</button>
          <span class="pager-state">${from + 1}–${Math.min(from + pageSize, visible.length)} of ${visible.length}
            <span style="color:var(--text-faint)">· page ${page}/${pages}</span></span>
          <button type="button" class="btn btn-sm" data-page="next" ${page === pages ? 'disabled' : ''}>Next ›</button>
          <button type="button" class="btn btn-sm" data-page="last" ${page === pages ? 'disabled' : ''}>Last »</button>
        </div>`
      : '<div class="pager"><span class="pager-state">Nothing matches these filters.</span></div>';

    for (const button of nav.querySelectorAll('[data-page]')) {
      button.addEventListener('click', () => {
        const action = button.dataset.page;
        if (action === 'first') page = 1;
        else if (action === 'prev') page--;
        else if (action === 'next') page++;
        else page = pages;
        render();
        // Keep the top of the list in view when stepping through pages.
        nav.scrollIntoView({ block: 'nearest' });
      });
    }
  }

  render();
  // A filter change resets to page 1: staying on page 7 of a now-2-page list
  // looks like the filter returned nothing.
  return { refresh() { page = 1; render(); } };
}

/**
 * Wire a search box plus any number of `<select>` filters over a row set, and
 * page the result. Every list view needs the same three things, and five
 * hand-written copies of it would drift apart the way duplicated rules
 * already have in this codebase.
 *
 * Each filter is `[elementId, datasetKey]`; a select whose value is empty
 * matches everything. `listMatch` keys hold a comma-separated list on the row
 * (e.g. several checks) and match if the chosen value is among them.
 */
function wireFilteredList({ rowSelector, navId, searchId, countId, filters = [], listKeys = [], pageSize = 5, noun = 'rows' }) {
  const rows = [...document.querySelectorAll(rowSelector)];
  if (!rows.length) return;

  const search = searchId ? document.getElementById(searchId) : null;
  const countEl = countId ? document.getElementById(countId) : null;
  const selects = filters
    .map(([id, key]) => ({ el: document.getElementById(id), key }))
    .filter((f) => f.el);

  const pager = wirePagination({ rowSelector, navId, pageSize, countEl, noun: `of ${rows.length} ${noun}` });

  const apply = () => {
    const q = search ? search.value.toLowerCase().trim() : '';
    for (const row of rows) {
      let matches = !q || (row.dataset.search || '').includes(q);
      for (const { el, key } of selects) {
        if (!matches || !el.value) continue;
        matches = listKeys.includes(key)
          ? (row.dataset[key] || '').split(',').includes(el.value)
          : row.dataset[key] === el.value;
      }
      row.dataset.filtered = matches ? '0' : '1';
    }
    pager.refresh();
  };

  for (const el of [search, ...selects.map((f) => f.el)]) {
    if (el) el.addEventListener('input', apply);
  }
  apply();
}

/** Options for a `<select>` built from whatever values the data actually has. */
function optionsFrom(values, label) {
  const unique = [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return `<option value="">${esc(label)}</option>` + unique.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
}

// ----------------------------------------------------------------- modules

function qualCountsHtml(counts) {
  if (!counts || !counts.total) return '<span style="color:var(--text-faint)">—</span>';
  return `<div class="pill-row">
    ${counts.qualified ? `<span class="tag ok">${counts.qualified} qualified</span>` : ''}
    ${counts.needs_review ? `<span class="tag warn">${counts.needs_review} needs review</span>` : ''}
    ${counts.rejected ? `<span class="tag bad">${counts.rejected} rejected</span>` : ''}
    ${counts.duplicate ? `<span class="tag">${counts.duplicate} duplicate</span>` : ''}
  </div>`;
}

/**
 * Modules is a drill-down, not a set of disconnected tabs: a module opens to
 * its features, and a feature opens to the test cases written for it. That
 * mirrors how a QA suite is actually organised on disk (a folder per module,
 * its cases inside), which is what makes our output tallyable against one.
 *
 * Every level is a real URL, so a reviewer can link someone straight to a
 * feature's cases, and the browser back button walks back up the tree.
 */
async function renderModules(runId, rest) {
  const catalogue = await cached(`module-catalogue:${runId}`, () => api.get(`/api/runs/${runId}/module-catalogue`));

  if (catalogue.not_yet_computed) {
    return empty('🧩', 'Module breakdown not available', 'This run has not reached the qualification stage yet.');
  }
  if (!catalogue.modules.length) {
    return empty('🧩', 'No modules discovered', 'The run may not have reached the registry stage.');
  }

  const [moduleId, featureId] = rest || [];

  if (moduleId) {
    const module = catalogue.modules.find((m) => m.module_id === moduleId);
    if (!module) return empty('🧩', 'Module not found', moduleId);

    if (featureId) {
      const feature = allFeaturesOf(module).find((f) => f.feature_id === featureId);
      if (!feature) return empty('🧩', 'Feature not found', featureId);
      return featurePageHtml(runId, module, feature);
    }
    return modulePageHtml(runId, module);
  }

  return moduleListHtml(runId, catalogue);
}

/** Features of a module, wherever they sit: under a submodule or directly on it. */
function allFeaturesOf(module) {
  return [...module.submodules.flatMap((s) => s.features), ...module.features];
}

function breadcrumbHtml(parts) {
  return `<p class="lede" style="margin-bottom:.6rem">${parts
    .map((p, i) => (p.href ? `<a href="${esc(p.href)}">${esc(p.label)}</a>` : `<strong>${esc(p.label)}</strong>`) +
      (i < parts.length - 1 ? ' <span style="color:var(--text-faint)">›</span> ' : ''))
    .join('')}</p>`;
}

function moduleListHtml(runId, catalogue) {
  const rows = catalogue.modules.map((m) => {
    const features = allFeaturesOf(m).length;
    return `
      <tr class="clickable" data-module-row="${esc(m.module_id)}">
        <td><strong>${esc(m.module_name)}</strong></td>
        <td>${Math.round((m.confidence || 0) * 100)}%</td>
        <td class="num">${m.submodules.length}</td>
        <td class="num">${features}</td>
        <td class="num">${m.counts.total}</td>
        <td>${qualCountsHtml(m.counts)}</td>
      </tr>`;
  }).join('');

  return `
    <p class="lede">Project → Module → Submodule → Feature → Test case.
      Click a module to see its features, then a feature to see its test cases.
      Every count is a sum of the test cases underneath it.</p>
    <div class="table-wrap"><table>
      <thead><tr><th>Module</th><th>Confidence</th><th class="num">Submodules</th>
        <th class="num">Features</th><th class="num">Test cases</th><th>Qualification</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

function modulePageHtml(runId, module) {
  const featureRow = (f) => `
    <tr class="clickable" data-feature-row="${esc(f.feature_id)}">
      <td><strong>${esc(f.feature_name)}</strong></td>
      <td>${testabilityTag(f.testability)}</td>
      <td class="num">${f.test_cases.length}</td>
      <td>${qualCountsHtml(f.counts)}</td>
    </tr>`;

  const table = (features) => `
    <div class="table-wrap"><table>
      <thead><tr><th>Feature</th><th>Testability</th><th class="num">Test cases</th><th>Qualification</th></tr></thead>
      <tbody>${features.map(featureRow).join('')}</tbody>
    </table></div>`;

  const parts = [
    breadcrumbHtml([
      { label: 'All modules', href: `#/run/${runId}/modules` },
      { label: module.module_name },
    ]),
    `<h2>${esc(module.module_name)}</h2>`,
    `<div class="stats" style="margin:.6rem 0">
      <div class="stat"><div class="n">${Math.round((module.confidence || 0) * 100)}%</div><div class="l">Confidence</div></div>
      <div class="stat"><div class="n">${module.submodules.length}</div><div class="l">Submodules</div></div>
      <div class="stat"><div class="n">${allFeaturesOf(module).length}</div><div class="l">Features</div></div>
      <div class="stat"><div class="n">${module.counts.total}</div><div class="l">Test cases</div></div>
    </div>`,
  ];

  for (const submodule of module.submodules) {
    if (!submodule.features.length) continue;
    parts.push(`<h3>${esc(submodule.submodule_name)}</h3>`, table(submodule.features));
  }

  if (module.features.length) {
    parts.push(
      `<h3>Other features</h3>
       <p class="lede">Belong to this module, but to no particular submodule.</p>`,
      table(module.features),
    );
  }

  if (!allFeaturesOf(module).length) {
    parts.push(empty('📭', 'No features in this module', 'Nothing was discovered under it.'));
  }

  return parts.join('');
}

/** Every test case written for one feature — the leaf of the drill-down. */
function featurePageHtml(runId, module, feature) {
  const parts = [
    breadcrumbHtml([
      { label: 'All modules', href: `#/run/${runId}/modules` },
      { label: module.module_name, href: `#/run/${runId}/modules/${module.module_id}` },
      { label: feature.feature_name },
    ]),
    `<h2>${esc(feature.feature_name)}</h2>`,
    `<div class="pill-row" style="margin:.4rem 0 .8rem">
      ${testabilityTag(feature.testability)}
      ${qualCountsHtml(feature.counts)}
    </div>`,
  ];

  if (!feature.test_cases.length) {
    parts.push(
      empty(
        '📭',
        'No test cases for this feature',
        'Nothing qualified, and nothing was refused either — the feature produced no candidates.',
      ),
    );
    return parts.join('');
  }

  parts.push(`
    <div class="table-wrap"><table id="feature-tests">
      <thead><tr><th>ID</th><th>Test case</th><th>Status</th><th>Priority</th>
        <th>Category</th><th>Written by</th><th>Evidence</th><th>QA review</th></tr></thead>
      <tbody>${feature.test_cases.map((t) => `
        <tr class="clickable" data-test="${esc(t.test_id)}">
          <td class="mono" style="font-size:.78rem">${esc(t.test_id)}</td>
          <td><strong>${esc(t.title)}</strong></td>
          <td><span class="tag ${QUALIFICATION_STATUS_TAG[t.status] || ''}">${esc(t.status)}</span></td>
          <td>${priorityTag(t.priority)}</td>
          <td style="font-size:.8rem">${esc(t.scenario_category)}</td>
          <td>${generationTag(t.generation_mode, t.generation_provider, t.generation_model)}</td>
          <td>${classTag(t.evidence_classification)}</td>
          <td><span class="tag">${esc(QA_REVIEW_LABELS[t.qa_review_status] || t.qa_review_status)}</span></td>
        </tr>`).join('')}
      </tbody></table></div>
    <p class="lede" style="margin-top:.6rem">Click any row for the full specification, evidence and QA review controls.</p>`);

  return parts.join('');
}

// ----------------------------------------------------------------- qa queue

async function renderQaQueue(runId) {
  const queue = await cached(`qa-queue:${runId}`, () => api.get(`/api/runs/${runId}/qa-review-queue`));

  if (queue.not_yet_computed) {
    return empty('🔍', 'QA queue not available', 'This run has not reached the qualification stage yet.');
  }
  if (!queue.items.length) {
    return empty('✅', 'Nothing needs review', 'Every test case was automatically qualified, rejected, or marked a duplicate.');
  }

  return `
    <p class="lede">${queue.items.length} test case${queue.items.length === 1 ? '' : 's'} need a human look, highest priority first.</p>
    <div class="filters">
      <input type="text" id="qa-search" placeholder="Search test cases…" style="min-width:220px">
      <select id="qa-module">${optionsFrom(queue.items.map((i) => i.module_name), 'All modules')}</select>
      <select id="qa-feature">${optionsFrom(queue.items.map((i) => i.feature_name), 'All features')}</select>
      <select id="qa-priority">${optionsFrom(queue.items.map((i) => i.priority), 'All priorities')}</select>
      <select id="qa-status">${optionsFrom(queue.items.map((i) => QA_REVIEW_LABELS[i.qa_review_status] || i.qa_review_status), 'All review states')}</select>
      <span class="spacer" id="qa-count">${queue.items.length} cases</span>
    </div>
    <div class="table-wrap"><table id="qa-queue-table">
      <thead><tr><th>Test case</th><th>Module</th><th>Feature</th><th>Priority</th><th>Reasons</th><th>Review status</th></tr></thead>
      <tbody>${queue.items.map((i) => `
        <tr class="clickable" data-test="${esc(i.test_id)}"
            data-search="${esc((i.title + ' ' + i.test_id + ' ' + i.feature_name + ' ' + i.module_name).toLowerCase())}"
            data-module="${esc(i.module_name)}" data-feature="${esc(i.feature_name)}"
            data-priority="${esc(i.priority)}"
            data-status="${esc(QA_REVIEW_LABELS[i.qa_review_status] || i.qa_review_status)}">
          <td><strong>${esc(i.title)}</strong></td>
          <td>${esc(i.module_name)}</td>
          <td>${esc(i.feature_name)}</td>
          <td>${priorityTag(i.priority)}</td>
          <td>${i.reason_count} <span style="color:var(--text-faint);font-size:.78rem">(${i.top_reason_codes.map(esc).join(', ')})</span></td>
          <td><span class="tag">${esc(QA_REVIEW_LABELS[i.qa_review_status] || i.qa_review_status)}</span></td>
        </tr>`).join('')}
      </tbody></table></div>
    <div id="qa-pager"></div>`;
}

function priorityTag(priority) {
  const tone = priority === 'critical' ? 'bad' : priority === 'high' ? 'warn' : '';
  return `<span class="tag ${tone}">${esc(priority)}</span>`;
}

// -------------------------------------------------------------------- tests

async function renderTests(runId, query) {
  const { tests } = await cached(`tests:${runId}`, () => api.get(`/api/runs/${runId}/tests`));
  if (!tests.length) return empty('🧪', 'No test cases', 'The run may not have reached the generation stage.');

  const preselect = query?.get('feature') || '';
  const categories = [...new Set(tests.map((t) => t.scenario_category))].sort();
  const disciplines = [...new Set(tests.flatMap((t) => t.test_disciplines || []))].sort();

  return `
    <div class="note explore">
      <strong>Two kinds of test here.</strong>
      <span class="tag ok">Evidence-backed</span> tests verify behaviour found in the source — they assert.
      <span class="tag explore">Exploratory</span> tests investigate a reachable situation whose outcome the
      source does not establish — they assert nothing, and passing does not mean correct.
    </div>

    <div class="filters">
      <input type="text" id="test-search" placeholder="Search scenarios…" style="min-width:220px" value="${esc(preselect)}">
      <select id="test-category"><option value="">All categories</option>
        ${categories.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</select>
      <select id="test-classification"><option value="">All classifications</option>
        <option value="implementation-backed">Evidence-backed</option>
        <option value="partially-supported">Partly supported</option>
        <option value="exploratory">Exploratory</option></select>
      <select id="test-generation">
        <option value="">Written by anyone</option>
        <option value="llm">AI model</option>
        <option value="deterministic">Rule-based engine</option>
      </select>
      <select id="test-discipline"><option value="">All disciplines</option>
        ${disciplines.map((d) => `<option value="${esc(d)}">${esc(DISCIPLINE_LABELS[d] || d)}</option>`).join('')}</select>
      <select id="test-submodule">${optionsFrom(tests.map((t) => t.submodule_name), 'All submodules')}</select>
      <select id="test-feature">${optionsFrom(tests.map((t) => t.feature_name), 'All features')}</select>
      <span class="spacer" id="test-count">${tests.length} tests</span>
    </div>

    <div class="table-wrap"><table id="test-table">
      <thead><tr><th>ID</th><th>Scenario</th><th>Disciplines</th><th>Category</th><th>Written by</th><th>Classification</th></tr></thead>
      <tbody>${tests.map((t) => `
        <tr class="clickable" data-test="${esc(t.test_id)}"
            data-search="${esc((t.title + ' ' + t.objective + ' ' + (t.feature_name || '') + ' ' + t.test_id).toLowerCase())}"
            data-category="${esc(t.scenario_category)}" data-classification="${esc(t.classification)}"
            data-feature="${esc(t.feature_name || '')}" data-submodule="${esc(t.submodule_name || 'Other')}"
            data-disciplines="${esc((t.test_disciplines || []).join(','))}"
            data-generation="${esc(t.generation_mode || 'deterministic')}">
          <td class="mono">${esc(t.test_id)}</td>
          <td><strong>${esc(t.title)}</strong>
            ${t.needs_review ? '<span class="tag warn" style="margin-left:.4rem">review</span>' : ''}
            ${t.runtime_setup ? `<span class="tag" style="margin-left:.4rem" title="${esc(t.runtime_setup.rationale)}">${esc(t.runtime_setup.kind)}</span>` : ''}
            <div style="font-size:.75rem;color:var(--text-faint);margin-top:.15rem">${esc(t.submodule_name || 'Other')} › ${esc(t.feature_name || '')}</div>
          </td>
          <td>${disciplineTags(t.test_disciplines)}</td>
          <td><span class="tag mono">${esc(t.scenario_category)}</span></td>
          <td>${generationTag(t.generation_mode, t.generation_provider, t.generation_model)}</td>
          <td>${classTag(t.classification)}</td>
        </tr>`).join('')}
      </tbody></table></div>
    <div id="test-pager"></div>`;
}

/** Full test detail, opened in the drawer. */
function testDetailHtml(runId, test) {
  const parts = [];

  parts.push(`<div class="pill-row" style="margin-bottom:.9rem">
    ${classTag(test.classification)}
    ${generationTag(test.generation_mode, test.generation_provider, test.generation_model)}
    <span class="tag mono">${esc(test.scenario_category)}</span>
    <span class="tag">${esc(test.priority)}</span>
    <span class="tag">${esc(test.test_level)}</span>
    ${test.needs_review ? '<span class="tag warn">needs review</span>' : ''}
  </div>`);

  if (test.test_disciplines?.length) {
    parts.push(`<div style="margin-bottom:.9rem">
      <div style="font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-faint);margin-bottom:.3rem">Testing disciplines</div>
      ${disciplineTags(test.test_disciplines)}
    </div>`);
  }

  parts.push(`<p class="lede">${esc(test.objective)}</p>`);

  if (test.classification === 'exploratory') {
    parts.push(`<div class="note explore"><strong>This test asserts nothing.</strong>
      The situation is reachable, but the source does not establish what the application does about it.
      It exercises the situation and records the result. A passing run does not mean the behaviour is correct.</div>`);
  }

  if (test.runtime_setup) {
    parts.push(`<div class="note"><strong>Runtime condition: ${esc(test.runtime_setup.kind)}</strong>
      ${esc(test.runtime_setup.rationale)}</div>`);
  }

  parts.push(`<h3>Scenario</h3>${gherkinHtml(test.gherkin)}`);

  parts.push(`<h3>Steps</h3><div class="table-wrap"><table>
    <thead><tr><th class="num">#</th><th>Action</th><th>Target</th><th>Value</th><th>Evidence</th></tr></thead>
    <tbody>${test.steps.map((s) => `<tr>
      <td class="num">${s.order}</td><td class="mono">${esc(s.action)}</td>
      <td>${esc(s.target || '—')}</td><td class="mono">${esc(s.value ?? '—')}</td>
      <td>${s.evidence_refs.length ? `<span class="tag ok">${s.evidence_refs.length}</span>` : '<span class="tag">none</span>'}</td>
    </tr>`).join('')}</tbody></table></div>`);

  parts.push(`<h3>Expected results</h3>${test.expected_results.map((r) => `
    <div class="panel" style="padding:.7rem .9rem;margin-bottom:.5rem">
      <div style="display:flex;gap:.5rem;align-items:flex-start">
        ${r.evidence_backed ? '<span class="tag ok">asserted</span>' : '<span class="tag warn">not established</span>'}
        <div style="flex:1">
          <div>${esc(r.assertion)}</div>
          <div style="font-size:.76rem;color:var(--text-faint);margin-top:.2rem">
            observable: <span class="mono">${esc(r.observable)}</span>
            ${r.evidence_backed ? '' : ' · recorded as an annotation, not an assertion'}
          </div>
        </div>
      </div>
    </div>`).join('')}`);

  if (test.open_questions?.length) {
    parts.push(`<h3>Open questions</h3>${test.open_questions.map((q) =>
      `<div class="note explore">${esc(q)}</div>`).join('')}`);
  }

  if (test.unknowns?.length) {
    parts.push(`<h3>Not verified</h3><ul style="font-size:.85rem;padding-left:1.2rem">
      ${test.unknowns.map((u) => `<li style="margin-bottom:.3rem">${esc(u)}</li>`).join('')}</ul>`);
  }

  if (Object.keys(test.test_data || {}).length) {
    parts.push(`<h3>Test data</h3><dl class="kv">${Object.entries(test.test_data)
      .map(([k, v]) => `<dt class="mono">${esc(k)}</dt><dd class="mono">${esc(v)}</dd>`).join('')}</dl>`);
  }

  if (test.decision) {
    parts.push(`<h3>Validation decision</h3>
      <div class="panel" style="padding:.75rem .9rem">
        <div style="margin-bottom:.4rem"><span class="tag ${test.decision.status === 'approved' ? 'ok' : 'warn'}">${esc(test.decision.status)}</span>
          <span style="color:var(--text-faint);font-size:.8rem;margin-left:.4rem">score ${test.decision.validation_score}</span></div>
        <div style="font-size:.84rem">${esc(test.decision.rationale)}</div>
      </div>
      <details class="acc"><summary>All checks (${test.decision.checks.length})</summary><div>
        <div class="table-wrap"><table><tbody>${test.decision.checks.map((c) => `
          <tr><td style="width:1%">${c.passed ? '<span class="tag ok">pass</span>' : `<span class="tag ${c.severity === 'critical' ? 'bad' : 'warn'}">${esc(c.severity)}</span>`}</td>
              <td class="mono" style="width:1%;white-space:nowrap">${esc(c.check)}</td>
              <td style="font-size:.82rem">${esc(c.message)}</td></tr>`).join('')}
        </tbody></table></div></div></details>`);
  }

  if (test.script) {
    parts.push(`<h3>Generated into</h3><div class="mono" style="font-size:.8rem">${esc(test.script.path)}</div>`);
  }

  if (test.qualification) {
    parts.push(qualificationSectionHtml(test.qualification));
    parts.push(qaReviewFormHtml(test.qualification));
  }

  parts.push(`<div style="margin-top:1rem;font-size:.76rem;color:var(--text-faint)">
    Generated by ${esc(test.generation.provider)}/${esc(test.generation.model)}</div>`);

  return parts.join('');
}

const QUALIFICATION_STATUS_TAG = {
  qualified: 'ok',
  'needs-review': 'warn',
  rejected: 'bad',
  duplicate: '',
};

/**
 * Module 09b's verdict, shown as its own section rather than folded into
 * M07's "Validation decision" above — the two can legitimately disagree
 * (§6.6: a rejected script never downgrades a qualified spec, and vice
 * versa), so showing one and not the other would hide exactly the case a
 * reviewer most needs to see.
 */
function qualificationSectionHtml(q) {
  const gate = (name, g) => `
    <div class="panel" style="padding:.6rem .8rem">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong>${esc(name)}</strong>
        <span class="tag ${g.passed ? 'ok' : 'bad'}">${g.passed ? 'passed' : 'failed'}</span>
      </div>
      ${g.critical_failures.length ? `<div style="font-size:.8rem;color:var(--bad,#b4232f);margin-top:.3rem">${g.critical_failures.map(esc).join('<br>')}</div>` : ''}
      ${g.notes.length ? `<div style="font-size:.78rem;color:var(--text-faint);margin-top:.3rem">${g.notes.map(esc).join('<br>')}</div>` : ''}
    </div>`;

  const reasonCard = (r) => `
    <div class="panel" style="padding:.7rem .9rem;margin-bottom:.5rem">
      <div style="display:flex;gap:.5rem;align-items:center">
        <span class="tag ${r.severity === 'critical' ? 'bad' : r.severity === 'major' ? 'warn' : ''}">${esc(r.severity)}</span>
        <strong>${esc(r.title)}</strong>
        <span class="mono" style="font-size:.72rem;color:var(--text-faint)">${esc(r.code)}</span>
      </div>
      <div style="margin-top:.4rem;font-size:.85rem">${esc(r.detail)}</div>
      ${r.missing_evidence?.length ? `<div style="margin-top:.4rem;font-size:.8rem"><strong>Missing:</strong> ${r.missing_evidence.map(esc).join('; ')}</div>` : ''}
      ${r.suggested_investigation?.length ? `
        <div style="margin-top:.4rem;font-size:.8rem">
          <strong>Suggested investigation:</strong>
          <ul style="margin:.25rem 0 0;padding-left:1.1rem">${r.suggested_investigation.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
        </div>` : ''}
      ${r.resolution_criteria?.length ? `<div style="margin-top:.35rem;font-size:.78rem;color:var(--text-faint)"><strong>Resolved when:</strong> ${r.resolution_criteria.map(esc).join('; ')}</div>` : ''}
    </div>`;

  return `
    <h3>Qualification</h3>
    <div class="pill-row" style="margin-bottom:.7rem">
      <span class="tag ${QUALIFICATION_STATUS_TAG[q.status] || ''}">${esc(q.status)}</span>
      <span class="tag" title="How established the evidence is — a separate fact from the status above">${esc(q.evidence_classification)}</span>
      ${generationTag(q.generation?.mode, q.generation?.provider, q.generation?.model)}
      <span class="tag" title="Module 09's independent check on the generated script">script: ${esc(q.script_validation_status)}</span>
      ${q.duplicate_of ? `<span class="tag mono">duplicate of ${esc(q.duplicate_of)}</span>` : ''}
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:.6rem;margin-bottom:.8rem">
      ${gate('Valid', q.valid)}${gate('Relevant', q.relevant)}${gate('Executable', q.executable)}
    </div>
    ${q.reasons.length ? `
      <div style="font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-faint);margin-bottom:.4rem">
        Why this needs a look (${q.reasons.length})
      </div>
      ${q.reasons.map(reasonCard).join('')}`
      : '<p class="lede">No open reasons — every gate this case was checked against passed.</p>'}`;
}

const QA_REVIEW_LABELS = {
  'not-reviewed': 'Not reviewed',
  'under-review': 'Under review',
  confirmed: 'Confirmed',
  'rejected-by-qa': 'Rejected by QA',
  deferred: 'Deferred',
};

/**
 * The human decision layer. Deliberately separate from the automated
 * qualification above — recording a decision never rewrites `q.status` or
 * any other automated field, only `qa_review`, and a `stale` decision is
 * shown as still-recorded, never silently dropped (§7.5/§13).
 */
function qaReviewFormHtml(q) {
  const review = q.qa_review || { status: 'not-reviewed' };

  return `
    <h3>QA review</h3>
    <div class="panel" style="padding:.8rem .9rem" id="qa-review-panel" data-test-id="${esc(q.test_id)}">
      <div class="pill-row" style="margin-bottom:.5rem">
        <span class="tag ${review.status === 'confirmed' ? 'ok' : review.status === 'rejected-by-qa' ? 'bad' : ''}">${esc(QA_REVIEW_LABELS[review.status] || review.status)}</span>
        ${review.stale ? '<span class="tag warn" title="The automated finding changed since this decision was recorded">stale</span>' : ''}
        ${review.reviewer ? `<span style="font-size:.78rem;color:var(--text-faint)">by ${esc(review.reviewer)}</span>` : ''}
        ${review.decided_at ? `<span style="font-size:.78rem;color:var(--text-faint)">${when(review.decided_at)}</span>` : ''}
      </div>
      ${review.notes ? `<div class="lede" style="margin-bottom:.6rem">${esc(review.notes)}</div>` : ''}
      ${review.stale ? '<div class="note warn" style="margin-bottom:.6rem">The automated result changed since this decision — re-check before trusting it.</div>' : ''}

      <textarea id="qa-notes" placeholder="Notes (optional)" style="width:100%;min-height:60px;margin-bottom:.6rem"></textarea>
      <div class="pill-row">
        <button type="button" class="btn btn-sm" data-qa-status="under-review">Mark under review</button>
        <button type="button" class="btn btn-sm btn-primary" data-qa-status="confirmed">Confirm</button>
        <button type="button" class="btn btn-sm btn-danger" data-qa-status="rejected-by-qa">Reject</button>
        <button type="button" class="btn btn-sm" data-qa-status="deferred">Defer</button>
      </div>
      <div id="qa-review-error" class="note warn hidden" style="margin-top:.6rem"></div>
    </div>`;
}

/** Wires the QA review buttons rendered by qaReviewFormHtml — called once the drawer HTML is actually in the DOM. */
function wireQaReviewForm(runId, onSaved) {
  const panel = document.getElementById('qa-review-panel');
  if (!panel) return;

  const testId = panel.dataset.testId;
  const notesEl = document.getElementById('qa-notes');
  const errorEl = document.getElementById('qa-review-error');

  panel.querySelectorAll('[data-qa-status]').forEach((button) => {
    button.addEventListener('click', async () => {
      const status = button.dataset.qaStatus;
      button.disabled = true;
      errorEl.classList.add('hidden');

      try {
        await api.post(`/api/runs/${runId}/qualifications/${encodeURIComponent(testId)}/decision`, {
          status,
          notes: notesEl.value.trim() || undefined,
          reviewer: state.user?.email,
        });
        // The qualification artifact changed; stale cached copies would show
        // the old review state on the next open.
        state.cache.delete(`tests:${runId}`);
        toast(`Marked ${QA_REVIEW_LABELS[status] || status}`);
        if (onSaved) onSaved();
      } catch (error) {
        errorEl.textContent = error.message;
        errorEl.classList.remove('hidden');
      } finally {
        button.disabled = false;
      }
    });
  });
}

/** Shared by the Test cases tab and the QA Review Queue tab — both open the same drawer for the same test. */
async function openTestDrawer(runId, testId) {
  const { tests } = await cached(`tests:${runId}`, () => api.get(`/api/runs/${runId}/tests`));
  const test = tests.find((t) => t.test_id === testId);
  if (!test) return;
  openDrawer(test.title, `${test.test_id} · ${test.feature_name || ''}`, testDetailHtml(runId, test));
  if (test.qualification) wireQaReviewForm(runId, () => openTestDrawer(runId, testId));
}

function gherkinHtml(gherkin) {
  if (!gherkin) return '<div class="lede">No Gherkin recorded.</div>';

  const lines = [];
  if (gherkin.tags?.length) lines.push(`<span class="tag-line">${esc(gherkin.tags.join(' '))}</span>`);
  lines.push(`<span class="kw">Scenario:</span> ${esc(gherkin.scenario)}`);

  for (const step of gherkin.steps || []) {
    const marker = step.evidence_backed === false
      ? '   <span class="unverified"># [NOT ESTABLISHED]</span>'
      : '';
    lines.push(`  <span class="kw">${esc(step.keyword)}</span> ${esc(step.text)}${marker}`);
  }

  return `<div class="gherkin">${lines.join('\n')}</div>`;
}

// ------------------------------------------------------------------ gherkin

async function renderGherkinTab(runId) {
  const { files } = await cached(`features-files:${runId}`, () => api.get(`/api/runs/${runId}/feature-files`));
  if (!files.length) return empty('📋', 'No feature files', 'These are written during the packaging stage.');

  return `
    <p class="lede">The same scenarios in Gherkin. These are the fastest way to check whether the platform
    understood each feature correctly — they are written in your application's language, not Playwright's.
    A step marked <span class="tag warn">[NOT ESTABLISHED]</span> is a question, never a requirement.</p>
    <div class="split">
      <div class="file-list" id="gherkin-list">
        ${files.map((f, i) => `<div class="file-item ${i === 0 ? 'active' : ''}" data-index="${i}">${esc(f.relative_path)}</div>`).join('')}
      </div>
      <div><pre class="gherkin" id="gherkin-view" style="max-height:72vh;overflow:auto">${highlightGherkin(files[0].content)}</pre></div>
    </div>
    <script type="application/json" id="gherkin-data">${JSON.stringify(files).replace(/</g, '\\u003c')}</script>`;
}

function highlightGherkin(text) {
  return esc(text)
    .replace(/^(\s*)(Feature|Scenario Outline|Scenario|Background|Examples):/gm, '$1<span class="kw">$2:</span>')
    .replace(/^(\s*)(Given|When|Then|And|But)\s/gm, '$1<span class="kw">$2</span> ')
    .replace(/(#\s*\[NOT ESTABLISHED\])/g, '<span class="unverified">$1</span>')
    .replace(/^(\s*)(@[\w@\-\s]+)$/gm, '$1<span class="tag-line">$2</span>');
}

// ------------------------------------------------------------------ scripts

async function renderScripts(runId) {
  const { scripts } = await cached(`scripts:${runId}`, () => api.get(`/api/runs/${runId}/scripts`));
  if (!scripts.length) return empty('📄', 'No scripts generated', 'The run may have stopped before script generation.');

  return `
    <div class="split">
      <div class="file-list" id="script-list">
        ${scripts.map((s, i) => {
          const status = s.validation?.status;
          const dot = status === 'approved' ? 'ok' : status === 'approved-with-warnings' ? 'warn'
            : status === 'needs-human-review' ? 'warn' : status === 'rejected' ? 'bad' : '';
          return `<div class="file-item ${i === 0 ? 'active' : ''}" data-index="${i}">
            ${dot ? `<span class="tag ${dot}" style="padding:0 .3rem">●</span>` : '<span style="width:1rem"></span>'}
            <span class="truncate">${esc(s.relative_path)}</span></div>`;
        }).join('')}
      </div>
      <div id="script-view"></div>
    </div>
    <script type="application/json" id="script-data">${JSON.stringify(scripts).replace(/</g, '\\u003c')}</script>`;
}

function scriptViewHtml(script) {
  const validation = script.validation;
  const parts = [];

  parts.push(`<div style="display:flex;gap:.5rem;align-items:center;margin-bottom:.6rem;flex-wrap:wrap">
    <span class="mono" style="font-size:.85rem;font-weight:600">${esc(script.relative_path)}</span>
    ${validation ? `<span class="tag ${validation.status === 'approved' ? 'ok' : validation.status === 'rejected' ? 'bad' : 'warn'}">${esc(validation.status)}</span>` : ''}
    ${script.test_ids.length ? `<span class="tag">${script.test_ids.length} test${script.test_ids.length === 1 ? '' : 's'}</span>` : ''}
  </div>`);

  if (validation?.issues?.length) {
    parts.push(`<details class="acc"><summary>${validation.issues.length} validation issue(s)</summary><div>
      ${validation.issues.map((i) => `<div style="margin:.4rem 0;font-size:.83rem">
        <span class="tag ${i.severity === 'critical' ? 'bad' : i.severity === 'major' ? 'warn' : ''}">${esc(i.severity)}</span>
        <span class="mono" style="font-size:.76rem">${esc(i.check)}</span>
        ${i.line ? `<span style="color:var(--text-faint)">line ${i.line}</span>` : ''}
        <div style="margin-top:.15rem">${esc(i.message)}</div>
        ${i.fix_hint ? `<div style="color:var(--text-faint);font-size:.78rem;margin-top:.1rem">${esc(i.fix_hint)}</div>` : ''}
      </div>`).join('')}</div></details>`);
  }

  if (validation?.limitations?.length) {
    parts.push(`<details class="acc"><summary>What static validation could not establish</summary><div>
      <ul style="font-size:.83rem;padding-left:1.2rem;margin:.4rem 0">
        ${validation.limitations.map((l) => `<li style="margin-bottom:.25rem">${esc(l)}</li>`).join('')}
      </ul></div></details>`);
  }

  const lines = script.code.split('\n');
  parts.push(`<div class="code"><table><tbody>${lines.map((line, i) =>
    `<tr><td class="ln">${i + 1}</td><td>${esc(line) || '&nbsp;'}</td></tr>`).join('')}</tbody></table></div>`);

  return parts.join('');
}

// ---------------------------------------------------------------- questions

async function renderQuestions(runId) {
  const { questions } = await cached(`questions:${runId}`, () => api.get(`/api/runs/${runId}/questions`));
  if (!questions.length) return empty('✅', 'No open questions', 'Every generated scenario has an established outcome.');

  return `
    <p class="lede">Situations the analysis established are reachable, whose outcome it could not determine.
    Each is a specific question about application behaviour. <strong>Answer one and its scenario can be
    promoted from an investigation item to a real regression test.</strong></p>

    <div class="filters">
      <input type="text" id="oq-search" placeholder="Search questions…" style="min-width:220px">
      <select id="oq-feature">${optionsFrom(questions.map((q) => q.feature_name), 'All features')}</select>
      <select id="oq-category">${optionsFrom(questions.map((q) => q.category), 'All categories')}</select>
      <span class="spacer" id="oq-count">${questions.length} questions</span>
    </div>

    ${questions.map((q) => `
      <div class="panel" data-question
           data-search="${esc((q.scenario + ' ' + q.test_id + ' ' + (q.feature_name || '') + ' ' + q.questions.join(' ')).toLowerCase())}"
           data-feature="${esc(q.feature_name || '')}" data-category="${esc(q.category)}">
        <div style="display:flex;gap:.5rem;align-items:flex-start;margin-bottom:.5rem;flex-wrap:wrap">
          <span class="mono tag">${esc(q.test_id)}</span>
          <span class="tag mono">${esc(q.category)}</span>
          ${classTag(q.classification)}
          <span style="font-size:.8rem;color:var(--text-faint);margin-left:auto">${esc(q.feature_name || '')}</span>
        </div>
        <div style="font-weight:600;font-size:.9rem;margin-bottom:.4rem">${esc(q.scenario)}</div>
        ${q.questions.map((text) => `<div class="note explore" style="margin:.4rem 0">${esc(text)}</div>`).join('')}
        ${q.unverified.length ? `<div style="font-size:.82rem;color:var(--text-dim);margin-top:.5rem">
          <strong style="font-size:.76rem;text-transform:uppercase;letter-spacing:.04em;color:var(--text-faint)">Not asserted</strong>
          <ul style="padding-left:1.2rem;margin:.25rem 0">${q.unverified.map((u) => `<li>${esc(u)}</li>`).join('')}</ul>
        </div>` : ''}
      </div>`).join('')}
    <div id="oq-pager"></div>`;
}

// ----------------------------------------------------------------- coverage

async function renderCoverage(runId) {
  const [trace, gaps] = await Promise.all([
    cached(`trace:${runId}`, () => api.get(`/api/runs/${runId}/traceability`)),
    cached(`gaps:${runId}`, () => api.get(`/api/runs/${runId}/gaps`)),
  ]);

  const parts = [];

  if (trace.coverage_disclaimer) {
    parts.push(`<div class="note warn"><strong>This is scenario coverage, not code coverage.</strong>
      ${esc(trace.coverage_disclaimer)}</div>`);
  }

  parts.push(`<div class="panel" style="margin:.8rem 0 1.2rem;padding:.9rem 1.1rem">
    <p style="margin:0 0 .6rem">This page answers <em>"for every feature the platform found, how much of its
      discovered behaviour actually has a test backing it?"</em></p>
    <p style="font-weight:600;margin:0 0 .4rem">What each column in the table below means:</p>
    <ul style="margin:0;padding-left:1.2rem;font-size:.88rem;line-height:1.55">
      <li><strong>Feature</strong> — a distinct capability the platform found (e.g. "User sign-in," "Create Chat Group").</li>
      <li><strong>Testability</strong> — high/medium/limited, based on how much evidence the platform actually has for that
        feature (not whether it's "important").</li>
      <li><strong>Behaviours</strong> (e.g. 3/5) — out of every distinct discoverable behaviour for that feature — each API
        endpoint, each entry point/page, each access-control rule — how many have at least one generated test touching
        them. So "3/5" means the platform found 5 distinct things worth testing, and only 3 currently have a test.</li>
      <li><strong>Rules</strong> (e.g. 0/0) — the same idea, but specifically for validation rules (e.g. "password must be
        8+ characters"). 0/0 just means that feature has no validation rules the platform could find in source — not a
        problem, just nothing to cover there.</li>
      <li><strong>Status</strong> — the verdict from the first three columns: <span class="tag ok">covered</span>
        (everything found has a test), <span class="tag warn">partial</span> (some but not all),
        <span class="tag bad">uncovered</span> (nothing mapped), or <span class="tag">not-testable</span> (the feature's
        evidence was too thin to test at all).</li>
    </ul>
  </div>`);

  if (trace.feature_coverage?.length) {
    parts.push(`<h2>Feature coverage</h2>
      <div class="filters">
        <input type="text" id="cov-search" placeholder="Search features…" style="min-width:220px">
        <select id="cov-status">${optionsFrom(trace.feature_coverage.map((f) => f.status), 'All statuses')}</select>
        <select id="cov-testability">${optionsFrom(trace.feature_coverage.map((f) => f.testability), 'All testability')}</select>
        <span class="spacer" id="cov-count">${trace.feature_coverage.length} features</span>
      </div>
      <div class="table-wrap"><table id="coverage-table">
        <thead><tr><th>Feature</th><th>Testability</th><th class="num">Behaviours</th><th class="num">Rules</th><th>Status</th></tr></thead>
        <tbody>${trace.feature_coverage.map((f) => `
          <tr data-search="${esc(f.feature_name.toLowerCase())}" data-status="${esc(f.status)}" data-testability="${esc(f.testability)}">
            <td><strong>${esc(f.feature_name)}</strong></td>
            <td>${testabilityTag(f.testability)}</td>
            <td class="num">${f.behaviors_covered}/${f.behaviors_total}</td>
            <td class="num">${f.validations_covered}/${f.validations_total}</td>
            <td><span class="tag ${f.status === 'covered' ? 'ok' : f.status === 'partial' ? 'warn' : f.status === 'uncovered' ? 'bad' : ''}">${esc(f.status)}</span></td>
          </tr>`).join('')}</tbody></table></div>
      <div id="cov-pager"></div>`);
  }

  const gapList = gaps.gaps || [];
  if (gapList.length) {
    parts.push(`<h2>Coverage gaps</h2>
      <p class="lede">Discovered behaviour with no test. A gap marked <em>not actionable</em> could not be
      covered with the evidence available — no test was invented to close it.</p>
      <div class="filters">
        <input type="text" id="gap-search" placeholder="Search behaviours…" style="min-width:220px">
        <select id="gap-kind">${optionsFrom(gapList.map((g) => g.kind), 'All kinds')}</select>
        <select id="gap-actionable"><option value="">Actionable: any</option><option value="yes">Actionable</option><option value="no">Not actionable</option></select>
        <span class="spacer" id="gap-count">${gapList.length} gaps</span>
      </div>
      <div class="table-wrap"><table id="gap-table">
        <thead><tr><th>Behaviour</th><th>Feature</th><th>Kind</th><th>Actionable</th></tr></thead>
        <tbody>${gapList.map((g) => `
          <tr data-search="${esc((g.behavior + ' ' + (g.feature_name || '')).toLowerCase())}"
              data-kind="${esc(g.kind)}" data-actionable="${g.actionable ? 'yes' : 'no'}"><td>${esc(g.behavior)}${g.reason_if_not_actionable
                ? `<div style="font-size:.78rem;color:var(--text-faint);margin-top:.2rem">${esc(g.reason_if_not_actionable)}</div>` : ''}</td>
            <td style="font-size:.82rem">${esc(g.feature_name || '—')}</td>
            <td class="mono" style="font-size:.76rem">${esc(g.kind)}</td>
            <td>${g.actionable ? '<span class="tag warn">yes</span>' : '<span class="tag">no</span>'}</td>
          </tr>`).join('')}</tbody></table></div>
      <div id="gap-pager"></div>`);
  }

  if (trace.rows?.length) {
    const problems = trace.rows.filter((r) => r.mapping !== 'mapped');
    parts.push(`<h2>Specification to script</h2>
      ${problems.length === 0
        ? '<div class="note"><strong>Every approved specification is fully represented by a generated script.</strong></div>'
        : `<div class="table-wrap"><table>
            <thead><tr><th>Test</th><th>Script</th><th class="num">Steps</th><th class="num">Assertions</th><th>Mapping</th></tr></thead>
            <tbody>${problems.map((r) => `<tr>
              <td class="mono">${esc(r.test_id)}</td>
              <td class="mono" style="font-size:.76rem">${esc(r.script_path || '—')}</td>
              <td class="num">${r.steps_represented}/${r.steps_in_spec}</td>
              <td class="num">${r.assertions_represented}/${r.assertions_in_spec}</td>
              <td><span class="tag ${r.mapping === 'partial' ? 'warn' : 'bad'}">${esc(r.mapping)}</span></td>
            </tr>`).join('')}</tbody></table></div>`}`);
  }

  return parts.join('') || empty('📊', 'No coverage data', 'The run did not reach the traceability stage.');
}

// ----------------------------------------------------------------- rejected

async function renderRejected(runId) {
  const { rejected } = await cached(`rejected:${runId}`, () => api.get(`/api/runs/${runId}/rejected`));
  if (!rejected.length) {
    return `<p class="lede">Nothing was refused in this run.</p>${empty('✅', 'No refusals', 'Every generated scenario passed both validation stages.')}`;
  }

  return `
    <p class="lede">Scenarios the platform generated and then <strong>refused</strong>. Each is a case where
    it had enough information to produce something plausible and declined to, because the evidence did not
    support it. This is the platform working, not failing.</p>

    <div class="filters">
      <input type="text" id="ref-search" placeholder="Search refusals…" style="min-width:220px">
      <select id="ref-stage">${optionsFrom(rejected.map((r) => r.stage), 'All stages')}</select>
      <select id="ref-check">${optionsFrom(rejected.flatMap((r) => r.reasons.map((x) => x.check)), 'All checks')}</select>
      <span class="spacer" id="ref-count">${rejected.length} refusals</span>
    </div>

    ${rejected.map((r) => `
      <div class="panel" data-refusal
           data-search="${esc((r.title + ' ' + r.test_id + ' ' + r.reasons.map((x) => x.message).join(' ')).toLowerCase())}"
           data-stage="${esc(r.stage)}"
           data-checks="${esc(r.reasons.map((x) => x.check).join(','))}">
        <div style="display:flex;gap:.5rem;align-items:center;margin-bottom:.4rem;flex-wrap:wrap">
          <span class="mono tag">${esc(r.test_id)}</span>
          <span class="tag">${esc(r.stage)}</span>
          ${r.score !== undefined ? `<span style="font-size:.78rem;color:var(--text-faint)">score ${r.score}</span>` : ''}
        </div>
        <div style="font-weight:600;font-size:.9rem;margin-bottom:.45rem">${esc(r.title)}</div>
        ${r.reasons.map((reason) => `
          <div style="margin:.3rem 0;font-size:.84rem">
            <span class="tag ${reason.severity === 'critical' ? 'bad' : 'warn'}">${esc(reason.severity)}</span>
            <span class="mono" style="font-size:.75rem">${esc(reason.check)}</span>
            <div style="margin-top:.15rem">${esc(reason.message)}</div>
          </div>`).join('')}
      </div>`).join('')}
    <div id="ref-pager"></div>`;
}

// -------------------------------------------------------------- diagnostics

async function renderDiagnostics(runId) {
  const data = await cached(`diag:${runId}`, () => api.get(`/api/runs/${runId}/diagnostics`));
  const parts = [];

  parts.push(`<p class="lede">Where extraction was incomplete. These represent application behaviour the
    platform may not know about — which is the main reason a feature ends up with limited testability.</p>`);

  if (data.stats) {
    parts.push(`<div class="stats">
      <div class="stat"><div class="n">${num(data.stats.files_analyzed)}</div><div class="l">Files analysed</div></div>
      <div class="stat ${data.stats.files_failed ? 'bad' : ''}"><div class="n">${num(data.stats.files_failed)}</div><div class="l">Failed</div></div>
      <div class="stat"><div class="n">${num(data.stats.ui_elements)}</div><div class="l">UI elements</div></div>
      <div class="stat"><div class="n">${num(data.stats.routes)}</div><div class="l">Routes</div></div>
      <div class="stat"><div class="n">${num(data.stats.validations)}</div><div class="l">Rules</div></div>
    </div>`);

    if (data.stats.by_extractor) {
      parts.push(`<h2>Extractors used</h2><div class="table-wrap"><table>
        <thead><tr><th>Extractor</th><th class="num">Files</th></tr></thead>
        <tbody>${Object.entries(data.stats.by_extractor).map(([k, v]) =>
          `<tr><td class="mono">${esc(k)}</td><td class="num">${v}</td></tr>`).join('')}</tbody></table></div>`);
    }
  }

  if (data.unresolved_flows?.length) {
    parts.push(`<h2>Incomplete flows</h2>
      <p class="lede">Traces that could not reach the data layer. Each records where it stopped and why.</p>
      ${data.unresolved_flows.slice(0, 20).map((f) => `
        <div class="note warn" style="margin:.5rem 0">
          <strong class="mono" style="font-size:.8rem">${esc(f.entry || 'unknown entry')}</strong>
          ${esc(f.terminated_reason || 'No reason recorded.')}</div>`).join('')}`);
  }

  if (data.files?.length) {
    parts.push(`<h2>Files with diagnostics</h2>
      <div class="filters">
        <input type="text" id="diag-search" placeholder="Search files…" style="min-width:220px">
        <select id="diag-extractor">${optionsFrom(data.files.map((f) => f.extractor), 'All extractors')}</select>
        <select id="diag-status">${optionsFrom(data.files.map((f) => f.status), 'All statuses')}</select>
        <span class="spacer" id="diag-count">${data.files.length} files</span>
      </div>
      <div class="table-wrap"><table id="diag-table">
      <thead><tr><th>File</th><th>Extractor</th><th>Status</th><th>Diagnostic</th></tr></thead>
      <tbody>${data.files.map((f) => `<tr data-search="${esc((f.file + ' ' + (f.diagnostics || []).join(' ')).toLowerCase())}"
          data-extractor="${esc(f.extractor)}" data-status="${esc(f.status)}">
        <td class="mono" style="font-size:.76rem">${esc(f.file)}</td>
        <td class="mono" style="font-size:.76rem">${esc(f.extractor)}</td>
        <td><span class="tag ${f.status === 'failed' ? 'bad' : 'warn'}">${esc(f.status)}</span></td>
        <td style="font-size:.8rem">${esc((f.diagnostics || []).join(' '))}</td>
      </tr>`).join('')}</tbody></table></div>
      <div id="diag-pager"></div>`);
  }

  if (data.skipped_total) {
    parts.push(`<h2>Skipped files <span style="font-weight:400;color:var(--text-faint)">(${num(data.skipped_total)})</span></h2>
      <p class="lede">Every skip is recorded with a reason — this manifest is how you confirm the platform
      did not quietly ignore part of the application.</p>
      <details class="acc"><summary>Show skipped files</summary><div>
        <div class="filters">
          <input type="text" id="skip-search" placeholder="Search skipped files…" style="min-width:220px">
          <select id="skip-reason">${optionsFrom(data.skipped.map((s) => s.reason), 'All reasons')}</select>
          <span class="spacer" id="skip-count">${data.skipped.length} skipped</span>
        </div>
        <div class="table-wrap"><table id="skip-table">
          <thead><tr><th>Path</th><th>Reason</th><th>Detail</th></tr></thead>
          <tbody>${data.skipped.map((s) => `<tr data-search="${esc((s.path + ' ' + (s.detail || '')).toLowerCase())}" data-reason="${esc(s.reason)}">
            <td class="mono" style="font-size:.75rem">${esc(s.path)}</td>
            <td class="mono" style="font-size:.75rem">${esc(s.reason)}</td>
            <td style="font-size:.78rem;color:var(--text-faint)">${esc(s.detail || '')}</td>
          </tr>`).join('')}</tbody></table></div>
        <div id="skip-pager"></div></div></details>`);
  }

  return parts.join('');
}

// ----------------------------------------------------- tab event wiring

/** The module id currently in the URL, for building feature links. */
function currentModulePath() {
  const match = location.hash.match(/#\/run\/[^/]+\/modules\/([^/?]+)/);
  return match ? match[1] : '';
}

function wireTabBehaviour(runId, tab) {
  if (tab === 'modules') {
    // Navigation, not drawers: each level is its own addressable page, so a
    // reviewer can walk module -> feature -> test cases and link to any of it.
    const go = (path) => { location.hash = `#/run/${runId}/modules/${path}`; };

    document.querySelectorAll('[data-module-row]').forEach((row) => {
      row.addEventListener('click', () => go(row.dataset.moduleRow));
    });

    const openModule = currentModulePath();
    document.querySelectorAll('[data-feature-row]').forEach((row) => {
      row.addEventListener('click', () => go(`${openModule}/${row.dataset.featureRow}`));
    });

    // Leaf level: the test cases of one feature open the same detail drawer
    // the Test cases tab uses, so there is one place a case is reviewed.
    document.querySelectorAll('#feature-tests tbody tr').forEach((row) => {
      row.addEventListener('click', () => openTestDrawer(runId, row.dataset.test));
    });
  }

  if (tab === 'rejected') {
    wireFilteredList({
      rowSelector: '[data-refusal]',
      navId: 'ref-pager',
      searchId: 'ref-search',
      countId: 'ref-count',
      filters: [['ref-stage', 'stage'], ['ref-check', 'checks']],
      listKeys: ['checks'],
      noun: 'refusals',
    });
  }

  if (tab === 'diagnostics') {
    wireFilteredList({
      rowSelector: '#diag-table tbody tr',
      navId: 'diag-pager',
      searchId: 'diag-search',
      countId: 'diag-count',
      filters: [['diag-extractor', 'extractor'], ['diag-status', 'status']],
      noun: 'files',
    });

    wireFilteredList({
      rowSelector: '#skip-table tbody tr',
      navId: 'skip-pager',
      searchId: 'skip-search',
      countId: 'skip-count',
      filters: [['skip-reason', 'reason']],
      pageSize: 10,
      noun: 'skipped',
    });
  }

  if (tab === 'coverage') {
    const rows = [...document.querySelectorAll('#coverage-table tbody tr')];
    if (rows.length) {
      const search = document.getElementById('cov-search');
      const statusSel = document.getElementById('cov-status');
      const testSel = document.getElementById('cov-testability');
      const countEl = document.getElementById('cov-count');

      const pager = wirePagination({
        rowSelector: '#coverage-table tbody tr',
        navId: 'cov-pager',
        countEl,
        noun: `of ${rows.length} features`,
      });

      const apply = () => {
        const q = search.value.toLowerCase().trim();
        for (const row of rows) {
          const matches = (!q || row.dataset.search.includes(q)) &&
            (!statusSel.value || row.dataset.status === statusSel.value) &&
            (!testSel.value || row.dataset.testability === testSel.value);
          row.dataset.filtered = matches ? '0' : '1';
        }
        pager.refresh();
      };

      [search, statusSel, testSel].forEach((el) => el.addEventListener('input', apply));
      apply();
    }

    wireFilteredList({
      rowSelector: '#gap-table tbody tr',
      navId: 'gap-pager',
      searchId: 'gap-search',
      countId: 'gap-count',
      filters: [['gap-kind', 'kind'], ['gap-actionable', 'actionable']],
      noun: 'gaps',
    });
  }

  if (tab === 'questions') {
    const cards = [...document.querySelectorAll('[data-question]')];
    if (!cards.length) return;
    const search = document.getElementById('oq-search');
    const featureSel = document.getElementById('oq-feature');
    const categorySel = document.getElementById('oq-category');
    const countEl = document.getElementById('oq-count');

    const pager = wirePagination({
      rowSelector: '[data-question]',
      navId: 'oq-pager',
      pageSize: 10,
      countEl,
      noun: `of ${cards.length} questions`,
    });

    const apply = () => {
      const q = search.value.toLowerCase().trim();
      for (const card of cards) {
        const matches = (!q || card.dataset.search.includes(q)) &&
          (!featureSel.value || card.dataset.feature === featureSel.value) &&
          (!categorySel.value || card.dataset.category === categorySel.value);
        card.dataset.filtered = matches ? '0' : '1';
      }
      pager.refresh();
    };

    [search, featureSel, categorySel].forEach((el) => el.addEventListener('input', apply));
    apply();
  }

  if (tab === 'qa-queue') {
    const rows = [...document.querySelectorAll('#qa-queue-table tbody tr')];
    if (!rows.length) return;
    rows.forEach((row) => row.addEventListener('click', () => openTestDrawer(runId, row.dataset.test)));

    const search = document.getElementById('qa-search');
    const moduleSel = document.getElementById('qa-module');
    const featureSel = document.getElementById('qa-feature');
    const prioritySel = document.getElementById('qa-priority');
    const statusSel = document.getElementById('qa-status');
    const countEl = document.getElementById('qa-count');

    const pager = wirePagination({
      rowSelector: '#qa-queue-table tbody tr',
      navId: 'qa-pager',
      countEl,
      noun: `of ${rows.length} cases`,
    });

    const apply = () => {
      const q = search.value.toLowerCase().trim();
      for (const row of rows) {
        const matches = (!q || row.dataset.search.includes(q)) &&
          (!moduleSel.value || row.dataset.module === moduleSel.value) &&
          (!featureSel.value || row.dataset.feature === featureSel.value) &&
          (!prioritySel.value || row.dataset.priority === prioritySel.value) &&
          (!statusSel.value || row.dataset.status === statusSel.value);
        row.dataset.filtered = matches ? '0' : '1';
      }
      pager.refresh();
    };

    [search, moduleSel, featureSel, prioritySel, statusSel].forEach((el) => el.addEventListener('input', apply));
    apply();
  }

  if (tab === 'features') {
    const rows = [...document.querySelectorAll('#feature-table tbody tr')];
    if (!rows.length) return;
    const search = document.getElementById('feature-search');
    const testability = document.getElementById('feature-testability');
    const moduleSel = document.getElementById('feature-module');
    const groupSel = document.getElementById('feature-group');
    const countEl = document.getElementById('feature-count');

    const pager = wirePagination({
      rowSelector: '#feature-table tbody tr',
      navId: 'feature-pager',
      countEl,
      noun: `of ${rows.length} features`,
    });

    const apply = () => {
      const q = search.value.toLowerCase().trim();
      for (const row of rows) {
        const matches = (!q || row.dataset.search.includes(q)) &&
          (!testability.value || row.dataset.testability === testability.value) &&
          (!moduleSel.value || row.dataset.module === moduleSel.value) &&
          (!groupSel.value || row.dataset.group === groupSel.value);
        row.dataset.filtered = matches ? '0' : '1';
      }
      pager.refresh();
    };

    [search, testability, moduleSel, groupSel].forEach((el) => el.addEventListener('input', apply));
    apply();

    for (const row of rows) {
      row.addEventListener('click', async () => {
        const detail = await api.get(`/api/runs/${runId}/features/${row.dataset.feature}`);
        openDrawer(detail.name, `${detail.feature_id} · ${detail.module_name || ''}`, featureDetailHtml(runId, detail));
      });
    }
  }

  if (tab === 'tests') {
    const rows = [...document.querySelectorAll('#test-table tbody tr')];
    if (!rows.length) return;
    const search = document.getElementById('test-search');
    const category = document.getElementById('test-category');
    const classification = document.getElementById('test-classification');
    const discipline = document.getElementById('test-discipline');
    const generation = document.getElementById('test-generation');
    const countEl = document.getElementById('test-count');

    const submodule = document.getElementById('test-submodule');
    const feature = document.getElementById('test-feature');
    const pager = wirePagination({
      rowSelector: '#test-table tbody tr',
      navId: 'test-pager',
      countEl,
      noun: `of ${rows.length} tests`,
    });

    // Features belong to a submodule, so the feature list narrows to the
    // chosen one. Offering every feature regardless would invite picking a
    // feature that cannot appear under the selected submodule, which reads
    // as "the filter is broken" rather than "that combination is empty".
    const rebuildFeatureOptions = () => {
      const current = feature.value;
      const available = rows
        .filter((row) => !submodule.value || row.dataset.submodule === submodule.value)
        .map((row) => row.dataset.feature);

      feature.innerHTML = optionsFrom(available, 'All features');
      // Keep the chosen feature only if it still exists in this submodule.
      feature.value = available.includes(current) ? current : '';
    };

    const apply = () => {
      const q = search.value.toLowerCase().trim();
      for (const row of rows) {
        const matches = (!q || row.dataset.search.includes(q)) &&
          (!category.value || row.dataset.category === category.value) &&
          (!classification.value || row.dataset.classification === classification.value) &&
          (!submodule.value || row.dataset.submodule === submodule.value) &&
          (!feature.value || row.dataset.feature === feature.value) &&
          (!discipline.value || (row.dataset.disciplines || '').split(',').includes(discipline.value)) &&
          (!generation.value || row.dataset.generation === generation.value);
        // Mark rather than hide: pagination owns visibility.
        row.dataset.filtered = matches ? '0' : '1';
      }
      pager.refresh();
    };

    submodule.addEventListener('change', () => { rebuildFeatureOptions(); apply(); });
    [search, category, classification, discipline, generation, feature].forEach((el) =>
      el.addEventListener('input', apply),
    );
    apply();

    for (const row of rows) {
      row.addEventListener('click', () => openTestDrawer(runId, row.dataset.test));
    }
  }

  if (tab === 'gherkin') {
    const dataEl = document.getElementById('gherkin-data');
    if (!dataEl) return;
    const data = JSON.parse(dataEl.textContent);
    const viewEl = document.getElementById('gherkin-view');
    document.querySelectorAll('#gherkin-list .file-item').forEach((item) => {
      item.addEventListener('click', () => {
        document.querySelectorAll('#gherkin-list .file-item').forEach((n) => n.classList.remove('active'));
        item.classList.add('active');
        viewEl.innerHTML = highlightGherkin(data[Number(item.dataset.index)].content);
      });
    });
  }

  if (tab === 'scripts') {
    const dataEl = document.getElementById('script-data');
    if (!dataEl) return;
    const data = JSON.parse(dataEl.textContent);
    if (!data.length) return;
    const viewEl = document.getElementById('script-view');
    viewEl.innerHTML = scriptViewHtml(data[0]);

    document.querySelectorAll('#script-list .file-item').forEach((item) => {
      item.addEventListener('click', () => {
        document.querySelectorAll('#script-list .file-item').forEach((n) => n.classList.remove('active'));
        item.classList.add('active');
        viewEl.innerHTML = scriptViewHtml(data[Number(item.dataset.index)]);
      });
    });
  }
}

function featureDetailHtml(runId, feature) {
  const parts = [];

  parts.push(`<div class="pill-row" style="margin-bottom:.8rem">
    ${testabilityTag(feature.testability)}
    <span class="tag">${esc(feature.category)}</span>
    <span class="tag ${feature.evidence_status === 'verified_static' ? 'ok' : 'warn'}">${esc(feature.evidence_status)}</span>
  </div>`);

  parts.push(`<p class="lede">${esc(feature.description)}</p>`);

  parts.push(`<h3>Analysis coverage</h3><dl class="kv">
    <dt>Frontend</dt><dd>${coverageTag(feature.analysis_coverage.frontend)}</dd>
    <dt>API</dt><dd>${coverageTag(feature.analysis_coverage.api)}</dd>
    <dt>Backend</dt><dd>${coverageTag(feature.analysis_coverage.backend)}</dd>
    <dt>Database</dt><dd>${coverageTag(feature.analysis_coverage.database)}</dd>
  </dl>`);

  if (feature.endpoints?.length) {
    parts.push(`<h3>Endpoints</h3><div class="table-wrap"><table>
      <tbody>${feature.endpoints.map((e) => `<tr>
        <td class="mono" style="width:1%"><span class="tag">${esc(e.method)}</span></td>
        <td class="mono">${esc(e.path)}${e.dynamic ? ' <span class="tag warn">runtime-built</span>' : ''}</td>
        <td style="width:1%">${evidenceLink(runId, e.evidence, 'source')}</td>
      </tr>`).join('')}</tbody></table></div>`);
  }

  if (feature.ui_elements?.length) {
    parts.push(`<h3>UI elements</h3><div class="table-wrap"><table>
      <thead><tr><th>Element</th><th>Locator</th><th>Source</th></tr></thead>
      <tbody>${feature.ui_elements.map((el) => `<tr>
        <td><span class="tag">${esc(el.kind)}</span> ${esc(el.name || el.label || el.text || '')}
          ${el.required ? '<span class="tag warn">required</span>' : ''}
          ${el.max_length ? `<span class="tag">max ${el.max_length}</span>` : ''}</td>
        <td class="mono" style="font-size:.75rem">${el.locator ? esc(`${el.locator.strategy}=${el.locator.value}${el.locator.name ? ` "${el.locator.name}"` : ''}`) : '<span class="tag bad">none</span>'}</td>
        <td>${evidenceLink(runId, el.evidence, 'view')}</td>
      </tr>`).join('')}</tbody></table></div>`);
  }

  if (feature.validations?.length) {
    parts.push(`<h3>Validation rules</h3>
      <p class="lede" style="font-size:.82rem">Every rule here was found in source. Nothing is inferred.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Rule</th><th>Layer</th><th>Source</th></tr></thead>
        <tbody>${feature.validations.map((v) => `<tr>
          <td>${esc(v.description)}<div style="font-size:.74rem;color:var(--text-faint)">${esc(v.kind)}${v.field ? ` · ${esc(v.field)}` : ''}</div></td>
          <td><span class="tag">${esc(v.layer)}</span></td>
          <td>${evidenceLink(runId, v.evidence, 'view')}</td>
        </tr>`).join('')}</tbody></table></div>`);
  }

  if (feature.flows?.length) {
    parts.push(`<h3>Implementation flows</h3>${feature.flows.map((flow) => `
      <div class="panel" style="padding:.7rem .9rem;margin-bottom:.5rem">
        <div style="margin-bottom:.4rem">
          <span class="tag ${flow.completeness === 'complete' ? 'ok' : 'warn'}">${esc(flow.completeness)}</span>
          ${flow.cross_technology ? '<span class="tag accent">cross-technology</span>' : ''}
        </div>
        ${flow.steps.map((s, i) => `<div style="font-size:.82rem;padding:.15rem 0">
          <span style="color:var(--text-faint)">${i + 1}.</span>
          <span class="tag">${esc(s.layer)}</span> ${esc(s.description)}
          ${s.evidence ? ` ${evidenceLink(runId, s.evidence, s.file.split('/').pop())}` : ''}
        </div>`).join('')}
        ${flow.terminated_reason ? `<div style="font-size:.78rem;color:var(--warn);margin-top:.4rem">${esc(flow.terminated_reason)}</div>` : ''}
      </div>`).join('')}`);
  }

  if (feature.state_models?.length) {
    parts.push(`<h3>Discovered states</h3>${feature.state_models.map((m) => `
      <div class="panel" style="padding:.7rem .9rem">
        <div class="mono" style="font-size:.85rem;margin-bottom:.3rem">${esc(m.field)}${m.entity ? ` on ${esc(m.entity)}` : ''}</div>
        <div class="pill-row">${m.states.map((s) => `<span class="tag accent">${esc(s)}</span>`).join('')}</div>
        <div style="font-size:.78rem;color:var(--text-faint);margin-top:.4rem">
          Legal transitions between these values are ${m.transitions_known ? 'established' : '<strong>not established</strong>'}.</div>
      </div>`).join('')}`);
  }

  if (feature.known_unknowns?.length) {
    parts.push(`<h3>Known unknowns</h3>
      ${feature.known_unknowns.map((u) => `<div class="note warn" style="margin:.4rem 0">
        <strong>${esc(u.subject)}</strong>${esc(u.reason)}
        ${u.resolution_hint ? `<div style="font-size:.8rem;color:var(--text-faint);margin-top:.3rem">${esc(u.resolution_hint)}</div>` : ''}
      </div>`).join('')}`);
  }

  if (feature.tests?.length) {
    parts.push(`<h3>Tests for this feature</h3><div class="pill-row">
      ${feature.tests.map((t) => `<span class="tag ${t.classification === 'exploratory' ? 'explore' : 'ok'}" title="${esc(t.title)}">${esc(t.test_id)}</span>`).join('')}
    </div>`);
  }

  if (feature.source_files?.length) {
    parts.push(`<h3>Source files</h3><div style="font-size:.8rem">
      ${feature.source_files.map((f) => `<div>${evidenceLink(runId, { file: f }, f)}</div>`).join('')}</div>`);
  }

  return parts.join('');
}

// ---------------------------------------------------------------- drawer

const drawer = document.getElementById('drawer');
const scrim = document.getElementById('drawer-scrim');

function openDrawer(title, subtitle, html) {
  document.getElementById('drawer-title').textContent = title;
  document.getElementById('drawer-sub').textContent = subtitle || '';
  document.getElementById('drawer-body').innerHTML = html;
  document.getElementById('drawer-body').scrollTop = 0;
  drawer.hidden = false;
  scrim.hidden = false;
}

function closeDrawer() {
  drawer.hidden = true;
  scrim.hidden = true;
}

document.getElementById('drawer-close').addEventListener('click', closeDrawer);
scrim.addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !drawer.hidden) closeDrawer(); });

/**
 * Evidence drill-down.
 *
 * Delegated at the document level so any rendered evidence reference works,
 * including ones inside the drawer itself — following evidence from a test to
 * a feature to a source line is the main navigation path through this UI.
 */
document.addEventListener('click', async (event) => {
  const link = event.target.closest('.ev-link');
  if (!link) return;

  const { source: runId, file, start, end } = link.dataset;
  const params = new URLSearchParams({ file });
  if (start) params.set('start', start);
  if (end) params.set('end', end);

  openDrawer('Source evidence', file, '<div class="loading"><span class="spinner"></span> Loading source…</div>');

  try {
    const data = await api.get(`/api/runs/${runId}/source?${params}`);
    const rows = data.lines.map((line, i) => {
      const lineNumber = data.from + i;
      const highlighted = data.highlight_from && lineNumber >= data.highlight_from && lineNumber <= data.highlight_to;
      return `<tr class="${highlighted ? 'hl' : ''}"><td class="ln">${lineNumber}</td><td>${esc(line) || '&nbsp;'}</td></tr>`;
    }).join('');

    document.getElementById('drawer-body').innerHTML = `
      <div style="font-size:.8rem;color:var(--text-faint);margin-bottom:.5rem">
        Lines ${data.from}–${data.to}${data.highlight_from ? ` · highlighted ${data.highlight_from}${data.highlight_to !== data.highlight_from ? `–${data.highlight_to}` : ''}` : ''}
      </div>
      <div class="code"><table><tbody>${rows}</tbody></table></div>`;
  } catch (error) {
    document.getElementById('drawer-body').innerHTML =
      `<div class="note warn"><strong>Could not load source</strong>${esc(describeError(error))}</div>`;
  }
});

// ------------------------------------------------------------------- misc

async function cached(key, loader) {
  if (!state.cache.has(key)) state.cache.set(key, loader());
  try {
    return await state.cache.get(key);
  } catch (error) {
    // A failed request must not poison the cache for every later attempt.
    state.cache.delete(key);
    throw error;
  }
}

async function loadMeta() {
  state.meta = await api.get('/api/meta');
  return state.meta;
}

async function refreshBusy() {
  try {
    const meta = await api.get('/api/meta');
    state.meta = meta;
    document.getElementById('busy-indicator').classList.toggle('hidden', !meta.busy);
  } catch { /* the server may be restarting */ }
}

// Theme — light by default, dark is opt-in and remembered.
document.getElementById('theme-toggle').addEventListener('click', () => {
  const isDark = document.documentElement.dataset.theme === 'dark';

  if (isDark) {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem('uatp-theme');
    toast('Light theme', 1200);
  } else {
    document.documentElement.dataset.theme = 'dark';
    localStorage.setItem('uatp-theme', 'dark');
    toast('Dark theme', 1200);
  }
});

window.addEventListener('hashchange', router);

loadMeta()
  .then(() => {
    document.getElementById('busy-indicator').classList.toggle('hidden', !state.meta.busy);
    return router();
  })
  .catch((error) => {
    view.innerHTML = `<div class="note warn"><strong>Could not reach the server</strong>${esc(describeError(error))}</div>`;
  });
