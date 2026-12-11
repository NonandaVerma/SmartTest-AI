import type { Logger } from '../core/logger';
import { makeEvidence, makeUnknown } from '../core/evidence';
import { stableId } from '../core/ids';
import { commonDirectory, dirnamePosix } from '../core/paths';
import type {
  AppModule,
  ArchitecturalLayer,
  GroupingEvidence,
  KnownUnknown,
  ModuleInventory,
  ModuleRelationship,
  RepositoryInventory,
  TechnologyRegistry,
} from '../core/types';
import type { RepoFileReader } from '../m01-ingestion';
import { frameworksInScope } from '../m02-technology';
import { buildImportGraph, type ImportGraph } from './import-graph';
import { analyzeDirectoryPath, analyzeFileName, classifyLayer, isLayerDirectory, moduleDisplayName, singularize } from './naming';
import { computeTokenSpecificity, partitionTokens, type TokenSpecificity } from './specificity';

/**
 * MODULE 03 - Application Structure & Functional Module Identification
 *
 * Establishes boundaries for deeper analysis: which files belong to which
 * functional area, and how those areas relate.
 *
 * Two constraints from the architecture drive the design:
 *  - one folder does NOT equal one module, and one module does NOT equal one
 *    language, so grouping is built from several independent signals and a
 *    module may legitimately span directories and technologies;
 *  - every grouping must retain the evidence that produced it, so a user can
 *    see why a file landed where it did and override it.
 */

const EMPTY_LAYERS = (): Record<ArchitecturalLayer, string[]> => ({
  frontend: [],
  backend: [],
  api: [],
  data: [],
  shared: [],
  config: [],
  test: [],
  unknown: [],
});

export interface ModuleIdentificationOptions {
  inventory: RepositoryInventory;
  technology: TechnologyRegistry;
  readFile: RepoFileReader;
  logger: Logger;
  runId: string;
  /** User-supplied corrections: file path -> module name. */
  overrides?: Record<string, string>;
}

/** A provisional grouping before it is promoted to a module. */
interface Cluster {
  key: string;
  /**
   * The tokens that define this cluster's identity, fixed when it is created.
   *
   * Merging must never widen this set. Doing so makes every merge enlarge the
   * cluster's match surface, so the next comparison matches more clusters,
   * which widens it further — a snowball that terminates only when the whole
   * repository is one module.
   */
  coreTokens: Set<string>;
  /** Every token seen across the cluster's files. Naming and description only. */
  domainTokens: Set<string>;
  /**
   * Structural directory this cluster sits under, e.g. `admin`. Becomes the
   * parent group in the Module -> Submodule hierarchy, and bounds merging:
   * admin product management and storefront product browsing are different
   * functional areas even though both are about products.
   */
  groupToken?: string;
  files: Set<string>;
  evidence: GroupingEvidence[];
  /**
   * Groupings absorbed into this cluster. They are not discarded, because they
   * are the functional areas inside the merged module — the submodule level of
   * the hierarchy. Also drives the confidence penalty for coarse grouping.
   */
  absorbed: ClusterPart[];
}

/** A grouping that was merged into a larger cluster, preserved as a submodule. */
interface ClusterPart {
  key: string;
  tokens: string[];
  files: string[];
  evidence: GroupingEvidence[];
  /**
   * True when this part joined its module because they share a structural
   * area of the repository, rather than through an inferred relationship.
   * A shared directory is direct evidence, so these do not count against the
   * module's confidence the way speculative merges do.
   */
  viaGroup?: boolean;
}

