import vm from 'node:vm';
import { z } from 'zod';
import type { SizeBucket } from '@cq/shared';
import { CATEGORIES, COMMIT_TYPES, defaultView, REVIEW_KINDS, REVIEW_SEVERITIES, SIZE_BUCKETS } from '@cq/shared';
import { listCommits } from '../history/commits.js';
import type { DB } from '../db/index.js';
import { json } from '../db/index.js';
import type { AgentTool } from '../llm/agent.js';
import type { EmbeddingProvider } from '../llm/index.js';
import { retrieve } from '../qa/retrieve.js';
import { fileContent, getArchitecture, staticFindings } from '../routes/queries.js';
import { fileHistory, historyAvailable } from '../history/index.js';
import { safeGitPath } from '../history/git.js';
import { blame, commitDetails, searchHistory, symbolHistory } from '../history/symbol.js';
import { CallGraph } from './callgraph.js';

const MAX_READ_LINES = 400;

export interface SymbolRow {
  path: string;
  name: string;
  kind: string;
  line: number;
  endLine: number;
  exported: boolean;
  parent: string | null;
  signature: string | null;
}

/** Repo-scoped, read-only data access shared by tools, the explainer, reviews and Ask. */
/**
 * Grep patterns come from the model, which a repository can try to steer, and JavaScript regexes have no
 * time limit: a pattern like (a+)+$ would hold up every request. Only a vm script can be stopped, so the
 * scan runs in one. This is for the time limit, not isolation: the script is fixed and gets plain data.
 */
const GREP_BUDGET_MS = 3000;
const GREP_SCRIPT = new vm.Script(`(() => {
  const re = new RegExp(pattern, flags);
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const lines = String(r.content).split('\\n');
    for (let i = 0; i < lines.length && out.length < limit; i++) {
      if (!re.test(lines[i])) continue;
      const k = r.path + ':' + (r.start_line + i);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ path: r.path, line: r.start_line + i, code: lines[i].trim().slice(0, 200) });
    }
    if (out.length >= limit) break;
  }
  return JSON.stringify(out);
})()`);

const symbolRow = (s: any): SymbolRow => ({
  path: s.path,
  name: s.name,
  kind: s.kind,
  line: s.line,
  endLine: s.end_line ?? s.line,
  exported: Boolean(s.exported),
  parent: s.parent,
  signature: s.signature,
});

export class RepoIndex {
  constructor(
    readonly db: DB,
    readonly repoId: string,
    readonly embeddings: EmbeddingProvider | null = null,
  ) {}

  hasFile(path: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM files WHERE repo_id=? AND path=?').get(this.repoId, path));
  }

  normalize(path: string): string {
    const p = String(path ?? '')
      .replace(/^\.?\//, '')
      .replace(/:(\d+)(-\d+)?$/, '');
    if (p.includes('..')) throw new Error('Paths must be relative to the repository root and may not contain ".."');
    return p;
  }

  requireFile(path: string): string {
    const p = this.normalize(path);
    if (this.hasFile(p)) return p;
    const hit = this.db.prepare(`SELECT path FROM files WHERE repo_id=? AND path LIKE ? ORDER BY length(path) LIMIT 1`).get(this.repoId, `%/${p}`) as
      { path: string } | undefined;
    if (hit) return hit.path;
    throw new Error(`No such file: ${p}. Use list_dir or search_code to find the right path.`);
  }

  content(path: string): string {
    const c = fileContent(this.db, this.repoId, this.requireFile(path));
    if (c == null) throw new Error(`Content unavailable for ${path}`);
    return c;
  }

  fileRow(path: string): any {
    return this.db.prepare('SELECT path, lang, lines, summary, hash, meta FROM files WHERE repo_id=? AND path=?').get(this.repoId, path);
  }

  symbols(path: string): SymbolRow[] {
    return this.db.prepare('SELECT * FROM symbols WHERE repo_id=? AND path=? ORDER BY line').all(this.repoId, path).map(symbolRow);
  }

  /** Definitions of a name (without its class) anywhere in the repository. */
  definitions(name: string): SymbolRow[] {
    return this.db.prepare('SELECT * FROM symbols WHERE repo_id=? AND name=? ORDER BY path, line').all(this.repoId, name).map(symbolRow);
  }

  /** Innermost symbol in a file by name and/or containing line. */
  findSymbol(path: string, name?: string, line?: number): SymbolRow | undefined {
    const syms = this.symbols(path);
    const base = name?.split('.').pop();
    const named = base ? syms.filter((s) => s.name === base || s.name === name) : [];
    // `A.render` is A's when it has one, not the render that starts nearest.
    const qualified = named.filter((s) => s.name === name || `${s.parent}.${s.name}` === name);
    const byName = qualified.length ? qualified : named;
    if (byName.length) {
      if (!line) return byName[0];
      // The line can be inside the definition (a call it makes) as well as its first.
      const around = byName.filter((s) => s.line <= line && s.endLine >= line);
      return (around.length ? around : byName).sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0];
    }
    if (line) {
      let best: SymbolRow | undefined;
      for (const s of syms) if (s.line <= line && s.endLine >= line && (!best || s.line >= best.line)) best = s;
      return best;
    }
    return undefined;
  }

