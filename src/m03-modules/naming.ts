import type { ArchitecturalLayer } from '../core/types';
import { basenameNoExt } from '../core/paths';

/**
 * Naming-convention analysis.
 *
 * Legacy enterprise code often has no usable folder structure, so the platform
 * must be able to recover functional grouping from names alone. The trick is to
 * split a filename into a *domain* part and a *role* part: `EmployeeController`
 * is the Employee domain playing the Controller role. Grouping on domain while
 * recording role is what lets one module legitimately span many folders and
 * languages.
 */

/** Role suffixes/prefixes, mapped to the architectural layer they imply. */
const ROLE_TOKENS: Array<{ token: string; layer: ArchitecturalLayer; weight: number }> = [
  // Backend roles
  { token: 'controller', layer: 'backend', weight: 1 },
  { token: 'handler', layer: 'backend', weight: 1 },
  { token: 'service', layer: 'backend', weight: 1 },
  { token: 'manager', layer: 'backend', weight: 0.7 },
  { token: 'facade', layer: 'backend', weight: 0.7 },
  { token: 'usecase', layer: 'backend', weight: 0.8 },
  { token: 'interactor', layer: 'backend', weight: 0.7 },
  { token: 'resource', layer: 'api', weight: 0.8 },
  { token: 'endpoint', layer: 'api', weight: 0.9 },
  { token: 'api', layer: 'api', weight: 0.8 },
  { token: 'route', layer: 'api', weight: 0.9 },
  { token: 'router', layer: 'api', weight: 0.9 },
  { token: 'middleware', layer: 'backend', weight: 0.7 },
  { token: 'filter', layer: 'backend', weight: 0.5 },
  { token: 'gateway', layer: 'backend', weight: 0.7 },

  // Data roles
  { token: 'repository', layer: 'data', weight: 1 },
  { token: 'repo', layer: 'data', weight: 0.6 },
  { token: 'dao', layer: 'data', weight: 1 },
  { token: 'model', layer: 'data', weight: 0.8 },
  { token: 'entity', layer: 'data', weight: 0.9 },
  { token: 'schema', layer: 'data', weight: 0.7 },
  { token: 'migration', layer: 'data', weight: 0.9 },
  { token: 'mapper', layer: 'data', weight: 0.7 },
  { token: 'orm', layer: 'data', weight: 0.8 },

  // Frontend roles
  { token: 'component', layer: 'frontend', weight: 0.9 },
  { token: 'view', layer: 'frontend', weight: 0.9 },
  { token: 'page', layer: 'frontend', weight: 0.9 },
  { token: 'screen', layer: 'frontend', weight: 0.9 },
  { token: 'form', layer: 'frontend', weight: 0.9 },
  { token: 'list', layer: 'frontend', weight: 0.7 },
  { token: 'table', layer: 'frontend', weight: 0.6 },
  { token: 'grid', layer: 'frontend', weight: 0.6 },
  { token: 'detail', layer: 'frontend', weight: 0.7 },
  { token: 'details', layer: 'frontend', weight: 0.7 },
  { token: 'edit', layer: 'frontend', weight: 0.6 },
  { token: 'create', layer: 'frontend', weight: 0.5 },
  { token: 'modal', layer: 'frontend', weight: 0.8 },
  { token: 'dialog', layer: 'frontend', weight: 0.8 },
  { token: 'layout', layer: 'frontend', weight: 0.7 },
  { token: 'widget', layer: 'frontend', weight: 0.7 },
  { token: 'container', layer: 'frontend', weight: 0.5 },

  // Shared / cross-cutting
  { token: 'validation', layer: 'shared', weight: 0.6 },
  { token: 'validator', layer: 'shared', weight: 0.6 },
  { token: 'util', layer: 'shared', weight: 0.9 },
  { token: 'utils', layer: 'shared', weight: 0.9 },
  { token: 'helper', layer: 'shared', weight: 0.9 },
  { token: 'helpers', layer: 'shared', weight: 0.9 },
  { token: 'constant', layer: 'shared', weight: 0.9 },
  { token: 'constants', layer: 'shared', weight: 0.9 },
  { token: 'type', layer: 'shared', weight: 0.7 },
  { token: 'types', layer: 'shared', weight: 0.8 },
  { token: 'interface', layer: 'shared', weight: 0.6 },
  { token: 'dto', layer: 'shared', weight: 0.8 },
  { token: 'hook', layer: 'frontend', weight: 0.7 },
  { token: 'store', layer: 'frontend', weight: 0.6 },
  { token: 'slice', layer: 'frontend', weight: 0.7 },
  { token: 'context', layer: 'frontend', weight: 0.6 },

  // Config / test
  { token: 'config', layer: 'config', weight: 0.9 },
  { token: 'configuration', layer: 'config', weight: 0.9 },
  { token: 'settings', layer: 'config', weight: 0.8 },
  { token: 'test', layer: 'test', weight: 1 },
  { token: 'tests', layer: 'test', weight: 1 },
  { token: 'spec', layer: 'test', weight: 1 },
  { token: 'mock', layer: 'test', weight: 0.8 },
  { token: 'fixture', layer: 'test', weight: 0.8 },
];