export function runModuleIdentification(options: ModuleIdentificationOptions): ModuleInventory {
  const { inventory, technology, readFile, logger, runId, overrides = {} } = options;

  const unknowns: KnownUnknown[] = [];

  logger.info('Building cross-language import graph…');
  const graph = buildImportGraph(inventory, readFile);
  logger.debug(`Import graph: ${graph.edges.length} resolved edges`);

  // Only behaviour-bearing files participate in grouping. Docs and assets are
  // inventoried but tell us nothing about functional boundaries.
  const candidateFiles = inventory.files.filter(
    (f) => f.category === 'source' || f.category === 'template' || f.category === 'data',
  );

  if (!candidateFiles.length) {
    logger.warn('No analysable source files found; module identification cannot proceed.');
    return {
      run_id: runId,
      project_name: deriveProjectName(inventory),
      modules: [],
      relationships: [],
      unassigned_files: inventory.files.map((f) => f.path),
      unknowns: [
        makeUnknown({
          subject: 'Application modules',
          reason: 'The repository contains no files the platform recognises as application source.',
          resolution_hint: 'Check ingestion filters, or confirm this repository holds application code.',
          searched: inventory.files.slice(0, 20).map((f) => f.path),
        }),
      ],
    };
  }

  // --- Signal 1: domain tokens from path + filename ------------------------
  const clusters = new Map<string, Cluster>();
  const fileDomains = new Map<string, string[]>();
  const wrapperDirectories = detectSubprojectWrapperDirectories(inventory);

  for (const file of candidateFiles) {
    const pathAnalysis = analyzeDirectoryPath(file.path, wrapperDirectories);
    const nameAnalysis = analyzeFileName(file.path);

    // Directory domain beats filename domain: `employees/Controller.cfc` is
    // Employee even though the filename is pure role. Fall back to a ColdBox
    // `modules_app/<subapp>` name only when the file carries no business domain.
    const primaryDomains = [...new Set([...pathAnalysis.domainTokens, ...nameAnalysis.domainTokens])];
    const domains = primaryDomains.length ? primaryDomains : pathAnalysis.fallbackDomainTokens;
    fileDomains.set(file.path, domains);
  }

  // --- Signal 1b: which tokens actually discriminate -----------------------
  // Measured, not assumed. A token carried by a quarter of the repository
  // locates a file rather than describing it, and must not be able to merge
  // unrelated functional areas on its own.
  const specificity = computeTokenSpecificity(fileDomains);
  if (specificity.analysed && specificity.structuralTokens().length) {
    const described = specificity
      .structuralTokens()
      .slice(0, 6)
      .map((t) => `${t} (${Math.round(specificity.documentFrequency(t) * 100)}% of files)`)
      .join(', ');
    logger.debug(`Structural tokens treated as grouping scaffolding: ${described}`);
  }

  for (const file of candidateFiles) {
    const domains = fileDomains.get(file.path) ?? [];
    if (!domains.length) continue;

    const { identity, structural, fellBackToStructural } = partitionTokens(domains, specificity);

    // A file under `admin/` with no distinguishing name of its own still
    // belongs to the admin area. Dropping its group here would leave it
    // stranded as a separate top-level module while its siblings assemble.
    const groupToken = fellBackToStructural ? identity[0] : structural[0];

    // The group is part of the identity. Without it, `admin/aboutApi.cfc` and
    // a storefront `about.cfm` collide on the token `about` and become one
    // module, which is the same bug in a different disguise.
    const localKey = identity.slice(0, 2).sort().join('+');
    const key = groupToken ? `${groupToken}::${localKey}` : localKey;

    let cluster = clusters.get(key);
    if (!cluster) {
      cluster = {
        key,
        coreTokens: new Set(identity),
        domainTokens: new Set(domains),
        groupToken,
        files: new Set(),
        evidence: [],
        absorbed: [],
      };
      clusters.set(key, cluster);
    }
    cluster.files.add(file.path);
    for (const domain of domains) cluster.domainTokens.add(domain);
  }

  // Record why each cluster exists, grouped by signal so the evidence stays readable.
  for (const cluster of clusters.values()) {
    const files = [...cluster.files];
    const directories = [...new Set(files.map((f) => dirnamePosix(f)))];

    if (directories.length === 1) {
      cluster.evidence.push({
        signal: 'directory',
        detail: `All ${files.length} files share directory "${directories[0]}"`,
        files: files.slice(0, 20),
        weight: 0.8,
      });
    } else {
      cluster.evidence.push({
        signal: 'file-naming',
        detail: `Files across ${directories.length} directories share the domain token(s) "${[...cluster.domainTokens].join(', ')}"`,
        files: files.slice(0, 20),
        weight: 0.65,
      });
    }
  }

  // Shared layout files connect everything to everything, so they are
  // identified once and discounted wherever relationships are weighed.
  const hubFiles = findHubFiles(
    candidateFiles.map((f) => f.path),
    graph,
  );
  if (hubFiles.size) {
    logger.debug(`Infrastructure files discounted when weighing relationships: ${[...hubFiles].join(', ')}`);
  }

  // --- Signal 2: merge clusters that the import graph says are one thing ---
  mergeStronglyLinkedClusters(clusters, graph, specificity, hubFiles, logger);

  // --- Signal 3: attach orphans via import relationships -------------------
  const assigned = new Set<string>();
  for (const cluster of clusters.values()) {
    for (const file of cluster.files) assigned.add(file);
  }

  const orphans = candidateFiles.map((f) => f.path).filter((p) => !assigned.has(p));
  attachOrphansByImports(orphans, clusters, graph, hubFiles, assigned, logger);

  // --- Signal 4: user overrides are authoritative --------------------------
  applyOverrides(overrides, clusters, assigned);

  // --- Signal 5: resolve single-file clusters ------------------------------
  const inventoryByPath = new Map(inventory.files.map((f) => [f.path, f]));
  resolveSingletonClusters(clusters, graph, hubFiles, inventoryByPath, logger);

  // --- Signal 6: assemble functional areas into their structural parent ----
  assembleStructuralGroups(clusters, logger);

  // --- Promote clusters to modules ----------------------------------------
  const modules: AppModule[] = [];
  for (const cluster of clusters.values()) {
    if (cluster.files.size === 0) continue;
    modules.push(buildModule(cluster, inventoryByPath, technology, fileDomains));
  }

  // Everything not promoted lands in an explicit bucket rather than vanishing.
  const inModules = new Set(modules.flatMap((m) => m.files));
  const leftovers = candidateFiles.map((f) => f.path).filter((p) => !inModules.has(p));

  if (leftovers.length) {
    const sharedCount = leftovers.filter((p) => classifyLayerFor(p, inventoryByPath) === 'shared').length;
    logger.debug(`${leftovers.length} file(s) not attributed to a functional module (${sharedCount} shared/utility)`);
  }

  modules.sort((a, b) => b.files.length - a.files.length);

  // --- Relationships -------------------------------------------------------
  const relationships = deriveRelationships(modules, graph, hubFiles, inventoryByPath);

  if (!modules.length) {
    unknowns.push(
      makeUnknown({
        subject: 'Functional module boundaries',
        reason:
          'No grouping signal (directory names, filename conventions, or import relationships) produced a module of two or more files.',
        resolution_hint: 'Supply module assignments via --module-overrides, or confirm the repository layout.',
        searched: candidateFiles.slice(0, 20).map((f) => f.path),
      }),
    );
  }

  const lowConfidence = modules.filter((m) => m.confidence < 0.55);
  if (lowConfidence.length) {
    unknowns.push(
      makeUnknown({
        subject: `Module boundaries for ${lowConfidence.map((m) => m.name).join(', ')}`,
        reason: 'These modules were grouped from weak signals and may not reflect real functional areas.',
        resolution_hint: 'Review and correct these assignments before relying on generated tests for them.',
        searched: lowConfidence.flatMap((m) => m.root_directories),
      }),
    );
  }

  logger.success(
    `Identified ${modules.length} functional module(s), ${relationships.length} relationship(s), ` +
      `${leftovers.length} unassigned file(s)`,
  );
  for (const module of modules.slice(0, 10)) {
    logger.debug(
      `  ${module.module_id} ${module.name} — ${module.files.length} files, ` +
        `${module.technologies.join('/') || 'unknown tech'} (confidence ${module.confidence.toFixed(2)})`,
    );
  }

  return {
    run_id: runId,
    project_name: deriveProjectName(inventory),
    modules,
    relationships,
    unassigned_files: leftovers.sort(),
    unknowns,
  };
}