  read(path: string, start?: number, end?: number) {
    const p = this.requireFile(path);
    const lines = this.content(p).split('\n');
    const s = Math.max(1, start ?? 1);
    const e = Math.min(lines.length, end ?? s + MAX_READ_LINES - 1, s + MAX_READ_LINES - 1);
    const body = lines
      .slice(s - 1, e)
      .map((l, i) => `${String(s + i).padStart(5)}| ${l}`)
      .join('\n');
    return { path: p, startLine: s, endLine: e, totalLines: lines.length, text: body };
  }

  /**
   * References to a name. With `targetPath`, only those that resolve to that file's definition of the
   * name (exactly, by definition line, so aliased imports are included); otherwise every use of the name.
   */
  references(name: string, targetPath?: string, limit = 60) {
    const base = name.split('.').pop()!;
    const def = targetPath ? this.findSymbol(targetPath, name) : undefined;
    const rows = (
      def
        ? this.db
            .prepare(`SELECT * FROM refs WHERE repo_id=? AND target_path=? AND target_line=? AND kind != 'import' ORDER BY path, line LIMIT ?`)
            .all(this.repoId, targetPath, def.line, limit)
        : targetPath
          ? this.db
              .prepare(`SELECT * FROM refs WHERE repo_id=? AND name=? AND target_path=? AND kind != 'import' ORDER BY path, line LIMIT ?`)
              .all(this.repoId, base, targetPath, limit)
          : this.db.prepare(`SELECT * FROM refs WHERE repo_id=? AND name=? AND kind != 'import' ORDER BY path, line LIMIT ?`).all(this.repoId, base, limit)
    ) as any[];
    return rows
      .filter((r) => !(def && r.path === targetPath && r.line === def.line))
      .map((r) => ({
        path: r.path,
        line: r.line,
        kind: r.kind,
        inSymbol: r.from_symbol,
        confidence: r.confidence,
        ...(def ? {} : { target: r.target_symbol ? `${r.target_symbol} (${r.target_path})` : r.target_path }),
        code: this.lineAt(r.path, r.line),
      }));
  }

