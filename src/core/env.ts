import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Minimal .env loader.
 *
 * Deliberately not a dependency. A credential loader is exactly the kind of
 * thing that should be small enough to read in one sitting, and the format we
 * need is a few dozen lines — `KEY=value`, quotes, comments, blank lines.
 *
 * Two rules that matter for safety:
 *
 *  1. A variable already present in the real environment ALWAYS wins. CI and
 *     container secrets must not be silently overridden by a stray .env left
 *     in a working copy.
 *  2. Values are never logged. The loader reports which KEYS it set, never
 *     what they were set to.
 */

export interface EnvLoadResult {
  /** Absolute path of the file that was read, if any. */
  file?: string;
  /** Names of variables actually applied. Never their values. */
  applied: string[];
  /** Names present in the file but skipped because the environment already had them. */
  skipped: string[];
}

/**
 * Load a .env file into process.env.
 *
 * Searches the given directory, then its parents, so running the CLI from a
 * subdirectory still finds the project's .env.
 */
export function loadEnvFile(startDir: string = process.cwd(), filename = '.env'): EnvLoadResult {
  const file = findUpwards(startDir, filename);
  if (!file) return { applied: [], skipped: [] };

  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    // An unreadable .env is not worth failing a run over; the user will get a
    // clear "API key not set" error from the provider instead.
    return { applied: [], skipped: [] };
  }

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const [key, value] of parseEnv(content)) {
    // `GEMINI_API_KEY=` with nothing after it is the template placeholder, not
    // a value. Applying it would make the variable "present but empty", which
    // reports as loaded while failing every check that tests for a key.
    if (value === '') continue;

    if (process.env[key] !== undefined) {
      skipped.push(key);
      continue;
    }
    process.env[key] = value;
    applied.push(key);
  }

  return { file, applied, skipped };
}

/** Parse .env content into key/value pairs. */
export function parseEnv(content: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (!line || line.startsWith('#')) continue;

    // `export KEY=value` is common in files people also source from a shell.
    const withoutExport = line.replace(/^export\s+/, '');

    const separator = withoutExport.indexOf('=');
    if (separator <= 0) continue;

    const key = withoutExport.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = withoutExport.slice(separator + 1).trim();

    // Quoted values keep their inner whitespace and may contain '#'.
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
      // Only double quotes imply escape sequences, matching shell behaviour.
      if (withoutExport.slice(separator + 1).trim().startsWith('"')) {
        value = value.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"');
      }
    } else {
      // Unquoted values end at an inline comment.
      const comment = value.indexOf(' #');
      if (comment >= 0) value = value.slice(0, comment).trim();
    }

    entries.push([key, value]);
  }

  return entries;
}

function findUpwards(startDir: string, filename: string): string | undefined {
  let current = path.resolve(startDir);

  for (let depth = 0; depth < 6; depth++) {
    const candidate = path.join(current, filename);
    if (fs.existsSync(candidate)) return candidate;

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return undefined;
}

/**
 * The environment variables the platform reads.
 * Used to generate .env.example and to tell the user what was picked up.
 */
export const KNOWN_ENV_VARS: Array<{ name: string; purpose: string }> = [
  { name: 'ANTHROPIC_API_KEY', purpose: 'Anthropic (Claude) API key' },
  { name: 'OPENAI_API_KEY', purpose: 'OpenAI API key' },
  { name: 'GEMINI_API_KEY', purpose: 'Google Gemini API key' },
  { name: 'GROQ_API_KEY', purpose: 'Groq API key' },
  { name: 'GITHUB_TOKEN', purpose: 'Private GitHub repository access' },
  { name: 'GITLAB_TOKEN', purpose: 'Private GitLab repository access' },
  { name: 'BITBUCKET_TOKEN', purpose: 'Private Bitbucket repository access' },
  { name: 'PLAYWRIGHT_BASE_URL', purpose: 'Base URL written into the generated test package' },
];

/** Which recognised credentials are currently available, by name only. */
export function availableCredentials(): string[] {
  return KNOWN_ENV_VARS.filter((entry) => process.env[entry.name]).map((entry) => entry.name);
}
