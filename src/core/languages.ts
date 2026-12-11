import type { FileCategory } from './types';

/**
 * Extension -> language mapping, plus the file-category classification that
 * Module 01 uses to build the inventory and Module 04 uses to pick an extractor.
 *
 * Kept deliberately broad: the platform is meant to meet an unfamiliar
 * enterprise codebase, and an unrecognised extension should degrade to generic
 * handling rather than cause the file to vanish from the inventory.
 */

export const EXTENSION_LANGUAGE: Record<string, string> = {
  // JavaScript / TypeScript family
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.vue': 'Vue',
  '.svelte': 'Svelte',

  // ColdFusion
  '.cfc': 'ColdFusion',
  '.cfm': 'ColdFusion',
  '.cfml': 'ColdFusion',

  // Python
  '.py': 'Python',
  '.pyi': 'Python',

  // .NET
  '.cs': 'C#',
  '.vb': 'VB.NET',
  '.razor': 'Razor',
  '.cshtml': 'Razor',
  '.aspx': 'ASP.NET',
  '.ascx': 'ASP.NET',

  // JVM
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.kts': 'Kotlin',
  '.scala': 'Scala',
  '.groovy': 'Groovy',
  '.jsp': 'JSP',

  // PHP / Ruby / Go / Rust and friends
  '.php': 'PHP',
  '.phtml': 'PHP',
  '.rb': 'Ruby',
  '.erb': 'ERB',
  '.go': 'Go',
  '.rs': 'Rust',
  '.ex': 'Elixir',
  '.exs': 'Elixir',
  '.pl': 'Perl',
  '.pm': 'Perl',
  '.dart': 'Dart',
  '.swift': 'Swift',

  // Markup & templates
  '.html': 'HTML',
  '.htm': 'HTML',
  '.xhtml': 'HTML',
  '.hbs': 'Handlebars',
  '.handlebars': 'Handlebars',
  '.ejs': 'EJS',
  '.pug': 'Pug',
  '.jade': 'Pug',
  '.njk': 'Nunjucks',
  '.twig': 'Twig',
  '.blade.php': 'Blade',
  '.liquid': 'Liquid',
  '.mustache': 'Mustache',

  // Styles
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.sass': 'Sass',
  '.less': 'Less',
  '.styl': 'Stylus',

  // Data & config
  '.json': 'JSON',
  '.jsonc': 'JSON',
  '.json5': 'JSON',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.toml': 'TOML',
  '.ini': 'INI',
  '.xml': 'XML',
  '.csv': 'CSV',
  '.env': 'DotEnv',
  '.properties': 'Properties',

  // Database
  '.sql': 'SQL',
  '.psql': 'SQL',
  '.plsql': 'SQL',
  '.ddl': 'SQL',

  // Shell / infra
  '.sh': 'Shell',
  '.bash': 'Shell',
  '.zsh': 'Shell',
  '.ps1': 'PowerShell',
  '.bat': 'Batch',
  '.cmd': 'Batch',
  '.tf': 'Terraform',
  '.dockerfile': 'Dockerfile',

  // Docs
  '.md': 'Markdown',
  '.mdx': 'Markdown',
  '.rst': 'reStructuredText',
  '.txt': 'Text',
  '.adoc': 'AsciiDoc',
};

/** Files whose language is determined by exact filename rather than extension. */
export const FILENAME_LANGUAGE: Record<string, string> = {
  dockerfile: 'Dockerfile',
  makefile: 'Makefile',
  rakefile: 'Ruby',
  gemfile: 'Ruby',
  procfile: 'Procfile',
  '.gitignore': 'Text',
  '.dockerignore': 'Text',
};

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.tiff', '.avif',
  '.svg', // text, but an asset we never analyse for behaviour
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.tar', '.gz', '.bz2', '.7z', '.rar', '.jar', '.war', '.ear',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.obj', '.o', '.a', '.lib', '.pdb',
  '.class', '.pyc', '.pyo', '.wasm',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.mkv', '.webm', '.ogg',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.db', '.sqlite', '.sqlite3', '.mdb', '.dat',
]);

export function isBinaryExtension(ext: string): boolean {
  return BINARY_EXTENSIONS.has(ext.toLowerCase());
}

