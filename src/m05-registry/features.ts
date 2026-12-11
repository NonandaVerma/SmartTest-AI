import type { ApiCall, Feature, FeatureCategory, HttpMethod, RouteDefinition, UIElement } from '../core/types';
import { isLayerDirectory, singularize, tokenizeName } from '../m03-modules/naming';
import { humanizeIdentifier } from '../m04-analysis/locators';

/**
 * Feature identification heuristics.
 *
 * A feature is something the application *implements*; a test case is something
 * we want to verify about it. Keeping that line sharp is what stops the
 * platform from quietly turning a guess about behaviour into a test assertion.
 *
 * Everything here derives the feature's identity (entity + operation) from
 * evidence already extracted - an HTTP method, a handler name, a component
 * name - and never from assumptions about what an application "should" do.
 */

/** Verb prefixes in handler/function names, mapped to a feature category. */
const VERB_CATEGORIES: Array<{ pattern: RegExp; category: FeatureCategory }> = [
  { pattern: /^(?:create|add|new|insert|save|store|register|submit|post)/i, category: 'create' },
  { pattern: /^(?:update|edit|modify|change|patch|put|set)/i, category: 'update' },
  { pattern: /^(?:delete|remove|destroy|drop|archive|deactivate)/i, category: 'delete' },
  { pattern: /^(?:search|find|query|filter|lookup)/i, category: 'search' },
  { pattern: /^(?:list|index|getall|fetchall|browse)/i, category: 'read' },
  { pattern: /^(?:get|show|view|read|fetch|detail|display|load)/i, category: 'read' },
  { pattern: /^(?:login|logout|signin|signout|signup|authenticate|register)/i, category: 'authentication' },
  { pattern: /^(?:authorize|permit|grant|revoke|checkaccess|checkpermission)/i, category: 'authorization' },
  { pattern: /^(?:upload|import)/i, category: 'upload' },
  { pattern: /^(?:export|download|generate(?:report|pdf|csv)?|print)/i, category: 'export' },
  { pattern: /^(?:approve|reject|submit|process|complete|cancel|workflow)/i, category: 'workflow' },
  { pattern: /^(?:report|summary|dashboard|analytics|statistics)/i, category: 'report' },
];

/**
 * The inverse question from `VERB_CATEGORIES` above: given a feature's own
 * category (already resolved from a handler/route/method, never guessed),
 * which action-button text would actually perform it? Generic across any
 * codebase or domain - these are CRUD/workflow verbs, never an entity name,
 * a specific button label, or anything else project-specific.
 *
 * Shared by `selectRelevantUiElements` below (deciding which buttons on a
 * page belong to which feature) and Module 06's deterministic generator
 * (`pickSubmitAction`, which action to click) - one definition, so the two
 * cannot silently disagree about what counts as this feature's own action.
 */
export const CATEGORY_ACTION_VERBS: Partial<Record<FeatureCategory, RegExp>> = {
  create: /create|add|new|insert|save|store|register|submit|post/i,
  update: /update|edit|modify|change|patch|save/i,
  delete: /delete|remove|destroy|drop|archive|deactivate/i,
  authentication: /login|logout|signin|signout|signup|authenticate|register/i,
  authorization: /authorize|permit|grant|revoke/i,
  upload: /upload|import/i,
  export: /export|download|generate|print/i,
  workflow: /approve|reject|process|complete|cancel/i,
};

/**
 * The field of a uniqueness rule in this feature's own evidence that covers
 * `target`, or undefined when none does.
 *
 * Shared deliberately by two stages that must agree: Module 08's emitter
 * rewrites such a fill to carry a run-unique suffix, and Module 07's
 * isolation check must therefore NOT warn about a collision the emitter
 * deterministically prevents. Two private copies of this matching rule drifted
 * apart once already (the emitter required a 3-character floor before
 * accepting a containment match and the check did not), so there is one
 * definition and both import it.
 *
 * Generic: driven by `ValidationRule.kind === 'uniqueness'`, which means the
 * same thing for any entity in any codebase in any language.
 */
