import { IMPORT_PATTERNS } from '../m02-technology/signatures';
import { resolveDottedReference, resolveRelativeImport, toPosix } from '../core/paths';
import type { RepositoryInventory } from '../core/types';
import type { RepoFileReader } from '../m01-ingestion';

/**
 * A lightweight, language-agnostic import graph.
 *
 * Module 04 later does precise AST-level extraction; what Module 03 needs is
 * cheap and broad - enough edges to tell which files belong together, across
 * every language in the repository, without paying for a full parse of each.
 */

export interface ImportEdge {
  from: string;
  to: string;
  specifier: string;
  line: number;
}

export class ImportGraph {
  private readonly outgoing = new Map<string, Set<string>>();
  private readonly incoming = new Map<string, Set<string>>();
  readonly edges: ImportEdge[] = [];
  /** Specifiers that did not resolve to a file in this repository. */
  readonly externalSpecifiers = new Map<string, Set<string>>();

  addEdge(edge: ImportEdge): void {
    if (edge.from === edge.to) return;

    const out = this.outgoing.get(edge.from) ?? new Set();
    out.add(edge.to);
    this.outgoing.set(edge.from, out);

    const inc = this.incoming.get(edge.to) ?? new Set();
    inc.add(edge.from);
    this.incoming.set(edge.to, inc);

    this.edges.push(edge);
  }

  addExternal(from: string, specifier: string): void {
    const set = this.externalSpecifiers.get(from) ?? new Set();
    set.add(specifier);
    this.externalSpecifiers.set(from, set);
  }

  dependencies(file: string): string[] {
    return [...(this.outgoing.get(file) ?? [])];
  }

  dependents(file: string): string[] {
    return [...(this.incoming.get(file) ?? [])];
  }

  /** Files connected in either direction - the clustering signal. */
  neighbors(file: string): string[] {
    return [...new Set([...this.dependencies(file), ...this.dependents(file)])];
  }

  degree(file: string): number {
    return this.neighbors(file).length;
  }

  /**
   * Connected components over the undirected projection of the graph.
   * Used as a fallback grouping signal when names and folders both fail.
   */
  connectedComponents(files: string[]): string[][] {
    const seen = new Set<string>();
    const components: string[][] = [];

    for (const start of files) {
      if (seen.has(start)) continue;

      const component: string[] = [];
      const queue = [start];
      seen.add(start);

      while (queue.length) {
        const current = queue.shift()!;
        component.push(current);
        for (const neighbor of this.neighbors(current)) {
          if (seen.has(neighbor)) continue;
          seen.add(neighbor);
          queue.push(neighbor);
        }
      }
      components.push(component);
    }

    return components;
  }
}

export function buildImportGraph(
  inventory: RepositoryInventory,
  readFile: RepoFileReader,
): ImportGraph {
  const graph = new ImportGraph();
  const knownFiles = new Set(inventory.files.map((f) => f.path));

  for (const file of inventory.files) {
    if (!file.language) continue;

    const patterns = IMPORT_PATTERNS[file.language];
    if (!patterns) continue;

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
        if (!specifier) continue;

        const line = offsetToLine(content, match.index);
        const resolved = resolveSpecifier(file.path, specifier, knownFiles);

        if (resolved) {
          graph.addEdge({ from: file.path, to: resolved, specifier, line });
        } else if (!specifier.startsWith('.')) {
          graph.addExternal(file.path, specifier);
        }
      }
    }

    // ColdFusion templates pull each other in via cfinclude with web-root-relative
    // paths, which the generic relative resolver cannot handle.
    if (file.language === 'ColdFusion') {
      for (const edge of resolveCfIncludes(file.path, content, lines, knownFiles)) {
        graph.addEdge(edge);
      }
    }

    // Server-rendered templates reference scripts and pages by URL path.
    if (['.cfm', '.html', '.htm', '.jsp', '.php', '.erb', '.cshtml'].some((e) => file.path.endsWith(e))) {
      for (const edge of resolveMarkupReferences(file.path, content, knownFiles)) {
        graph.addEdge(edge);
      }
    }
  }

  return graph;
}

function resolveSpecifier(fromFile: string, specifier: string, knownFiles: Set<string>): string | undefined {
  if (specifier.startsWith('.')) {
    return resolveRelativeImport(fromFile, specifier, knownFiles);
  }

  // Dotted component references: ColdFusion `model.employees.EmployeeService`,
  // Java `com.acme.EmployeeService`, C# namespaces.
  if (specifier.includes('.') && !specifier.includes('/') && /^[A-Za-z]/.test(specifier)) {
    return resolveDottedReference(specifier, knownFiles);
  }

  // Root-relative paths used by many template languages.
  if (specifier.startsWith('/')) {
    const candidate = toPosix(specifier.slice(1));
    if (knownFiles.has(candidate)) return candidate;
  }

  return undefined;
}

function resolveCfIncludes(
  fromFile: string,
  content: string,
  lines: string[],
  knownFiles: Set<string>,
): ImportEdge[] {
  const edges: ImportEdge[] = [];
  const pattern = /<cf(?:include|module)\s+[^>]*?(?:template|name)\s*=\s*["']([^"']+)["']/gi;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const specifier = match[1];
    const line = offsetToLine(content, match.index);

    const candidates = [
      toPosix(specifier.replace(/^\//, '')),
      resolveRelativeImport(fromFile, specifier.startsWith('.') ? specifier : `./${specifier}`, knownFiles) ?? '',
    ].filter(Boolean);

    const resolved = candidates.find((c) => knownFiles.has(c)) ?? matchByBasename(specifier, knownFiles);
    if (resolved) edges.push({ from: fromFile, to: resolved, specifier, line });
  }

  void lines;
  return edges;
}

function resolveMarkupReferences(fromFile: string, content: string, knownFiles: Set<string>): ImportEdge[] {
  const edges: ImportEdge[] = [];
  const pattern = /(?:src|href|action)\s*=\s*["']([^"'#?]+)["']/gi;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const specifier = match[1];

    // Skip absolute URLs and non-application assets.
    if (/^(?:https?:)?\/\//.test(specifier)) continue;
    if (/\.(?:css|png|jpe?g|gif|svg|ico|woff2?|ttf)$/i.test(specifier)) continue;

    const normalized = toPosix(specifier.replace(/^\//, ''));
    const resolved = knownFiles.has(normalized)
      ? normalized
      : resolveRelativeImport(fromFile, specifier.startsWith('.') ? specifier : `./${specifier}`, knownFiles);

    if (resolved) {
      edges.push({ from: fromFile, to: resolved, specifier, line: offsetToLine(content, match.index) });
    }
  }

  return edges;
}

/** Last-resort resolution by filename, for codebases with inconsistent roots. */
function matchByBasename(specifier: string, knownFiles: Set<string>): string | undefined {
  const target = specifier.split('/').pop()?.toLowerCase();
  if (!target) return undefined;

  for (const file of knownFiles) {
    if (file.split('/').pop()?.toLowerCase() === target) return file;
  }
  return undefined;
}

function offsetToLine(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content[i] === '\n') line++;
  }
  return line;
}