const MANIFEST_PATTERN =
  /(?:^|\/)(?:package\.json|box\.json|composer\.json|pom\.xml|pyproject\.toml|requirements\.txt|Cargo\.toml|go\.mod|[^/]+\.csproj)$/i;

/**
 * Identify sub-project root directories (`frontend/MyApp`, `backend/MyApi`)
 * whose names describe a deployment unit rather than a business module.
 *
 * Restricted to depth 1 or directly under a layer directory (`frontend/`,
 * `backend/`, etc.) so a vendored widget package nested inside `src/views/`
 * keeps its domain identity instead of splitting into its internal components.
 */
function detectSubprojectWrapperDirectories(inventory: RepositoryInventory): Set<string> {
  const wrappers = new Set<string>();
  const candidates = [...inventory.configuration_files, ...inventory.files.map((f) => f.path)];

  for (const filePath of candidates) {
    if (!MANIFEST_PATTERN.test(filePath)) continue;
    const segments = filePath.split('/').slice(0, -1);
    if (segments.length === 1) {
      wrappers.add(segments[0]);
    } else if (segments.length === 2 && isLayerDirectory(segments[0])) {
      wrappers.add(segments.join('/'));
    }
  }

  return wrappers;
}

// ---------------------------------------------------------------------------
// Clustering helpers
// ---------------------------------------------------------------------------

/**
 * Merge clusters whose files import each other heavily.
 *
 * This is what lets a React `EmployeeForm.jsx` and a ColdFusion
 * `EmployeeService.cfc` end up in the same module even when they live in
 * completely separate folder trees.
 */
function mergeStronglyLinkedClusters(
  clusters: Map<string, Cluster>,
  graph: ImportGraph,
  specificity: TokenSpecificity,
  hubs: Set<string>,
  logger: Logger,
): void {
  // Token overlap within one group is a weak claim, so it needs some import
  // corroboration too. Crossing group boundaries needs a strong one.
  const SAME_GROUP_THRESHOLD = 0.35;
  const CROSS_GROUP_THRESHOLD = 0.6;

  let merged = true;
  let iterations = 0;

  while (merged && iterations < 10) {
    merged = false;
    iterations++;

    const keys = [...clusters.keys()];

    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const a = clusters.get(keys[i]);
        const b = clusters.get(keys[j]);
        if (!a || !b) continue;

        const sameGroup = a.groupToken === b.groupToken;

        // Compare identities, not accumulated vocabulary, and only count
        // tokens that actually discriminate. `admin` shared between two admin
        // clusters says nothing about whether they are the same feature.
        const sharedTokens = [...a.coreTokens].filter(
          (t) => b.coreTokens.has(t) && !specificity.isStructural(t),
        );

        const crossEdges = countCrossEdges(a, b, graph, hubs);
        const linkRatio = crossEdges / Math.min(a.files.size, b.files.size);

        // linkRatio alone is meaningless against a one-file cluster: a single
        // include scores 1.0 and clears any threshold, so every loosely
        // connected singleton merges and the survivor grows until it has
        // swallowed the repository. Import-based merging needs corroboration.
        const importMergeable =
          crossEdges >= MIN_ATTACHMENT_EDGES &&
          linkRatio >= (sameGroup ? SAME_GROUP_THRESHOLD : CROSS_GROUP_THRESHOLD);

        // A shared discriminating token merges two clusters in the same group.
        // Across groups only import evidence counts: admin product management
        // and storefront product browsing share the word but are not one
        // functional area, and their relationship is recorded separately.
        const mergeable = sameGroup ? sharedTokens.length > 0 || importMergeable : importMergeable;

        if (!mergeable) continue;

        const reason = sharedTokens.length
          ? `shared domain token(s) "${sharedTokens.join(', ')}"`
          : `${crossEdges} import relationship(s) between the groups`;

        logger.trace(`Merging cluster "${b.key}" into "${a.key}" — ${reason}`);

        for (const file of b.files) a.files.add(file);
        // Vocabulary widens for naming; identity deliberately does not.
        for (const token of b.domainTokens) a.domainTokens.add(token);
        // Keep the absorbed grouping as a functional area inside the module.
        a.absorbed.push(
          { key: b.key, tokens: [...b.coreTokens], files: [...b.files], evidence: [...b.evidence] },
          ...b.absorbed,
        );
        a.evidence.push(...b.evidence);

        a.evidence.push({
          signal: crossEdges > 0 ? 'import-graph' : 'file-naming',
          detail: `Merged with "${b.key}" — ${reason}`,
          files: [...b.files].slice(0, 20),
          weight: crossEdges > 0 ? 0.75 : 0.6,
        });

        clusters.delete(keys[j]);
        merged = true;
      }
    }
  }
}

/**
 * Pick the cluster a loose file genuinely belongs to, if any.
 *
 * Raw edge counts cannot be compared across clusters of different sizes: a
 * 40-file cluster accumulates more neighbours than a 3-file one by virtue of
 * being large, so "most connected" degenerates into "biggest", and files
 * avalanche into whichever module is already winning.
 *
 * Two corrections. Score on the *share* of the file's own relationships that
 * land in the cluster, which is size-independent. And require that share to be
 * substantial — a ColdFusion page that includes a site-wide header has one
 * edge into every module, and belongs to none of them on that basis.
 */
const MIN_ATTACHMENT_SHARE = 0.34;

/**
 * A single edge is not ownership. A component included by exactly one page
 * scores a perfect 1.0 share on one relationship, folds into that page's
 * module, and makes it bigger — so the next such component folds in too. Two
 * independent relationships are the cheapest evidence that the connection
 * reflects shared functionality rather than a layout include.
 */
const MIN_ATTACHMENT_EDGES = 2;

