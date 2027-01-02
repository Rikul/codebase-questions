/**
 * Call graph and flow queries over the statically resolved references (`refs`). Nodes are symbols
 * (`path:line`) or a file's top-level code; edges are call sites. Everything here is computed from
 * the parsers' output: no model is involved.
 */
import { json } from '../db/index.js';
import { parenEnd } from '../ingest/parse.js';
import type { RepoIndex, SymbolRow } from './tools.js';

export interface SymbolNode {
  path: string;
  name: string;
  kind: string;
  line: number;
  endLine: number;
  /** For top-level code: the file is an entry point (it runs at startup). */
  topLevel?: boolean;
}

export interface CallSite {
  path: string;
  line: number;
  kind: string;
  code: string;
}

export interface Caller {
  caller: SymbolNode;
  sites: CallSite[];
  confidence: string;
}

export interface Callee {
  /** A repository symbol, or null for a package. */
  target: SymbolNode | null;
  /** `pkg:<name>` targets. */
  package?: string;
  name: string;
  qualified: string | null;
  kind: string;
  lines: number[];
  confidence: string;
}

const CALLABLE = new Set(['function', 'method', 'route', 'class']);
/** Symbols whose line range holds other symbols' bodies. */
const CONTAINER = new Set(['class', 'type', 'module', 'enum']);
/** Confidence order, most certain first. */
/** Constructors that are ordinary named methods (Python, Ruby, PHP, Kotlin secondary, C++/Java/C# use the class name). */
const CTOR_NAMES = new Set(['__init__', '__new__', '__post_init__', 'initialize', '__construct', 'constructor', 'init']);
/** Functions a program starts at. */
const MAIN_NAMES = new Set(['main', 'Main']);
/** Most reference rows read for one target's callers (most certain first). */
const MAX_CALLER_ROWS = 1000;
/** Most nodes one call path search (or one shared budget) expands. */
export const MAX_EXPANDED = 400;
const RANK: Record<string, number> = { typed: 0, local: 1, member: 2, import: 3, unique: 4, external: 5, 'name-only': 6 };
const label = (n: SymbolNode) => (n.topLevel ? `(top level of ${n.path})` : n.name);
const at = (n: SymbolNode) => (n.topLevel ? n.path : `${n.path}:${n.line}${n.endLine > n.line ? `-${n.endLine}` : ''}`);
export const nodeKey = (n: { path: string; line: number }) => `${n.path}:${n.line}`;

export interface CallPaths {
  paths: string[];
  /** Whether the paths start at a route or entry point, not just at the outermost callers found. */
  rooted: boolean;
  /** The search stopped at its limits, so there may be more paths. */
  cut: boolean;
  note?: string;
}

export class CallGraph {
  private entryFiles: Set<string> | null = null;
  /** Callers already read by path searches: definitions of one file are mostly reached through the same ones. */
  private pathCallers = new Map<string, Caller[]>();
  private handlerKeys: Set<string> | null = null;
  private routeData: { inline: any[]; files: { path: string; routes: any[]; isTest: boolean }[] } | null = null;
  private symCache = new Map<string, SymbolRow[]>();
  private lineCache = new Map<string, string[]>();

  constructor(private ix: RepoIndex) {}

  private get db() {
    return this.ix.db;
  }

  private get repoId() {
    return this.ix.repoId;
  }

  /** A symbol row as a graph node. */
  node(s: SymbolRow): SymbolNode {
    return this.toNode(s);
  }

  private toNode(s: SymbolRow): SymbolNode {
    return { path: s.path, name: s.parent ? `${s.parent}.${s.name}` : s.name, kind: s.kind, line: s.line, endLine: s.endLine };
  }

