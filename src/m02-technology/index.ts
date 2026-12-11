import type { Logger } from '../core/logger';
import { combineConfidence, dedupeEvidence, makeEvidence, makeUnknown } from '../core/evidence';
import { stableId } from '../core/ids';
import { dirnamePosix, toPosix } from '../core/paths';
import type {
  DetectedCapability,
  KnownUnknown,
  RepositoryInventory,
  SourceEvidence,
  TechnologyFinding,
  TechnologyKind,
  TechnologyRegistry,
} from '../core/types';
import type { RepoFileReader } from '../m01-ingestion';
import { capabilityOf, extractDeclaredPackages, isReadablePackage } from './capabilities';
import {
  CONVENTION_SIGNATURES,
  DOTNET_SIGNATURES,
  IMPORT_PATTERNS,
  JAVA_SIGNATURES,
  NPM_SIGNATURES,
  normalizeVersion,
  PHP_SIGNATURES,
  PYTHON_SIGNATURES,
  type ConventionSignature,
  type PackageSignature,
} from './signatures';

/**
 * MODULE 02 - Technology & Framework Detection Engine
 *
 * Answers "what is this application built with", with evidence and confidence
 * attached to every claim. Confidence is raised when independent signals agree
 * (declared in a manifest AND imported in source AND matching a convention) and
 * is deliberately capped below certainty for anything inferred.
 */

export interface TechnologyDetectionOptions {
  inventory: RepositoryInventory;
  readFile: RepoFileReader;
  logger: Logger;
  runId: string;
}

/** Accumulates signals per (scope, name) before collapsing into a finding. */
interface FindingAccumulator {
  scope: string;
  name: string;
  kind: TechnologyKind;
  version?: string;
  versionRange?: string;
  rendersUi?: boolean;
  evidence: SourceEvidence[];
  /** Distinct signal classes seen; more classes => higher confidence. */
  signals: Set<string>;
}