/**
 * A file depended on by this share of the repository is infrastructure.
 *
 * Shared layout — a header, a footer, a chat widget — is included by every
 * page, so every page is "connected" to every other through it. That is dense
 * connectivity carrying no functional information, and it merges a storefront
 * into one blob exactly the way a high-frequency token does. Hub files are
 * excluded when weighing relationships; they still belong to a module.
 */
const HUB_DEPENDENT_SHARE = 0.25;

function findHubFiles(files: string[], graph: ImportGraph): Set<string> {
  if (files.length < 8) return new Set();

  const dependents = new Map<string, number>();
  for (const file of files) {
    for (const neighbor of new Set(graph.neighbors(file))) {
      dependents.set(neighbor, (dependents.get(neighbor) ?? 0) + 1);
    }
  }

  const hubs = new Set<string>();
  for (const [file, count] of dependents) {
    if (count / files.length >= HUB_DEPENDENT_SHARE) hubs.add(file);
  }
  return hubs;
}

/** Relationships that carry functional signal: everything except hub traffic. */
function meaningfulNeighbors(file: string, graph: ImportGraph, hubs: Set<string>): string[] {
  return [...graph.neighbors(file)].filter((n) => !hubs.has(n));
}

function bestConnectedCluster(
  file: string,
  clusters: Map<string, Cluster>,
  graph: ImportGraph,
  hubs: Set<string>,
  excludeKey?: string,
): { key: string; edges: number; share: number } | undefined {
  const neighbors = meaningfulNeighbors(file, graph, hubs);
  if (!neighbors.length) return undefined;

  const scores = new Map<string, number>();
  for (const neighbor of neighbors) {
    for (const [key, cluster] of clusters) {
      if (key === excludeKey) continue;
      if (cluster.files.has(neighbor)) scores.set(key, (scores.get(key) ?? 0) + 1);
    }
  }
  if (!scores.size) return undefined;

  const ranked = [...scores.entries()]
    .map(([key, edges]) => ({ key, edges, share: edges / neighbors.length }))
    // Prefer the stronger share; break ties toward the smaller, more cohesive
    // cluster rather than letting mass decide.
    .sort((a, b) => b.share - a.share || (clusters.get(a.key)!.files.size - clusters.get(b.key)!.files.size));

  const best = ranked[0];
  const qualifies = best.share >= MIN_ATTACHMENT_SHARE && best.edges >= MIN_ATTACHMENT_EDGES;
  return qualifies ? best : undefined;
}

function countCrossEdges(a: Cluster, b: Cluster, graph: ImportGraph, hubs: Set<string>): number {
  let count = 0;
  for (const file of a.files) {
    if (hubs.has(file)) continue;
    for (const neighbor of meaningfulNeighbors(file, graph, hubs)) {
      if (b.files.has(neighbor)) count++;
    }
  }
  return count;
}

/**
 * Files with no usable name or path signal get attached to whichever cluster
 * they are most connected to. This is the main recovery path for badly
 * organised legacy code.
 */
function attachOrphansByImports(
  orphans: string[],
  clusters: Map<string, Cluster>,
  graph: ImportGraph,
  hubs: Set<string>,
  assigned: Set<string>,
  logger: Logger,
): void {
  // Several passes, because attaching one orphan can make its neighbours
  // attachable in turn.
  for (let pass = 0; pass < 3; pass++) {
    let attachedThisPass = 0;

    for (const orphan of orphans) {
      if (assigned.has(orphan)) continue;

      const best = bestConnectedCluster(orphan, clusters, graph, hubs);
      if (!best) continue;

      const cluster = clusters.get(best.key)!;
      cluster.files.add(orphan);
      assigned.add(orphan);
      attachedThisPass++;

      cluster.evidence.push({
        signal: 'import-graph',
        detail:
          `"${orphan}" attached via ${best.edges} import relationship(s) — ` +
          `${Math.round(best.share * 100)}% of its dependencies are in this module`,
        files: [orphan],
        weight: 0.6,
      });
    }

    if (attachedThisPass === 0) break;
    logger.trace(`Orphan attachment pass ${pass + 1}: ${attachedThisPass} file(s)`);
  }
}

/**
 * Assemble the Module -> Submodule hierarchy from structural areas.
 *
 * Clusters that sit under the same structural directory are functional areas
 * of one larger area: `admin/products`, `admin/faq` and `admin/enquiries` are
 * Product, FAQ and Enquiry management *within Admin*. Left alone they surface
 * as ten unrelated top-level modules, which is as unhelpful as the single
 * merged blob — just in the opposite direction.
 *
 * Relying on import relationships to discover this does not work, because the
 * only thing linking those pages is shared admin chrome, which is deliberately
 * discounted everywhere else. The shared directory is the evidence, and it is
 * direct rather than inferred.
 */
function assembleStructuralGroups(clusters: Map<string, Cluster>, logger: Logger): void {
  const byGroup = new Map<string, Cluster[]>();
  for (const cluster of clusters.values()) {
    if (!cluster.groupToken) continue;
    const members = byGroup.get(cluster.groupToken) ?? [];
    members.push(cluster);
    byGroup.set(cluster.groupToken, members);
  }

  for (const [group, members] of byGroup) {
    // One area under a structural directory is just a module; there is no
    // hierarchy to build.
    if (members.length < 2) continue;

    members.sort((a, b) => b.files.size - a.files.size);
    const [host, ...rest] = members;

    for (const member of rest) {
      host.absorbed.push(
        {
          key: member.key,
          tokens: [...member.coreTokens],
          files: [...member.files],
          evidence: [...member.evidence],
          viaGroup: true,
        },
        ...member.absorbed.map((part) => ({ ...part, viaGroup: true })),
      );
      for (const file of member.files) host.files.add(file);
      for (const token of member.domainTokens) host.domainTokens.add(token);
      clusters.delete(member.key);
    }

    host.evidence.push({
      signal: 'directory',
      detail: `${members.length} functional areas share the "${group}" area of the repository`,
      files: [...host.files].slice(0, 20),
      weight: 0.7,
    });

    logger.debug(`Assembled "${group}" from ${members.length} functional area(s)`);
  }
}