  /** The symbol a tool call means: "name", "Class.method", or a route ("GET /users/:id", "/users/:id"), optionally in a file. */
  resolve(name: string | undefined, path?: string, line?: number): SymbolNode {
    if (path) {
      const p = this.ix.requireFile(path);
      const s = this.ix.findSymbol(p, name, line);
      if (s) return this.toNode(s);
      if (!name) return { path: p, name: `(top level of ${p})`, kind: 'file', line: 0, endLine: 0, topLevel: true };
    }
    if (!name) throw new Error('Give a symbol name (or a path and line).');
    const route = this.route(name);
    if (route) return route;
    const base = name.split('.').pop()!;
    const parent = name.includes('.') ? name.split('.').slice(-2, -1)[0] : null;
    const file = path ? this.ix.requireFile(path) : null;
    const rows = this.db
      .prepare(
        `SELECT * FROM symbols WHERE repo_id=? AND name=? AND (? IS NULL OR parent=?) AND (? IS NULL OR path=?) ORDER BY exported DESC, length(path) LIMIT 20`,
      )
      .all(this.repoId, base, parent, parent, file, file) as any[];
    if (!rows.length) throw new Error(`No symbol named ${name}${path ? ` in ${path}` : ''}. Use find_definition or list_symbols.`);
    if (rows.length > 1 && !path) {
      const where = rows
        .slice(0, 6)
        .map((r) => `${r.path}:${r.line}`)
        .join(', ');
      if (rows.filter((r) => r.exported).length !== 1) throw new Error(`${name} is defined in ${rows.length} places (${where}). Pass path to choose one.`);
    }
    const r = rows[0];
    return { path: r.path, name: r.parent ? `${r.parent}.${r.name}` : r.name, kind: r.kind, line: r.line, endLine: r.end_line ?? r.line };
  }

  /** A route handler: an inline-handler symbol, a decorated function, or the code at the route line. */
  route(spec: string): SymbolNode | null {
    const m = /^\s*(?:(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|ALL|ANY|USE)\s+)?(\/\S*)\s*$/i.exec(spec);
    if (!m) return null;
    const method = m[1]?.toUpperCase();
    const want = (r: { method: string; path: string }) => r.path === m[2] && (!method || r.method.toUpperCase() === method);
    const { inline: inlines, files } = this.routes();
    const inline = inlines.find((s) => {
      const [meth, ...rest] = String(s.name).split(' ');
      return want({ method: meth, path: rest.join(' ') });
    });
    if (inline) return { path: inline.path, name: inline.name, kind: 'route', line: inline.line, endLine: inline.end_line ?? inline.line };
    for (const f of files) {
      const r = f.routes.find(want);
      if (!r) continue;
      const syms = this.syms(f.path);
      // A decorated handler (`@app.get(...)` then `def handler`) follows its route line.
      const def = syms.find((s) => s.line > r.line && s.line <= r.line + 3 && (s.kind === 'function' || s.kind === 'method') && s.signature?.includes(' → '));
      if (def) return { ...this.toNode(def), name: `${r.method} ${r.path} → ${def.parent ? `${def.parent}.${def.name}` : def.name}` };
      // A registration that names its handler: `router.get('/x', listUsers)`, possibly over several lines.
      this.lineAt(f.path, r.line); // loads the file's lines
      const end = Math.min((parenEnd(this.lineCache.get(f.path) ?? [], r.line - 1) ?? r.line - 1) + 1, r.line + 30);
      const refs = this.db
        .prepare(
          `SELECT target_path, target_line, target_symbol FROM refs WHERE repo_id=? AND path=? AND line BETWEEN ? AND ? AND target_line IS NOT NULL AND target_path NOT LIKE 'pkg:%' ORDER BY line DESC, rowid DESC`,
        )
        .all(this.repoId, f.path, r.line, end) as any[];
      for (const h of refs) {
        const s = this.symbolAt(h.target_path, h.target_line, h.target_symbol);
        if (s.kind === 'function' || s.kind === 'method') return { ...s, name: `${r.method} ${r.path} → ${s.name}` };
      }
    }
    return null;
  }