export function runTechnologyDetection(options: TechnologyDetectionOptions): TechnologyRegistry {
  const { inventory, readFile, logger, runId } = options;

  const accumulators = new Map<string, FindingAccumulator>();
  const unknowns: KnownUnknown[] = [];
  const capabilities: DetectedCapability[] = [];

  const add = (input: {
    scope: string;
    name: string;
    kind: TechnologyKind;
    version?: string;
    versionRange?: string;
    rendersUi?: boolean;
    evidence: SourceEvidence;
    signal: string;
  }): void => {
    const key = `${input.scope}::${input.name}`;
    let acc = accumulators.get(key);
    if (!acc) {
      acc = {
        scope: input.scope,
        name: input.name,
        kind: input.kind,
        evidence: [],
        signals: new Set(),
      };
      accumulators.set(key, acc);
    }
    // Keep the first concrete version we see; manifests are more precise than
    // conventions, and manifests are processed first.
    if (input.version && !acc.version) acc.version = input.version;
    if (input.versionRange && !acc.versionRange) acc.versionRange = input.versionRange;
    if (input.rendersUi) acc.rendersUi = true;
    acc.evidence.push(input.evidence);
    acc.signals.add(input.signal);
  };

  // --- Signal 1: dependency manifests -------------------------------------
  for (const manifestPath of inventory.configuration_files) {
    const filename = manifestPath.split('/').pop()!.toLowerCase();
    const scope = dirnamePosix(manifestPath) || '.';

    let content: string;
    try {
      content = readFile(manifestPath);
    } catch {
      continue;
    }

    // Independently of the format parsers below (which translate KNOWN
    // packages into technology findings and skip the rest), read the manifest
    // for every declared package name. What those parsers discard is exactly
    // what tells us how this particular application behaves.
    for (const declared of extractDeclaredPackages(filename, content)) {
      const mapping = capabilityOf(declared.name);
      if (!mapping) continue;

      capabilities.push({
        capability: mapping.capability,
        package: declared.name,
        manifest: manifestPath,
        readable: isReadablePackage(declared.name),
        reads: mapping.reads,
        evidence: makeEvidence({
          file: manifestPath,
          line_start: declared.line,
          snippet: declared.snippet,
          type: 'dependency',
          confidence: 0.95,
          note: `"${declared.name}" declared in ${filename}`,
        }),
      });
    }

    try {
      switch (filename) {
        case 'package.json':
          parsePackageJson(manifestPath, scope, content, add, logger);
          break;
        case 'requirements.txt':
        case 'requirements-dev.txt':
          parseRequirementsTxt(manifestPath, scope, content, add);
          break;
        case 'pyproject.toml':
          parsePyprojectToml(manifestPath, scope, content, add);
          break;
        case 'pipfile':
          parsePipfile(manifestPath, scope, content, add);
          break;
        case 'pom.xml':
          parsePomXml(manifestPath, scope, content, add);
          break;
        case 'composer.json':
          parseComposerJson(manifestPath, scope, content, add);
          break;
        case 'box.json':
          parseBoxJson(manifestPath, scope, content, add);
          break;
        case 'docker-compose.yml':
        case 'docker-compose.yaml':
          parseDockerCompose(manifestPath, scope, content, add);
          break;
        default:
          if (filename.endsWith('.csproj') || filename.endsWith('.vbproj') || filename.endsWith('.fsproj')) {
            parseCsproj(manifestPath, scope, content, add);
          }
      }
    } catch (error) {
      logger.debug(`Could not parse manifest ${manifestPath}: ${(error as Error).message}`);
      unknowns.push(
        makeUnknown({
          subject: `Dependencies declared in ${manifestPath}`,
          reason: `Manifest could not be parsed: ${(error as Error).message}`,
          resolution_hint: 'Fix the manifest syntax or exclude the file.',
          searched: [manifestPath],
        }),
      );
    }
  }

  // .csproj files are discovered by extension rather than by the manifest list.
  for (const file of inventory.files) {
    if (!/\.(csproj|vbproj|fsproj)$/i.test(file.path)) continue;
    if (inventory.configuration_files.includes(file.path)) continue;
    try {
      parseCsproj(file.path, dirnamePosix(file.path) || '.', readFile(file.path), add);
    } catch {
      /* a malformed project file should not abort detection */
    }
  }

  // --- Signal 2: file extensions ------------------------------------------
  const languageCounts = new Map<string, number>();
  for (const file of inventory.files) {
    if (!file.language) continue;
    if (file.category === 'doc' || file.category === 'asset') continue;
    languageCounts.set(file.language, (languageCounts.get(file.language) ?? 0) + 1);
  }

  for (const [language, count] of languageCounts) {
    // One stray .py file in a React repo is not "the application uses Python";
    // report it but let the low confidence say so.
    const sampleFiles = inventory.files.filter((f) => f.language === language).slice(0, 3);
    const confidence = count >= 5 ? 0.9 : count >= 2 ? 0.75 : 0.55;

    for (const sample of sampleFiles) {
      add({
        scope: '.',
        name: language,
        kind: 'language',
        evidence: makeEvidence({
          file: sample.path,
          type: 'file',
          confidence,
          note: `${count} ${language} file${count === 1 ? '' : 's'} in repository`,
        }),
        signal: 'extension',
      });
    }
  }

  // --- Signal 3: conventions ----------------------------------------------
  detectByConvention(inventory, readFile, add);

  // --- Signal 4: import statements confirm declared dependencies ----------
  const importedPackages = collectImportedPackages(inventory, readFile);
  for (const acc of accumulators.values()) {
    const hints = findImportHints(acc.name);
    for (const hint of hints) {
      const match = importedPackages.get(hint);
      if (!match) continue;
      add({
        scope: acc.scope,
        name: acc.name,
        kind: acc.kind,
        evidence: makeEvidence({
          file: match.file,
          type: 'ast-node',
          line_start: match.line,
          snippet: match.statement,
          confidence: 0.9,
          note: `import of "${hint}" confirms declared dependency`,
        }),
        signal: 'import',
      });
    }
  }

  // --- Collapse accumulators into findings --------------------------------
  const findings: TechnologyFinding[] = [];
  for (const acc of accumulators.values()) {
    const evidence = dedupeEvidence(acc.evidence).slice(0, 8);

    // More independent signal classes => higher confidence, capped below 1.0.
    const signalBonus = Math.min(0.1, (acc.signals.size - 1) * 0.04);
    const confidence = Math.min(0.99, combineConfidence(evidence.map((e) => e.confidence)) + signalBonus);

    const finding: TechnologyFinding = {
      finding_id: stableId('TECH', acc.scope, acc.name),
      scope: acc.scope,
      kind: acc.kind,
      name: acc.name,
      evidence,
      confidence: Number(confidence.toFixed(3)),
    };
    if (acc.version) finding.version = acc.version;
    if (acc.versionRange) finding.version_range = acc.versionRange;
    if (acc.rendersUi) finding.renders_ui = true;

    findings.push(finding);
  }

  findings.sort((a, b) => b.confidence - a.confidence || a.name.localeCompare(b.name));

  // --- Capability gaps -----------------------------------------------------
  // A declared capability the platform has no reader for means the
  // application demonstrably does something analysis cannot see. Saying so is
  // the difference between an honestly incomplete suite and one that looks
  // complete because the relevant declarations were never understood.
  const unreadable = new Map<string, DetectedCapability[]>();
  for (const capability of dedupeCapabilities(capabilities)) {
    if (capability.readable) continue;
    const list = unreadable.get(capability.capability) ?? [];
    list.push(capability);
    unreadable.set(capability.capability, list);
  }

  for (const [capability, found] of unreadable) {
    const packages = [...new Set(found.map((f) => f.package))];
    unknowns.push(
      makeUnknown({
        subject: `${capability.replace(/-/g, ' ')} declarations`,
        reason:
          `This application declares ${packages.map((p) => `"${p}"`).join(', ')}, which govern ${found[0].reads}. ` +
          'No extractor reads them, so anything the platform reports about this area is incomplete rather than absent.',
        resolution_hint:
          `Add a reader for ${packages[0]}, or confirm manually what it declares before trusting coverage of this area.`,
        searched: [...new Set(found.map((f) => f.manifest))],
      }),
    );
  }

  // --- External dependencies (referenced but not present in repo) ---------
  const externals = detectExternalServices(inventory, readFile);

  // --- Rollups -------------------------------------------------------------
  const languages = [...languageCounts.entries()]
    .map(([name, file_count]) => ({
      name,
      file_count,
      confidence: findings.find((f) => f.name === name && f.kind === 'language')?.confidence ?? 0.5,
    }))
    .sort((a, b) => b.file_count - a.file_count);

  const primaryStack = derivePrimaryStack(findings, languages);

  if (!findings.some((f) => f.renders_ui)) {
    unknowns.push(
      makeUnknown({
        subject: 'User interface technology',
        reason:
          'No UI-rendering framework or template technology was detected. Browser-level Playwright tests may not be applicable.',
        resolution_hint:
          'Confirm whether this repository contains the application UI, or point the platform at the frontend repository.',
        searched: inventory.configuration_files.slice(0, 20),
      }),
    );
  }

  logger.success(
    `Detected ${findings.length} technologies across ${new Set(findings.map((f) => f.scope)).size} scope(s); ` +
      `primary stack: ${primaryStack.join(', ') || 'undetermined'}`,
  );

  return {
    run_id: runId,
    findings,
    languages,
    primary_stack: primaryStack,
    external_dependencies: externals,
    capabilities: dedupeCapabilities(capabilities),
    unknowns,
  };
}

