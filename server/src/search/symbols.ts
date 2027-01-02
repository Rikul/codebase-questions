import type { SymbolDetail, SymbolGroup, SymbolItem, SymbolListResponse, SymbolSort } from '@cq/shared';
import { symbolGroup } from '@cq/shared';
import type { DB } from '../db/index.js';
import { CallGraph } from '../agent/callgraph.js';
import { RepoIndex } from '../agent/tools.js';

// The symbol list (Code › Symbols) and the symbols part of quick search. Everything comes from the
// stored analysis: definitions from the parsers, "used by" from the reference index.

interface Row extends SymbolItem {
  group: SymbolGroup;
  isTest: boolean;
  lower: string;
}

/** What browsing a repo reads on every request, cached until the analysis changes. */
export interface RepoFacts {
  /** Every symbol, with its use count. */
  rows: Row[];
  /** Paths of test files. */
  tests: Set<string>;
  files: { path: string; lines: number }[];
}

const cache = new Map<string, { stamp: string; facts: RepoFacts }>();

/** Drop the cached symbols (the index was rebuilt). */
export function invalidateSymbols(repoId: string) {
  cache.delete(repoId);
}

export function repoFacts(db: DB, repoId: string): RepoFacts {
  const stamp = String((db.prepare('SELECT updated_at FROM repos WHERE id=?').get(repoId) as { updated_at?: string } | undefined)?.updated_at ?? '');
  const hit = cache.get(repoId);
  if (hit && hit.stamp === stamp) return hit.facts;
  // Distinct callers per definition, counted as the call graph counts them: imports and a
  // definition's own line are not uses. Counted per target name, so two definitions on one line
  // (`const a = 1, b = 2`) each get their own; uses without a name count for every definition there.
  const uses = new Map<string, Map<string | null, number>>();
  for (const r of db
    .prepare(
      `SELECT target_path AS p, target_line AS l, target_symbol AS s, count(DISTINCT path || ':' || coalesce(from_line, 0)) AS n FROM refs
       WHERE repo_id=? AND kind != 'import' AND target_path IS NOT NULL AND target_line IS NOT NULL
         AND NOT (path = target_path AND coalesce(from_line, 0) = target_line AND kind != 'call')
       GROUP BY target_path, target_line, target_symbol`,
    )
    .iterate(repoId) as Iterable<{ p: string; l: number; s: string | null; n: number }>) {
    const k = `${r.p}:${r.l}`;
    (uses.get(k) ?? uses.set(k, new Map()).get(k)!).set(r.s, r.n);
  }
  const tests = new Set(
    (db.prepare(`SELECT path FROM files WHERE repo_id=? AND json_extract(meta, '$.isTest')`).all(repoId) as { path: string }[]).map((r) => r.path),
  );
  const raw = db.prepare('SELECT path, name, kind, line, end_line, parent, signature, exported FROM symbols WHERE repo_id=?').all(repoId) as {
    path: string;
    name: string;
    kind: string;
    line: number;
    end_line: number | null;
    parent: string | null;
    signature: string | null;
    exported: number;
  }[];
  const namesAt = new Map<string, Set<string>>();
  for (const s of raw) {
    const k = `${s.path}:${s.line}`;
    const names = namesAt.get(k) ?? namesAt.set(k, new Set()).get(k)!;
    names.add(s.name);
    if (s.parent) names.add(`${s.parent}.${s.name}`);
  }
  const usesOf = (s: (typeof raw)[number]) => {
    const at = uses.get(`${s.path}:${s.line}`);
    if (!at) return 0;
    const own = new Set([s.name, s.parent ? `${s.parent}.${s.name}` : s.name]);
    const names = namesAt.get(`${s.path}:${s.line}`)!;
    let n = 0;
    for (const [target, count] of at) if (target === null || own.has(target) || !names.has(target)) n += count;
    return n;
  };
  const rows = raw.map((s): Row => ({
    name: s.name,
    kind: s.kind,
    path: s.path,
    line: s.line,
    endLine: s.end_line ?? s.line,
    parent: s.parent,
    signature: s.signature,
    exported: Boolean(s.exported),
    uses: usesOf(s),
    group: symbolGroup(s.kind),
    isTest: tests.has(s.path),
    lower: s.name.toLowerCase(),
  }));
  const files = db.prepare('SELECT path, lines FROM files WHERE repo_id=? ORDER BY path').all(repoId) as RepoFacts['files'];
  const facts = { rows, tests, files };
  cache.set(repoId, { stamp, facts });
  return facts;
}