/**
 * Decide what to do with clusters holding a single file.
 *
 * Dropping them outright was wrong: a one-file cluster is often a genuine
 * functional area (a login page, a standalone report) and discarding it means
 * the platform silently never tests that part of the application.
 *
 * So: fold the file into whichever cluster it is actually connected to, and
 * only if it has no connections does it stand as its own small module. Files
 * that are plainly shared infrastructure are the exception — those really are
 * noise, and promoting them would invent modules nobody has.
 */
function resolveSingletonClusters(
  clusters: Map<string, Cluster>,
  graph: ImportGraph,
  hubs: Set<string>,
  inventoryByPath: Map<string, RepositoryInventory['files'][number]>,
  logger: Logger,
): void {
  for (const [key, cluster] of [...clusters.entries()]) {
    if (cluster.files.size !== 1) continue;
    if (cluster.evidence.some((e) => e.signal === 'user-override')) continue;

    const file = [...cluster.files][0];

    // Fold into a cluster only when most of this file's relationships point
    // there. A weak link is not evidence of shared functional ownership.
    const best = bestConnectedCluster(file, clusters, graph, hubs, key);

    if (best) {
      const target = clusters.get(best.key)!;
      target.files.add(file);
      for (const token of cluster.domainTokens) target.domainTokens.add(token);
      // A folded file keeps its own identity as a functional area, so a
      // distinct one-file area is not erased by being hosted in a module.
      if (cluster.coreTokens.size) {
        target.absorbed.push({
          key: cluster.key,
          tokens: [...cluster.coreTokens],
          files: [file],
          evidence: [...cluster.evidence],
        });
      }
      target.evidence.push({
        signal: 'import-graph',
        detail:
          `"${file}" folded in via ${best.edges} import relationship(s) ` +
          `(${Math.round(best.share * 100)}% of its dependencies); too small to stand as its own module`,
        files: [file],
        weight: 0.55,
      });
      clusters.delete(key);
      logger.trace(`Folded singleton ${file} into cluster "${best.key}"`);
      continue;
    }

    // Unconnected shared infrastructure is noise, not a functional area.
    const record = inventoryByPath.get(file);
    const layer = classifyLayer(file, record?.language, record?.category ?? 'source');

    const baseName = file.split('/').pop() ?? '';
    const isToolingFile =
      baseName.startsWith('.') || /\.(?:sh|bat|ps1|cmd|yml|yaml|json|xml|md|txt|lock)$/i.test(baseName);

    if (layer === 'shared' || layer === 'config' || layer === 'test' || isToolingFile) {
      clusters.delete(key);
      logger.trace(`Dropped singleton ${file} (${isToolingFile ? 'tooling' : layer} layer, no connections)`);
      continue;
    }

    // Otherwise keep it. A distinct domain token on a behaviour-bearing file is
    // real evidence of a functional area; buildModule's size penalty already
    // reflects the uncertainty in its confidence score.
    cluster.evidence.push({
      signal: 'file-naming',
      detail: `"${file}" forms a single-file module: it has a distinct domain and no import relationship to any other group`,
      files: [file],
      weight: 0.5,
    });
    logger.debug(`Promoted single-file module for ${file}`);
  }
}

function applyOverrides(
  overrides: Record<string, string>,
  clusters: Map<string, Cluster>,
  assigned: Set<string>,
): void {
  for (const [filePath, moduleName] of Object.entries(overrides)) {
    const key = `override::${moduleName.toLowerCase()}`;

    // Remove the file from wherever the heuristics put it.
    for (const cluster of clusters.values()) cluster.files.delete(filePath);

    let cluster = clusters.get(key);
    if (!cluster) {
      const tokens = new Set(moduleName.toLowerCase().split(/\s+/).map(singularize));
      cluster = {
        key,
        coreTokens: tokens,
        domainTokens: new Set(tokens),
        files: new Set(),
        evidence: [],
        absorbed: [],
      };
      clusters.set(key, cluster);
    }

    cluster.files.add(filePath);
    assigned.add(filePath);
    cluster.evidence.push({
      signal: 'user-override',
      detail: `User assigned "${filePath}" to module "${moduleName}"`,
      files: [filePath],
      weight: 1,
    });
  }
}

// ---------------------------------------------------------------------------
// Module construction
// ---------------------------------------------------------------------------

/**
 * How much a file's domain tokens count when naming its module.
 *
 * Implementation names the module; templates corroborate it; data, docs and
 * assets describe it and must never outvote it. Zero rather than a small
 * weight for the last group: an API documentation tree can be an order of
 * magnitude larger than the handful of handlers it documents, so any
 * non-zero weight still wins by volume.
 */
/**
 * The domain tokens that best describe a set of files, weighted by what each
 * file is. Shared by module and submodule naming so the two cannot disagree
 * about which token describes an area.
 */
function dominantTokensOf(
  files: string[],
  inventoryByPath: Map<string, RepositoryInventory['files'][number]>,
  fileDomains: Map<string, string[]>,
  fallback: string[],
): string[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const weight = nameVoteWeight(inventoryByPath.get(file)?.category);
    if (!weight) continue;
    for (const token of fileDomains.get(file) ?? []) {
      counts.set(token, (counts.get(token) ?? 0) + weight);
    }
  }

  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([token]) => token);
  // A part made entirely of documentation or assets has no weighted vote at
  // all; its declared tokens are then the only description available.
  return ranked.length ? ranked : fallback.slice(0, 2);
}

export function nameVoteWeight(category: string | undefined): number {
  switch (category) {
    case 'source':
      return 3;
    case 'template':
    case 'style':
      return 1;
    // Documentation, fixtures, generated data, assets and build output
    // describe code rather than being it.
    default:
      return 0;
  }
}