  /**
   * Where a name clicked in the code viewer is defined: the resolved reference at that line (imports
   * included), else a definition of that name in the same file, else the repo's only definition of it.
   * A package member gives its package; an unknown or ambiguous name gives null.
   */
  definitionOf(
    path: string,
    line: number,
    name: string,
  ): { path: string; line: number; endLine?: number; name: string } | { package: string; member?: string } | null {
    const p = this.requireFile(path);
    const base = name.split('.').pop()!;
    const r = this.db
      .prepare(`SELECT target_path, target_line, target_symbol FROM refs WHERE repo_id=? AND path=? AND line=? AND name=? ORDER BY kind='import' LIMIT 1`)
      .get(this.repoId, p, line, base) as { target_path: string | null; target_line: number | null; target_symbol: string | null } | undefined;
    if (r?.target_path?.startsWith('pkg:')) return { package: r.target_path.slice(4), member: r.target_symbol ?? undefined };
    if (r?.target_path && r.target_line) {
      const sym = this.findSymbol(r.target_path, r.target_symbol ?? base, r.target_line);
      const exact = sym && sym.line === r.target_line ? sym : undefined;
      return { path: r.target_path, line: r.target_line, endLine: exact?.endLine, name: exact?.name ?? base };
    }
    const own = this.symbols(p)
      .filter((s) => s.name === base && s.kind !== 'route')
      .sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0];
    if (own) return { path: p, line: own.line, endLine: own.endLine, name: own.name };
    const anywhere = this.db
      .prepare(`SELECT path, line, end_line AS endLine, name FROM symbols WHERE repo_id=? AND name=? AND kind != 'route' LIMIT 2`)
      .all(this.repoId, base) as { path: string; line: number; endLine: number | null; name: string }[];
    return anywhere.length === 1 ? { ...anywhere[0], endLine: anywhere[0].endLine ?? undefined } : null;
  }

  /** What the name at a location refers to, from the resolved references. */
  definitionAt(path: string, line: number, name: string) {
    const p = this.requireFile(path);
    const base = name.split('.').pop()!;
    const r = this.db
      .prepare(`SELECT * FROM refs WHERE repo_id=? AND path=? AND line=? AND name=? ORDER BY kind='import' LIMIT 1`)
      .get(this.repoId, p, line, base) as any;
    if (r?.target_path?.startsWith('pkg:')) return { name: base, package: r.target_path.slice(4), member: r.target_symbol, confidence: r.confidence };
    const own = this.findSymbol(p, base);
    const target = r
      ? { path: r.target_path as string, line: r.target_line as number, confidence: r.confidence as string }
      : own && own.line === line
        ? { path: p, line: own.line, confidence: 'definition' }
        : null;
    if (!target) return null;
    const sym = this.findSymbol(target.path, r?.target_symbol ?? base, target.line);
    const end = sym && sym.line === target.line ? Math.min(sym.endLine, target.line + 30) : target.line + 10;
    return {
      name: base,
      definedIn: target.path,
      line: target.line,
      symbol: sym && sym.line === target.line ? { ...sym } : undefined,
      confidence: target.confidence,
      code: this.read(target.path, target.line, end).text,
    };
  }

  importers(path: string) {
    return this.db.prepare(`SELECT src AS path, line FROM file_edges WHERE repo_id=? AND dst=? AND kind='import' ORDER BY src`).all(this.repoId, path) as {
      path: string;
      line: number;
    }[];
  }

  imports(path: string) {
    return (this.db.prepare(`SELECT dst, line, kind FROM file_edges WHERE repo_id=? AND src=? ORDER BY line`).all(this.repoId, path) as any[]).map((r) =>
      r.kind === 'package' ? { package: r.dst.slice(4) } : { path: r.dst, line: r.line },
    );
  }

  /** Shortest importer chains from the file up to entry points (how it gets loaded). */
  importerChains(path: string, maxChains = 3): string[][] {
    const entries = new Set(
      (
        this.db
          .prepare(`SELECT path FROM files WHERE repo_id=? AND json_extract(meta,'$.isEntry')=1 AND coalesce(json_extract(meta,'$.isTest'),0)=0`)
          .all(this.repoId) as any[]
      ).map((r) => r.path),
    );
    const edges = this.db.prepare(`SELECT src, dst FROM file_edges WHERE repo_id=? AND kind='import'`).all(this.repoId) as { src: string; dst: string }[];
    const importersOf = new Map<string, string[]>();
    for (const e of edges) (importersOf.get(e.dst) ?? importersOf.set(e.dst, []).get(e.dst)!).push(e.src);
    const chains: string[][] = [];
    const prev = new Map<string, string | null>([[path, null]]);
    const queue = [path];
    while (queue.length && chains.length < maxChains) {
      const cur = queue.shift()!;
      if (cur !== path && entries.has(cur)) {
        const chain: string[] = [];
        for (let n: string | null = cur; n; n = prev.get(n) ?? null) chain.push(n);
        chains.push(chain); // entry → … → file
        continue;
      }
      for (const imp of importersOf.get(cur) ?? []) {
        if (prev.has(imp)) continue;
        prev.set(imp, cur);
        queue.push(imp);
      }
    }
    return chains;
  }

  lineAt(path: string, line: number): string {
    try {
      return (this.content(path).split('\n')[line - 1] ?? '').trim().slice(0, 200);
    } catch {
      return '';
    }
  }

  grep(pattern: string, prefix?: string, ignoreCase = true, limit = 60) {
    const flags = ignoreCase ? 'i' : '';
    try {
      new RegExp(pattern, flags);
    } catch (e) {
      throw new Error(`Invalid regex: ${(e as Error).message}`, { cause: e });
    }
    const rows = (
      prefix
        ? this.db
            .prepare(`SELECT path, start_line, content FROM chunks WHERE repo_id=? AND path LIKE ? ORDER BY path, start_line`)
            .all(this.repoId, `${this.normalize(prefix)}%`)
        : this.db.prepare(`SELECT path, start_line, content FROM chunks WHERE repo_id=? ORDER BY path, start_line`).all(this.repoId)
    ) as any[];
    try {
      const found = GREP_SCRIPT.runInNewContext({ rows, pattern, flags, limit }, { timeout: GREP_BUDGET_MS }) as string;
      return JSON.parse(found) as { path: string; line: number; code: string }[];
    } catch (e) {
      if ((e as { code?: string }).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e;
      throw new Error(`This pattern took over ${GREP_BUDGET_MS / 1000}s to run; use a simpler one.`, { cause: e });
    }
  }

  fileInfo(path: string) {
    const p = this.requireFile(path);
    const f = this.fileRow(p);
    const meta = json<any>(f.meta, {});
    const comp = meta.component
      ? (this.db.prepare('SELECT id, name, type, description FROM components WHERE repo_id=? AND id=?').get(this.repoId, meta.component) as any)
      : null;
    return {
      path: p,
      lang: f.lang,
      lines: f.lines,
      summary: f.summary,
      isEntryPoint: Boolean(meta.isEntry),
      isTest: Boolean(meta.isTest),
      component: comp,
      routes: meta.routes ?? [],
      envVars: (meta.env ?? []).map((e: any) => e.detail),
      securitySignals: (meta.security ?? []).slice(0, 10).map((s: any) => ({ kind: s.kind, line: s.line })),
      infra: (meta.infra ?? []).map((s: any) => s.kind),
      imports: this.imports(p),
      importedBy: this.importers(p),
    };
  }
}