export function uniqueConstrainedField(feature: Feature, target: string | undefined): string | undefined {
  if (!target) return undefined;
  const normalized = target.toLowerCase().trim();
  if (!normalized) return undefined;

  for (const rule of feature.validations) {
    if (rule.kind !== 'uniqueness' || !rule.field) continue;
    const field = rule.field.toLowerCase().trim();
    if (field === normalized) return rule.field;

    // Containment covers label-vs-column naming differences ("email" vs
    // "email_address"), with a length floor so a short name cannot match
    // half the form by coincidence.
    const shorter = Math.min(field.length, normalized.length);
    if (shorter >= 3 && (field.includes(normalized) || normalized.includes(field))) return rule.field;
  }

  return undefined;
}

const METHOD_CATEGORIES: Record<HttpMethod, FeatureCategory> = {
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
  GET: 'read',
  HEAD: 'read',
  OPTIONS: 'other',
  UNKNOWN: 'other',
};

/**
 * Determine the feature category.
 * The handler name wins over the HTTP method because `POST /employees/search`
 * is a search, not a creation - and asserting that a record was created there
 * would be exactly the kind of invented expectation this platform must avoid.
 */
/**
 * Authentication is matched anywhere in the name, not just as a prefix.
 * `submitLogin` is authentication, but a prefix-only check reads the `submit`
 * and files it as a creation — which then produces a "Create Auth" feature and
 * a test that asserts a record was created.
 */
const AUTH_ANYWHERE = /\b(?:log ?in|log ?out|sign ?in|sign ?out|sign ?up|authenticate|authentication|credential|session)\b|(?:^|[^a-z])(?:login|logout|signin|signout|signup|auth)(?:[^a-z]|$)/i;
const AUTHZ_ANYWHERE = /\b(?:authoriz|permission|role|access control|grant|revoke|forbidden)\w*\b/i;

export function inferCategory(
  handlerSymbol: string | undefined,
  method: HttpMethod | undefined,
  componentName?: string,
  endpointPath?: string,
): FeatureCategory {
  const haystack = [handlerSymbol, componentName, endpointPath].filter(Boolean).join(' ');

  if (haystack && AUTH_ANYWHERE.test(haystack)) return 'authentication';
  if (haystack && AUTHZ_ANYWHERE.test(haystack)) return 'authorization';

  for (const source of [handlerSymbol, componentName]) {
    if (!source) continue;
    for (const { pattern, category } of VERB_CATEGORIES) {
      if (pattern.test(source)) return category;
    }
  }

  if (method && METHOD_CATEGORIES[method]) return METHOD_CATEGORIES[method];
  return 'other';
}

/** Structural words in a URL path or symbol name — never a business entity. */
const PATH_NOISE = new Set([
  // Routing / versioning structure
  'api', 'v1', 'v2', 'v3', 'rest', 'graphql', 'services', 'service',
  'public', 'private', 'internal', 'admin', 'app', 'web', 'www',
  'index', 'default', 'main', 'home', 'param', 'id', 'uuid', 'slug',
  // File extensions that survive into paths in server-rendered apps
  'cfm', 'cfc', 'do', 'action', 'html', 'htm', 'php', 'aspx', 'jsp', 'jspx',
  // Layer words
  'controller', 'controllers', 'handler', 'handlers', 'model', 'models',
  'repository', 'repositories', 'dao', 'gateway', 'manager', 'component',
  'components', 'form', 'forms', 'page', 'pages', 'view', 'views', 'screen',
  'route', 'routes', 'endpoint', 'endpoints', 'resource', 'resources',
  'schema', 'migration', 'migrations', 'entity', 'entities', 'dto',
]);

/**
 * Action words that describe what is being done, not what it is done to.
 * Separated from PATH_NOISE because they also drive category inference — a
 * segment like `calculate` tells us the operation, never the entity.
 */