export const symbolRows = (db: DB, repoId: string): Row[] => repoFacts(db, repoId).rows;

const item = ({ group: _g, isTest: _t, lower: _l, ...s }: Row): SymbolItem => s;

export interface SymbolFilter {
  group?: SymbolGroup;
  /** A folder (no trailing slash); empty for the whole repo. */
  dir?: string;
  exportedOnly?: boolean;
  includeTests?: boolean;
  unusedOnly?: boolean;
  /** Part of the name, any case. */
  q?: string;
  sort?: SymbolSort;
  limit?: number;
  offset?: number;
}

const inDir = (path: string, dir: string) => !dir || path.startsWith(`${dir}/`);

export function listSymbols(db: DB, repoId: string, f: SymbolFilter): SymbolListResponse {
  const dir = (f.dir ?? '').replace(/^\/+|\/+$/g, '');
  const q = f.q?.trim().toLowerCase() ?? '';
  const base = symbolRows(db, repoId).filter(
    (s) => (f.includeTests || !s.isTest) && (!f.exportedOnly || s.exported) && (!f.unusedOnly || s.uses === 0) && (!q || s.lower.includes(q)),
  );
  const ofGroup = f.group ? base.filter((s) => s.group === f.group) : base;
  const matched = ofGroup.filter((s) => inDir(s.path, dir));

  const groups: SymbolListResponse['groups'] = {};
  for (const s of base) if (inDir(s.path, dir)) groups[s.group] = (groups[s.group] ?? 0) + 1;

  const sorted = [...matched].sort(
    f.sort === 'name'
      ? (a, b) => a.lower.localeCompare(b.lower) || a.path.localeCompare(b.path)
      : f.sort === 'file'
        ? (a, b) => a.path.localeCompare(b.path) || a.line - b.line
        : (a, b) => b.uses - a.uses || a.lower.localeCompare(b.lower),
  );
  const offset = Math.max(0, f.offset ?? 0);
  const limit = Math.min(500, Math.max(1, f.limit ?? 200));
  return { items: sorted.slice(offset, offset + limit).map(item), total: matched.length, groups, dirs: folderList(ofGroup, dir), repoTotal: ofGroup.length };
}

/** The top level, and the children of each folder on the way down to `dir`, with symbol counts. */
function folderList(rows: Row[], dir: string): SymbolListResponse['dirs'] {
  const chain = dir ? dir.split('/') : [];
  const out: SymbolListResponse['dirs'] = [];
  for (let depth = 0; depth <= chain.length; depth++) {
    const parent = chain.slice(0, depth).join('/');
    const counts = new Map<string, number>();
    for (const s of rows) {
      if (!inDir(s.path, parent)) continue;
      const rest = (parent ? s.path.slice(parent.length + 1) : s.path).split('/');
      if (rest.length < 2) continue; // a file directly in `parent`
      const child = parent ? `${parent}/${rest[0]}` : rest[0];
      counts.set(child, (counts.get(child) ?? 0) + 1);
    }
    const kids = [...counts].sort(([a], [b]) => a.localeCompare(b));
    // Insert each level's children right after the folder they belong to.
    const at = depth === 0 ? 0 : out.findIndex((d) => d.path === parent) + 1;
    out.splice(at, 0, ...kids.map(([path, count]) => ({ path, depth, count })));
  }
  return out;
}