const ROLE_TOKEN_SET = new Set(ROLE_TOKENS.map((r) => r.token));

/** Directory names that describe a layer, not a business domain. */
const LAYER_DIRECTORIES: Record<string, ArchitecturalLayer> = {
  src: 'unknown',
  app: 'unknown',
  apps: 'unknown',
  modules: 'unknown',
  modules_app: 'unknown',
  submodules: 'unknown',
  lib: 'shared',
  source: 'unknown',
  main: 'unknown',

  frontend: 'frontend',
  client: 'frontend',
  ui: 'frontend',
  web: 'frontend',
  www: 'frontend',
  public: 'frontend',
  static: 'frontend',
  views: 'frontend',
  pages: 'frontend',
  screens: 'frontend',
  components: 'frontend',
  templates: 'frontend',
  layouts: 'frontend',
  partials: 'frontend',
  widgets: 'frontend',
  hooks: 'frontend',
  stores: 'frontend',

  backend: 'backend',
  server: 'backend',
  controllers: 'backend',
  handlers: 'backend',
  services: 'backend',
  usecases: 'backend',
  domain: 'backend',
  business: 'backend',
  core: 'backend',
  logic: 'backend',
  middleware: 'backend',

  api: 'api',
  apis: 'api',
  routes: 'api',
  endpoints: 'api',
  resources: 'api',
  rest: 'api',
  graphql: 'api',

  models: 'data',
  model: 'data',
  entities: 'data',
  repositories: 'data',
  repository: 'data',
  dao: 'data',
  daos: 'data',
  db: 'data',
  database: 'data',
  migrations: 'data',
  schema: 'data',
  sql: 'data',
  data: 'data',
  persistence: 'data',

  shared: 'shared',
  common: 'shared',
  utils: 'shared',
  util: 'shared',
  helpers: 'shared',
  helper: 'shared',
  constants: 'shared',
  types: 'shared',
  interfaces: 'shared',
  dto: 'shared',
  dtos: 'shared',

  config: 'config',
  configs: 'config',
  configuration: 'config',
  settings: 'config',
  env: 'config',

  test: 'test',
  tests: 'test',
  spec: 'test',
  specs: 'test',
  __tests__: 'test',
  e2e: 'test',
};

/** Structural directory names that carry no domain meaning. */
const NOISE_DIRECTORIES = new Set(Object.keys(LAYER_DIRECTORIES));

/**
 * True for directory names that describe an architectural layer rather than a
 * business area — `components`, `services`, `models`. These can never name a
 * module: a module called "Component Management" tells a reviewer where files
 * sit, not what the application does.
 */
export function isLayerDirectory(segment: string): boolean {
  return NOISE_DIRECTORIES.has(segment.toLowerCase());
}

/** Generic words that are never a business domain on their own. */
const STOP_TOKENS = new Set([
  ...ROLE_TOKEN_SET,
  'index',
  'home',
  'main',
  'app',
  'application',
  'base',
  'abstract',
  'default',
  'common',
  'shared',
  'global',
  'core',
  'new',
  'old',
  'temp',
  'tmp',
  'misc',
  'other',
  'data',
  'item',
  'items',
  'object',
  'value',
  'init',
  'setup',
  'bootstrap',
  'server',
  'client',
  'web',
  'www',
  'src',
]);

export interface NameAnalysis {
  /** Normalised domain tokens, e.g. ['employee']. Empty when none could be found. */
  domainTokens: string[];
  /** Role token found in the name, e.g. 'controller'. */
  role?: string;
  /** Layer implied by the name, before path evidence is considered. */
  impliedLayer: ArchitecturalLayer;
  /** 0..1 - how confident we are that domainTokens means something. */
  confidence: number;
}

/** Split camelCase / PascalCase / snake_case / kebab-case into lowercase words. */
export function tokenizeName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

/** Crude singularisation; good enough to make `employees` and `employee` agree. */
export function singularize(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.endsWith('ses') || token.endsWith('xes') || token.endsWith('zes') || token.endsWith('ches') || token.endsWith('shes')) {
    return token.slice(0, -2);
  }
  if (token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us') && !token.endsWith('is')) {
    return token.slice(0, -1);
  }
  return token;
}

export function analyzeFileName(filePath: string): NameAnalysis {
  const base = basenameNoExt(filePath);
  const tokens = tokenizeName(base);

  let role: string | undefined;
  let impliedLayer: ArchitecturalLayer = 'unknown';
  let roleWeight = 0;

  for (const token of tokens) {
    const singular = singularize(token);
    const match = ROLE_TOKENS.find((r) => r.token === token || r.token === singular);
    if (match && match.weight > roleWeight) {
      role = match.token;
      impliedLayer = match.layer;
      roleWeight = match.weight;
    }
  }

  const domainTokens = tokens
    .map(singularize)
    .filter((t) => t.length > 2 && !STOP_TOKENS.has(t) && !/^\d+$/.test(t));

  // A name that is nothing but a role word ("Controller.cfc") tells us the layer
  // but nothing about the domain, so confidence must reflect that.
  const confidence = domainTokens.length === 0 ? 0 : Math.min(0.9, 0.5 + 0.2 * domainTokens.length);

  return { domainTokens: [...new Set(domainTokens)], role, impliedLayer, confidence };
}