const readFileTool = (ix: RepoIndex): AgentTool => ({
  name: 'read_file',
  description: `Read a file (or a line range) with line numbers. At most ${MAX_READ_LINES} lines per call; request ranges for large files.`,
  schema: z.object({ path: z.string(), start_line: z.number().int().optional(), end_line: z.number().int().optional() }),
  label: (i) => `Reading ${i.path}${i.start_line ? `:${i.start_line}-${i.end_line ?? ''}` : ''}`,
  run: async (i) => {
    const r = ix.read(i.path, i.start_line, i.end_line);
    return `${r.path} (lines ${r.startLine}-${r.endLine} of ${r.totalLines})\n${r.text}`;
  },
});

const listDirTool = (ix: RepoIndex): AgentTool => ({
  name: 'list_dir',
  description: 'List files and subdirectories under a directory ("" for the root), with file summaries.',
  schema: z.object({ path: z.string().default('') }),
  label: (i) => `Listing ${i.path || '/'}`,
  run: async (i) => {
    const dir = ix.normalize(i.path ?? '').replace(/\/$/, '');
    const rows = ix.db
      .prepare(`SELECT path, lines, summary FROM files WHERE repo_id=? AND path LIKE ? ORDER BY path`)
      .all(ix.repoId, dir ? `${dir}/%` : '%') as any[];
    const dirs = new Map<string, number>();
    const files: string[] = [];
    for (const r of rows) {
      const rest = dir ? r.path.slice(dir.length + 1) : r.path;
      if (rest.includes('/')) {
        const d = rest.split('/')[0];
        dirs.set(d, (dirs.get(d) ?? 0) + 1);
      } else files.push(`${r.path} (${r.lines} lines) — ${String(r.summary ?? '').slice(0, 160)}`);
    }
    return [...[...dirs].map(([d, n]) => `${dir ? dir + '/' : ''}${d}/ (${n} files)`), ...files].join('\n') || 'Empty or unknown directory';
  },
});

const searchCodeTool = (ix: RepoIndex): AgentTool => ({
  name: 'search_code',
  description: 'Semantic/keyword search over the codebase. Returns the most relevant code chunks with line ranges.',
  schema: z.object({ query: z.string(), path_prefix: z.string().optional(), limit: z.number().int().max(12).optional() }),
  label: (i) => `Searching “${i.query}”`,
  run: async (i) => {
    const chunks = await retrieve(ix.db, ix.repoId, i.query, {
      category: 'onboarding',
      embeddings: ix.embeddings,
      limit: i.limit ?? 6,
      focusPaths: i.path_prefix ? [ix.normalize(i.path_prefix)] : undefined,
    });
    return chunks
      .filter((c) => !i.path_prefix || c.path.startsWith(ix.normalize(i.path_prefix)))
      .map(
        (c) =>
          `### ${c.path}:${c.startLine}-${c.endLine}\n${c.content
            .split('\n')
            .slice(0, 40)
            .map((l, n) => `${String(c.startLine + n).padStart(5)}| ${l}`)
            .join('\n')}`,
      )
      .join('\n\n');
  },
});

