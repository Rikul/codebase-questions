import path from 'node:path';
import ts from 'typescript';
import type { FileFacts } from './parse.js';

export interface ResolvedEdge {
  from: string;
  to: string;
  line: number;
  kind: 'import';
}

export interface ImportGraph {
  edges: ResolvedEdge[];
  /** file -> external package names it imports */
  external: Map<string, Set<string>>;
  /** `${file}\0${spec}` -> the repository file that specifier resolves to (every import, not one per file pair). */
  resolved: Map<string, string>;
}

export const importKey = (file: string, spec: string) => `${file}\0${spec}`;

const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '.d.ts'];
const NODE_BUILTINS = new Set([
  'fs',
  'path',
  'os',
  'http',
  'https',
  'crypto',
  'url',
  'util',
  'events',
  'stream',
  'child_process',
  'net',
  'tls',
  'zlib',
  'buffer',
  'process',
  'assert',
  'readline',
  'worker_threads',
  'cluster',
  'dns',
  'querystring',
  'timers',
  'vm',
  'module',
]);

function packageName(spec: string): string {
  if (spec.startsWith('node:')) return spec;
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

const JS_LANGS = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte', 'astro']);

/** Where an import points: a repository file, and/or an external package it implies. */
interface Resolution {
  target: string | null;
  external?: string;
}

const lastExisting = (cands: string[], has: (p: string) => boolean) => cands.filter(has).pop() ?? null;

/** Resolves import specifiers to repository files, by the importing file's language. */
class ImportResolver {
  private readonly all: Set<string>;
  private readonly byBase = new Map<string, string[]>();
  /** Go modules (from go.mod): their module path lets us resolve in-repo package imports. */
  private readonly goModules: { prefix: string; dir: string }[] = [];
  private readonly goDirFiles = new Map<string, string[]>();
  /** Common JS path aliases: "@/x", "~/x", "src/x". */
  private readonly jsRoots: string[];
  private readonly viaAlias: (from: string, spec: string) => string | null;
  private readonly viaWorkspace: (spec: string) => string | null;

  constructor(files: { path: string }[], manifests: Map<string, string>, tsconfigs: Map<string, string>) {
    this.all = new Set(files.map((f) => f.path));
    for (const p of this.all) {
      const b = path.posix.basename(p);
      (this.byBase.get(b) ?? this.byBase.set(b, []).get(b)!).push(p);
      if (p.endsWith('.go') && !p.endsWith('_test.go')) {
        const d = path.posix.dirname(p);
        (this.goDirFiles.get(d) ?? this.goDirFiles.set(d, []).get(d)!).push(p);
      }
    }
    for (const [p, content] of manifests) {
      if (!p.endsWith('go.mod')) continue;
      const m = content.match(/^module\s+(\S+)/m);
      if (m) this.goModules.push({ prefix: m[1], dir: path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p) });
    }
    this.jsRoots = ['', 'src/', 'app/', 'lib/'].filter((r) => r === '' || [...this.all].some((p) => p.startsWith(r)));
    this.viaAlias = jsAliasResolver(tsconfigs, this.tryJs);
    this.viaWorkspace = workspaceResolver(manifests, this.tryJs);
  }

  resolve(from: string, lang: string, spec: string): Resolution {
    const dir = path.posix.dirname(from);
    if (JS_LANGS.has(lang)) return this.resolveJs(from, dir, spec);
    if (lang === 'python') return this.resolvePython(dir, spec);
    if (lang === 'go') return this.resolveGo(spec);
    if (lang === 'rust') return this.resolveRust(from, dir, spec);
    if (lang === 'java' || lang === 'kotlin' || lang === 'scala') return this.resolveJvm(spec);
    if (lang === 'ruby' || lang === 'php' || lang === 'c' || lang === 'cpp') return this.resolveByPath(dir, spec);
    return { target: null }; // C# namespaces do not map to files reliably; other languages are not resolved
  }

  private readonly tryJs = (base: string): string | null => {
    const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, '');
    const cands = [base, ...JS_EXTS.map((e) => stripped + e), ...JS_EXTS.map((e) => `${base}/index${e}`)];
    for (const c of cands) if (this.all.has(c)) return c;
    return null;
  };

  private firstInRoots(roots: string[], rest: string): string | null {
    for (const r of roots) {
      const hit = this.tryJs(r + rest);
      if (hit) return hit;
    }
    return null;
  }

  private resolveJs(from: string, dir: string, spec: string): Resolution {
    if (spec.startsWith('.')) return { target: this.tryJs(path.posix.normalize(path.posix.join(dir, spec))) };
    // tsconfig paths or a workspace package
    const aliased = this.viaAlias(from, spec) ?? this.viaWorkspace(spec);
    if (aliased) return { target: aliased };
    if (/^[@~]\//.test(spec)) return { target: this.firstInRoots(this.jsRoots, spec.slice(2)) };
    const target = this.firstInRoots(this.jsRoots.filter(Boolean), spec);
    if (target) return { target };
    const pkg = packageName(spec);
    return { target: null, external: NODE_BUILTINS.has(pkg) || pkg.startsWith('node:') ? undefined : pkg };
  }

  private tryPy(mod: string, fromDir: string): string | null {
    let rel: string;
    if (mod.startsWith('.')) {
      const dots = mod.match(/^\.+/)![0].length;
      let dir = fromDir;
      for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
      rel = path.posix.join(dir === '.' ? '' : dir, mod.slice(dots).replace(/\./g, '/'));
    } else rel = mod.replace(/\./g, '/');
    const roots = mod.startsWith('.') ? [''] : ['', 'src/', 'lib/', 'app/'];
    for (const r of roots) {
      for (const c of [`${r}${rel}.py`, `${r}${rel}/__init__.py`]) if (this.all.has(c.replace(/^\//, ''))) return c.replace(/^\//, '');
    }
    return null;
  }

  private resolvePython(dir: string, spec: string): Resolution {
    const target = this.tryPy(spec, dir);
    return !target && !spec.startsWith('.') ? { target, external: spec.split('.')[0] } : { target };
  }

  private resolveGo(spec: string): Resolution {
    const mod = this.goModules.find((g) => spec === g.prefix || spec.startsWith(g.prefix + '/'));
    if (mod) return { target: this.goDirFiles.get(path.posix.join(mod.dir, spec.slice(mod.prefix.length + 1)))?.[0] ?? null };
    return { target: null, external: spec.includes('.') ? spec.split('/').slice(0, 3).join('/') : undefined };
  }

  private resolveRust(from: string, dir: string, spec: string): Resolution {
    const has = (p: string) => this.all.has(p);
    if (/^\w+$/.test(spec)) return { target: lastExisting([`${dir}/${spec}.rs`, `${dir}/${spec}/mod.rs`], has) }; // `mod foo;`
    if (spec.startsWith('crate::') || spec.startsWith('super::')) {
      const segs = spec.split('::').slice(1);
      const srcRoot = from.includes('/src/') ? from.slice(0, from.indexOf('/src/') + 5) : from.startsWith('src/') ? 'src/' : '';
      // The longest module path that exists: `crate::a::b::f` may be a function in a/b.rs.
      for (let n = segs.length; n > 0; n--) {
        const rel = segs.slice(0, n).join('/');
        const hit = lastExisting([`${srcRoot}${rel}.rs`, `${srcRoot}${rel}/mod.rs`], has);
        if (hit) return { target: hit };
      }
      return { target: null };
    }
    const crate = spec.split('::')[0];
    return { target: null, external: ['std', 'core', 'alloc', 'self'].includes(crate) ? undefined : crate };
  }

  private resolveJvm(spec: string): Resolution {
    const rel = spec.replace(/\./g, '/');
    const base = rel.split('/').pop()!;
    const hit = [...(this.byBase.get(`${base}.java`) ?? []), ...(this.byBase.get(`${base}.kt`) ?? [])].find((p) => p.includes(rel));
    if (hit) return { target: hit };
    const stdlib = spec.startsWith('java.') || spec.startsWith('javax.') || spec.startsWith('kotlin.');
    return { target: null, external: stdlib ? undefined : spec.split('.').slice(0, 2).join('.') };
  }

  /** Ruby, PHP, C and C++: a path relative to the importing file (with common extensions), else any file of that name. */
  private resolveByPath(dir: string, spec: string): Resolution {
    const rel = path.posix.normalize(path.posix.join(dir, spec));
    const target = [rel, `${rel}.rb`, `${rel}.php`].find((c) => this.all.has(c)) ?? this.byBase.get(path.posix.basename(spec))?.[0] ?? null;
    return { target };
  }
}

export function buildImportGraph(
  files: { path: string; lang: string | null }[],
  facts: Map<string, FileFacts>,
  manifests: Map<string, string>,
  /** tsconfig/jsconfig files by path: their `paths` and `baseUrl` resolve aliased imports. */
  tsconfigs: Map<string, string> = new Map(),
): ImportGraph {
  const resolver = new ImportResolver(files, manifests, tsconfigs);
  const edges: ResolvedEdge[] = [];
  const external = new Map<string, Set<string>>();
  const resolved = new Map<string, string>();

  for (const f of files) {
    const fx = facts.get(f.path);
    if (!fx) continue;
    const seen = new Set<string>();
    for (const imp of fx.imports) {
      const { target, external: pkg } = resolver.resolve(f.path, f.lang ?? '', imp.spec);
      if (pkg) (external.get(f.path) ?? external.set(f.path, new Set()).get(f.path)!).add(pkg);
      if (!target || target === f.path) continue;
      resolved.set(importKey(f.path, imp.spec), target);
      if (seen.has(target)) continue;
      seen.add(target);
      edges.push({ from: f.path, to: target, line: imp.line, kind: 'import' });
    }
  }
  return { edges, external, resolved };
}

interface AliasConfig {
  dir: string;
  /** What `paths` targets and `baseUrl` imports are relative to. */
  base: string;
  paths: [string, string[]][];
  hasBaseUrl: boolean;
}

/** One tsconfig/jsconfig as data; null when it sets neither `paths` nor `baseUrl`. */
function readAliasConfig(p: string, text: string): AliasConfig | null {
  const { config } = ts.parseConfigFileTextToJson(p, text);
  const co = config?.compilerOptions;
  if (!co || typeof co !== 'object') return null;
  const dir = path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p);
  const baseUrl = typeof co.baseUrl === 'string' ? co.baseUrl : null;
  const paths = co.paths && typeof co.paths === 'object' ? Object.entries(co.paths).filter((e): e is [string, string[]] => Array.isArray(e[1])) : [];
  if (!paths.length && !baseUrl) return null;
  return { dir, base: path.posix.normalize(path.posix.join(dir || '.', baseUrl ?? '.')), paths, hasBaseUrl: Boolean(baseUrl) };
}

/** What `*` stood for when `spec` matches a `paths` pattern ('' for a pattern without `*`), or null when it does not match. */
function captureWildcard(pattern: string, spec: string): string | null {
  const star = pattern.indexOf('*');
  if (star < 0) return pattern === spec ? '' : null;
  const matches = spec.startsWith(pattern.slice(0, star)) && spec.endsWith(pattern.slice(star + 1)) && spec.length >= pattern.length - 1;
  return matches ? spec.slice(star, spec.length - (pattern.length - star - 1)) : null;
}

const cleanPath = (p: string) => path.posix.normalize(p).replace(/^\.\//, '');

/** The `paths` patterns first (each pattern's targets in order), then `baseUrl`. */
function resolveWithConfig(c: AliasConfig, spec: string, tryJs: (p: string) => string | null): string | null {
  for (const [pattern, targets] of c.paths) {
    const captured = captureWildcard(pattern, spec);
    if (captured == null) continue;
    for (const t of targets) {
      if (typeof t !== 'string') continue;
      const hit = tryJs(cleanPath(path.posix.join(c.base, t.replace('*', captured))));
      if (hit) return hit;
    }
  }
  return c.hasBaseUrl ? tryJs(cleanPath(path.posix.join(c.base, spec))) : null;
}

/**
 * Aliased imports from tsconfig/jsconfig `compilerOptions.paths` and `baseUrl`. Config files are
 * parsed as data; `extends` is not followed. The config nearest to the importing file wins.
 */
function jsAliasResolver(tsconfigs: Map<string, string>, tryJs: (p: string) => string | null) {
  const cfgs = [...tsconfigs].flatMap(([p, text]) => readAliasConfig(p, text) ?? []);
  if (!cfgs.length) return () => null;
  const inside = (file: string, dir: string) => !dir || file.startsWith(`${dir}/`);
  return (from: string, spec: string): string | null => {
    // Only configs that govern the importing file (a package's tsconfig does not apply to its siblings), nearest first.
    const ordered = cfgs.filter((c) => inside(from, c.dir)).sort((a, b) => b.dir.length - a.dir.length);
    for (const c of ordered) {
      const hit = resolveWithConfig(c, spec, tryJs);
      if (hit) return hit;
    }
    return null;
  };
}

/** Imports of a package that lives in this repository (a workspace), by its package.json `name`. */
function workspaceResolver(manifests: Map<string, string>, tryJs: (p: string) => string | null) {
  const pkgs = new Map<string, { dir: string; json: any }>();
  for (const [p, text] of manifests) {
    if (path.posix.basename(p) !== 'package.json') continue;
    try {
      const json = JSON.parse(text);
      if (typeof json?.name === 'string') pkgs.set(json.name, { dir: path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p), json });
    } catch {
      /* malformed */
    }
  }
  if (!pkgs.size) return () => null;
  const join = (dir: string, rel: string) => path.posix.normalize(path.posix.join(dir || '.', rel)).replace(/^\.\//, '');
  const toSource = (rel: string) => rel.replace(/^(\.\/)?(dist|lib|build|out)\//, 'src/').replace(/\.d\.ts$|\.(c|m)?js$/, '');
  return (spec: string): string | null => {
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    const pkg = pkgs.get(name);
    if (!pkg) return null;
    const sub = spec.slice(name.length).replace(/^\//, '');
    if (sub) return tryJs(join(pkg.dir, sub)) ?? tryJs(join(pkg.dir, `src/${sub}`));
    const j = pkg.json;
    const exp = typeof j.exports === 'string' ? j.exports : j.exports?.['.'];
    const fields = [j.source, j.types, j.typings, j.module, j.main, typeof exp === 'string' ? exp : exp?.import, exp?.types, exp?.default, exp?.require].filter(
      (x): x is string => typeof x === 'string',
    );
    for (const fld of fields) {
      const hit = tryJs(join(pkg.dir, fld)) ?? tryJs(join(pkg.dir, toSource(fld)));
      if (hit) return hit;
    }
    return tryJs(join(pkg.dir, 'src/index')) ?? tryJs(join(pkg.dir, 'index'));
  };
}

// ---------- Module grouping ----------

export const CONTAINER_DIRS = new Set([
  'src',
  'lib',
  'app',
  'apps',
  'packages',
  'services',
  'internal',
  'pkg',
  'cmd',
  'modules',
  'crates',
  'libs',
  'source',
  'main',
  'java',
  'kotlin',
  'python',
  'go',
]);
const NON_CODE_LANGS = new Set(['markdown', 'mdx', 'text', 'rst', 'json', 'jsonc', 'yaml', 'toml', 'ini', 'xml', 'dotenv', 'html', 'css', 'scss', 'less']);

export interface ModuleGroup {
  id: string; // directory prefix, e.g. "server/src/routes" or "(root)"
  files: string[];
  codeFiles: number;
}

interface FileEntry {
  path: string;
  lang: string | null;
}

/** Files under one directory prefix. */
interface PathGroup {
  prefix: string;
  files: FileEntry[];
}

const TEST_DIR = /(^|\/)(tests?|__tests__|spec)\//;
const isCodeFile = (f: FileEntry) => Boolean(f.lang && !NON_CODE_LANGS.has(f.lang));
/** Code files outside test directories. */
const codeCount = (g: PathGroup) => g.files.filter((f) => isCodeFile(f) && !TEST_DIR.test(f.path)).length;
const anyCodeCount = (g: PathGroup) => g.files.filter(isCodeFile).length;

/** Split files by their next path segment below `prefix`; files directly in it stay under the prefix (or "(root)"). */
function groupAt(items: FileEntry[], prefix: string): PathGroup[] {
  const map = new Map<string, FileEntry[]>();
  for (const f of items) {
    const rest = prefix ? f.path.slice(prefix.length + 1) : f.path;
    const seg = rest.includes('/') ? rest.split('/')[0] : '';
    const key = seg ? (prefix ? `${prefix}/${seg}` : seg) : prefix || '(root)';
    (map.get(key) ?? map.set(key, []).get(key)!).push(f);
  }
  return [...map.entries()].map(([k, v]) => ({ prefix: k, files: v }));
}

/** The subgroups a group should be replaced by, or null: container directories (src/, packages/) always split; big ones when there is room. */
function splitCandidate(g: PathGroup, groupCount: number, target: number): PathGroup[] | null {
  const canSplit = g.prefix !== '(root)' && g.files.some((f) => f.path.slice(g.prefix.length + 1).includes('/'));
  if (!canSplit) return null;
  const sub = groupAt(g.files, g.prefix);
  const subCode = sub.filter((s) => codeCount(s) > 0).length;
  const isContainer = CONTAINER_DIRS.has(g.prefix.split('/').pop()!) && subCode >= 1;
  const tooBig = groupCount < target && subCode >= 2 && codeCount(g) > 3;
  return (isContainer || tooBig) && groupCount - 1 + sub.length <= target + 6 ? sub : null;
}

/** Fold groups without code into the root group (created if needed). */
function foldCodeless(groups: PathGroup[]): ModuleGroup[] {
  const result: ModuleGroup[] = [];
  const misc: string[] = [];
  for (const g of groups) {
    if (anyCodeCount(g) === 0 && g.prefix !== '(root)') misc.push(...g.files.map((f) => f.path));
    else result.push({ id: g.prefix, files: g.files.map((f) => f.path), codeFiles: codeCount(g) || anyCodeCount(g) });
  }
  if (misc.length) {
    const root = result.find((r) => r.id === '(root)');
    if (root) root.files.push(...misc);
    else result.push({ id: '(root)', files: misc, codeFiles: 0 });
  }
  return result;
}

/**
 * Group files into ~8-16 modules by recursively splitting the largest directories.
 * Produces a structure granular enough to diagram but small enough to reason about.
 */
export function groupModules(files: FileEntry[], target = 14): ModuleGroup[] {
  const groups = groupAt(files, '');
  // Descend through container directories like src/ or packages/, largest groups first.
  for (;;) {
    groups.sort((a, b) => codeCount(b) - codeCount(a));
    let split: { index: number; sub: PathGroup[] } | null = null;
    for (let i = 0; i < groups.length && !split; i++) {
      const sub = splitCandidate(groups[i], groups.length, target);
      if (sub) split = { index: i, sub };
    }
    if (!split) break;
    groups.splice(split.index, 1, ...split.sub);
  }
  return foldCodeless(groups).sort((a, b) => b.codeFiles - a.codeFiles);
}

export function moduleOf(groups: ModuleGroup[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const g of groups) for (const f of g.files) m.set(f, g.id);
  return m;
}

export interface ModuleEdge {
  from: string;
  to: string;
  count: number;
  samples: { path: string; line: number; target: string }[];
}

export function moduleEdges(edges: ResolvedEdge[], fileToModule: Map<string, string>): ModuleEdge[] {
  const map = new Map<string, ModuleEdge>();
  for (const e of edges) {
    const a = fileToModule.get(e.from);
    const b = fileToModule.get(e.to);
    if (!a || !b || a === b) continue;
    const k = `${a}\u0000${b}`;
    const me = map.get(k) ?? map.set(k, { from: a, to: b, count: 0, samples: [] }).get(k)!;
    me.count++;
    if (me.samples.length < 5) me.samples.push({ path: e.from, line: e.line, target: e.to });
  }
  return [...map.values()].sort((x, y) => y.count - x.count);
}

/** In-degree centrality used to prioritize files for LLM summarization. */
export function centrality(edges: ResolvedEdge[]): Map<string, number> {
  const c = new Map<string, number>();
  for (const e of edges) {
    c.set(e.to, (c.get(e.to) ?? 0) + 2);
    c.set(e.from, (c.get(e.from) ?? 0) + 1);
  }
  return c;
}