// ---------------------------------------------------------------------------
// Manifest parsers
// ---------------------------------------------------------------------------

type AddFn = (input: {
  scope: string;
  name: string;
  kind: TechnologyKind;
  version?: string;
  versionRange?: string;
  rendersUi?: boolean;
  evidence: SourceEvidence;
  signal: string;
}) => void;

function matchSignature(dependency: string, signatures: PackageSignature[]): PackageSignature | undefined {
  return signatures.find((sig) =>
    typeof sig.dependency === 'string'
      ? sig.dependency.toLowerCase() === dependency.toLowerCase()
      : sig.dependency.test(dependency),
  );
}

function findImportHints(technologyName: string): string[] {
  const all = [...NPM_SIGNATURES, ...PYTHON_SIGNATURES];
  return all.filter((sig) => sig.name === technologyName).flatMap((sig) => sig.importHints ?? []);
}

function parsePackageJson(file: string, scope: string, content: string, add: AddFn, logger: Logger): void {
  const pkg = JSON.parse(content) as {
    name?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    engines?: Record<string, string>;
    scripts?: Record<string, string>;
  };

  add({
    scope,
    name: 'Node.js',
    kind: 'runtime',
    version: normalizeVersion(pkg.engines?.node).version,
    evidence: makeEvidence({ file, type: 'config', confidence: 0.95, note: 'package.json present' }),
    signal: 'manifest',
  });

  const allDeps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
    ...(pkg.peerDependencies ?? {}),
  };

  const lines = content.split('\n');

  for (const [dependency, rawVersion] of Object.entries(allDeps)) {
    const signature = matchSignature(dependency, NPM_SIGNATURES);
    if (!signature) continue;

    const { version, range } = normalizeVersion(rawVersion);
    const line = lines.findIndex((l) => l.includes(`"${dependency}"`));

    add({
      scope,
      name: signature.name,
      kind: signature.kind,
      version,
      versionRange: range,
      rendersUi: signature.rendersUi,
      evidence: makeEvidence({
        file,
        type: 'dependency',
        line_start: line >= 0 ? line + 1 : undefined,
        snippet: line >= 0 ? lines[line].trim() : `"${dependency}": "${rawVersion}"`,
        confidence: 0.92,
        note: `declared in package.json dependencies`,
      }),
      signal: 'manifest',
    });
  }

  logger.trace(`package.json at ${scope}: ${Object.keys(allDeps).length} dependencies`);
}