const grepTool = (ix: RepoIndex): AgentTool => ({
  name: 'grep',
  description: 'Regex search across all files (line-level). Good for finding string literals, topic names, config keys, or exact identifiers.',
  schema: z.object({ pattern: z.string(), path_prefix: z.string().optional(), case_sensitive: z.boolean().optional() }),
  label: (i) => `Grep /${i.pattern}/${i.path_prefix ? ` in ${i.path_prefix}` : ''}`,
  run: async (i) => ix.grep(i.pattern, i.path_prefix, !i.case_sensitive),
});

const fileInfoTool = (ix: RepoIndex): AgentTool => ({
  name: 'file_info',
  description: 'Metadata for a file: summary, component, entry/test flags, HTTP routes, env vars, security signals, imports and importers.',
  schema: z.object({ path: z.string() }),
  label: (i) => `Inspecting ${i.path}`,
  run: async (i) => ix.fileInfo(i.path),
});

const listSymbolsTool = (ix: RepoIndex): AgentTool => ({
  name: 'list_symbols',
  description: 'Functions, classes, methods, variables and route handlers defined in a file, with line ranges and signatures.',
  schema: z.object({ path: z.string() }),
  label: (i) => `Outlining ${i.path}`,
  run: async (i) => ix.symbols(ix.requireFile(i.path)),
});

const findDefinitionTool = (ix: RepoIndex): AgentTool => ({
  name: 'find_definition',
  description: 'Find where a name (function, class, variable) is defined in the repository.',
  schema: z.object({ name: z.string() }),
  label: (i) => `Finding definition of ${i.name}`,
  run: async (i) => {
    const base = i.name.split('.').pop();
    const rows = ix.db
      .prepare('SELECT path, name, kind, line, end_line, parent, signature, exported FROM symbols WHERE repo_id=? AND name=? LIMIT 20')
      .all(ix.repoId, base) as any[];
    return rows.length ? rows : `No definition of ${i.name} indexed. Try grep.`;
  },
});

const findReferencesTool = (ix: RepoIndex): AgentTool => ({
  name: 'find_references',
  description:
    'Every resolved use of a definition across the repo (calls, references, imports excluded), with the enclosing function at each site and how it was resolved (typed = type checker; import/member/local = through imports, receivers or the same file; name-only = a guess by name). Pass path (the defining file) to get exactly the uses of that definition, including under aliased imports.',
  schema: z.object({ name: z.string(), path: z.string().optional() }),
  label: (i) => `Finding references to ${i.name}`,
  run: async (i) => {
    const r = ix.references(i.name, i.path ? ix.requireFile(i.path) : undefined);
    return r.length ? r : `No indexed references to ${i.name}. It may be unused, used dynamically, or only referenced by string; try grep.`;
  },
});

const goToDefinitionTool = (ix: RepoIndex): AgentTool => ({
  name: 'go_to_definition',
  description:
    "Jump from a use of a name (file, line, name as written there) to the definition it resolves to, with the definition's code. Resolution is static: the TypeScript type checker for JS/TS, import bindings and receivers for other languages.",
  schema: z.object({ path: z.string(), line: z.number().int(), name: z.string() }),
  label: (i) => `Going to definition of ${i.name}`,
  run: async (i) =>
    ix.definitionAt(i.path, i.line, i.name) ?? `No resolved definition for ${i.name} at ${i.path}:${i.line}. Try find_definition (by name) or grep.`,
});

const callGraphTool = (ix: RepoIndex): AgentTool => ({
  name: 'call_graph',
  description:
    'The static call graph around a function/method/class/route handler: its callers (who calls it, and who calls them) or its callees (what it calls, recursively), as an indented tree with file:line for every call site. Edges are resolved by the parsers and type checker; non-"typed" edges show their confidence (name-only is a guess by name). Pass a route like "GET /users/:id" as name to start from its handler.',
  schema: z.object({
    name: z.string().describe('Symbol name ("fn", "Class.method") or a route ("POST /charge")'),
    path: z.string().optional().describe('File that defines it, when the name is ambiguous'),
    direction: z.enum(['callers', 'callees']),
    depth: z.number().int().min(1).max(5).optional().describe('Levels to follow (default 2)'),
  }),
  label: (i) => `${i.direction === 'callers' ? 'Callers of' : 'Calls from'} ${i.name}`,
  run: async (i) => {
    const g = new CallGraph(ix);
    return g.tree(g.resolve(i.name, i.path), i.direction, i.depth ?? 2);
  },
});

