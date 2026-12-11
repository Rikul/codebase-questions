// Static component tree for the architecture diagram: packages (from manifests) → modules (top-level
// directories) → subdirectories, following the real nesting. Every code file is owned by exactly one
// node: the deepest one containing it. No node has more than MAX_CHILDREN children: larger sibling
// sets are bucketed into synthetic groups of directories that import each other, so every level of
// the diagram stays small and the viewer drills in for detail.
import path from 'node:path';
import { CONTAINER_DIRS } from './graph.js';

export interface HierNode {
  id: string;
  /** Directory prefix ('' for the repository root). */
  path: string;
  name: string;
  kind: 'package' | 'module' | 'dir' | 'group';
  /** Member directories of a synthetic group (a group's `path` is their common parent). */
  paths?: string[];
  children: HierNode[];
  /** Files owned directly by this node (not by a child). */
  ownFiles: string[];
}

interface FileIn {
  path: string;
  lang: string | null;
  content?: string;
}

/** Manifests that declare a package (a deployable or publishable unit). */
const PACKAGE_MANIFEST = /(^|\/)(package\.json|pyproject\.toml|setup\.py|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|composer\.json|[^/]+\.csproj)$/;
const NON_CODE = new Set(['markdown', 'mdx', 'text', 'rst', 'json', 'jsonc', 'yaml', 'toml', 'ini', 'xml', 'dotenv', 'html', 'css', 'scss', 'less', 'svg']);
const MAX_NODES = 400;
const MAX_DIR_DEPTH = 8;
/** Folders for tooling, docs, examples and assets rather than application code. */
const META_DIRS = new Set([
  'scripts',
  'script',
  'tools',
  'tooling',
  'bin',
  'docs',
  'doc',
  'dev-docs',
  'documentation',
  'examples',
  'example',
  'samples',
  'demo',
  'demos',
  'public',
  'static',
  'assets',
  'config',
  'configs',
  'deploy',
  'infra',
  'ci',
  'build',
  'benchmarks',
  'bench',
]);
/** Most children a node (or the top level) shows; more are bucketed into groups. */
export const MAX_CHILDREN = 8;
/** Directories with fewer code files than this are not split into subdirectories. */
const MIN_SPLIT = 4;

const isCode = (f: FileIn) => Boolean(f.lang) && !NON_CODE.has(f.lang!);
const dirOf = (p: string) => (path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p));
const under = (p: string, dir: string) => !dir || p.startsWith(dir + '/');

function manifestName(file: string, content: string | undefined): string | null {
  if (!content) return null;
  try {
    if (file.endsWith('package.json') || file.endsWith('composer.json')) return (JSON.parse(content).name as string) || null;
  } catch {
    return null;
  }
  const m =
    file.endsWith('pyproject.toml') || file.endsWith('Cargo.toml')
      ? content.match(/^\s*name\s*=\s*["']([^"']+)["']/m)
      : file.endsWith('go.mod')
        ? content.match(/^module\s+(\S+)/m)
        : file.endsWith('pom.xml')
          ? content.match(/<artifactId>([^<]+)<\/artifactId>/)
          : null;
  return m ? m[1] : null;
}

function isWorkspaceRoot(file: string, content: string | undefined): boolean {
  if (!content) return false;
  if (file === 'package.json') {
    try {
      return Boolean(JSON.parse(content).workspaces);
    } catch {
      return false;
    }
  }
  if (file === 'Cargo.toml') return /^\s*\[workspace\]/m.test(content);
  return false;
}