const ACTION_WORDS = new Set([
  'create', 'add', 'new', 'insert', 'save', 'store', 'register', 'submit', 'post',
  'update', 'edit', 'modify', 'change', 'patch', 'put', 'set',
  'delete', 'remove', 'destroy', 'drop', 'archive', 'deactivate',
  'get', 'fetch', 'load', 'read', 'show', 'display', 'view', 'detail', 'details',
  'list', 'index', 'browse', 'all',
  'search', 'find', 'query', 'filter', 'lookup',
  'calculate', 'compute', 'process', 'run', 'execute', 'generate', 'build',
  'validate', 'verify', 'check', 'approve', 'reject', 'cancel', 'complete',
  'upload', 'download', 'import', 'export', 'print', 'send', 'notify',
  'login', 'logout', 'signin', 'signout', 'signup', 'authenticate', 'authorize',
]);

/**
 * Recover the business entity a feature is about.
 *
 * Order of preference: endpoint path, handler symbol, controller, component.
 * The path wins because it is the application's own public vocabulary, while a
 * symbol name is an implementation detail that may be abbreviated or generic.
 *
 * Returns undefined rather than guessing. A feature named after a verb
 * ("Delete Remove") or a URL placeholder ("Delete $Id") is worse than one
 * honestly named for its module, because it reads as though the platform
 * discovered a business concept that does not exist.
 */
export function inferEntity(
  endpointPath: string | undefined,
  handlerSymbol: string | undefined,
  componentName: string | undefined,
  controllerName?: string,
  sourceFile?: string,
): string | undefined {
  const fromPath = entityFromPath(endpointPath);
  if (fromPath) return fromPath;

  for (const source of [handlerSymbol, controllerName, componentName]) {
    const entity = entityFromSymbol(source);
    if (entity) return entity;
  }

  // Last resort: the directory the file lives in.
  //
  // Frontend code is organised by entity and named by action -
  // `views/package/Add.vue`, `views/dealer/Edit.vue`,
  // `views/notifications/create.vue`. Every one of those basenames is a verb,
  // so symbol-based inference finds no entity and the feature ends up called
  // "Create resource". Measured on a real application: 42 of 168 features,
  // a quarter of the registry, carried that meaningless name while the
  // entity sat in the path all along.
  return entityFromDirectory(sourceFile);
}

/**
 * The entity a file's own directory names, used only when the file name
 * itself is an action rather than a thing.
 *
 * Deliberately ignores structural directories (`views`, `pages`,
 * `components`, `src`) - those describe where code lives, not what it is
 * about - reusing the same judgement the module layer already makes.
 */
function entityFromDirectory(sourceFile: string | undefined): string | undefined {
  if (!sourceFile) return undefined;

  const segments = sourceFile.split('/').slice(0, -1).reverse();
  for (const segment of segments) {
    const cleaned = segment.toLowerCase().trim();
    if (!/^[a-z][a-z0-9_-]*$/.test(cleaned) || cleaned.length <= 2) continue;
    if (PATH_NOISE.has(cleaned) || isLayerDirectory(cleaned)) continue;

    const entity = entityFromSymbol(cleaned);
    if (entity) return entity;
  }

  return undefined;
}

