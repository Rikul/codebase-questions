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

/** Blank out strings and comments (keeping line structure) so identifiers in them are ignored. */
export function stripNonCode(src: string, lang: string | null): string {
  const out: string[] = [];
  const hashComments = lang === 'python' || lang === 'ruby' || lang === 'shellscript' || lang === 'perl' || lang === 'r';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (!hashComments && c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') (out.push(' '), i++);
    } else if (!hashComments && c === '/' && d === '*') {
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) (out.push(src[i] === '\n' ? '\n' : ' '), i++);
      out.push('  ');
      i += 2;
    } else if (hashComments && c === '#') {
      while (i < n && src[i] !== '\n') (out.push(' '), i++);
    } else if (c === '"' || c === "'" || c === '`') {
      const triple = lang === 'python' && src.startsWith(c.repeat(3), i);
      const close = triple ? c.repeat(3) : c;
      out.push(' '.repeat(close.length));
      i += close.length;
      while (i < n && !src.startsWith(close, i)) {
        if (src[i] === '\\') {
          out.push(' ');
          i++;
        }
        if (!triple && c !== '`' && src[i] === '\n') break; // unterminated string
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      out.push(' '.repeat(close.length));
      i += close.length;
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join('');
}

/** Import bindings for languages without a parser here (regex; JS and Python are normally parsed). */
function regexBindings(src: string, lang: string): Binding[] {
  const out: Binding[] = [];
  const lineOf = (idx: number) => src.slice(0, idx).split('\n').length;
  if (JS.has(lang)) {
    for (const m of src.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
      const clause = m[1];
      const line = lineOf(m.index!);
      const def = clause.match(/^([A-Za-z_$][\w$]*)/);
      if (def && def[1] !== 'type') out.push({ local: def[1], imported: 'default', spec: m[2], line });
      const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (ns) out.push({ local: ns[1], imported: '*', spec: m[2], line });
      const named = clause.match(/\{([^}]*)\}/);
      if (named)
        for (const part of named[1].split(',')) {
          const [imp, loc] = part
            .replace(/\btype\s+/, '')
            .trim()
            .split(/\s+as\s+/);
          if (imp) out.push({ local: (loc ?? imp).trim(), imported: imp.trim(), spec: m[2], line });
        }
    }
    for (const m of src.matchAll(/(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const line = lineOf(m.index!);
      if (m[1].startsWith('{')) {
        for (const part of m[1].slice(1, -1).split(',')) {
          const [imp, loc] = part.trim().split(/\s*:\s*/);
          if (imp) out.push({ local: (loc ?? imp).trim(), imported: imp.trim(), spec: m[2], line });
        }
      } else out.push({ local: m[1], imported: 'default', spec: m[2], line });
    }
  } else if (lang === 'python') {
    src.split('\n').forEach((l, i) => {
      let m = l.match(/^\s*from\s+([.\w]+)\s+import\s+\(?([^)#]+)/);
      if (m) {
        for (const part of m[2].split(',')) {
          const [imp, loc] = part.trim().split(/\s+as\s+/);
          if (imp && imp !== '*') out.push({ local: (loc ?? imp).trim(), imported: imp.trim(), spec: m[1], line: i + 1 });
        }
        return;
      }
      m = l.match(/^\s*import\s+([\w.]+)(?:\s+as\s+(\w+))?/);
      if (m) out.push({ local: m[2] ?? m[1].split('.')[0], imported: '*', spec: m[1], line: i + 1 });
    });
  }
  return out;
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
  // Repo-wide definitions by name.
  const defs = new Map<string, { path: string; sym: SymbolRef }[]>();
  const fileSyms = new Map<string, SymbolRef[]>();
  const langOf = new Map<string, string | null>();
  for (const f of files) {
    langOf.set(f.path, f.lang);
    const syms = (facts.get(f.path)?.symbols ?? []).filter((s) => s.kind !== 'route');
    fileSyms.set(f.path, syms);
    for (const s of syms) (defs.get(s.name) ?? defs.set(s.name, []).get(s.name)!).push({ path: f.path, sym: s });
  }
  const tooCommon = (name: string) => COMMON.has(name) || name.length < 3 || (defs.get(name)?.length ?? 0) > 15;
  // Same-language files per directory: a Go package is a directory.
  const dirFiles = new Map<string, string[]>();
  for (const f of files) {
    const d = path.posix.dirname(f.path);
    (dirFiles.get(d) ?? dirFiles.set(d, []).get(d)!).push(f.path);
  }
  /** Classes by name (for `Foo.bar()` and base classes). */
  const classDefs = (name: string) => (defs.get(name) ?? []).filter((d) => CONTAINERS.has(d.sym.kind));
  const memberOf = (classPath: string, className: string, name: string, seen = new Set<string>()): { path: string; sym: SymbolRef } | null => {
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

  const rows: RefRow[] = [];
  let lastYield = Date.now();
  for (const f of files) {
    if (Date.now() - lastYield > YIELD_MS) {
      await new Promise((r) => setImmediate(r));
      lastYield = Date.now();
    }
    const fx = facts.get(f.path);
    if (!fx || !f.lang || !CODE_LANGS.has(f.lang)) continue;
    const parsed = code?.facts.get(f.path);
    const bindings: Binding[] = parsed ? parsed.bindings : regexBindings(f.content, f.lang);
    const byLocal = new Map(bindings.map((b) => [b.local, b]));
    const own = fileSyms.get(f.path) ?? [];
    const ownDefs = new Map<string, SymbolRef>();
    for (const s of own) if (!s.parent && !ownDefs.has(s.name)) ownDefs.set(s.name, s);
    for (const s of own) if (!ownDefs.has(s.name)) ownDefs.set(s.name, s);
    const rootOf = (r: string) => /^[\w$]+/.exec(r)?.[0] ?? r;
    const known = (name: string, receiver?: string | null) =>
      defs.has(name) || byLocal.has(name) || (receiver != null && receiver !== '?' && byLocal.has(rootOf(receiver)));

    const at = (p: string, s: SymbolRef, confidence: Confidence): ResolvedTarget => ({ path: p, line: s.line, symbol: qualified(s), confidence });
    const findIn = (paths: string[], name: string, parent?: string) => {
      for (const p of paths) {
        const s = fileSyms.get(p)?.find((x) => x.name === name && (parent === undefined || x.parent === parent));
        if (s) return { path: p, sym: s };
      }
      return null;
    };
    /** Files a binding's import brings in: the target, or for Go its whole package directory. */
    const bindingFiles = (b: Binding): string[] | null => {
      const target = graph.resolved.get(importKey(f.path, b.spec));
      if (!target) return null;
      if (langOf.get(target) === 'go' || f.lang === 'go') return (dirFiles.get(path.posix.dirname(target)) ?? [target]).filter((p) => p.endsWith('.go'));
      return [target];
    };
    const external = (b: Binding, symbol: string): ResolvedTarget | null => {
      if (b.spec.startsWith('.') || b.spec.startsWith('crate::') || b.spec.startsWith('super::')) return null;
      // Java/Kotlin/C#/PHP/Scala imports name packages, not files: an import the graph could not place
      // (a Kotlin top-level function, a Java static import) may still be the repository's own definition.
      if (NAMESPACE_IMPORTS.has(f.lang!) && defs.has(b.imported)) return null;
      return { path: `pkg:${pkgName(b.spec, f.lang!)}`, line: null, symbol, confidence: 'external' };
    };

    const resolve = (o: Occurrence): ResolvedTarget | null => {
      const { name } = o;
      const recv = o.receiver ?? null;
      if (recv == null || o.kind === 'import') {
        const s = ownDefs.get(name);
        if (s && o.kind !== 'import') return at(f.path, s, 'local');
        const b = byLocal.get(name);
        if (b) {
          const files = bindingFiles(b);
          if (files) {
            const want = b.imported === 'default' || b.imported === '*' ? null : b.imported;
            const hit = want ? findIn(files, want) : null;
            if (hit) return at(hit.path, hit.sym, 'import');
            // A default import is most likely the module's main export; a namespace import is the module itself.
            const first = b.imported === 'default' ? ((fileSyms.get(files[0]) ?? []).find((x) => x.exported) ?? null) : null;
            return { path: files[0], line: first?.line ?? 1, symbol: first ? qualified(first) : null, confidence: 'import' };
          }
          const ext = external(b, b.imported === 'default' || b.imported === '*' ? b.local : b.imported);
          if (ext) return ext;
        }
        if (s) return at(f.path, s, 'local');
      } else if (recv !== '?') {
        if (SELF.has(recv)) {
          const enc = enclosingSymbol(own, o.line);
          const cls = enc && CONTAINERS.has(enc.kind) ? enc.name : enc?.parent;
          if (cls) {
            const m = memberOf(f.path, cls, name);
            if (m) return at(m.path, m.sym, 'member');
          }
        }
        const root = rootOf(recv);
        const b = byLocal.get(root);
        if (b && root === recv) {
          const files = bindingFiles(b);
          if (files) {
            // `ns.fn()` / `pkg.Fn()` / `from app import models; models.fn()` (the import is the module),
            // or `Foo.bar()` on an imported definition, which must own `bar`: no other `bar` is guessed.
            const isDef = b.imported !== '*' && b.imported !== 'default' && files.some((p) => fileSyms.get(p)?.some((x) => x.name === b.imported && !x.parent));
            const hit = isDef ? findIn(files, name, b.imported) : findIn(files, name);
            if (hit) return at(hit.path, hit.sym, 'import');
          } else {
            const ext = external(b, `${root}.${name}`);
            if (ext) return ext;
          }
        } else if (b) {
          const ext = bindingFiles(b) ? null : external(b, `${root}.${name}`);
          if (ext) return ext;
        }
        // `Foo.bar()` / `Foo::bar()` on a class defined in the repository.
        if (/^[A-Z][\w$]*$/.test(recv)) {
          const owner = ownDefs.get(recv);
          const classes = owner && CONTAINERS.has(owner.kind) ? [{ path: f.path, sym: owner }] : classDefs(recv);
          if (classes.length === 1) {
            const m = memberOf(classes[0].path, recv, name);
            if (m) return at(m.path, m.sym, 'member');
          }
        }
      }
      if (!defs.has(name)) return null;
      // Repository-wide by name: the weakest evidence.
      const viaDot = recv != null;
      if (tooCommon(name)) return null;
      const cands = defs.get(name)!;
      // `x.name()` on an unknown receiver can only be a method (module members were resolved through bindings
      // above); a property read (`x.name`) is too weak to guess at.
      if (viaDot && o.kind !== 'call') return null;
      const pool = viaDot ? cands.filter((c) => c.sym.kind === 'method') : cands;
      if (!pool.length) return null;
      if (pool.length === 1) return at(pool[0].path, pool[0].sym, viaDot ? 'name-only' : 'unique');
      const dir = path.posix.dirname(f.path);
      // Prefer a class named like the receiver (`repo.load()` -> Repo.load), then the nearest directory.
      const hint = recv ? rootOf(recv).toLowerCase().replace(/^_+/, '') : '';
      const named = (c: { sym: SymbolRef }) => Number(Boolean(hint && c.sym.parent && c.sym.parent.toLowerCase().includes(hint)));
      const best = [...pool].sort((a, b) => named(b) - named(a) || common(b.path, dir) - common(a.path, dir))[0];
      return at(best.path, best.sym, 'name-only');
    };

    const occurrences = (await code?.occurrences(f, known)) ?? regexOccurrences(f.content, f.lang, fx, bindings, known);
    const seen = new Set<string>();
    let count = 0;
    for (const o of occurrences) {
      if (count >= MAX_PER_FILE) break;
      if (o.target === null) continue; // the parser knows this is not a repository symbol
      const r = o.target ?? resolve(o);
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
      count++;
    }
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
