import path from 'node:path';
import type { CodeIndex, Confidence, Occurrence, ResolvedTarget } from './code/index.js';
import type { ImportGraph } from './graph.js';
import { importKey } from './graph.js';
import type { FileFacts, SymbolRef } from './parse.js';
import { enclosingSymbol } from './parse.js';

/** One use of a known name, resolved (when possible) to its definition. Calls make up the call graph. */
export interface RefRow {
  name: string;
  path: string;
  line: number;
  kind: 'call' | 'import' | 'ref';
  /** Enclosing symbol at the reference site ("Class.method", a route, or null for top level). */
  fromSymbol: string | null;
  /** Definition line of the enclosing symbol: identifies the caller exactly. */
  fromLine: number | null;
  /** Definition file, or `pkg:<name>` for an external package. */
  targetPath: string | null;
  targetLine: number | null;
  /** Qualified name of the definition ("Class.method"), or "binding.member" for a package call. */
  targetSymbol: string | null;
  confidence: Confidence;
}

interface Binding {
  local: string;
  imported: string; // 'default' | '*' | exported name
  spec: string;
  line: number;
}

const JS = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte', 'astro']);
const CODE_LANGS = new Set([...JS, 'python', 'go', 'rust', 'java', 'kotlin', 'ruby', 'php', 'csharp', 'c', 'cpp', 'scala', 'swift']);
const COMMON = new Set(
  'get set id data value key name type args self this props state error err res req next ctx app main init run handle item items result results options config index list map then call apply bind log push length string number boolean object default module exports require import from return new'.split(
    ' ',
  ),
);
/** Receivers that mean "this object". */
const SELF = new Set(['this', 'self', 'Self', 'cls', '$this', 'static', 'super', 'parent']);
const MAX_PER_FILE = 2000;
/** Languages whose imports name packages/namespaces rather than files. */
const NAMESPACE_IMPORTS = new Set(['java', 'kotlin', 'scala', 'csharp', 'php']);
/** Yield to the event loop this often during long synchronous work, so the server keeps answering requests. */
const YIELD_MS = 50;
const CONTAINERS = new Set(['class', 'type', 'module', 'enum']);

/** Languages where `#` starts a comment (and `//` does not). */
const HASH_COMMENT_LANGS = new Set(['python', 'ruby', 'shellscript', 'perl', 'r']);

/** Blanked-out text for a skipped region, and where scanning resumes. */
interface Skipped {
  text: string;
  next: number;
}

function skipLineComment(src: string, i: number): Skipped {
  const end = src.indexOf('\n', i);
  const stop = end < 0 ? src.length : end;
  return { text: ' '.repeat(stop - i), next: stop };
}

function skipBlockComment(src: string, i: number): Skipped {
  const end = src.indexOf('*/', i + 1);
  const stop = end < 0 ? src.length : end;
  return { text: src.slice(i, stop).replace(/[^\n]/g, ' ') + '  ', next: stop + 2 };
}

/** A quoted string. Only template strings and Python triple quotes may span lines; others end at the line break. */
function skipString(src: string, i: number, lang: string | null): Skipped {
  const quote = src[i];
  const triple = lang === 'python' && src.startsWith(quote.repeat(3), i);
  const close = triple ? quote.repeat(3) : quote;
  const multiline = triple || quote === '`';
  const parts = [' '.repeat(close.length)];
  let j = i + close.length;
  while (j < src.length && !src.startsWith(close, j)) {
    if (src[j] === '\\') {
      parts.push(' ');
      j++;
    }
    if (!multiline && src[j] === '\n') return { text: parts.join(''), next: j }; // unterminated: the line break stays
    parts.push(src[j] === '\n' ? '\n' : ' ');
    j++;
  }
  parts.push(' '.repeat(close.length));
  return { text: parts.join(''), next: j + close.length };
}