  /** Route symbols and the files that declare routes, read once per CallGraph. */
  private routes() {
    this.routeData ??= {
      inline: this.db.prepare(`SELECT * FROM symbols WHERE repo_id=? AND kind='route'`).all(this.repoId) as any[],
      files: (this.db.prepare(`SELECT path, meta FROM files WHERE repo_id=? AND meta LIKE '%"routes":[{%' ORDER BY path`).all(this.repoId) as any[]).map(
        (f) => {
          const meta = json<any>(f.meta, {});
          return { path: f.path as string, routes: (meta.routes ?? []) as any[], isTest: Boolean(meta.isTest) };
        },
      ),
    };
    return this.routeData;
  }

  /** Who calls or uses a symbol, grouped by the calling symbol. */
  callers(target: SymbolNode, limit = 40): { callers: Caller[]; total: number; truncated?: boolean } {
    if (target.topLevel) {
      const importers = this.ix.importers(target.path);
      return {
        callers: importers.slice(0, limit).map((i) => ({
          caller: this.topLevel(i.path),
          sites: [{ path: i.path, line: i.line, kind: 'import', code: this.lineAt(i.path, i.line) }],
          confidence: 'import',
        })),
        total: importers.length,
      };
    }
    const rows = this.db
      .prepare(
        `SELECT path, line, kind, from_symbol, from_line, confidence FROM refs WHERE repo_id=? AND target_path=? AND target_line=? AND kind != 'import'
         ORDER BY CASE confidence WHEN 'typed' THEN 0 WHEN 'local' THEN 1 WHEN 'member' THEN 2 WHEN 'import' THEN 3 WHEN 'unique' THEN 4 WHEN 'external' THEN 5 ELSE 6 END, path, line LIMIT ?`,
      )
      .all(this.repoId, target.path, target.line, MAX_CALLER_ROWS) as any[];
    const groups = new Map<string, Caller>();
    for (const r of rows) {
      // A symbol's own definition line and its body's self-references are not callers.
      if (r.path === target.path && r.from_line === target.line && r.kind !== 'call') continue;
      const caller = r.from_line ? this.symbolAt(r.path, r.from_line, r.from_symbol) : this.topLevel(r.path);
      const k = nodeKey(caller);
      const g = groups.get(k) ?? groups.set(k, { caller, sites: [], confidence: r.confidence }).get(k)!;
      if (g.sites.length < 5) g.sites.push({ path: r.path, line: r.line, kind: r.kind, code: this.lineAt(r.path, r.line) });
      if ((RANK[r.confidence] ?? 9) < (RANK[g.confidence] ?? 9)) g.confidence = r.confidence;
    }
    const all = [...groups.values()].sort((a, b) => (RANK[a.confidence] ?? 9) - (RANK[b.confidence] ?? 9) || a.caller.path.localeCompare(b.caller.path));
    // At the row cap the total is a lower bound: a widely used helper is not read in full on every query.
    return { callers: all.slice(0, limit), total: all.length, truncated: rows.length >= MAX_CALLER_ROWS };
  }

  /**
   * What a symbol calls or uses, grouped by target. Packages are leaves. With `constructionOnly`, a
   * class contributes only what runs when it is constructed (its constructor and field initializers,
   * which belong to the class itself), not the bodies of its methods.
   */
  callees(source: SymbolNode, limit = 60, constructionOnly = false): Callee[] {
    const [start, end] = source.topLevel ? [1, 1e9] : [source.line, source.endLine];
    const runs = this.runsIn(source, constructionOnly);
    const rows = this.db
      .prepare(
        `SELECT r.name, r.line, r.kind, r.target_path, r.target_line, r.target_symbol, r.confidence, r.from_line FROM refs r
         WHERE r.repo_id=? AND r.path=? AND r.line BETWEEN ? AND ? AND r.kind != 'import' ORDER BY r.line`,
      )
      .all(this.repoId, source.path, start, end) as any[];
    const groups = new Map<string, Callee>();
    for (const r of rows) {
      if (!r.target_path || !runs(r.from_line ?? null)) continue;
      if (r.target_path === source.path && r.target_line === source.line) continue; // its own name
      const isPkg = String(r.target_path).startsWith('pkg:');
      const k = isPkg ? `${r.target_path}|${r.target_symbol ?? r.name}` : `${r.target_path}:${r.target_line}`;
      let g = groups.get(k);
      if (!g) {
        const target = isPkg ? null : this.symbolAt(r.target_path, r.target_line, r.target_symbol);
        g = {
          target,
          package: isPkg ? r.target_path.slice(4) : undefined,
          name: r.name,
          qualified: r.target_symbol,
          kind: r.kind,
          lines: [],
          confidence: r.confidence,
        };
        groups.set(k, g);
      }
      if (r.kind === 'call') g.kind = 'call';
      if (g.lines.length < 6 && !g.lines.includes(r.line)) g.lines.push(r.line);
    }
    const out = [...groups.values()];
    // Calls first, then uses of other things (types, constants); within each, source order.
    return out.sort((a, b) => Number(b.kind === 'call') - Number(a.kind === 'call') || a.lines[0] - b.lines[0]).slice(0, limit);
  }