function buildModule(
  cluster: Cluster,
  inventoryByPath: Map<string, RepositoryInventory['files'][number]>,
  technology: TechnologyRegistry,
  fileDomains: Map<string, string[]>,
): AppModule {
  const files = [...cluster.files].sort();
  const layers = EMPTY_LAYERS();

  const technologies = new Set<string>();

  for (const file of files) {
    const record = inventoryByPath.get(file);
    const layer = classifyLayer(file, record?.language, record?.category ?? 'source');
    layers[layer].push(file);
    if (record?.language) technologies.add(record.language);
  }

  const rootDirectories = deriveRootDirectories(files);

  const frameworks = new Set<string>();
  for (const directory of rootDirectories) {
    for (const finding of frameworksInScope(technology, directory)) {
      frameworks.add(finding.name);
    }
  }

  const isOverride = cluster.evidence.some((e) => e.signal === 'user-override');
  const domainTokens = [...cluster.domainTokens];

  // Derive a display name from the dominant token across the cluster's files
  // rather than an arbitrary member of the set.
  // Weighted by what a file actually IS, not merely counted.
  //
  // Every file voting equally lets documentation and fixtures outvote the
  // code they describe. Measured on a real application: the login module
  // held `login.cfc`, `login.cfc` and `loginService.cfc` alongside ten
  // `resources/apidocs/.../auth/login/example.200.json` files, so it was
  // named "Apidoc Auth Management" - and the QA suite's "Login" module had
  // nothing to tally against, despite the feature being found correctly.
  //
  // A module is named after the code that implements it.
  const tokenCounts = new Map<string, number>();
  for (const file of files) {
    const weight = nameVoteWeight(inventoryByPath.get(file)?.category);
    if (!weight) continue;
    for (const token of fileDomains.get(file) ?? []) {
      tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + weight);
    }
  }
  const sortedTokenCounts = [...tokenCounts.entries()].sort((a, b) => b[1] - a[1]);
  const dominantTokens = sortedTokenCounts.slice(0, 2).map(([token]) => token);

  const submodules = buildSubmodules(cluster, files, inventoryByPath, fileDomains);

  // Naming a merged module after its dominant token picks one functional area
  // out of several and presents it as the whole: twenty admin pages covering
  // products, FAQs, categories and enquiries became "Admin Faq Management".
  // When the module has several distinct areas with no unifying domain (or a
  // structural group), the structural group is the honest name for it; when
  // one domain genuinely spans >= 45% of the files (e.g. Orders across Vue +
  // ColdBox handlers + services), keep that domain name instead of falling
  // back to "Application Root".
  const topTokenShare = sortedTokenCounts[0] ? sortedTokenCounts[0][1] / files.length : 0;
  const heterogeneous = submodules.length >= 3 && (Boolean(cluster.groupToken) || topTokenShare < 0.45);
  const name = isOverride
    ? cluster.key.replace('override::', '').replace(/\b\w/g, (c) => c.toUpperCase())
    : heterogeneous
      ? heterogeneousName(cluster, files)
      : moduleDisplayName(dominantTokens.length ? dominantTokens : domainTokens);

  const confidence = scoreModuleConfidence(cluster, files.length, layers);

  const analysisStatus: AppModule['analysis_status'] = 'pending';

  return {
    module_id: stableId('MOD', name, rootDirectories.join('|')),
    name,
    root_directories: rootDirectories,
    technologies: [...technologies].sort(),
    frameworks: [...frameworks].sort(),
    files,
    layers,
    submodules,
    group_token: cluster.groupToken,
    grouping_evidence: dedupeGroupingEvidence(cluster.evidence),
    confidence: Number(confidence.toFixed(3)),
    analysis_status: analysisStatus,
    user_overridden: isOverride,
  };
}

/**
 * Name a module that contains several distinct functional areas.
 *
 * Picking the most frequent token names the whole after one of its parts:
 * twenty admin pages spanning products, FAQs and enquiries once surfaced as
 * "Admin Faq Management", which tells a reviewer something false.
 *
 * The structural directory is the best answer when there is one, because it is
 * the thing that actually contains the areas. Failing that, the shallowest
 * directory the module occupies. Pages sitting at the repository root have no
 * name available at all, and inventing an appealing one — "Storefront" —
 * would be asserting something the repository never says.
 */
function heterogeneousName(cluster: Cluster, files: string[]): string {
  if (cluster.groupToken) return moduleDisplayName([cluster.groupToken]);

  // Where the module's files actually sit, by weight. The shallowest path is
  // the wrong question: a module of root-level pages plus a handful of
  // components and one API file would be named after the API directory.
  const byDirectory = new Map<string, number>();
  for (const file of files) {
    const dir = dirnamePosix(file) || '.';
    byDirectory.set(dir, (byDirectory.get(dir) ?? 0) + 1);
  }

  // A layer directory is not a candidate: naming a module "Component
  // Management" reports where its files sit, not what it does.
  const named = [...byDirectory.entries()]
    .filter(([dir]) => dir !== '.' && !isLayerDirectory(dir.split('/').pop()!))
    .sort((a, b) => b[1] - a[1])[0];

  // Pages at the repository root are the application's entry surface. No
  // directory names it, and inventing an appealing one — "Storefront" — would
  // assert something the repository never says.
  if (!named || named[1] / files.length < 0.4) return 'Application Root';

  const segment = named[0].split('/').pop()!;
  return moduleDisplayName([singularize(segment.toLowerCase())]);
}

/**
 * Recover the functional areas inside a merged module.
 *
 * The parts are the groupings that merging absorbed, plus whatever the module
 * started as. Files that arrived with no identity of their own — orphans
 * attached by import relationships — belong to the module directly and are not
 * forced into a submodule they have no claim to.
 *
 * A module with one part is cohesive, and subdividing it would invent a
 * hierarchy that is not in the evidence.
 */