/** Symbols whose name contains `q`: exact names first, then prefixes, then the most used. */
export function findSymbols(db: DB, repoId: string, q: string, limit = 8): SymbolItem[] {
  const lower = q.trim().toLowerCase();
  if (!lower) return [];
  const rank = (s: Row) => (s.lower === lower ? 0 : s.lower.startsWith(lower) ? 1 : 2);
  return symbolRows(db, repoId)
    .filter((s) => s.lower.includes(lower) && s.group !== 'route')
    .sort((a, b) => rank(a) - rank(b) || Number(a.isTest) - Number(b.isTest) || b.uses - a.uses || a.name.length - b.name.length)
    .slice(0, limit)
    .map(item);
}

export function countSymbols(db: DB, repoId: string, q: string): number {
  const lower = q.trim().toLowerCase();
  // Routes are left out, as in findSymbols, so the count matches the list it stands for.
  return lower ? symbolRows(db, repoId).filter((s) => s.lower.includes(lower) && s.group !== 'route').length : 0;
}

const DOC_LINES = 12;
const CODE_LINES = 8;

/** The comment block right above a definition, or a Python docstring right inside it. */
function docComment(lines: string[], line: number): string | null {
  const above: string[] = [];
  for (let i = line - 2; i >= 0 && above.length < DOC_LINES; i--) {
    const t = lines[i].trim();
    if (!t) break;
    if (/^(\/\/|\/\*|\*|#(?!include|define|\[|!)|--|"""|''')/.test(t) || t.endsWith('*/')) above.unshift(t);
    else if (/^@|^#\[/.test(t))
      continue; // decorators and attributes between the comment and the definition
    else break;
  }
  let text = above
    .map((l) => l.replace(/^(\/\*\*?|\*\/|\*|\/\/\/?|#|--)\s?/, '').replace(/\*\/$/, ''))
    .join(' ')
    .trim();
  if (!text) {
    const next = (lines[line] ?? '').trim();
    const m = next.match(/^[rubf]*("""|''')(.*)/i);
    if (m) {
      const rest = [m[2]];
      for (let i = line + 1; i < lines.length && i < line + DOC_LINES && !rest.join(' ').includes(m[1]); i++) rest.push(lines[i].trim());
      text = rest.join(' ').split(m[1])[0].trim();
    }
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 400) : null;
}

/** One symbol for the preview beside the list: its first lines, comment, callers and callees. */
/** `name` tells apart definitions that start on the same line (`const a = 1, b = 2`). */
export function symbolDetail(db: DB, repoId: string, path: string, line: number, name: string): SymbolDetail | null {
  const row = symbolRows(db, repoId).find((s) => s.path === path && s.line === line && s.name === name);
  if (!row) return null;
  const ix = new RepoIndex(db, repoId);
  let lines: string[] = [];
  try {
    lines = ix.content(path).split('\n');
  } catch {
    /* the file is not stored: no code */
  }
  // The stored symbols, not the cached rows: a re-analysis may have replaced them since.
  const stored = ix.symbols(path).find((s) => s.line === line && s.name === name);
  if (!stored) return null;
  const g = new CallGraph(ix);
  const node = g.node(stored);
  const callers = g.callers(node, 8);
  const callees = g.callees(node, 12);
  return {
    symbol: item(row),
    code: lines.slice(line - 1, Math.min(row.endLine, line - 1 + CODE_LINES)).join('\n'),
    doc: lines.length ? docComment(lines, line) : null,
    callers: callers.callers.map((c) => ({
      name: c.caller.topLevel ? c.caller.path : c.caller.name,
      path: c.sites[0].path,
      line: c.sites[0].line,
      symbolLine: c.caller.topLevel ? null : c.caller.line,
    })),
    callerTotal: callers.total,
    callees: callees.map((c) =>
      c.target
        ? { name: c.target.name, path: c.target.path, line: c.target.topLevel ? null : c.target.line }
        : { name: c.qualified ?? c.name, path: c.package!, line: null, package: c.package },
    ),
  };
}
