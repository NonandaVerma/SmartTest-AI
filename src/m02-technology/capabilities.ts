/**
 * What a project's declared dependencies say about how it behaves.
 *
 * Extraction used to assume one fixed vocabulary: an API call looks like
 * `fetch`, a required field looks like a `required` attribute. Real projects
 * do not agree with that. A small app calls `fetch`; this one calls `axios`
 * through a service layer. A plain form marks fields `required`; this one
 * declares them in a Vuelidate schema. A ColdBox app does not hand-roll auth,
 * it installs `jwt` and `BCrypt`.
 *
 * Measured on a real application: 62 files declare validation rules through
 * Vuelidate and the platform extracted 8 rules in total, because it was
 * looking for the wrong shape. The information needed to look for the right
 * shape was sitting in `package.json` and `box.json` the whole time.
 *
 * So this maps declared packages onto CAPABILITIES - "this project validates
 * forms", "this project authenticates with tokens", "this project defers work
 * to a queue" - and records, per capability, whether the platform actually has
 * a reader for the package in question.
 *
 * That second half matters more than the first. A capability we cannot read is
 * reported as an explicit gap rather than silently yielding nothing: without
 * it, an unrecognised validation library produces zero rules, no negative
 * tests are generated, and the resulting suite looks complete while being
 * materially incomplete. Naming the gap is what keeps the output honest.
 */

export type AppCapability =
  | 'http-client'
  | 'form-validation'
  | 'auth'
  | 'orm'
  | 'async-jobs'
  | 'mail'
  | 'file-export'
  | 'state-management'
  | 'client-routing'
  | 'realtime'
  | 'payments'
  | 'i18n';

export interface DeclaredPackage {
  name: string;
  line?: number;
  snippet?: string;
}

interface CapabilityMapping {
  capability: AppCapability;
  /** What a reader would need to understand to use this package's declarations. */
  reads: string;
  /**
   * The extractor that understands THIS package, when one exists.
   *
   * Readability is per package, not per capability. The platform reads
   * Vuelidate schemas but not yup, vee-validate or zod - and a project using
   * yup is just as blind as one using an unknown library. Marking the whole
   * `form-validation` capability readable because one of its packages is
   * supported would report a gap as closed while it is wide open, which is
   * the single failure this mechanism exists to prevent.
   */
  reader?: string;
}

/**
 * Package -> capability, across ecosystems in one table.
 *
 * Keyed on the lowercased package name as it appears in a manifest. Names are
 * distinctive enough across ecosystems that one table serves npm, CommandBox
 * (ColdBox), PyPI, Maven, Composer, NuGet and Go without namespacing - and a
 * single table is what makes adding a new stack a data change rather than a
 * code change.
 */