/** The comment or string that starts at `i`, if any. */
function skipRegion(src: string, i: number, lang: string | null, hashComments: boolean): Skipped | null {
  const c = src[i];
  if (hashComments) {
    if (c === '#') return skipLineComment(src, i);
  } else if (c === '/') {
    if (src[i + 1] === '/') return skipLineComment(src, i);
    if (src[i + 1] === '*') return skipBlockComment(src, i);
  }
  return c === '"' || c === "'" || c === '`' ? skipString(src, i, lang) : null;
}

/** Blank out strings and comments (keeping line structure) so identifiers in them are ignored. */
export function stripNonCode(src: string, lang: string | null): string {
  const hashComments = lang != null && HASH_COMMENT_LANGS.has(lang);
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const skipped = skipRegion(src, i, lang, hashComments);
    out.push(skipped ? skipped.text : src[i]);
    i = skipped ? skipped.next : i + 1;
  }
  return out.join('');
}

const lineAt = (src: string, idx: number) => src.slice(0, idx).split('\n').length;

/** `imp` (or `imp as loc`) as a binding; empty names are skipped. */
function pairBinding(imp: string | undefined, loc: string | undefined, spec: string, line: number): Binding[] {
  return imp ? [{ local: (loc ?? imp).trim(), imported: imp.trim(), spec, line }] : [];
}

/** `import a, * as b, { c, d as e } from 'x'` */
function jsImportBindings(src: string): Binding[] {
  const out: Binding[] = [];
  for (const m of src.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const [, clause, spec] = m;
    const line = lineAt(src, m.index!);
    const def = clause.match(/^([A-Za-z_$][\w$]*)/);
    if (def && def[1] !== 'type') out.push({ local: def[1], imported: 'default', spec, line });
    const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (ns) out.push({ local: ns[1], imported: '*', spec, line });
    const named = clause.match(/\{([^}]*)\}/);
    for (const part of named ? named[1].split(',') : []) {
      const [imp, loc] = part
        .replace(/\btype\s+/, '')
        .trim()
        .split(/\s+as\s+/);
      out.push(...pairBinding(imp, loc, spec, line));
    }
  }
  return out;
}