export function prettyName(p: string): string {
  if (!p) return 'Project root';
  const segs = p.split('/');
  const last = segs[segs.length - 1];
  const parent = segs.length > 1 ? segs[segs.length - 2] : '';
  const name = ['src', 'lib', 'app', 'index', 'main'].includes(last) && parent ? `${parent}/${last}` : last;
  return name.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Name for a directory relative to its parent node: "Routes", or "src/" for a generic folder's own files. */
function relName(parent: string, p: string): string {
  const rel = parent && p.startsWith(parent + '/') ? p.slice(parent.length + 1) : p;
  const segs = rel.split('/');
  const generic = (x: string) => ['src', 'main', 'index', 'source', 'lib'].includes(x);
  // A folded chain like shared/src is named after its first real folder ("Shared").
  const last = generic(segs[segs.length - 1]) && segs.length > 1 ? ([...segs].reverse().find((x) => !generic(x)) ?? segs[0]) : segs[segs.length - 1];
  if (generic(last)) return `${rel}/`;
  return (
    last
      .replace(/[-_]+/g, ' ')
      .trim()
      .replace(/\b\w/g, (c) => c.toUpperCase()) || last
  );
}

/** Build the component tree. `files` must include manifest contents for package detection; `edges` (file imports) group related directories. */
export function buildHierarchy(files: FileIn[], extraWorkspaceRoot = false, edges: { from: string; to: string }[] = []): HierNode[] {
  let count = 0;
  const byPath = new Map(files.map((f) => [f.path, f]));
  const used = new Set<string>();
  const idFor = (p: string) => {
    const base =
      (p || 'root')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48) || 'x';
    let id = base;
    for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
    used.add(id);
    return id;
  };

  // Packages: directories holding a manifest. A workspace root manifest is a container, not a package.
  const pkgs = new Map<string, string>(); // dir -> display name
  let rootIsWorkspace = extraWorkspaceRoot || files.some((f) => /^(pnpm-workspace\.yaml|lerna\.json|go\.work|nx\.json|turbo\.json)$/.test(f.path));
  for (const f of files) {
    if (!PACKAGE_MANIFEST.test(f.path)) continue;
    const dir = dirOf(f.path);
    if (!dir && isWorkspaceRoot(f.path, f.content)) {
      rootIsWorkspace = true;
      continue;
    }
    if (!pkgs.has(dir)) pkgs.set(dir, manifestName(f.path, f.content) ?? prettyName(dir));
  }
  if (rootIsWorkspace) pkgs.delete('');
  const pkgDirs = [...pkgs.keys()].filter((d) => files.some((f) => isCode(f) && under(f.path, d) && f.path !== d));

  // Which file imports which, for grouping related siblings.
  const imports = new Map<string, string[]>();
  for (const e of edges) if (e.from !== e.to) (imports.get(e.from) ?? imports.set(e.from, []).get(e.from)!).push(e.to);
  /** Tests and tooling/docs/config folders are grouped among themselves, never with application code. */
  const role = (n: HierNode): 'test' | 'meta' | 'code' => {
    // A group's path is only its members' common parent ('' at the top of the repo), so it takes
    // its members' role. Merges stay within a role, so the members all share one.
    if (n.kind === 'group') {
      const roles = new Set(n.children.map(role));
      return roles.size === 1 ? [...roles][0] : 'code';
    }
    if (/(^|\/)(tests?|__tests__|spec|e2e|fixtures)(\/|$)/i.test(n.path)) return 'test';
    // The repo root's own files: code if any of them is code (e.g. a root index.ts), else tooling.
    if (!n.path) return n.ownFiles.some((p) => byPath.has(p) && isCode(byPath.get(p)!)) ? 'code' : 'meta';
    // Tooling is decided by the first folder below the repo or the enclosing package (docs/,
    // scripts/, examples/with-nextjs), so app folders such as server/src/config stay code.
    const owner = [...pkgs.keys()].filter((d) => d && d !== n.path && under(n.path, d)).sort((a, b) => b.length - a.length)[0];
    const first = (owner ? n.path.slice(owner.length + 1) : n.path).toLowerCase().split('/')[0];
    return first.startsWith('.') || META_DIRS.has(first) ? 'meta' : 'code';
  };
  const codeCount = (n: HierNode): number => filesUnder(n).filter((p) => byPath.has(p) && isCode(byPath.get(p)!)).length;

  /** Bucket more than MAX_CHILDREN siblings into groups of directories that import each other. */
  const capChildren = (nodes: HierNode[], parent: string): HierNode[] => {
    if (nodes.length <= MAX_CHILDREN) return nodes;
    const owner = new Map<string, number>();
    nodes.forEach((n, i) => filesUnder(n).forEach((f) => owner.set(f, i)));
    // Symmetric import counts between siblings.
    const w = nodes.map(() => new Map<number, number>());
    for (const [from, tos] of imports) {
      const a = owner.get(from);
      if (a === undefined) continue;
      for (const to of tos) {
        const b = owner.get(to);
        if (b === undefined || a === b) continue;
        w[a].set(b, (w[a].get(b) ?? 0) + 1);
        w[b].set(a, (w[b].get(a) ?? 0) + 1);
      }
    }
    const size = nodes.map((n) => Math.max(1, codeCount(n)));
    const total = size.reduce((x, y) => x + y, 0);
    type Cluster = { members: number[]; size: number; first: number; role: string; links: Map<Cluster, number> };
    let clusters: Cluster[] = nodes.map((n, i) => ({ members: [i], size: size[i], first: i, role: role(n), links: new Map() }));
    for (let i = 0; i < nodes.length; i++) for (const [j, n] of w[i]) clusters[i].links.set(clusters[j], n);
    const merge = (into: Cluster, from: Cluster) => {
      into.members.push(...from.members);
      into.size += from.size;
      into.first = Math.min(into.first, from.first);
      for (const [c, n] of from.links) {
        if (c === into) continue;
        into.links.set(c, (into.links.get(c) ?? 0) + n);
        c.links.set(into, (c.links.get(into) ?? 0) + n);
        c.links.delete(from);
      }
      into.links.delete(from);
      clusters = clusters.filter((c) => c !== from);
    };
    // First join the pairs most tied by imports, relative to their sizes (average linkage), so related
    // directories gather together without one cluster swallowing the rest. Then, with no imports
    // left to go by, merge the smallest cluster into a small one of the same role.
    while (clusters.length > MAX_CHILDREN) {
      let best: [Cluster, Cluster] | null = null;
      let bestScore = 0;
      for (const a of clusters) {
        for (const [b, n] of a.links) {
          if (a.first > b.first || a.role !== b.role || a.role === 'test' || a.size + b.size > total / 2) continue;
          const score = n / (a.size * b.size);
          if (score > bestScore) ((best = [a, b]), (bestScore = score));
        }
      }
      if (best) {
        merge(best[0], best[1]);
        continue;
      }
      // There are more clusters than MAX_CHILDREN and only three roles, so some role always has two
      // or more: merge within a role, never test or tooling folders into application code.
      const peers = (c: Cluster) => clusters.filter((o) => o !== c && o.role === c.role);
      const small = clusters.filter((c) => peers(c).length).reduce((m, c) => (c.size < m.size || (c.size === m.size && c.first > m.first) ? c : m));
      // Into the smallest peer, nearest in name order on a tie.
      const into = peers(small).reduce((m, c) =>
        c.size < m.size || (c.size === m.size && Math.abs(c.first - small.first) < Math.abs(m.first - small.first)) ? c : m,
      );
      merge(into, small);
    }
    clusters.sort((a, b) => a.first - b.first);
    const out = clusters.map((c): HierNode => {
      if (c.members.length === 1) return nodes[c.members[0]];
      const members = c.members.sort((a, b) => a - b).map((i) => nodes[i]);
      const named = [...members].sort((a, b) => codeCount(b) - codeCount(a));
      const name = `${named
        .slice(0, 2)
        .map((m) => m.name)
        .join(', ')}${named.length > 2 ? ` +${named.length - 2}` : ''}`;
      count++;
      return {
        id: idFor(`${parent} group ${named[0].path || named[0].name}`),
        path: parent,
        paths: members.flatMap((m) => m.paths ?? (m.path ? [m.path] : [])),
        name,
        kind: 'group',
        children: capChildren(members, parent),
        ownFiles: [],
      };
    });
    return out;
  };

  /** Subdirectory nodes below `dir` (files already restricted to `dir`). */
  const dirNode = (dir: string, items: FileIn[], kind: HierNode['kind'], name: string, depth: number): HierNode => {
    count++;
    const node: HierNode = { id: idFor(dir), path: dir, name, kind, children: [], ownFiles: [] };
    const sub = new Map<string, FileIn[]>();
    for (const f of items) {
      const rest = dir ? f.path.slice(dir.length + 1) : f.path;
      if (!rest.includes('/')) node.ownFiles.push(f.path);
      else {
        const child = dir ? `${dir}/${rest.split('/')[0]}` : rest.split('/')[0];
        (sub.get(child) ?? sub.set(child, []).get(child)!).push(f);
      }
    }
    const small = depth > 0 && items.filter(isCode).length < MIN_SPLIT;
    for (const [child, list] of [...sub].sort(([a], [b]) => a.localeCompare(b))) {
      const nested = pkgs.has(child) && child !== dir;
      if (!list.some(isCode) || (!nested && (small || depth >= MAX_DIR_DEPTH || count >= MAX_NODES))) {
        node.ownFiles.push(...list.map((f) => f.path));
        continue;
      }
      // Collapse chains of directories that only hold one subdirectory (src/main/java/...).
      let target = child;
      let targetItems = list;
      for (;;) {
        if (pkgs.has(target) && target !== child) break;
        const direct = targetItems.filter((f) => !f.path.slice(target.length + 1).includes('/'));
        const next = new Set(
          targetItems.filter((f) => f.path.slice(target.length + 1).includes('/')).map((f) => `${target}/${f.path.slice(target.length + 1).split('/')[0]}`),
        );
        if (direct.some(isCode) || next.size !== 1) break;
        target = [...next][0];
        targetItems = targetItems.filter((f) => f.path.startsWith(target + '/'));
        if (direct.length) node.ownFiles.push(...direct.map((f) => f.path));
      }
      const isPkg = pkgs.has(target);
      node.children.push(dirNode(target, targetItems, isPkg ? 'package' : 'dir', isPkg ? pkgs.get(target)! : relName(dir, target), isPkg ? 0 : depth + 1));
    }
    // A node whose code all sits in one child directory is that child: fold it in. At the top of a
    // package only generic folders (src/, lib/) fold, so a lone real module keeps its name, and only
    // when they hold subfolders: a src/ of plain files stays a component with a path, so its files
    // can still be opened.
    const only = node.children[0];
    const generic = only && only.children.length > 0 && CONTAINER_DIRS.has((dir ? only.path.slice(dir.length + 1) : only.path).split('/')[0]);
    if (node.children.length === 1 && only.kind !== 'package' && (depth > 0 || generic) && !node.ownFiles.some((p) => isCode(byPath.get(p)!))) {
      node.children = only.children;
      node.ownFiles.push(...only.ownFiles);
    }
    node.children = capChildren(node.children, dir);
    return node;
  };

  /** Modules of a package (or of the repo): its directories, nested as they are on disk. */
  const modulesOf = (prefix: string, items: FileIn[]): { modules: HierNode[]; own: string[] } => {
    const root = dirNode(prefix, items, 'module', '', 0);
    count--;
    used.delete(root.id);
    // The walk's first level are the modules (packages nested in them stay packages).
    const modules = root.children.map((c) => (c.kind === 'dir' ? { ...c, kind: 'module' as const } : c));
    return { modules, own: root.ownFiles };
  };

  const topPkgs = pkgDirs.filter((d) => d && !pkgDirs.some((o) => o !== d && o !== '' && under(d, o)));
  if (!topPkgs.length || pkgs.has('')) {
    const { modules, own } = modulesOf('', files);
    const rootCode = own.filter((p) => isCode(byPath.get(p)!));
    if (!rootCode.length) return capChildren(modules, '');
    count++;
    return capChildren(
      [{ id: idFor(''), path: '', name: pkgs.get('') ?? 'Project root', kind: pkgs.has('') ? 'package' : 'module', children: [], ownFiles: own }, ...modules],
      '',
    );
  }

  const out: HierNode[] = [];
  for (const dir of topPkgs.sort()) {
    const items = files.filter((f) => under(f.path, dir));
    count++;
    const node: HierNode = { id: idFor(dir), path: dir, name: pkgs.get(dir)!, kind: 'package', children: [], ownFiles: [] };
    const { modules, own } = modulesOf(dir, items);
    node.children = modules;
    node.ownFiles = own;
    out.push(node);
  }
  // Code outside any package (shared sources, scripts) becomes top-level modules next to the packages.
  const rest = files.filter((f) => !topPkgs.some((d) => under(f.path, d)));
  if (rest.some(isCode)) {
    const { modules, own } = modulesOf('', rest);
    out.push(...modules);
    if (own.some((p) => isCode(byPath.get(p)!))) {
      count++;
      out.push({ id: idFor(''), path: '', name: 'Project root', kind: 'module', children: [], ownFiles: own });
    }
  }
  return capChildren(out, '');
}

/** Every node, parents before children. */
export function flatten(nodes: HierNode[], parent: HierNode | null = null, out: { node: HierNode; parent: HierNode | null }[] = []) {
  for (const n of nodes) {
    out.push({ node: n, parent });
    flatten(n.children, n, out);
  }
  return out;
}

/** All files under a node (own files plus descendants'). */
export function filesUnder(n: HierNode): string[] {
  return [...n.ownFiles, ...n.children.flatMap(filesUnder)];
}