const callPathsTool = (ix: RepoIndex): AgentTool => ({
  name: 'call_paths',
  description:
    'How execution reaches a symbol: call chains from route handlers or entry points (or from a symbol you name) down to it, each hop with its call site. Use it for "when does X run?", "which endpoints reach X?", and to check whether untrusted input can reach a sink.',
  schema: z.object({
    name: z.string().describe('The symbol to reach ("fn", "Class.method")'),
    path: z.string().optional(),
    from_name: z.string().optional().describe('Only chains starting at this symbol or route'),
    from_path: z.string().optional(),
  }),
  label: (i) => `Tracing paths to ${i.name}${i.from_name ? ` from ${i.from_name}` : ''}`,
  run: async (i) => {
    const g = new CallGraph(ix);
    const target = g.resolve(i.name, i.path);
    const from = i.from_name ? g.resolve(i.from_name, i.from_path) : undefined;
    const r = g.paths(target, { from });
    return r.paths.length ? { paths: r.paths, note: r.note } : r.note;
  },
});

const traceFlowTool = (ix: RepoIndex): AgentTool => ({
  name: 'trace_flow',
  description:
    'What happens when a route handler, entry point or function runs: its calls followed downstream (depth levels), with the side effects seen along the way: package calls (database, HTTP, queues...), environment variables, security-relevant patterns and static analysis findings. Use it to explain a request/data flow end to end.',
  schema: z
    .object({
      name: z.string().optional().describe('A route ("GET /users/:id"), or a symbol name'),
      path: z.string().optional().describe("The defining file; with no name, the file's top-level code"),
      depth: z.number().int().min(1).max(6).optional().describe('Levels to follow (default 3)'),
    })
    .refine((i) => Boolean(i.name || i.path), { message: "Give name (a symbol or route), or path for a file's top-level code." }),
  label: (i) => `Tracing flow of ${i.name ?? i.path}`,
  run: async (i) => {
    const g = new CallGraph(ix);
    return g.flow(g.resolve(i.name, i.path), i.depth ?? 3);
  },
});

const listEntryPointsTool = (ix: RepoIndex): AgentTool => ({
  name: 'list_entry_points',
  description: 'Where execution starts: HTTP routes with the handler each resolves to, and entry-point files (servers, CLIs, workers). Start flows from these.',
  schema: z.object({}),
  label: () => 'Listing entry points',
  run: async () => new CallGraph(ix).entryPoints(),
});

const importerChainTool = (ix: RepoIndex): AgentTool => ({
  name: 'importer_chain',
  description: 'How a file gets loaded: shortest import chains from entry points down to this file.',
  schema: z.object({ path: z.string() }),
  label: (i) => `Tracing importers of ${i.path}`,
  run: async (i) => {
    const p = ix.requireFile(i.path);
    const chains = ix.importerChains(p);
    return chains.length
      ? chains.map((c) => c.join(' → '))
      : `No import chain from an entry point reaches ${p} (it may be an entry point, a test, loaded dynamically, or unused).`;
  },
});

const fileHistoryTool = (ix: RepoIndex): AgentTool => ({
  name: 'file_history',
  description: 'Git history of a file (follows renames): when and by whom it was created, last changed, authors, and the commit list with subjects.',
  schema: z.object({ path: z.string() }),
  label: (i) => `Reading history of ${i.path}`,
  run: async (i) => {
    const h = fileHistory(ix.db, ix.repoId, ix.requireFile(i.path));
    if (!h.available) return h.reason;
    const shown = h.commits.slice(0, 40);
    return {
      ...h,
      totalCommits: h.commitCount,
      shownCommits: shown.length,
      note:
        shown.length < h.commitCount
          ? `Showing the ${shown.length} most recent of ${h.commitCount} commits; "created" is computed from all of them.`
          : undefined,
      commits: shown.map((c) => ({
        sha: c.sha.slice(0, 10),
        date: c.date.slice(0, 10),
        author: c.author,
        status: c.status,
        path: c.path,
        subject: c.subject,
        added: c.added,
        deleted: c.deleted,
      })),
    };
  },
});