/** `const a = require('x')` / `const { a, b: c } = require('x')` */
function jsRequireBindings(src: string): Binding[] {
  const out: Binding[] = [];
  for (const m of src.matchAll(/(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const [, target, spec] = m;
    const line = lineAt(src, m.index!);
    if (!target.startsWith('{')) {
      out.push({ local: target, imported: 'default', spec, line });
      continue;
    }
    for (const part of target.slice(1, -1).split(',')) {
      const [imp, loc] = part.trim().split(/\s*:\s*/);
      out.push(...pairBinding(imp, loc, spec, line));
    }
  }
  return out;
}

/** `from m import a, b as c` / `import m.x as y` on one line. */
function pythonLineBindings(text: string, line: number): Binding[] {
  const from = text.match(/^\s*from\s+([.\w]+)\s+import\s+\(?([^)#]+)/);
  if (from) {
    return from[2].split(',').flatMap((part) => {
      const [imp, loc] = part.trim().split(/\s+as\s+/);
      return imp === '*' ? [] : pairBinding(imp, loc, from[1], line);
    });
  }
  const plain = text.match(/^\s*import\s+([\w.]+)(?:\s+as\s+(\w+))?/);
  return plain ? [{ local: plain[2] ?? plain[1].split('.')[0], imported: '*', spec: plain[1], line }] : [];
}

/** Import bindings for languages without a parser here (regex; JS and Python are normally parsed). */
export function regexBindings(src: string, lang: string): Binding[] {
  if (JS.has(lang)) return [...jsImportBindings(src), ...jsRequireBindings(src)];
  if (lang === 'python') return src.split('\n').flatMap((text, i) => pythonLineBindings(text, i + 1));
  return [];
}

/** Identifier uses found by tokenizing (no parser for this language). */
function regexOccurrences(content: string, lang: string, fx: FileFacts, bindings: Binding[], known: (n: string, r?: string | null) => boolean): Occurrence[] {
  const importLines = new Set([...fx.imports.map((i) => i.line), ...bindings.map((b) => b.line)]);
  const defLines = new Set(fx.symbols.map((s) => `${s.name}:${s.line}`));
  const code = stripNonCode(content, lang).split('\n');
  const out: Occurrence[] = [];
  for (let i = 0; i < code.length && out.length < MAX_PER_FILE * 2; i++) {
    const l = code[i];
    if (l.length > 1500) continue;
    for (const m of l.matchAll(/[A-Za-z_$][\w$]*/g)) {
      const name = m[0];
      const line = i + 1;
      if (defLines.has(`${name}:${line}`)) continue;
      const before = l.slice(0, m.index!);
      const after = l.slice(m.index! + name.length);
      const recv = /([A-Za-z_$][\w$]*)\s*(?:\.|::|->)\s*$/.exec(before);
      const viaDot = /(?:\.|::|->)\s*$/.test(before) && !/\.\.\.\s*$/.test(before);
      const receiver = viaDot ? (recv?.[1] ?? '?') : null;
      if (!known(name, receiver)) continue;
      const kind: Occurrence['kind'] = importLines.has(line)
        ? 'import'
        : /^\s*\(/.test(after) || /\bnew\s+$/.test(before) || /^\s*`/.test(after)
          ? 'call'
          : 'ref';
      out.push({ name, line, kind, receiver });
    }
  }
  return out;
}

const qualified = (s: SymbolRef) => (s.parent ? `${s.parent}.${s.name}` : s.name);

interface Def {
  path: string;
  sym: SymbolRef;
}

/** Repository-wide lookups shared by every file's resolver. */
interface RepoContext {
  graph: ImportGraph;
  code?: CodeIndex;
  /** Definitions by name. */
  defs: Map<string, Def[]>;
  /** Non-route symbols per file. */
  fileSyms: Map<string, SymbolRef[]>;
  langOf: Map<string, string | null>;
  /** Same-language files per directory: a Go package is a directory. */
  dirFiles: Map<string, string[]>;
  tooCommon(name: string): boolean;
  /** Classes by name (for `Foo.bar()` and base classes). */
  classDefs(name: string): Def[];
  /** A member of a class, looking through its base classes. */
  memberOf(classPath: string, className: string, name: string, seen?: Set<string>): Def | null;
}

function buildContext(files: { path: string; lang: string | null }[], facts: Map<string, FileFacts>, graph: ImportGraph, code?: CodeIndex): RepoContext {
  const defs = new Map<string, Def[]>();
  const fileSyms = new Map<string, SymbolRef[]>();
  const langOf = new Map<string, string | null>();
  const dirFiles = new Map<string, string[]>();
  for (const f of files) {
    langOf.set(f.path, f.lang);
    const syms = (facts.get(f.path)?.symbols ?? []).filter((s) => s.kind !== 'route');
    fileSyms.set(f.path, syms);
    for (const s of syms) (defs.get(s.name) ?? defs.set(s.name, []).get(s.name)!).push({ path: f.path, sym: s });
    const d = path.posix.dirname(f.path);
    (dirFiles.get(d) ?? dirFiles.set(d, []).get(d)!).push(f.path);
  }
  const classDefs = (name: string) => (defs.get(name) ?? []).filter((d) => CONTAINERS.has(d.sym.kind));
  const memberOf = (classPath: string, className: string, name: string, seen = new Set<string>()): Def | null => {
    const key = `${classPath}:${className}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const hit = fileSyms.get(classPath)?.find((s) => s.name === name && s.parent === className);
    if (hit) return { path: classPath, sym: hit };
    // Inherited: look in base classes named in the class header.
    for (const base of code?.facts.get(classPath)?.supers?.[className] ?? []) {
      const own = fileSyms.get(classPath)?.find((s) => s.name === base && CONTAINERS.has(s.kind));
      const cands = own ? [{ path: classPath, sym: own }] : classDefs(base);
      for (const c of cands.slice(0, 3)) {
        const m = memberOf(c.path, c.sym.name, name, seen);
        if (m) return m;
      }
    }
    return null;
  };
  const tooCommon = (name: string) => COMMON.has(name) || name.length < 3 || (defs.get(name)?.length ?? 0) > 15;
  return { graph, code, defs, fileSyms, langOf, dirFiles, tooCommon, classDefs, memberOf };
}

const rootOf = (r: string) => /^[\w$]+/.exec(r)?.[0] ?? r;

/** Resolves the identifier uses of one file. Each strategy returns null to let the next, weaker one try. */
class FileResolver {
  readonly byLocal: Map<string, Binding>;
  private readonly own: SymbolRef[];
  private readonly ownDefs = new Map<string, SymbolRef>();

  constructor(
    private readonly ctx: RepoContext,
    private readonly filePath: string,
    private readonly lang: string,
    bindings: Binding[],
  ) {
    this.byLocal = new Map(bindings.map((b) => [b.local, b]));
    this.own = ctx.fileSyms.get(filePath) ?? [];
    for (const s of this.own) if (!s.parent && !this.ownDefs.has(s.name)) this.ownDefs.set(s.name, s);
    for (const s of this.own) if (!this.ownDefs.has(s.name)) this.ownDefs.set(s.name, s);
  }

  /** Is this name worth resolving at all (a repository definition, or something imported)? */
  known = (name: string, receiver?: string | null): boolean =>
    this.ctx.defs.has(name) || this.byLocal.has(name) || (receiver != null && receiver !== '?' && this.byLocal.has(rootOf(receiver)));

  resolve(o: Occurrence): ResolvedTarget | null {
    const recv = o.receiver ?? null;
    let hit: ResolvedTarget | null = null;
    if (recv == null || o.kind === 'import') hit = this.resolveBare(o);
    else if (recv !== '?') hit = this.resolveMember(o, recv);
    return hit ?? this.resolveByName(o, recv);
  }

  private at(p: string, s: SymbolRef, confidence: Confidence): ResolvedTarget {
    return { path: p, line: s.line, symbol: qualified(s), confidence };
  }

  private findIn(paths: string[], name: string, parent?: string): Def | null {
    for (const p of paths) {
      const s = this.ctx.fileSyms.get(p)?.find((x) => x.name === name && (parent === undefined || x.parent === parent));
      if (s) return { path: p, sym: s };
    }
    return null;
  }

  /** Files a binding's import brings in: the target, or for Go its whole package directory. */
  private bindingFiles(b: Binding): string[] | null {
    const target = this.ctx.graph.resolved.get(importKey(this.filePath, b.spec));
    if (!target) return null;
    if (this.ctx.langOf.get(target) === 'go' || this.lang === 'go') {
      return (this.ctx.dirFiles.get(path.posix.dirname(target)) ?? [target]).filter((p) => p.endsWith('.go'));
    }
    return [target];
  }

  private external(b: Binding, symbol: string): ResolvedTarget | null {
    if (b.spec.startsWith('.') || b.spec.startsWith('crate::') || b.spec.startsWith('super::')) return null;
    // Java/Kotlin/C#/PHP/Scala imports name packages, not files: an import the graph could not place
    // (a Kotlin top-level function, a Java static import) may still be the repository's own definition.
    if (NAMESPACE_IMPORTS.has(this.lang) && this.ctx.defs.has(b.imported)) return null;
    return { path: `pkg:${pkgName(b.spec, this.lang)}`, line: null, symbol, confidence: 'external' };
  }

  /** A plain name: a definition in this file, or something imported. */
  private resolveBare(o: Occurrence): ResolvedTarget | null {
    const s = this.ownDefs.get(o.name);
    if (s && o.kind !== 'import') return this.at(this.filePath, s, 'local');
    const b = this.byLocal.get(o.name);
    const viaImport = b ? this.resolveImported(b) : null;
    if (viaImport) return viaImport;
    return s ? this.at(this.filePath, s, 'local') : null;
  }

  /** The target of a bound name: the imported definition, the module itself, or an external package. */
  private resolveImported(b: Binding): ResolvedTarget | null {
    const files = this.bindingFiles(b);
    if (!files) return this.external(b, b.imported === 'default' || b.imported === '*' ? b.local : b.imported);
    const want = b.imported === 'default' || b.imported === '*' ? null : b.imported;
    const hit = want ? this.findIn(files, want) : null;
    if (hit) return this.at(hit.path, hit.sym, 'import');
    // A default import is most likely the module's main export; a namespace import is the module itself.
    const first = b.imported === 'default' ? ((this.ctx.fileSyms.get(files[0]) ?? []).find((x) => x.exported) ?? null) : null;
    return { path: files[0], line: first?.line ?? 1, symbol: first ? qualified(first) : null, confidence: 'import' };
  }

  /** `recv.name`: this/self, an imported module or package, or a class defined in the repository. */
  private resolveMember(o: Occurrence, recv: string): ResolvedTarget | null {
    if (SELF.has(recv)) {
      const hit = this.resolveSelf(o);
      if (hit) return hit;
    }
    return this.resolveViaImport(o.name, recv) ?? this.resolveStatic(o.name, recv);
  }

  private resolveSelf(o: Occurrence): ResolvedTarget | null {
    const enc = enclosingSymbol(this.own, o.line);
    const cls = enc && CONTAINERS.has(enc.kind) ? enc.name : enc?.parent;
    const m = cls ? this.ctx.memberOf(this.filePath, cls, o.name) : null;
    return m ? this.at(m.path, m.sym, 'member') : null;
  }

  private resolveViaImport(name: string, recv: string): ResolvedTarget | null {
    const root = rootOf(recv);
    const b = this.byLocal.get(root);
    if (!b) return null;
    const files = this.bindingFiles(b);
    if (root !== recv) return files ? null : this.external(b, `${root}.${name}`);
    if (!files) return this.external(b, `${root}.${name}`);
    // `ns.fn()` / `pkg.Fn()` / `from app import models; models.fn()` (the import is the module),
    // or `Foo.bar()` on an imported definition, which must own `bar`: no other `bar` is guessed.
    const isDef =
      b.imported !== '*' && b.imported !== 'default' && files.some((p) => this.ctx.fileSyms.get(p)?.some((x) => x.name === b.imported && !x.parent));
    const hit = isDef ? this.findIn(files, name, b.imported) : this.findIn(files, name);
    return hit ? this.at(hit.path, hit.sym, 'import') : null;
  }

  /** `Foo.bar()` / `Foo::bar()` on a class defined in the repository. */
  private resolveStatic(name: string, recv: string): ResolvedTarget | null {
    if (!/^[A-Z][\w$]*$/.test(recv)) return null;
    const owner = this.ownDefs.get(recv);
    const classes = owner && CONTAINERS.has(owner.kind) ? [{ path: this.filePath, sym: owner }] : this.ctx.classDefs(recv);
    if (classes.length !== 1) return null;
    const m = this.ctx.memberOf(classes[0].path, recv, name);
    return m ? this.at(m.path, m.sym, 'member') : null;
  }

  /** Repository-wide by name: the weakest evidence. */
  private resolveByName(o: Occurrence, recv: string | null): ResolvedTarget | null {
    const { name } = o;
    const cands = this.ctx.defs.get(name);
    if (!cands || this.ctx.tooCommon(name)) return null;
    const viaDot = recv != null;
    // `x.name()` on an unknown receiver can only be a method (module members were resolved through bindings
    // above); a property read (`x.name`) is too weak to guess at.
    if (viaDot && o.kind !== 'call') return null;
    const pool = viaDot ? cands.filter((c) => c.sym.kind === 'method') : cands;
    if (!pool.length) return null;
    if (pool.length === 1) return this.at(pool[0].path, pool[0].sym, viaDot ? 'name-only' : 'unique');
    const dir = path.posix.dirname(this.filePath);
    // Prefer a class named like the receiver (`repo.load()` -> Repo.load), then the nearest directory.
    const hint = recv ? rootOf(recv).toLowerCase().replace(/^_+/, '') : '';
    const named = (c: Def) => Number(Boolean(hint && c.sym.parent && c.sym.parent.toLowerCase().includes(hint)));
    const best = [...pool].sort((a, b) => named(b) - named(a) || common(b.path, dir) - common(a.path, dir))[0];
    return this.at(best.path, best.sym, 'name-only');
  }
}

/** Turn one file's occurrences into rows: resolved, de-duplicated and capped. */
function collectRows(f: { path: string }, fx: FileFacts, occurrences: Occurrence[], resolver: FileResolver): RefRow[] {
  const rows: RefRow[] = [];
  const seen = new Set<string>();
  for (const o of occurrences) {
    if (rows.length >= MAX_PER_FILE) break;
    if (o.target === null) continue; // the parser knows this is not a repository symbol
    const r = o.target ?? resolver.resolve(o);
    if (!r) continue;
    // Package member reads (`metav1.ObjectMeta`, `os.environ`) add rows, not facts: keep package calls and imports.
    if (r.confidence === 'external' && o.kind === 'ref' && o.receiver) continue;
    const k = `${o.name}|${o.line}|${o.kind}|${r.path}|${r.line}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const enc = enclosingSymbol(fx.symbols, o.line);
    const self = enc && enc.name === o.name && enc.line === o.line;
    rows.push({
      name: o.name,
      path: f.path,
      line: o.line,
      kind: o.kind,
      fromSymbol: enc && !self ? qualified(enc) : null,
      fromLine: enc && !self ? enc.line : null,
      targetPath: r.path,
      targetLine: r.line,
      targetSymbol: r.symbol,
      confidence: r.confidence,
    });
  }
  return rows;
}

/**
 * Resolve every identifier use to its definition. Parser results come first: the TypeScript checker's
 * answer when it has one, then (for every language) import bindings, the receiver (`this.x()`,
 * `pkg.Fn()`, `Foo.bar()`), definitions in the same file, and finally repository-wide names.
 */
export async function buildRefs(
  files: { path: string; lang: string | null; content: string }[],
  facts: Map<string, FileFacts>,
  graph: ImportGraph,
  code?: CodeIndex,
): Promise<RefRow[]> {
  code?.prepare(graph);
  const ctx = buildContext(files, facts, graph, code);
  const rows: RefRow[] = [];
  let lastYield = Date.now();
  for (const f of files) {
    if (Date.now() - lastYield > YIELD_MS) {
      await new Promise((r) => setImmediate(r));
      lastYield = Date.now();
    }
    const fx = facts.get(f.path);
    if (!fx || !f.lang || !CODE_LANGS.has(f.lang)) continue;
    const bindings: Binding[] = code?.facts.get(f.path)?.bindings ?? regexBindings(f.content, f.lang);
    const resolver = new FileResolver(ctx, f.path, f.lang, bindings);
    const occurrences = (await code?.occurrences(f, resolver.known)) ?? regexOccurrences(f.content, f.lang, fx, bindings, resolver.known);
    rows.push(...collectRows(f, fx, occurrences, resolver));
  }
  return rows;
}

function pkgName(spec: string, lang: string): string {
  if (JS.has(lang)) {
    if (spec.startsWith('node:')) return spec;
    const parts = spec.split('/');
    return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  }
  if (lang === 'python') return spec.split('.')[0];
  if (lang === 'go') return spec.split('/').slice(0, 3).join('/');
  if (lang === 'rust') return spec.split('::')[0];
  if (lang === 'java' || lang === 'kotlin' || lang === 'scala') return spec.split('.').slice(0, 2).join('.');
  if (lang === 'php') return spec.split('\\').slice(0, 2).join('\\');
  return spec;
}

function common(a: string, dir: string): number {
  const x = a.split('/');
  const y = dir.split('/');
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}