/** One entry per capability+package, however many manifests declare it. */
function dedupeCapabilities(capabilities: DetectedCapability[]): DetectedCapability[] {
  const seen = new Set<string>();
  return capabilities.filter((c) => {
    const key = `${c.capability}::${c.package.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseRequirementsTxt(file: string, scope: string, content: string, add: AddFn): void {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#') || line.startsWith('-')) continue;

    const match = line.match(/^([A-Za-z0-9_.\-]+)\s*(?:[=<>~!]=?\s*([\d.]+))?/);
    if (!match) continue;

    const signature = matchSignature(match[1], PYTHON_SIGNATURES);
    if (!signature) continue;

    const { version, range } = normalizeVersion(match[2]);
    add({
      scope,
      name: signature.name,
      kind: signature.kind,
      version,
      versionRange: range,
      rendersUi: signature.rendersUi,
      evidence: makeEvidence({
        file,
        type: 'dependency',
        line_start: i + 1,
        snippet: line,
        confidence: 0.92,
      }),
      signal: 'manifest',
    });
  }
}

function parsePyprojectToml(file: string, scope: string, content: string, add: AddFn): void {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // Matches both `django = "^4.2"` (poetry) and `"django>=4.2",` (PEP 621).
    const match = line.match(/^["']?([A-Za-z0-9_.\-]+)["']?\s*[=><~^]/) ?? line.match(/^["']([A-Za-z0-9_.\-]+)[><=~^]/);
    if (!match) continue;

    const signature = matchSignature(match[1], PYTHON_SIGNATURES);
    if (!signature) continue;

    const versionMatch = line.match(/(\d+(?:\.\d+)*)/);
    const { version, range } = normalizeVersion(versionMatch?.[1]);

    add({
      scope,
      name: signature.name,
      kind: signature.kind,
      version,
      versionRange: range,
      rendersUi: signature.rendersUi,
      evidence: makeEvidence({ file, type: 'dependency', line_start: i + 1, snippet: line, confidence: 0.9 }),
      signal: 'manifest',
    });
  }
}

function parsePipfile(file: string, scope: string, content: string, add: AddFn): void {
  parsePyprojectToml(file, scope, content, add);
}

function parsePomXml(file: string, scope: string, content: string, add: AddFn): void {
  add({
    scope,
    name: 'Java',
    kind: 'language',
    evidence: makeEvidence({ file, type: 'config', confidence: 0.9, note: 'Maven pom.xml present' }),
    signal: 'manifest',
  });

  const dependencyPattern = /<artifactId>([^<]+)<\/artifactId>\s*(?:<version>([^<]+)<\/version>)?/g;
  const lines = content.split('\n');
  let match: RegExpExecArray | null;

  while ((match = dependencyPattern.exec(content)) !== null) {
    const signature = matchSignature(match[1], JAVA_SIGNATURES);
    if (!signature) continue;

    const { version, range } = normalizeVersion(match[2]);
    const line = lines.findIndex((l) => l.includes(`<artifactId>${match![1]}</artifactId>`));

    add({
      scope,
      name: signature.name,
      kind: signature.kind,
      version,
      versionRange: range,
      rendersUi: signature.rendersUi,
      evidence: makeEvidence({
        file,
        type: 'dependency',
        line_start: line >= 0 ? line + 1 : undefined,
        snippet: match[0].trim().slice(0, 200),
        confidence: 0.9,
      }),
      signal: 'manifest',
    });
  }
}

function parseCsproj(file: string, scope: string, content: string, add: AddFn): void {
  add({
    scope,
    name: 'C#',
    kind: 'language',
    evidence: makeEvidence({ file, type: 'config', confidence: 0.9, note: '.NET project file present' }),
    signal: 'manifest',
  });

  const framework = content.match(/<TargetFramework(?:s)?>([^<]+)<\/TargetFramework(?:s)?>/i);
  if (framework) {
    add({
      scope,
      name: '.NET',
      kind: 'runtime',
      version: framework[1].trim(),
      evidence: makeEvidence({
        file,
        type: 'config',
        snippet: framework[0],
        confidence: 0.95,
        note: 'TargetFramework declared',
      }),
      signal: 'manifest',
    });
  }

  const packagePattern = /<PackageReference\s+Include\s*=\s*"([^"]+)"(?:\s+Version\s*=\s*"([^"]+)")?/g;
  const lines = content.split('\n');
  let match: RegExpExecArray | null;

  while ((match = packagePattern.exec(content)) !== null) {
    const signature = matchSignature(match[1], DOTNET_SIGNATURES);
    if (!signature) continue;

    const { version, range } = normalizeVersion(match[2]);
    const line = lines.findIndex((l) => l.includes(`"${match![1]}"`));

    add({
      scope,
      name: signature.name,
      kind: signature.kind,
      version,
      versionRange: range,
      rendersUi: signature.rendersUi,
      evidence: makeEvidence({
        file,
        type: 'dependency',
        line_start: line >= 0 ? line + 1 : undefined,
        snippet: match[0],
        confidence: 0.92,
      }),
      signal: 'manifest',
    });
  }
}

function parseComposerJson(file: string, scope: string, content: string, add: AddFn): void {
  const composer = JSON.parse(content) as {
    require?: Record<string, string>;
    'require-dev'?: Record<string, string>;
  };

  add({
    scope,
    name: 'PHP',
    kind: 'language',
    evidence: makeEvidence({ file, type: 'config', confidence: 0.92, note: 'composer.json present' }),
    signal: 'manifest',
  });

  const allDeps = { ...(composer.require ?? {}), ...(composer['require-dev'] ?? {}) };
  const lines = content.split('\n');

  for (const [dependency, rawVersion] of Object.entries(allDeps)) {
    const signature = matchSignature(dependency, PHP_SIGNATURES);
    if (!signature) continue;

    const { version, range } = normalizeVersion(rawVersion);
    const line = lines.findIndex((l) => l.includes(`"${dependency}"`));

    add({
      scope,
      name: signature.name,
      kind: signature.kind,
      version,
      versionRange: range,
      rendersUi: signature.rendersUi,
      evidence: makeEvidence({
        file,
        type: 'dependency',
        line_start: line >= 0 ? line + 1 : undefined,
        snippet: line >= 0 ? lines[line].trim() : dependency,
        confidence: 0.92,
      }),
      signal: 'manifest',
    });
  }
}

function parseBoxJson(file: string, scope: string, content: string, add: AddFn): void {
  // CommandBox box.json is the strongest available declaration of a ColdBox app.
  const box = JSON.parse(content) as { dependencies?: Record<string, string>; type?: string };

  add({
    scope,
    name: 'CommandBox',
    kind: 'package-manager',
    evidence: makeEvidence({ file, type: 'config', confidence: 0.93, note: 'box.json present' }),
    signal: 'manifest',
  });

  for (const [dependency, rawVersion] of Object.entries(box.dependencies ?? {})) {
    const { version, range } = normalizeVersion(rawVersion);
    const isColdBox = /^coldbox$/i.test(dependency);

    add({
      scope,
      name: isColdBox ? 'ColdBox' : dependency,
      kind: isColdBox ? 'framework' : 'library',
      version,
      versionRange: range,
      rendersUi: isColdBox,
      evidence: makeEvidence({
        file,
        type: 'dependency',
        snippet: `"${dependency}": "${rawVersion}"`,
        confidence: 0.92,
      }),
      signal: 'manifest',
    });
  }
}

function parseDockerCompose(file: string, scope: string, content: string, add: AddFn): void {
  const lines = content.split('\n');
  const imagePattern = /^\s*image:\s*["']?([^"'\s]+)/;

  const IMAGE_TECHNOLOGY: Array<{ pattern: RegExp; name: string; kind: TechnologyKind }> = [
    { pattern: /postgres/i, name: 'PostgreSQL', kind: 'database' },
    { pattern: /mysql|mariadb/i, name: 'MySQL', kind: 'database' },
    { pattern: /mssql|sqlserver/i, name: 'SQL Server', kind: 'database' },
    { pattern: /mongo/i, name: 'MongoDB', kind: 'database' },
    { pattern: /redis/i, name: 'Redis', kind: 'database' },
    { pattern: /elasticsearch/i, name: 'Elasticsearch', kind: 'service' },
    { pattern: /rabbitmq/i, name: 'RabbitMQ', kind: 'service' },
    { pattern: /kafka/i, name: 'Kafka', kind: 'service' },
    { pattern: /nginx/i, name: 'nginx', kind: 'service' },
    { pattern: /lucee/i, name: 'Lucee', kind: 'runtime' },
    { pattern: /coldfusion/i, name: 'Adobe ColdFusion', kind: 'runtime' },
  ];

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(imagePattern);
    if (!match) continue;

    const image = match[1];
    const versionMatch = image.match(/:([\d.]+)/);

    for (const { pattern, name, kind } of IMAGE_TECHNOLOGY) {
      if (!pattern.test(image)) continue;
      const { version, range } = normalizeVersion(versionMatch?.[1]);
      add({
        scope,
        name,
        kind,
        version,
        versionRange: range,
        evidence: makeEvidence({
          file,
          type: 'config',
          line_start: i + 1,
          snippet: lines[i].trim(),
          confidence: 0.88,
          note: 'declared as a docker-compose service image',
        }),
        signal: 'manifest',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Convention & import signals
// ---------------------------------------------------------------------------

function detectByConvention(inventory: RepositoryInventory, readFile: RepoFileReader, add: AddFn): void {
  const filesByName = new Map<string, string[]>();
  for (const file of inventory.files) {
    const name = file.path.split('/').pop()!.toLowerCase();
    const list = filesByName.get(name) ?? [];
    list.push(file.path);
    filesByName.set(name, list);
  }

  for (const signature of CONVENTION_SIGNATURES) {
    applyConventionSignature(signature, inventory, filesByName, readFile, add);
  }
}

function applyConventionSignature(
  signature: ConventionSignature,
  inventory: RepositoryInventory,
  filesByName: Map<string, string[]>,
  readFile: RepoFileReader,
  add: AddFn,
): void {
  const emit = (file: string, note: string, confidence: number, snippet?: string, line?: number): void => {
    add({
      scope: dirnamePosix(file) || '.',
      name: signature.name,
      kind: signature.kind,
      rendersUi: signature.rendersUi,
      evidence: makeEvidence({
        file,
        type: 'convention',
        confidence,
        note,
        snippet,
        line_start: line,
      }),
      signal: 'convention',
    });
  };

  for (const filename of signature.filenames ?? []) {
    for (const file of filesByName.get(filename) ?? []) {
      emit(file, `"${filename}" is characteristic of ${signature.name}`, 0.82);
    }
  }

  for (const pattern of signature.pathPatterns ?? []) {
    const matches = inventory.files.filter((f) => pattern.test(f.path)).slice(0, 3);
    for (const file of matches) {
      emit(file.path, `path matches ${signature.name} convention`, 0.7);
    }
  }

  for (const ext of signature.extensions ?? []) {
    const matches = inventory.files.filter((f) => f.ext === ext);
    if (!matches.length) continue;
    // Extension presence is strong for distinctive extensions like .cfc.
    for (const file of matches.slice(0, 3)) {
      emit(file.path, `${matches.length} ${ext} file(s) present`, matches.length >= 3 ? 0.9 : 0.7);
    }
  }

  for (const { pattern, inExtensions } of signature.contentPatterns ?? []) {
    const candidates = inventory.files.filter((f) => inExtensions.includes(f.ext)).slice(0, 400);
    let hits = 0;

    for (const file of candidates) {
      if (hits >= 3) break;
      let content: string;
      try {
        content = readFile(file.path);
      } catch {
        continue;
      }

      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!pattern.test(lines[i])) continue;
        emit(file.path, `source matches ${signature.name} usage pattern`, 0.88, lines[i].trim(), i + 1);
        hits++;
        break;
      }
    }
  }
}

interface ImportMatch {
  file: string;
  line: number;
  statement: string;
}

/** Collect top-level package names imported anywhere, to confirm declarations. */
function collectImportedPackages(
  inventory: RepositoryInventory,
  readFile: RepoFileReader,
): Map<string, ImportMatch> {
  const result = new Map<string, ImportMatch>();

  // Sampling keeps this bounded on very large repositories; confirming a
  // dependency does not require reading every file that uses it.
  const candidates = inventory.files
    .filter((f) => f.language && IMPORT_PATTERNS[f.language] && f.category === 'source')
    .slice(0, 1500);

  for (const file of candidates) {
    const patterns = IMPORT_PATTERNS[file.language!];
    let content: string;
    try {
      content = readFile(file.path);
    } catch {
      continue;
    }

    const lines = content.split('\n');

    for (const pattern of patterns) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null;

      while ((match = regex.exec(content)) !== null) {
        const specifier = match[1];
        if (!specifier || specifier.startsWith('.') || specifier.startsWith('/')) continue;

        // Record both the full specifier and its package root, so that
        // `@angular/core` confirms a hint of `@angular/`.
        const roots = [specifier, packageRoot(specifier)];
        const line = lineOfOffset(content, match.index, lines);

        for (const root of roots) {
          if (result.has(root)) continue;
          result.set(root, { file: file.path, line, statement: lines[line - 1]?.trim() ?? match[0] });
        }
      }
    }
  }

  // Index prefix forms so hints like 'next/' and '@angular/' resolve.
  for (const key of [...result.keys()]) {
    const slash = key.indexOf('/');
    if (slash > 0) {
      const prefix = key.slice(0, slash + 1);
      if (!result.has(prefix)) result.set(prefix, result.get(key)!);
    }
  }

  return result;
}

function packageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.slice(0, 2).join('/');
  }
  return specifier.split('/')[0].split('.')[0];
}

function lineOfOffset(content: string, offset: number, lines: string[]): number {
  let count = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content[i] === '\n') count++;
  }
  return Math.min(count, lines.length);
}

/**
 * Detect services the application talks to but whose source is not in this
 * repository. Module 05 needs these so it can mark backend analysis
 * `unavailable` instead of pretending the implementation is missing.
 */
function detectExternalServices(
  inventory: RepositoryInventory,
  readFile: RepoFileReader,
): TechnologyRegistry['external_dependencies'] {
  const found = new Map<string, { reason: string; evidence: SourceEvidence[] }>();

  const urlPattern = /["'`](https?:\/\/(?!localhost|127\.0\.0\.1|0\.0\.0\.0)([a-z0-9.-]+\.[a-z]{2,})[^"'`]*)["'`]/gi;
  const candidates = inventory.files.filter((f) => f.category === 'source' || f.category === 'config').slice(0, 1200);

  for (const file of candidates) {
    let content: string;
    try {
      content = readFile(file.path);
    } catch {
      continue;
    }

    const lines = content.split('\n');
    let match: RegExpExecArray | null;
    urlPattern.lastIndex = 0;

    while ((match = urlPattern.exec(content)) !== null) {
      const host = match[2].toLowerCase();

      // Documentation and schema links are not integrations.
      if (/(?:w3\.org|schema\.org|github\.com|npmjs\.com|example\.com|mozilla\.org|apache\.org)$/.test(host)) {
        continue;
      }

      const existing = found.get(host);
      if (existing && existing.evidence.length >= 3) continue;

      const line = lineOfOffset(content, match.index, lines);
      const evidence = makeEvidence({
        file: file.path,
        type: 'text-match',
        line_start: line,
        snippet: lines[line - 1]?.trim().slice(0, 160),
        confidence: 0.6,
        note: `references external host ${host}`,
      });

      if (existing) existing.evidence.push(evidence);
      else
        found.set(host, {
          reason: 'Referenced by URL in source; implementation is outside this repository.',
          evidence: [evidence],
        });
    }
  }

  return [...found.entries()]
    .map(([name, info]) => ({ name, reason: info.reason, evidence: info.evidence }))
    .sort((a, b) => b.evidence.length - a.evidence.length)
    .slice(0, 25);
}

/** The handful of technologies that actually characterise the application. */
function derivePrimaryStack(
  findings: TechnologyFinding[],
  languages: Array<{ name: string; file_count: number }>,
): string[] {
  const stack: string[] = [];

  const topLanguages = languages
    .filter((l) => !['JSON', 'YAML', 'Markdown', 'Text', 'CSS', 'SCSS', 'XML'].includes(l.name))
    .slice(0, 3)
    .map((l) => l.name);
  stack.push(...topLanguages);

  const importantKinds: TechnologyKind[] = ['framework', 'ui-framework', 'runtime', 'orm', 'database'];
  for (const kind of importantKinds) {
    const top = findings
      .filter((f) => f.kind === kind && f.confidence >= 0.7)
      .sort((a, b) => b.confidence - a.confidence)[0];
    if (top && !stack.includes(top.name)) stack.push(top.name);
  }

  return stack.slice(0, 8);
}

/** Convenience lookup used by Modules 03/04 to pick parsing strategies. */
export function hasTechnology(registry: TechnologyRegistry, name: string, minConfidence = 0.6): boolean {
  return registry.findings.some(
    (f) => f.name.toLowerCase() === name.toLowerCase() && f.confidence >= minConfidence,
  );
}

export function frameworksInScope(registry: TechnologyRegistry, directory: string): TechnologyFinding[] {
  const normalized = toPosix(directory);
  return registry.findings.filter(
    (f) =>
      (f.kind === 'framework' || f.kind === 'ui-framework') &&
      (f.scope === '.' || normalized === f.scope || normalized.startsWith(`${f.scope}/`)),
  );
}
