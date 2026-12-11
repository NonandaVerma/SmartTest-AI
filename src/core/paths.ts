import * as path from 'node:path';

/**
 * The whole platform speaks one dialect of paths: repository-relative POSIX.
 * Mixing Windows separators into ids, evidence and reports is a classic source
 * of "the same file" appearing twice, so normalisation happens here and only here.
 */

export function toPosix(p: string): string {
  return p.split(path.sep).join('/').replace(/\\/g, '/');
}

export function relativeTo(root: string, absolute: string): string {
  return toPosix(path.relative(root, absolute));
}

export function joinPosix(...parts: string[]): string {
  return toPosix(path.join(...parts));
}

export function dirnamePosix(p: string): string {
  return toPosix(path.dirname(p));
}

export function basenameNoExt(p: string): string {
  const base = path.basename(toPosix(p));
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

export function extname(p: string): string {
  return path.extname(p).toLowerCase();
}

/** Guards against archive entries escaping the extraction root (zip-slip). */
export function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Segment list for a repo-relative path, e.g. 'a/b/c.ts' -> ['a','b']. */
export function directorySegments(p: string): string[] {
  const dir = dirnamePosix(p);
  if (dir === '.' || dir === '') return [];
  return dir.split('/');
}

/** Longest shared directory prefix across a set of repo-relative files. */
export function commonDirectory(paths: string[]): string {
  if (!paths.length) return '';
  const segmentLists = paths.map((p) => directorySegments(p));
  const first = segmentLists[0];
  const shared: string[] = [];

  for (let i = 0; i < first.length; i++) {
    const segment = first[i];
    if (segmentLists.every((segments) => segments[i] === segment)) shared.push(segment);
    else break;
  }
  return shared.join('/');
}

/**
 * Resolve an import specifier to a repository-relative file.
 * Handles relative imports plus the common extension/index conventions; returns
 * undefined for anything that does not land on a known file (bare package
 * specifiers, aliases we cannot resolve) so callers can mark them external.
 */
export function resolveRelativeImport(
  fromFile: string,
  specifier: string,
  knownFiles: Set<string>,
): string | undefined {
  if (!specifier.startsWith('.')) return undefined;

  const base = toPosix(path.posix.join(dirnamePosix(fromFile), specifier));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.vue`,
    `${base}.py`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
    `${base}/index.jsx`,
    `${base}/__init__.py`,
  ];

  return candidates.find((candidate) => knownFiles.has(candidate));
}

/**
 * Resolve a dotted/slashed module reference used by JVM/.NET/CFML-style imports,
 * e.g. `models.employees.EmployeeService` -> `models/employees/EmployeeService.cfc`.
 */
export function resolveDottedReference(reference: string, knownFiles: Set<string>): string | undefined {
  const asPath = reference.replace(/\./g, '/');
  const extensions = ['.cfc', '.cfm', '.cs', '.java', '.py', '.php', '.rb'];

  for (const ext of extensions) {
    const candidate = `${asPath}${ext}`;
    if (knownFiles.has(candidate)) return candidate;
  }

  // Fall back to matching on the final segment, which is how most legacy
  // codebases actually reference components across inconsistent roots.
  const tail = asPath.split('/').pop();
  if (!tail) return undefined;

  for (const file of knownFiles) {
    const base = basenameNoExt(file);
    if (base.toLowerCase() === tail.toLowerCase()) return file;
  }
  return undefined;
}