/** Manifest files that Module 02 treats as primary technology evidence. */
export const MANIFEST_FILENAMES = new Set([
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bower.json',
  'requirements.txt',
  'requirements-dev.txt',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'pipfile',
  'poetry.lock',
  'environment.yml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'composer.json',
  'composer.lock',
  'gemfile',
  'go.mod',
  'cargo.toml',
  'box.json',
  'server.json',
  'application.cfc',
  'application.cfm',
  'web.config',
  'web.xml',
  'appsettings.json',
  'global.asax',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'nuget.config',
  'paket.dependencies',
]);

/** Configuration files worth keeping even though they are not dependency manifests. */
const CONFIG_PATTERNS: RegExp[] = [
  /^\.?(?:babel|eslint|prettier|stylelint)/i,
  /^(?:vite|webpack|rollup|next|nuxt|angular|svelte|astro|tailwind|postcss|jest|vitest|karma|playwright|cypress)\.config\./i,
  /^tsconfig.*\.json$/i,
  /^jsconfig.*\.json$/i,
  /^\.env\.(?:example|sample|template)$/i,
  /^(?:nginx|httpd|apache)\.conf$/i,
  /^urls?\.py$/i,
  /^routes?\.(?:js|ts|php|rb|cfc)$/i,
  /^settings\.py$/i,
  /^config\./i,
  /^appsettings(?:\..+)?\.json$/i,
];

const TEST_PATH_PATTERNS: RegExp[] = [
  /(?:^|\/)(?:__tests__|__specs__|tests?|specs?|e2e|integration-tests?|testing)\//i,
  /\.(?:test|spec)\.[jt]sx?$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /[^/]+_test\.(?:py|go|rb|java)$/i,
  /(?:^|\/)[^/]*Tests?\.(?:cs|java)$/i,
  /\.cfc$/i, // refined below - only when name ends with Test
];

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.txt', '.adoc']);
const STYLE_EXTENSIONS = new Set(['.css', '.scss', '.sass', '.less', '.styl']);
const DATA_EXTENSIONS = new Set(['.json', '.yaml', '.yml', '.toml', '.xml', '.csv', '.ini', '.properties']);
const TEMPLATE_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.hbs', '.handlebars', '.ejs', '.pug', '.jade',
  '.njk', '.twig', '.liquid', '.mustache', '.erb', '.jsp', '.cshtml', '.razor',
  '.aspx', '.ascx', '.cfm',
]);

export function detectLanguage(filePath: string, ext: string): string | undefined {
  const filename = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (FILENAME_LANGUAGE[filename]) return FILENAME_LANGUAGE[filename];
  if (filename.startsWith('dockerfile')) return 'Dockerfile';
  if (filename.endsWith('.blade.php')) return 'Blade';
  return EXTENSION_LANGUAGE[ext.toLowerCase()];
}

export function isTestPath(filePath: string): boolean {
  if (/\.cfc$/i.test(filePath)) {
    return /(?:Test|Spec)\.cfc$/i.test(filePath) || /(?:^|\/)tests?\//i.test(filePath);
  }
  return TEST_PATH_PATTERNS.some((pattern) => pattern.test(filePath));
}

export function classifyFile(filePath: string, ext: string): FileCategory {
  const filename = filePath.split('/').pop()?.toLowerCase() ?? '';
  const lowerExt = ext.toLowerCase();

  if (MANIFEST_FILENAMES.has(filename)) return 'manifest';
  if (isTestPath(filePath)) return 'test';
  if (CONFIG_PATTERNS.some((pattern) => pattern.test(filename))) return 'config';
  if (DOC_EXTENSIONS.has(lowerExt)) return 'doc';
  if (STYLE_EXTENSIONS.has(lowerExt)) return 'style';
  if (TEMPLATE_EXTENSIONS.has(lowerExt)) return 'template';
  if (DATA_EXTENSIONS.has(lowerExt)) return 'data';
  if (isBinaryExtension(lowerExt)) return 'asset';
  if (EXTENSION_LANGUAGE[lowerExt]) return 'source';

  return 'unknown';
}

/**
 * Languages for which Module 04 has a structural extractor. Everything else
 * falls through to the generic text extractor, which produces weaker evidence
 * and marks it accordingly.
 */
export const STRUCTURALLY_ANALYZABLE = new Set([
  'JavaScript',
  'TypeScript',
  'Vue',
  'Svelte',
  'ColdFusion',
  'Python',
  'C#',
  'Java',
  'PHP',
  'HTML',
  'Razor',
  'ASP.NET',
  'JSP',
  'SQL',
]);