  /**
   * Which code runs when `source` runs, by the definition line of the innermost symbol enclosing it
   * (null: outside every symbol). Top-level code is what no definition encloses; constructing a class
   * runs its own body (field initializers; constructors that get no symbol of their own) and its named
   * constructors (`__init__`, `initialize`, `__construct`, a C++/Java method named after the class),
   * not its other methods.
   */
  private runsIn(source: SymbolNode, constructionOnly: boolean): (fromLine: number | null) => boolean {
    if (source.topLevel) return (l) => l === null;
    if (!constructionOnly) return () => true;
    const cls = source.name.split('.').pop()!;
    const lines = new Set([source.line]);
    for (const s of this.syms(source.path))
      if (s.line > source.line && s.line <= source.endLine && s.parent === cls && (CTOR_NAMES.has(s.name) || s.name === cls)) lines.add(s.line);
    return (l) => l !== null && lines.has(l);
  }

  /** The definition line of the innermost symbol enclosing `line` (null if none), as refs record it. */
  private enclosingLine(path: string, line: number): number | null {
    let best: SymbolRow | undefined;
    for (const s of this.syms(path)) if (s.line <= line && s.endLine >= line && (!best || s.line >= best.line)) best = s;
    return best ? best.line : null;
  }

  /** Is this edge part of the call graph (a call, or a function passed as a value)? */
  private isCallEdge(c: Callee): boolean {
    if (c.kind === 'call') return true;
    return Boolean(c.target && CALLABLE.has(c.target.kind) && c.target.kind !== 'class');
  }

  /** A tree of callers or callees, `depth` levels deep, as indented text. */
  tree(root: SymbolNode, direction: 'callers' | 'callees', depth: number, maxNodes = 80): string {
    const lines: string[] = [`${label(root)} [${root.kind}] ${at(root)}`];
    const seen = new Set<string>([nodeKey(root)]);
    let count = 0;
    let truncated = false;
    const walk = (n: SymbolNode, level: number) => {
      if (level > depth) return;
      const pad = '  '.repeat(level);
      if (direction === 'callers') {
        const { callers, total, truncated: more } = this.callers(n, 25);
        for (const c of callers) {
          if (count >= maxNodes) return void (truncated = true);
          count++;
          const k = nodeKey(c.caller);
          const site = c.sites.map((s) => s.line).join(',');
          const again = seen.has(k);
          lines.push(
            `${pad}← ${label(c.caller)} ${at(c.caller)} (line ${site}${c.confidence !== 'typed' ? `; ${c.confidence}` : ''})${again ? ' (see above)' : ''}`,
          );
          if (!again && !c.caller.topLevel) {
            seen.add(k);
            walk(c.caller, level + 1);
          }
        }
        if (total > callers.length || more) lines.push(`${pad}… ${total - callers.length}${more ? '+' : ''} more caller(s)`);
      } else {
        // Reaching a class means constructing it: follow its constructor, not every method.
        for (const c of this.callees(n, 60, n !== root && CONTAINER.has(n.kind)).filter((x) => this.isCallEdge(x) || (x.package && x.kind === 'call'))) {
          if (count >= maxNodes) return void (truncated = true);
          count++;
          if (!c.target) {
            lines.push(`${pad}→ ${c.qualified ?? c.name} [package ${c.package}] (line ${c.lines.join(',')})`);
            continue;
          }
          const k = nodeKey(c.target);
          const again = seen.has(k);
          lines.push(
            `${pad}→ ${label(c.target)} ${at(c.target)} (line ${c.lines.join(',')}${c.confidence !== 'typed' ? `; ${c.confidence}` : ''})${again ? ' (see above)' : ''}`,
          );
          if (!again) {
            seen.add(k);
            walk(c.target, level + 1);
          }
        }
      }
    };
    walk(root, 1);
    if (truncated) lines.push(`… stopped at ${maxNodes} nodes; ask for a smaller depth or a deeper symbol`);
    if (lines.length === 1)
      lines.push(
        direction === 'callers'
          ? '  (no static callers: unused, an entry point, or reached dynamically, e.g. by a framework, reflection, or a string name)'
          : '  (calls nothing that was resolved)',
      );
    return lines.join('\n');
  }