function buildSubmodules(
  cluster: Cluster,
  allFiles: string[],
  inventoryByPath: Map<string, RepositoryInventory['files'][number]>,
  fileDomains: Map<string, string[]>,
): AppModule['submodules'] {
  if (!cluster.absorbed.length) return [];

  const claimed = new Set(cluster.absorbed.flatMap((p) => p.files));
  const ownFiles = allFiles.filter((f) => !claimed.has(f));

  const parts: ClusterPart[] = [...cluster.absorbed];
  if (ownFiles.length && cluster.coreTokens.size) {
    parts.unshift({
      key: cluster.key,
      tokens: [...cluster.coreTokens],
      files: ownFiles,
      evidence: [],
    });
  }

  const submodules = parts
    .filter((part) => part.files.length > 0 && part.tokens.length > 0)
    .map((part) => ({
      submodule_id: stableId('SUB', part.key, part.files.join('|')),
      // Named from the part's OWN files, weighted the same way a module is.
      // Taking the cluster's token set meant a submodule could be named after
      // fixtures or a repo-wrapper folder rather than the code in it.
      name: moduleDisplayName(dominantTokensOf(part.files, inventoryByPath, fileDomains, part.tokens)),
      files: [...part.files].sort(),
      domain_tokens: part.tokens,
      evidence: part.evidence,
      // A submodule is a grouping that merging did not justify dissolving, so
      // it is real but less certain than the module that contains it.
      confidence: Number(Math.min(0.8, 0.45 + part.files.length * 0.05).toFixed(3)),
    }));

  // Parts describing the same area must not appear twice. Name collision is
  // the obvious case; file overlap is the subtle one — `Emp Review` and
  // `Employee Review` are different strings for one area, and a file must
  // belong to exactly one submodule or every downstream count is inflated.
  const kept: AppModule['submodules'] = [];
  const claimedByKept = new Set<string>();

  // Largest first, so the broader area wins and narrower duplicates fold in.
  for (const sub of [...submodules].sort((a, b) => b.files.length - a.files.length)) {
    const overlap = sub.files.filter((f) => claimedByKept.has(f));

    // Wholly contained in an area already kept: it is the same thing.
    if (overlap.length === sub.files.length) continue;

    const byName = kept.find((k) => k.name === sub.name);
    if (byName) {
      for (const file of sub.files) {
        if (claimedByKept.has(file)) continue;
        byName.files.push(file);
        claimedByKept.add(file);
      }
      byName.files.sort();
      continue;
    }

    // Partial overlap: keep only the files no other area has claimed.
    sub.files = sub.files.filter((f) => !claimedByKept.has(f));
    if (!sub.files.length) continue;

    for (const file of sub.files) claimedByKept.add(file);
    kept.push(sub);
  }

  return kept.sort((a, b) => b.files.length - a.files.length);
}

/**
 * The directories a module actually occupies, collapsed to the shallowest set
 * that still covers every file. A module spanning `frontend/employees` and
 * `backend/employees` must report both, not a useless common prefix of "".
 */
function deriveRootDirectories(files: string[]): string[] {
  const directories = [...new Set(files.map((f) => dirnamePosix(f)))].filter((d) => d && d !== '.');
  if (!directories.length) return ['.'];

  // Drop any directory that is a descendant of another in the set.
  const roots = directories.filter(
    (dir) => !directories.some((other) => other !== dir && dir.startsWith(`${other}/`)),
  );

  // If the roots are all siblings under one parent, prefer the single parent.
  if (roots.length > 3) {
    const shared = commonDirectory(files);
    if (shared) return [shared];
  }

  return roots.sort();
}

function scoreModuleConfidence(
  cluster: Cluster,
  fileCount: number,
  layers: Record<ArchitecturalLayer, string[]>,
): number {
  if (cluster.evidence.some((e) => e.signal === 'user-override')) return 1;

  // Strongest single signal sets the floor.
  const maxWeight = Math.max(...cluster.evidence.map((e) => e.weight), 0.4);

  // Independent signal types corroborate each other.
  const signalTypes = new Set(cluster.evidence.map((e) => e.signal)).size;
  const corroboration = Math.min(0.15, (signalTypes - 1) * 0.07);

  // A module with files in several architectural layers looks like a genuine
  // functional slice rather than a folder that happens to share a word.
  const populatedLayers = Object.values(layers).filter((f) => f.length > 0).length;
  const layerBonus = populatedLayers >= 3 ? 0.1 : populatedLayers === 2 ? 0.05 : 0;

  // Very small clusters stay uncertain.
  const sizePenalty = fileCount < 3 ? 0.12 : 0;

  // Every absorbed cluster was a boundary decision that could have gone the
  // other way. A module assembled from a dozen of them is a guess, not a
  // finding. Without this the scoring is perverse: each merge adds another
  // signal type and another populated layer, so confidence *rises* as the
  // grouping gets coarser — which is how 57 unrelated files once scored 0.97.
  // Areas joined by a shared structural directory are excluded: that is direct
  // evidence of belonging, not a speculative merge.
  const inferredMerges = cluster.absorbed.filter((part) => !part.viaGroup).length;
  const mergePenalty = Math.min(0.35, inferredMerges * 0.05);

  return Math.min(
    0.97,
    Math.max(0.2, maxWeight + corroboration + layerBonus - sizePenalty - mergePenalty),
  );
}