const symbolHistoryTool = (ix: RepoIndex): AgentTool => ({
  name: 'symbol_history',
  description:
    'Git history of a function/class/method (tracks its line range over time) or of lines start_line..end_line. Returns the introducing commit, each change with a diff excerpt, and authors.',
  schema: z.object({ path: z.string(), name: z.string().optional(), start_line: z.number().int().optional(), end_line: z.number().int().optional() }),
  label: (i) => `Reading history of ${i.name ?? `${i.path}:${i.start_line}-${i.end_line ?? ''}`}`,
  run: async (i) => {
    const h = await symbolHistory(ix.db, ix.repoId, { path: i.path, name: i.name, start: i.start_line, end: i.end_line });
    if (!h.available) return h.reason;
    const shown = h.commits.slice(0, 25);
    return {
      ...h,
      shownCommits: shown.length,
      note:
        shown.length < h.totalCommits
          ? `Showing the ${shown.length} most recent of ${h.totalCommits} changes; "introduced" is computed from all of them.`
          : undefined,
      commits: shown.map((c) => ({ ...c, sha: c.sha.slice(0, 10), date: c.date.slice(0, 10), excerpt: c.excerpt.slice(0, 1200) })),
    };
  },
});

const blameTool = (ix: RepoIndex): AgentTool => ({
  name: 'blame',
  description: 'Who last changed each line of a range, and in which commit (git blame).',
  schema: z.object({ path: z.string(), start_line: z.number().int(), end_line: z.number().int() }),
  label: (i) => `Blaming ${i.path}:${i.start_line}-${i.end_line}`,
  run: async (i) => {
    const b = await blame(ix.db, ix.repoId, i.path, i.start_line, i.end_line);
    return b.available
      ? b.ranges.map((r) => ({ lines: `${r.start}-${r.end}`, sha: r.sha.slice(0, 10), author: r.author, date: r.date.slice(0, 10), summary: r.summary }))
      : b.reason;
  },
});

const commitDetailsTool = (ix: RepoIndex): AgentTool => ({
  name: 'commit_details',
  description: 'A commit: message, author, date, changed files, and its diff (optionally only for one path). Use to understand WHY something changed.',
  schema: z.object({ sha: z.string(), path: z.string().optional() }),
  label: (i) => `Reading commit ${String(i.sha).slice(0, 8)}`,
  run: async (i) => {
    const c = await commitDetails(ix.db, ix.repoId, i.sha, i.path ? safeGitPath(i.path) : undefined); // may be an old name
    return c.available ? { ...c, patch: c.patch.slice(0, 16_000) } : c.reason;
  },
});

const searchHistoryTool = (ix: RepoIndex): AgentTool => ({
  name: 'search_history',
  description: 'Find commits that added/removed a term in code (pickaxe) or mention it in their message. Good for "when was X added/removed?".',
  schema: z.object({ term: z.string(), path: z.string().optional() }),
  label: (i) => `Searching history for “${i.term}”`,
  run: async (i) => {
    const r = await searchHistory(ix.db, ix.repoId, i.term, i.path ? safeGitPath(i.path) : undefined);
    return r.available ? r : r.reason;
  },
});

const listCommitsTool = (ix: RepoIndex): AgentTool => ({
  name: 'list_commits',
  description: `List indexed commits, newest first, filtered by type (${COMMIT_TYPES.join(', ')}), size in lines changed (min/max or buckets ${SIZE_BUCKETS.map((b) => `${b.id} ${b.max === Infinity ? `${b.min}+` : `<${b.max}`}`).join(', ')}), author, a file or directory path, ISO date range, or text in the message. Returns the total and each commit with sha, date, author, type, lines added/deleted and files changed. Sort "newest" (default), "oldest" or "largest" (biggest changes first).`,
  schema: z.object({
    types: z.array(z.enum(COMMIT_TYPES)).optional(),
    sizes: z.array(z.enum(SIZE_BUCKETS.map((b) => b.id) as [SizeBucket, ...SizeBucket[]])).optional(),
    min_lines: z.number().int().optional(),
    max_lines: z.number().int().optional(),
    author: z.string().optional(),
    path: z.string().optional(),
    since: z.string().optional(),
    until: z.string().optional(),
    text: z.string().optional(),
    sort: z.enum(['newest', 'oldest', 'largest']).optional(),
    limit: z.number().int().optional(),
  }),
  label: (i) => `Listing commits${i.types?.length ? ` (${i.types.join(', ')})` : ''}${i.path ? ` in ${i.path}` : ''}`,
  run: async (i) => {
    if (!historyAvailable(ix.db, ix.repoId)) return 'No git history is available for this repository.';
    const r = listCommits(ix.db, ix.repoId, {
      types: i.types,
      sizes: i.sizes,
      minLines: i.min_lines,
      maxLines: i.max_lines,
      author: i.author,
      path: i.path ? safeGitPath(i.path) : undefined,
      since: i.since,
      until: i.until,
      q: i.text,
      sort: i.sort,
      limit: Math.min(100, i.limit ?? 40),
    });
    return { total: r.total, commits: r.commits.map((c) => ({ ...c, sha: c.sha.slice(0, 10), date: c.date.slice(0, 10) })) };
  },
});