  /**
   * How execution reaches `target`: call chains found walking callers upward until a route
   * handler, top-level code of an entry point, or (if `from` is given) that symbol.
   */
  paths(target: SymbolNode, opts: { from?: SymbolNode; max?: number; maxDepth?: number; budget?: { left: number } } = {}): CallPaths {
    const max = opts.max ?? 5;
    const maxDepth = opts.maxDepth ?? 12;
    const fromKey = opts.from ? nodeKey(opts.from) : null;
    type Step = { node: SymbolNode; via: string | null; next: Step | null };
    const found: Step[] = [];
    const dangling: Step[] = [];
    const seen = new Set<string>([nodeKey(target)]);
    let frontier: Step[] = [{ node: target, via: null, next: null }];
    // A hard bound on the work: every expanded node costs one callers() query. Callers tracing several
    // targets pass one budget so the bound holds across all of them.
    const budget = opts.budget ?? { left: MAX_EXPANDED };
    let visited = 0;
    const expanded = new Set<Step>();
    for (let d = 0; d < maxDepth && frontier.length && found.length < max && visited < 3000 && budget.left > 0; d++) {
      const nextFrontier: Step[] = [];
      for (const s of frontier) {
        if (budget.left <= 0 || visited >= 3000) break;
        const key = nodeKey(s.node) + (s.node.topLevel ? '@top' : '');
        let callers = this.pathCallers.get(key);
        if (!callers) {
          budget.left--;
          callers = this.callers(s.node, 60).callers;
          this.pathCallers.set(key, callers);
        }
        expanded.add(s);
        if (!callers.length) dangling.push(s);
        for (const c of callers) {
          visited++;
          const k = nodeKey(c.caller);
          if (seen.has(k)) continue;
          seen.add(k);
          const step: Step = { node: c.caller, via: `${c.sites[0].path}:${c.sites[0].line}`, next: s };
          const isRoot = fromKey ? k === fromKey : this.isRoot(c.caller);
          if (isRoot) found.push(step);
          else nextFrontier.push(step); // top-level code continues upward through the files that import it
          if (found.length >= max) break;
        }
        if (found.length >= max) break;
      }
      // What the budget left unexpanded stays in the frontier, so the search counts as cut short.
      frontier = [...frontier.filter((s) => !expanded.has(s)), ...nextFrontier];
    }
    const cut = found.length < max && frontier.length > 0;
    const render = (s: Step) => {
      const parts: string[] = [];
      for (let x: Step | null = s; x; x = x.next) parts.push(`${label(x.node)} [${at(x.node)}]${x.via ? ` --(${x.via})-->` : ''}`);
      return parts.join(' ');
    };
    if (found.length) return { paths: found.map(render), rooted: true, cut };
    const tops = opts.from ? [] : dangling.filter((s) => s.node !== target).slice(0, max);
    return {
      paths: tops.map(render),
      rooted: false,
      cut,
      note: cut
        ? `The search from ${label(target)} was cut short before it reached ${opts.from ? label(opts.from) : 'a route or entry point'}: there are too many callers, or too long a chain, to follow.`
        : opts.from
          ? `No static call chain from ${label(opts.from)} reaches ${label(target)}.`
          : tops.length
            ? 'No chain reaches a route or entry point statically; these are the outermost callers found (they may be called by a framework, a test, or dynamically).'
            : `${label(target)} has no static callers. It may be an entry point, called by a framework or by name, or unused.`,
    };
  }