function entityFromPath(endpointPath: string | undefined): string | undefined {
  if (!endpointPath) return undefined;

  const segments = endpointPath
    // Drop runtime interpolation wholesale: `${id}`, `#id#`, `{id}`, `:id`.
    // Leaving these in produced feature names like "Delete $Id".
    .replace(/\$\{[^}]*\}/g, '/')
    .replace(/#[^#]*#/g, '/')
    .replace(/\{[^}]*\}/g, '/')
    .replace(/:[A-Za-z_]\w*/g, '/')
    .split(/[/?#]/)
    .map((segment) => segment.replace(/\.\w+$/, '').toLowerCase().trim())
    .filter(
      (segment) =>
        segment &&
        /^[a-z][a-z0-9_-]*$/.test(segment) &&
        segment.length > 2 &&
        !PATH_NOISE.has(segment) &&
        !ACTION_WORDS.has(segment),
    )
    .map(singularize);

  if (!segments.length) return undefined;

  // `/api/payroll/runs` -> "payroll run", not "run". A trailing segment alone
  // frequently loses the qualifier that makes the entity meaningful.
  if (segments.length >= 2) {
    const last = segments[segments.length - 1];
    const previous = segments[segments.length - 2];
    if (last !== previous) return `${previous} ${last}`;
  }

  return segments[segments.length - 1];
}

function entityFromSymbol(source: string | undefined): string | undefined {
  if (!source) return undefined;

  const tokens = tokenizeName(source)
    .map(singularize)
    .filter((token) => token.length > 2 && !PATH_NOISE.has(token));

  // A name made entirely of verbs (`remove`, `listAll`) identifies an
  // operation, not an entity. Returning a verb here is what produced
  // "Delete Remove"; returning undefined lets the caller try a better source.
  const nouns = tokens.filter((token) => !ACTION_WORDS.has(token));
  if (!nouns.length) return undefined;

  return nouns.length >= 2 ? `${nouns[0]} ${nouns[1]}` : nouns[0];
}

const CATEGORY_LABELS: Record<FeatureCategory, string> = {
  create: 'Create',
  read: 'View',
  update: 'Update',
  delete: 'Delete',
  search: 'Search',
  authentication: 'Authenticate',
  authorization: 'Authorize',
  navigation: 'Navigate to',
  workflow: 'Process',
  report: 'Report on',
  upload: 'Upload',
  export: 'Export',
  other: 'Interact with',
};

export function buildFeatureName(category: FeatureCategory, entity: string | undefined): string {
  // `auth` as an entity is routing structure, not a business noun; a feature
  // called "Create Auth" reads as though the app creates auth objects.
  const meaningful = entity && !/^(?:auth|session|token|resource)$/i.test(entity) ? entity : undefined;
  const subject = meaningful ? humanizeIdentifier(meaningful) : undefined;

  if (category === 'authentication') return subject ? `${subject} sign-in` : 'User sign-in';
  if (category === 'authorization') return subject ? `${subject} access control` : 'Access control';

  const label = CATEGORY_LABELS[category];
  return subject ? `${label} ${subject}` : `${label} resource`;
}

/**
 * A short, evidence-grounded description.
 * Deliberately mechanical: it restates what was found, with no embellishment
 * about purpose or business intent that the code does not establish.
 */
export function buildFeatureDescription(input: {
  category: FeatureCategory;
  entity?: string;
  endpoint?: { method: HttpMethod; path: string };
  componentName?: string;
  handlerSymbol?: string;
}): string {
  const parts: string[] = [];
  const subject = input.entity ? humanizeIdentifier(input.entity).toLowerCase() : 'a resource';

  if (input.componentName) {
    parts.push(`UI component ${input.componentName}`);
  }
  if (input.endpoint) {
    const methodText = input.endpoint.method === 'UNKNOWN' ? 'a request' : input.endpoint.method;
    parts.push(`${methodText} ${input.endpoint.path}`);
  }
  if (input.handlerSymbol) {
    parts.push(`handled by ${input.handlerSymbol}()`);
  }

  // ASCII only: this text reaches .feature files and generated code comments,
  // which are read by editors and CI logs whose encoding we do not control.
  const implementation = parts.length ? parts.join(' -> ') : 'implementation details not fully resolved';
  return `${CATEGORY_LABELS[input.category]} ${subject}; implemented as ${implementation}.`;
}

/**
 * Risk score used only for prioritisation.
 *
 * This is an ordering heuristic, not a measurement. It is explicitly NOT part
 * of the accept/reject decision - a low-risk feature with solid evidence still
 * produces valid tests, and a high-risk feature with no evidence still gets
 * rejected.
 */
export function scoreRisk(input: {
  category: FeatureCategory;
  hasAuth: boolean;
  validationCount: number;
  writesToDatabase: boolean;
  crossTechnology: boolean;
}): number {
  let score = 0.3;

  // Write operations can corrupt state; they matter more than reads.
  if (['create', 'update', 'delete'].includes(input.category)) score += 0.25;
  if (['authentication', 'authorization'].includes(input.category)) score += 0.3;
  if (input.category === 'workflow') score += 0.15;

  if (input.hasAuth) score += 0.1;
  if (input.writesToDatabase) score += 0.1;
  if (input.crossTechnology) score += 0.1;

  // More enforced rules means more ways for a regression to slip through.
  score += Math.min(0.15, input.validationCount * 0.03);

  return Math.min(1, Number(score.toFixed(3)));
}

/**
 * Elements a Playwright test could actually drive for this feature.
 *
 * The subtlety is form membership. Filtering purely on whether an element's
 * name mentions the entity drops the optional fields of the very form the
 * feature submits — `department` and `hireDate` do not contain "employee", but
 * they are unquestionably part of Create Employee. Losing them costs the
 * alternative-workflow and boundary scenarios that depend on knowing which
 * fields are optional.
 *
 * So: once any element of a form is relevant, the whole form is relevant.
 */
export function selectRelevantUiElements(
  elements: UIElement[],
  entity: string | undefined,
  category?: FeatureCategory,
): UIElement[] {
  const interactable = elements.filter((e) =>
    ['input', 'textarea', 'select', 'button', 'checkbox', 'radio', 'link', 'form'].includes(e.kind),
  );

  if (!entity) return interactable;

  const mentionsEntity = (element: UIElement): boolean => {
    const haystack =
      `${element.name ?? ''} ${element.dom_id ?? ''} ${element.label ?? ''} ${element.text ?? ''}`.toLowerCase();
    return haystack.includes(entity.toLowerCase());
  };

  const related = interactable.filter(mentionsEntity);

  // A button's label rarely contains the entity name ("Save", "Delete"), so it
  // cannot be screened by `mentionsEntity` the way a field name can - but
  // accepting every button on the page regardless of what it does is just as
  // wrong: a page listing several entities (or several actions on one entity)
  // puts every one of those buttons into every feature's evidence, including
  // ones from a completely different action. Where this feature's own
  // category has a known action vocabulary, require the button's text to
  // actually match it - same check, same vocabulary, as Module 06's action
  // selection (`CATEGORY_ACTION_VERBS`), so the two stages cannot disagree
  // about which button belongs to this feature. Categories with no defined
  // vocabulary (read/search/navigation/report/other) keep the previous
  // behaviour, since there is no safe generic verb set to require there.
  const categoryVerbs = category ? CATEGORY_ACTION_VERBS[category] : undefined;
  const structural = interactable.filter((e) => {
    if (e.kind === 'form' || e.required) return true;
    if (e.kind !== 'button') return false;
    if (!categoryVerbs) return true;
    const text = `${e.text ?? ''} ${e.label ?? ''}`;
    return categoryVerbs.test(text);
  });

  // Every field of a form that already has a relevant member.
  const relevantForms = new Set(
    [...related, ...structural].map((element) => element.parent_form).filter(Boolean) as string[],
  );
  const formSiblings = relevantForms.size
    ? interactable.filter((element) => element.parent_form && relevantForms.has(element.parent_form))
    : [];

  const merged = dedupeElements([...related, ...structural, ...formSiblings]);
  return merged.length ? merged : interactable;
}

function dedupeElements(elements: UIElement[]): UIElement[] {
  const seen = new Set<string>();
  const result: UIElement[] = [];

  for (const element of elements) {
    if (seen.has(element.element_id)) continue;
    seen.add(element.element_id);
    result.push(element);
  }
  return result;
}

/** Group key so the same logical feature found via several paths collapses into one. */
export function featureKey(moduleId: string, category: FeatureCategory, entity: string | undefined): string {
  return `${moduleId}::${category}::${entity ?? 'unspecified'}`;
}

export function isWriteOperation(method: HttpMethod | undefined, category: FeatureCategory): boolean {
  if (method && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return true;
  return ['create', 'update', 'delete', 'upload', 'workflow'].includes(category);
}

/** Does this API call look like it belongs to the given entity? */
export function callMatchesEntity(call: ApiCall | RouteDefinition, entity: string | undefined): boolean {
  if (!entity) return false;
  const path = 'url' in call ? call.url : call.path;
  return path.toLowerCase().includes(entity.toLowerCase());
}
