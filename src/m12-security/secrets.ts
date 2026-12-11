import { stableId } from '../core/ids';
import type { SecretFinding } from '../core/types';

/**
 * Secret detection & redaction.
 *
 * Two jobs, deliberately separated:
 *  1. Decide that a *file* is secret-bearing, so Module 01 can exclude it entirely.
 *  2. Redact secret *values* out of any excerpt before it can reach an LLM.
 *
 * This is a pragmatic detector, not a replacement for a dedicated scanner. It is
 * tuned to favour false positives: wrongly redacting a line costs a little test
 * fidelity, wrongly leaking a credential to a third-party API costs a great deal.
 */

interface SecretRule {
  id: string;
  description: string;
  pattern: RegExp;
  severity: SecretFinding['severity'];
  /** Capture group holding the secret value; 0 means the whole match. */
  valueGroup: number;
}

const RULES: SecretRule[] = [
  {
    id: 'aws-access-key-id',
    description: 'AWS access key id',
    pattern: /\b((?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16})\b/g,
    severity: 'critical',
    valueGroup: 1,
  },
  {
    id: 'aws-secret-access-key',
    description: 'AWS secret access key',
    pattern: /\baws_secret_access_key\s*[=:]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi,
    severity: 'critical',
    valueGroup: 1,
  },
  {
    id: 'private-key-block',
    description: 'PEM private key block',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    severity: 'critical',
    valueGroup: 0,
  },
  {
    id: 'github-token',
    description: 'GitHub token',
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{36,255})\b/g,
    severity: 'critical',
    valueGroup: 1,
  },
  {
    id: 'slack-token',
    description: 'Slack token',
    pattern: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    severity: 'high',
    valueGroup: 1,
  },
  {
    id: 'google-api-key',
    description: 'Google API key',
    pattern: /\b(AIza[0-9A-Za-z_-]{35})\b/g,
    severity: 'high',
    valueGroup: 1,
  },
  {
    id: 'anthropic-api-key',
    description: 'Anthropic API key',
    pattern: /\b(sk-ant-[A-Za-z0-9_-]{20,})\b/g,
    severity: 'critical',
    valueGroup: 1,
  },
  {
    id: 'openai-api-key',
    description: 'OpenAI API key',
    pattern: /\b(sk-(?:proj-)?[A-Za-z0-9_-]{20,})\b/g,
    severity: 'critical',
    valueGroup: 1,
  },
  {
    id: 'jwt',
    description: 'JSON Web Token',
    pattern: /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    severity: 'high',
    valueGroup: 1,
  },
  {
    id: 'connection-string-password',
    description: 'Password embedded in a connection string',
    pattern: /\b(?:password|pwd)\s*=\s*([^;"'\s]{4,})/gi,
    severity: 'high',
    valueGroup: 1,
  },
  {
    id: 'url-basic-auth',
    description: 'Credentials embedded in a URL',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:([^/\s:@]{3,})@/gi,
    severity: 'critical',
    valueGroup: 1,
  },
  {
    id: 'generic-assigned-secret',
    description: 'Secret-looking assignment',
    // Requires a high-entropy-ish value so that `password = ""` or
    // `apiKey = process.env.X` do not trip it.
    pattern:
      /\b(?:api[_-]?key|apikey|secret|token|passwd|password|private[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']([A-Za-z0-9_\-+/=.]{12,})["']/gi,
    severity: 'medium',
    valueGroup: 1,
  },
];

/** Values that look like secrets but are obviously not real credentials. */
const PLACEHOLDER_VALUES = new Set([
  'changeme',
  'your-api-key',
  'yourapikey',
  'xxxxxxxxxxxx',
  'placeholder',
  'example',
  'dummy',
  'test',
  'password',
  'secret',
  'todo',
  'none',
  'null',
  'undefined',
]);

function isPlaceholder(value: string): boolean {
  const normalized = value.toLowerCase().replace(/[-_]/g, '');
  if (PLACEHOLDER_VALUES.has(normalized)) return true;
  if (/^(x{4,}|\*{4,}|\.{4,}|0{4,})$/.test(normalized)) return true;
  if (/^\$\{?[a-z_]+\}?$/i.test(value)) return true; // ${VAR} / $VAR interpolation
  if (/^process\.env\./.test(value) || /^os\.environ/.test(value)) return true;
  if (/^<.*>$/.test(value)) return true; // <your-key-here>
  return false;
}

export function maskValue(value: string): string {
  if (value.length <= 8) return '*'.repeat(value.length);
  return `${value.slice(0, 3)}${'*'.repeat(Math.min(12, value.length - 6))}${value.slice(-3)}`;
}

/** Filenames that are secret-bearing by convention and should never be analysed. */
const SECRET_FILENAMES = [
  /^\.env(\..*)?$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^credentials$/i,
  /^secrets?\.(json|ya?ml|toml|ini|txt)$/i,
  /\.pem$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /\.keystore$/i,
  /\.jks$/i,
];

export function isSecretBearingFilename(filename: string): boolean {
  // `.env.example` is documentation, not a credential store.
  if (/^\.env\.(example|sample|template|dist)$/i.test(filename)) return false;
  return SECRET_FILENAMES.some((pattern) => pattern.test(filename));
}

export interface ScanResult {
  findings: SecretFinding[];
  /** True when the file should be excluded from analysis entirely. */
  shouldExcludeFile: boolean;
}

export function scanContentForSecrets(file: string, content: string): ScanResult {
  const findings: SecretFinding[] = [];
  const lines = content.split('\n');

  for (const rule of RULES) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Long base64 blobs and minified bundles produce endless noise.
      if (line.length > 2000) continue;

      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(line)) !== null) {
        const value = rule.valueGroup === 0 ? match[0] : match[rule.valueGroup];
        if (!value || isPlaceholder(value)) continue;

        findings.push({
          finding_id: stableId('SEC', file, String(i + 1), rule.id),
          file,
          line: i + 1,
          rule: rule.description,
          masked_preview: maskValue(value),
          severity: rule.severity,
          action: 'content-redacted',
        });

        // One finding per rule per line is enough to drive redaction.
        break;
      }
    }
  }

  // Many critical hits in one file means the file *is* a credential store;
  // excluding it beats redacting it line by line.
  const criticalCount = findings.filter((f) => f.severity === 'critical').length;
  const shouldExcludeFile = criticalCount >= 3;

  if (shouldExcludeFile) {
    for (const finding of findings) finding.action = 'file-excluded';
  }

  return { findings, shouldExcludeFile };
}

/**
 * Replace secret values in text with a marker. Applied to every source excerpt
 * before it enters a prompt. The marker is deliberately visible so a reviewer
 * reading a prompt log can tell redaction happened.
 */
export function redactSecrets(content: string): { redacted: string; count: number } {
  let redacted = content;
  let count = 0;

  for (const rule of RULES) {
    redacted = redacted.replace(new RegExp(rule.pattern.source, rule.pattern.flags), (match, ...groups) => {
      const value = rule.valueGroup === 0 ? match : (groups[rule.valueGroup - 1] as string | undefined);
      if (!value || isPlaceholder(value)) return match;
      count++;
      return match.replace(value, `[REDACTED:${rule.id}]`);
    });
  }

  return { redacted, count };
}