  private isRoot(n: SymbolNode): boolean {
    if (n.kind === 'route') return true;
    if (n.topLevel) return this.entries().has(n.path);
    // `main` (Go, Rust, C, Java's static main) and handlers that routes name (decorated or registered).
    if ((n.kind === 'function' || n.kind === 'method') && MAIN_NAMES.has(n.name.split('.').pop()!) && !this.isTest(n.path)) return true;
    return this.handlers().has(nodeKey(n));
  }

  private isTest(path: string): boolean {
    return Boolean(json<any>(this.ix.fileRow(path)?.meta, {}).isTest);
  }

  /** Handlers that route declarations resolve to (decorated functions, named handlers). */
  private handlers(): Set<string> {
    if (!this.handlerKeys) {
      this.handlerKeys = new Set();
      for (const r of this.entryPoints(500).routes) if (r.handler !== '(not resolved)') this.handlerKeys.add(r.at.replace(/-\d+$/, ''));
    }
    return this.handlerKeys;
  }

  private entries(): Set<string> {
    this.entryFiles ??= new Set(
      (
        this.db
          .prepare(`SELECT path FROM files WHERE repo_id=? AND json_extract(meta,'$.isEntry')=1 AND coalesce(json_extract(meta,'$.isTest'),0)=0`)
          .all(this.repoId) as any[]
      ).map((r) => r.path),
    );
    return this.entryFiles;
  }

  /** Entry points: route handlers, entry files, and the decorated/registered handlers they name. */
  entryPoints(limit = 80): { routes: { route: string; handler: string; at: string }[]; entryFiles: string[] } {
    const routes: { route: string; handler: string; at: string }[] = [];
    for (const f of this.routes().files.filter((x) => !x.isTest)) {
      for (const r of f.routes) {
        if (routes.length >= limit) break;
        if (String(r.method).toUpperCase() === 'USE') continue;
        const spec = `${r.method} ${r.path}`;
        const h = this.route(spec);
        routes.push({ route: spec, handler: h ? h.name.replace(/^.* → /, '') : '(not resolved)', at: h ? at(h) : `${f.path}:${r.line}` });
      }
    }
    return { routes, entryFiles: [...this.entries()].sort() };
  }