export interface PathAnalysis {
  /** Domain tokens recovered from directory names. */
  domainTokens: string[];
  /**
   * Wrapper-level tokens (e.g. a ColdBox `modules_app/<subapp>` name) used
   * only when the file itself carries no more specific business domain.
   */
  fallbackDomainTokens: string[];
  /** Layer implied by directory names. */
  impliedLayer: ArchitecturalLayer;
  /** The deepest directory that is NOT a structural/layer name. */
  domainDirectory?: string;
}

const SUBAPP_CONTAINER_SEGMENTS = new Set(['modules_app']);

export function analyzeDirectoryPath(
  filePath: string,
  wrapperDirectories?: ReadonlySet<string>,
): PathAnalysis {
  const segments = filePath.split('/').slice(0, -1);
  const domainTokens: string[] = [];
  const fallbackDomainTokens: string[] = [];
  let impliedLayer: ArchitecturalLayer = 'unknown';
  let domainDirectory: string | undefined;

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const lower = segment.toLowerCase();
    const prefix = segments.slice(0, i + 1).join('/');

    const layer = LAYER_DIRECTORIES[lower];
    if (layer !== undefined) {
      // Later, more specific layer directories win over generic early ones.
      if (layer !== 'unknown') impliedLayer = layer;
      continue;
    }

    if (NOISE_DIRECTORIES.has(lower) || lower.startsWith('.')) continue;

    // A sub-project root folder (e.g. `frontend/MyApp-Vue3` or
    // `backend/myRestApi`) names the deployment unit, not a business module.
    if (wrapperDirectories?.has(prefix)) continue;

    const prevLower = i > 0 ? segments[i - 1].toLowerCase() : '';
    const isSubAppWrapper = SUBAPP_CONTAINER_SEGMENTS.has(prevLower) && i + 1 < segments.length;
    const target = isSubAppWrapper ? fallbackDomainTokens : domainTokens;

    for (const token of tokenizeName(segment).map(singularize)) {
      if (token.length > 2 && !STOP_TOKENS.has(token)) target.push(token);
    }
    if (!isSubAppWrapper) {
      domainDirectory = prefix;
    }
  }

  return {
    domainTokens: [...new Set(domainTokens)],
    fallbackDomainTokens: [...new Set(fallbackDomainTokens)],
    impliedLayer,
    domainDirectory,
  };
}

/**
 * Resolve the architectural layer for a file by combining extension, path and
 * filename evidence. Extension is the strongest signal for UI templates;
 * directory names beat filename roles because a file in `controllers/` is a
 * controller whatever it is called.
 */
export function classifyLayer(filePath: string, language: string | undefined, category: string): ArchitecturalLayer {
  if (category === 'test') return 'test';
  if (category === 'config' || category === 'manifest') return 'config';

  const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();

  // Unambiguous frontend extensions.
  if (['.jsx', '.tsx', '.vue', '.svelte'].includes(ext)) return 'frontend';
  if (['.html', '.htm', '.hbs', '.ejs', '.pug', '.twig', '.erb', '.jsp', '.cshtml', '.razor', '.aspx'].includes(ext)) {
    return 'frontend';
  }
  // .cfm is a ColdFusion *page*; .cfc is a component (backend by default).
  if (ext === '.cfm') return 'frontend';
  if (['.css', '.scss', '.sass', '.less'].includes(ext)) return 'frontend';
  if (ext === '.sql') return 'data';

  const pathAnalysis = analyzeDirectoryPath(filePath);
  if (pathAnalysis.impliedLayer !== 'unknown') return pathAnalysis.impliedLayer;

  const nameAnalysis = analyzeFileName(filePath);
  if (nameAnalysis.impliedLayer !== 'unknown') return nameAnalysis.impliedLayer;

  // Fall back on language defaults.
  if (language === 'ColdFusion' || language === 'C#' || language === 'Java' || language === 'PHP') return 'backend';
  if (language === 'Python') return 'backend';
  if (language === 'JavaScript' || language === 'TypeScript') return 'unknown';

  return 'unknown';
}

/** Human-friendly module name from domain tokens, e.g. 'Employee Management'. */
export function moduleDisplayName(domainTokens: string[], layerHint?: ArchitecturalLayer): string {
  if (!domainTokens.length) return 'Unclassified';

  const titled = domainTokens
    .slice(0, 3)
    .map((t) => t.charAt(0).toUpperCase() + t.slice(1))
    .join(' ');

  // Authentication-ish domains read better without the "Management" suffix.
  if (/^(auth|login|logout|session|signin|signup|register|account|security|permission|role)/i.test(domainTokens[0])) {
    return `${titled} & Access`;
  }
  if (layerHint === 'config') return `${titled} Configuration`;

  return `${titled} Management`;
}