const CAPABILITY_PACKAGES: Record<string, CapabilityMapping> = {
  // --- HTTP clients --------------------------------------------------------
  axios: { capability: 'http-client', reads: 'request calls and their URLs', reader: 'javascript-ast' },
  ky: { capability: 'http-client', reads: 'request calls and their URLs' },
  got: { capability: 'http-client', reads: 'request calls and their URLs' },
  superagent: { capability: 'http-client', reads: 'request calls and their URLs' },
  'node-fetch': { capability: 'http-client', reads: 'request calls and their URLs', reader: 'javascript-ast' },
  undici: { capability: 'http-client', reads: 'request calls and their URLs' },
  requests: { capability: 'http-client', reads: 'request calls and their URLs' },
  httpx: { capability: 'http-client', reads: 'request calls and their URLs' },
  guzzlehttp: { capability: 'http-client', reads: 'request calls and their URLs' },
  'guzzlehttp/guzzle': { capability: 'http-client', reads: 'request calls and their URLs' },

  // --- Form / input validation ---------------------------------------------
  '@vuelidate/core': { capability: 'form-validation', reads: 'validation rules per field', reader: 'vuelidate-schema' },
  '@vuelidate/validators': { capability: 'form-validation', reads: 'validation rules per field', reader: 'vuelidate-schema' },
  vuelidate: { capability: 'form-validation', reads: 'validation rules per field', reader: 'vuelidate-schema' },
  'vee-validate': { capability: 'form-validation', reads: 'validation rules per field' },
  yup: { capability: 'form-validation', reads: 'schema field constraints' },
  zod: { capability: 'form-validation', reads: 'schema field constraints' },
  joi: { capability: 'form-validation', reads: 'schema field constraints' },
  'class-validator': { capability: 'form-validation', reads: 'validation decorators' },
  cbvalidation: { capability: 'form-validation', reads: 'constraint declarations' },
  pydantic: { capability: 'form-validation', reads: 'model field constraints' },
  marshmallow: { capability: 'form-validation', reads: 'schema field constraints' },
  'hibernate-validator': { capability: 'form-validation', reads: 'validation annotations' },
  fluentvalidation: { capability: 'form-validation', reads: 'validator rule chains' },

  // --- Authentication / authorisation --------------------------------------
  jwt: { capability: 'auth', reads: 'token-based authentication' },
  jsonwebtoken: { capability: 'auth', reads: 'token-based authentication' },
  bcrypt: { capability: 'auth', reads: 'credential hashing' },
  cbauth: { capability: 'auth', reads: 'authentication services' },
  cbsecurity: { capability: 'auth', reads: 'security rules and annotations' },
  cbjwt: { capability: 'auth', reads: 'token-based authentication' },
  passport: { capability: 'auth', reads: 'authentication strategies' },
  'next-auth': { capability: 'auth', reads: 'authentication providers' },
  'spring-security-core': { capability: 'auth', reads: 'security configuration' },
  'django-allauth': { capability: 'auth', reads: 'authentication configuration' },

  // --- Persistence ----------------------------------------------------------
  cbmongodb: { capability: 'orm', reads: 'document models and their fields' },
  mongoose: { capability: 'orm', reads: 'document schemas and their constraints' },
  prisma: { capability: 'orm', reads: 'the data model and its constraints' },
  '@prisma/client': { capability: 'orm', reads: 'the data model and its constraints' },
  typeorm: { capability: 'orm', reads: 'entity definitions and column constraints' },
  sequelize: { capability: 'orm', reads: 'model definitions and column constraints' },
  sqlalchemy: { capability: 'orm', reads: 'model definitions and column constraints' },
  'hibernate-core': { capability: 'orm', reads: 'entity mappings' },

  // --- Deferred work --------------------------------------------------------
  cbq: { capability: 'async-jobs', reads: 'queued work, whose effects are not immediate' },
  bull: { capability: 'async-jobs', reads: 'queued work, whose effects are not immediate' },
  bullmq: { capability: 'async-jobs', reads: 'queued work, whose effects are not immediate' },
  celery: { capability: 'async-jobs', reads: 'queued work, whose effects are not immediate' },
  sidekiq: { capability: 'async-jobs', reads: 'queued work, whose effects are not immediate' },

  // --- Side effects a browser test cannot observe ---------------------------
  cbmailservices: { capability: 'mail', reads: 'outbound email' },
  nodemailer: { capability: 'mail', reads: 'outbound email' },
  'spreadsheet-cfml': { capability: 'file-export', reads: 'generated spreadsheet files' },
  exceljs: { capability: 'file-export', reads: 'generated spreadsheet files' },
  xlsx: { capability: 'file-export', reads: 'generated spreadsheet files' },
  pdfkit: { capability: 'file-export', reads: 'generated PDF files' },

  // --- Client application structure ----------------------------------------
  vuex: { capability: 'state-management', reads: 'shared client state' },
  pinia: { capability: 'state-management', reads: 'shared client state' },
  redux: { capability: 'state-management', reads: 'shared client state' },
  '@reduxjs/toolkit': { capability: 'state-management', reads: 'shared client state' },
  'vue-router': { capability: 'client-routing', reads: 'client-side routes', reader: 'javascript-ast' },
  'react-router-dom': { capability: 'client-routing', reads: 'client-side routes', reader: 'javascript-ast' },
  '@angular/router': { capability: 'client-routing', reads: 'client-side routes' },
  'socket.io-client': { capability: 'realtime', reads: 'realtime updates not triggered by the user' },
  'socket.io': { capability: 'realtime', reads: 'realtime updates not triggered by the user' },
  stripe: { capability: 'payments', reads: 'payment flows that need test credentials' },
  razorpay: { capability: 'payments', reads: 'payment flows that need test credentials' },
  'vue-i18n': { capability: 'i18n', reads: 'translated text, so literal strings vary by locale' },
  i18next: { capability: 'i18n', reads: 'translated text, so literal strings vary by locale' },
};