  /**
   * What happens when `root` runs: its callees `depth` levels down, each with the side effects seen
   * in its body (package calls, environment variables, security-relevant patterns, static analysis findings).
   */
  flow(root: SymbolNode, depth = 3, maxNodes = 50): string {
    const lines: string[] = [`${label(root)} [${root.kind}] ${at(root)}`];
    // Effects follow the same rule as callees: only code that runs when `n` runs.
    const effects = (n: SymbolNode, pad: string, constructionOnly: boolean) => {
      const meta = json<any>(this.ix.fileRow(n.path)?.meta, {});
      const runs = this.runsIn(n, constructionOnly);
      const inRange = (l: number) => (n.topLevel || (l >= n.line && l <= n.endLine)) && runs(this.enclosingLine(n.path, l));
      const env = [...new Set((meta.env ?? []).filter((e: any) => inRange(e.line)).map((e: any) => e.detail))];
      const sec = (meta.security ?? []).filter((s: any) => inRange(s.line) && s.kind !== 'auth');
      const findings = (
        this.db
          .prepare(
            `SELECT tool, rule_id, severity, start_line, message FROM static_findings WHERE repo_id=? AND path=? AND start_line BETWEEN ? AND ? AND tool != 'patterns' ORDER BY start_line`,
          )
          .all(this.repoId, n.path, n.topLevel ? 0 : n.line, n.topLevel ? 1e9 : n.endLine) as any[]
      )
        .filter((f) => inRange(f.start_line))
        .slice(0, 5);
      if (env.length) lines.push(`${pad}  env: ${env.join(', ')}`);
      for (const s of sec.slice(0, 4)) lines.push(`${pad}  ! ${s.kind} at line ${s.line}: ${String(s.detail).slice(0, 100)}`);
      for (const f of findings) lines.push(`${pad}  ! ${f.tool} ${f.severity} at line ${f.start_line}: ${String(f.message).slice(0, 120)}`);
    };
    const seen = new Set<string>([nodeKey(root)]);
    let count = 0;
    const walk = (n: SymbolNode, level: number) => {
      const pad = '  '.repeat(level);
      const construction = n !== root && CONTAINER.has(n.kind);
      effects(n, pad.slice(2), construction);
      if (level > depth) return;
      const all = this.callees(n, 60, construction);
      const cs = all.filter((c) => this.isCallEdge(c) || (c.package && c.kind === 'call'));
      const pkgs = cs.filter((c) => !c.target);
      if (pkgs.length)
        lines.push(
          `${pad}uses ${pkgs
            .map((c) => `${c.qualified ?? c.name} (${c.package}, line ${c.lines[0]})`)
            .slice(0, 10)
            .join('; ')}`,
        );
      // Module-level state it touches (a client, a pool, a cache): where it comes from matters for the flow.
      for (const v of all
        .filter((c) => (c.target?.kind === 'variable' || c.target?.kind === 'constant') && (c.target.path !== n.path || !n.topLevel))
        .slice(0, 6)) {
        const t = v.target!;
        const k = `state:${nodeKey(t)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const from = this.callees(t)
          .filter((c) => c.package)
          .map((c) => `${c.qualified ?? c.name} from ${c.package}`);
        const meta = json<any>(this.ix.fileRow(t.path)?.meta, {});
        const env = [...new Set((meta.env ?? []).filter((e: any) => e.line >= t.line && e.line <= t.endLine).map((e: any) => e.detail))];
        if (!from.length && !env.length) continue; // a plain constant
        lines.push(
          `${pad}state ${t.name} ${at(t)} (line ${v.lines[0]})${from.length ? ` = ${from.slice(0, 3).join(', ')}` : ''}${env.length ? `; env: ${env.join(', ')}` : ''}`,
        );
      }
      for (const c of cs.filter((x) => x.target)) {
        if (count >= maxNodes) {
          lines.push(`${pad}… stopped at ${maxNodes} steps`);
          return;
        }
        count++;
        const t = c.target!;
        const k = nodeKey(t);
        const again = seen.has(k);
        lines.push(`${pad}→ line ${c.lines[0]}: ${label(t)} ${at(t)}${c.confidence !== 'typed' ? ` (${c.confidence})` : ''}${again ? ' (see above)' : ''}`);
        if (!again) {
          seen.add(k);
          walk(t, level + 1);
        }
      }
    };
    walk(root, 1);
    return lines.join('\n');
  }

  private syms(path: string): SymbolRow[] {
    let s = this.symCache.get(path);
    if (!s) this.symCache.set(path, (s = this.ix.symbols(path)));
    return s;
  }

  private lineAt(path: string, line: number): string {
    let ls = this.lineCache.get(path);
    if (!ls) {
      try {
        ls = this.ix.content(path).split('\n');
      } catch {
        ls = [];
      }
      this.lineCache.set(path, ls);
    }
    return (ls[line - 1] ?? '').trim().slice(0, 200);
  }

  private symbolAt(path: string, line: number, qualified: string | null): SymbolNode {
    const here = this.syms(path).filter((x) => x.line === line);
    const s = here.find((x) => (x.parent ? `${x.parent}.${x.name}` : x.name) === qualified) ?? here[0];
    if (s) return this.toNode(s);
    return { path, name: qualified ?? `line ${line}`, kind: 'symbol', line, endLine: line };
  }

  private topLevel(path: string): SymbolNode {
    return { path, name: `(top level of ${path})`, kind: 'file', line: 0, endLine: 0, topLevel: true };
  }
}