const getArchitectureTool = (ix: RepoIndex): AgentTool => ({
  name: 'get_architecture',
  description:
    'The component diagram as first shown (packages opened up to their modules): components with paths, parent and connections. Imports into widely used helper modules and edges implied by longer paths are left out.',
  schema: z.object({}),
  label: () => 'Reading architecture',
  run: async () => {
    const a = defaultView(getArchitecture(ix.db, ix.repoId));
    return {
      components: a.components.map((c) => ({
        id: c.id,
        name: c.name,
        label: c.label,
        type: c.type,
        paths: c.paths,
        summary: c.summary,
        description: c.description,
        parentId: c.parentId,
      })),
      connections: a.connections.map((e) => ({ id: e.id, from: e.from, to: e.to, kind: e.kind, label: e.label, evidence: e.evidence.slice(0, 3) })),
    };
  },
});

const getInsightsTool = (ix: RepoIndex): AgentTool => ({
  name: 'get_insights',
  description: 'Knowledge-base write-ups for a category: architecture, onboarding, security, api or repository (project history and activity).',
  schema: z.object({ category: z.enum(CATEGORIES) }),
  label: (i) => `Reading ${i.category} notes`,
  run: async (i) =>
    (ix.db.prepare('SELECT title, body_md FROM insights WHERE repo_id=? AND category=? ORDER BY position').all(ix.repoId, i.category) as any[])
      .map((r) => `## ${r.title}\n${String(r.body_md).slice(0, 2500)}`)
      .join('\n\n'),
});

const staticFindingsTool = (ix: RepoIndex): AgentTool => ({
  name: 'static_findings',
  description:
    'Findings from static analysis: the built-in regex patterns (tool "patterns", may be false positives) and, when installed, semgrep/opengrep (code rules), gitleaks (secrets, values redacted) and osv-scanner (known-vulnerable dependencies). Filter by file, directory, tool, kind or minimum severity. Also lists which tools ran.',
  schema: z.object({
    path: z.string().optional().describe('A file, or a directory ending in /'),
    tool: z.string().optional().describe('patterns, semgrep, opengrep, gitleaks or osv-scanner'),
    kind: z.enum(REVIEW_KINDS).optional(),
    min_severity: z.enum(REVIEW_SEVERITIES).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  label: (i) => `Checking static analysis${i.path ? ` for ${i.path}` : ''}`,
  run: async (i) => {
    const p = i.path ? safeGitPath(i.path) : undefined;
    const dirPrefix = p && (i.path!.endsWith('/') || !ix.hasFile(p)) ? `${p.replace(/\/$/, '')}/` : undefined;
    const r = staticFindings(ix.db, ix.repoId, {
      path: dirPrefix ? undefined : p,
      prefix: dirPrefix,
      tool: i.tool,
      kind: i.kind,
      minSeverity: i.min_severity,
      limit: i.limit ?? 40,
    });
    return {
      tools: r.runs.map((x) => `${x.tool}: ${x.status}${x.status === 'ran' ? ` (${x.findings} findings)` : x.note ? ` (${x.note})` : ''}`),
      total: r.total,
      findings: r.findings.map((f) => ({
        tool: f.tool,
        rule: f.ruleId,
        severity: f.severity,
        kind: f.kind,
        path: f.path,
        startLine: f.startLine,
        endLine: f.endLine,
        message: f.message,
      })),
    };
  },
});

/** Tools exposed to the model. All read-only and confined to the repository. The order is the order the model sees them in. */
const TOOL_FACTORIES: ((ix: RepoIndex) => AgentTool)[] = [
  readFileTool,
  listDirTool,
  searchCodeTool,
  grepTool,
  fileInfoTool,
  listSymbolsTool,
  findDefinitionTool,
  findReferencesTool,
  goToDefinitionTool,
  callGraphTool,
  callPathsTool,
  traceFlowTool,
  listEntryPointsTool,
  importerChainTool,
  fileHistoryTool,
  symbolHistoryTool,
  blameTool,
  commitDetailsTool,
  searchHistoryTool,
  listCommitsTool,
  getArchitectureTool,
  getInsightsTool,
  staticFindingsTool,
];

export function repoTools(ix: RepoIndex): AgentTool[] {
  return TOOL_FACTORIES.map((make) => make(ix));
}