function dedupeGroupingEvidence(evidence: GroupingEvidence[]): GroupingEvidence[] {
  const seen = new Set<string>();
  const result: GroupingEvidence[] = [];

  for (const item of evidence) {
    const key = `${item.signal}::${item.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }

  // Strongest signals first. The cap is generous rather than tidy: this list
  // is the audit trail for why each file landed here, and truncating it to a
  // readable dozen meant a 46-file module could show provenance for 12 files
  // and silently omit the rest.
  return result.sort((a, b) => b.weight - a.weight).slice(0, 200);
}

// ---------------------------------------------------------------------------
// Relationships
// ---------------------------------------------------------------------------

function deriveRelationships(
  modules: AppModule[],
  graph: ImportGraph,
  hubs: Set<string>,
  inventoryByPath: Map<string, RepositoryInventory['files'][number]>,
): ModuleRelationship[] {
  const moduleOfFile = new Map<string, AppModule>();
  for (const module of modules) {
    for (const file of module.files) moduleOfFile.set(file, module);
  }

  // Aggregate edges per module pair so one relationship carries many examples.
  const pairs = new Map<
    string,
    { from: AppModule; to: AppModule; count: number; samples: Array<{ from: string; to: string; specifier: string; line: number }> }
  >();

  for (const edge of graph.edges) {
    // Every page including the site header is not a relationship between their
    // modules; it is both of them depending on shared chrome.
    if (hubs.has(edge.to)) continue;

    const fromModule = moduleOfFile.get(edge.from);
    const toModule = moduleOfFile.get(edge.to);
    if (!fromModule || !toModule || fromModule.module_id === toModule.module_id) continue;

    const key = `${fromModule.module_id}->${toModule.module_id}`;
    const entry = pairs.get(key) ?? { from: fromModule, to: toModule, count: 0, samples: [] };
    entry.count++;
    if (entry.samples.length < 4) entry.samples.push(edge);
    pairs.set(key, entry);
  }

  const relationships: ModuleRelationship[] = [];

  for (const entry of pairs.values()) {
    const fromLanguages = new Set(entry.from.technologies);
    const toLanguages = new Set(entry.to.technologies);
    const crossTechnology = [...toLanguages].some((lang) => !fromLanguages.has(lang));

    const evidence = entry.samples.map((sample) =>
      makeEvidence({
        file: sample.from,
        type: 'ast-node',
        line_start: sample.line,
        snippet: `references "${sample.specifier}" → ${sample.to}`,
        confidence: 0.85,
        note: `${entry.from.name} depends on ${entry.to.name}`,
      }),
    );

    // A frontend file pulling in a backend file is a render/embed relationship;
    // module-to-module code references are plain dependencies.
    const fromLayer = dominantLayer(entry.from);
    const toLayer = dominantLayer(entry.to);
    const kind: ModuleRelationship['kind'] =
      fromLayer === 'frontend' && (toLayer === 'backend' || toLayer === 'api')
        ? 'calls-api'
        : fromLayer === 'frontend' && toLayer === 'frontend'
          ? 'renders'
          : toLayer === 'data'
            ? 'shares-database'
            : 'imports';

    relationships.push({
      from_module: entry.from.module_id,
      to_module: entry.to.module_id,
      kind,
      detail: `${entry.count} reference(s) from ${entry.from.name} to ${entry.to.name}`,
      cross_technology: crossTechnology,
      evidence,
      confidence: Math.min(0.95, 0.6 + Math.min(0.3, entry.count * 0.05)),
    });
  }

  // Modules touching the same database entities share data even with no imports.
  relationships.push(...deriveSharedDataRelationships(modules, inventoryByPath));

  return relationships.sort((a, b) => b.confidence - a.confidence);
}

function dominantLayer(module: AppModule): ArchitecturalLayer {
  let best: ArchitecturalLayer = 'unknown';
  let bestCount = 0;

  for (const [layer, files] of Object.entries(module.layers) as Array<[ArchitecturalLayer, string[]]>) {
    if (layer === 'config' || layer === 'test' || layer === 'unknown') continue;
    if (files.length > bestCount) {
      best = layer;
      bestCount = files.length;
    }
  }
  return best;
}

/**
 * Modules that both contain SQL referencing the same table share a database.
 * This is a weak signal by design - it is reported, not relied upon.
 */
function deriveSharedDataRelationships(
  modules: AppModule[],
  inventoryByPath: Map<string, RepositoryInventory['files'][number]>,
): ModuleRelationship[] {
  void inventoryByPath;
  const relationships: ModuleRelationship[] = [];

  // Data-layer file basenames are a usable proxy for entity names without
  // parsing SQL here; Module 04 does the precise extraction.
  const entitiesByModule = new Map<string, Set<string>>();

  for (const module of modules) {
    const entities = new Set<string>();
    for (const file of module.layers.data) {
      const base = file.split('/').pop()!.replace(/\.[^.]+$/, '').toLowerCase();
      entities.add(singularize(base.replace(/(model|entity|repository|dao|schema)$/i, '')));
    }
    if (entities.size) entitiesByModule.set(module.module_id, entities);
  }

  const moduleIds = [...entitiesByModule.keys()];
  for (let i = 0; i < moduleIds.length; i++) {
    for (let j = i + 1; j < moduleIds.length; j++) {
      const a = entitiesByModule.get(moduleIds[i])!;
      const b = entitiesByModule.get(moduleIds[j])!;
      const shared = [...a].filter((entity) => entity.length > 2 && b.has(entity));
      if (!shared.length) continue;

      const moduleA = modules.find((m) => m.module_id === moduleIds[i])!;
      const moduleB = modules.find((m) => m.module_id === moduleIds[j])!;

      relationships.push({
        from_module: moduleA.module_id,
        to_module: moduleB.module_id,
        kind: 'shares-database',
        detail: `Both modules define data-layer files for: ${shared.join(', ')}`,
        cross_technology: moduleA.technologies.join() !== moduleB.technologies.join(),
        evidence: [
          makeEvidence({
            file: moduleA.layers.data[0] ?? moduleA.files[0],
            type: 'convention',
            confidence: 0.5,
            note: `shared entity name(s): ${shared.join(', ')}`,
          }),
        ],
        confidence: 0.5,
      });
    }
  }

  return relationships;
}

function classifyLayerFor(
  filePath: string,
  inventoryByPath: Map<string, RepositoryInventory['files'][number]>,
): ArchitecturalLayer {
  const record = inventoryByPath.get(filePath);
  return classifyLayer(filePath, record?.language, record?.category ?? 'source');
}

function deriveProjectName(inventory: RepositoryInventory): string {
  const reference = inventory.source.reference;

  const fromUrl = reference.match(/\/([^/]+?)(?:\.git)?$/);
  if (fromUrl?.[1]) return fromUrl[1];

  const fromPath = inventory.root_directory.split('/').filter(Boolean).pop();
  return fromPath ?? 'application';
}