export function capabilityOf(packageName: string): CapabilityMapping | undefined {
  return CAPABILITY_PACKAGES[packageName.trim().toLowerCase()];
}

/**
 * Whether an extractor understands this specific package's declarations.
 *
 * Deliberately conservative: claiming a reader the platform does not have
 * would defeat the entire purpose, because the gap report is the only thing
 * standing between an incomplete suite and one that merely looks complete.
 */
export function isReadablePackage(packageName: string): boolean {
  return Boolean(capabilityOf(packageName)?.reader);
}

/**
 * Dependency names declared by a manifest, whatever its format.
 *
 * Runs alongside the existing per-format parsers rather than inside them:
 * those translate known packages into technology findings and skip anything
 * unrecognised, which is exactly the information this needs. Reading the
 * manifest once more, for names only, keeps the two concerns separate.
 */
export function extractDeclaredPackages(filename: string, content: string): DeclaredPackage[] {
  const lines = content.split('\n');
  const locate = (name: string): DeclaredPackage => {
    const index = lines.findIndex((l) => l.includes(`"${name}"`) || new RegExp(`(^|[\\s<>])${escapeRegex(name)}([\\s<>=:,]|$)`).test(l));
    return {
      name,
      line: index >= 0 ? index + 1 : undefined,
      snippet: index >= 0 ? lines[index].trim().slice(0, 200) : undefined,
    };
  };

  const lower = filename.toLowerCase();

  try {
    // JSON manifests: npm, CommandBox (ColdBox), Composer.
    if (lower === 'package.json' || lower === 'box.json' || lower === 'composer.json') {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const names = new Set<string>();
      for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'require', 'require-dev']) {
        const section = parsed[key];
        if (section && typeof section === 'object') {
          for (const name of Object.keys(section as Record<string, unknown>)) names.add(name);
        }
      }
      return [...names].map(locate);
    }

    if (lower.startsWith('requirements') || lower === 'pipfile') {
      const names = new Set<string>();
      for (const line of lines) {
        const match = line.trim().match(/^([A-Za-z0-9._-]+)\s*(?:[=<>!~[]|$)/);
        if (match && !line.trim().startsWith('#')) names.add(match[1]);
      }
      return [...names].map(locate);
    }

    if (lower === 'pyproject.toml') {
      const names = new Set<string>();
      for (const line of lines) {
        const match = line.trim().match(/^([A-Za-z0-9._-]+)\s*=/);
        if (match) names.add(match[1]);
      }
      return [...names].map(locate);
    }

    if (lower === 'pom.xml') {
      const names = new Set<string>();
      for (const match of content.matchAll(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/gi)) names.add(match[1]);
      return [...names].map(locate);
    }

    if (/\.(cs|vb|fs)proj$/i.test(lower)) {
      const names = new Set<string>();
      for (const match of content.matchAll(/<PackageReference\s+Include="([^"]+)"/gi)) names.add(match[1]);
      return [...names].map(locate);
    }

    if (lower === 'go.mod') {
      const names = new Set<string>();
      for (const match of content.matchAll(/^\s*([\w.\-/]+)\s+v\d/gim)) names.add(match[1]);
      return [...names].map(locate);
    }
  } catch {
    // A malformed manifest is already reported by the format parser; this
    // enrichment simply contributes nothing for that file.
  }

  return [];
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
