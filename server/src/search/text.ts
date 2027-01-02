import vm from 'node:vm';
import type { QuickSearchResponse, SearchFileResult, SearchLine, SearchMode, SearchResponse } from '@cq/shared';
import type { DB } from '../db/index.js';
import type { EmbeddingProvider } from '../llm/provider.js';
import { keywordSearch, tokenize, vectorSearch } from '../qa/retrieve.js';
import { countSymbols, findSymbols, repoFacts } from './symbols.js';

// Text search over the stored chunks (Code › Search and quick search). Files are read from the
// database, not the checkout, so an imported project without its source can be searched too.

/** Most matching lines collected, and most counted, for exact search. */
const MAX_LINES = 1000;
const MAX_COUNT = 5000;
/** Lines kept per file for the results page. */
const MAX_LINES_PER_FILE = 50;
/** Passages ranked for keyword and meaning search. */
const MAX_PASSAGES = 40;
const BUDGET_MS = 3000;
/** Chunks handed to the matcher at a time, so a search without a substring to narrow by never holds them all. */
const BATCH = 500;
const MAX_QUERY = 500;

export interface TextSearchOptions {
  q: string;
  mode?: SearchMode;
  matchCase?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  /** A folder (no trailing slash); empty for the whole repo. */
  dir?: string;
  includeTests?: boolean;
  /** Generated and data files, which are left out of search by default. */
  includeGenerated?: boolean;
}

interface ChunkRow {
  path: string;
  start_line: number;
  content: string;
}

/**
 * Runs in a separate context with a time limit, as a user's regular expression can take
 * exponential time. Called once per batch of chunks; `state` carries the matching lines
 * (deduplicated: chunks overlap) with their match ranges from one batch to the next.
 */
const MATCH_SCRIPT = new vm.Script(`(() => {
  if (!state.re) Object.assign(state, { re: new RegExp(pattern, flags), out: [], seen: new Set(), files: new Set(), count: 0, capped: false });
  const { re, out, seen, files } = state;
  const ranges = (text) => {
    const r = [];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) && r.length < 20) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      r.push([m.index, m.index + m[0].length]);
    }
    return r;
  };
  for (const row of rows) {
    const lines = String(row.content).split('\\n');
    for (let i = 0; i < lines.length; i++) {
      const k = row.path + ':' + (row.start_line + i);
      if (seen.has(k)) continue;
      const r = ranges(lines[i]);
      if (!r.length) continue;
      seen.add(k);
      files.add(row.path);
      state.count++;
      if (out.length < maxLines) out.push({ path: row.path, line: row.start_line + i, text: lines[i].slice(0, 400), ranges: r });
      if (state.count >= maxCount) { state.capped = true; return; }
    }
  }
})()`);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The regular expression a search runs, or an error message. */
export function searchPattern(o: Pick<TextSearchOptions, 'q' | 'matchCase' | 'wholeWord' | 'regex'>): { pattern: string; flags: string } | { error: string } {
  let pattern = o.regex ? o.q : escapeRe(o.q);
  if (o.wholeWord) pattern = `(?<![\\w$])(?:${pattern})(?![\\w$])`;
  const flags = `g${o.matchCase ? '' : 'i'}`;
  try {
    new RegExp(pattern, flags);
  } catch (e) {
    return { error: `Invalid regular expression: ${(e as Error).message}` };
  }
  return { pattern, flags };
}

/**
 * Chunks that can hold a match, as an iterator: SQLite narrows plain searches by substring before
 * any line is split, and skips test files unless they are wanted.
 */
function candidateChunks(db: DB, repoId: string, o: TextSearchOptions, tests: Set<string> | null): Iterable<ChunkRow> {
  const where = ['repo_id = ?'];
  const args: unknown[] = [repoId];
  if (!o.includeGenerated) where.push('searchable = 1');
  const dir = (o.dir ?? '').replace(/^\/+|\/+$/g, '');
  if (dir) {
    where.push(`path LIKE ? ESCAPE '\\'`);
    args.push(`${dir.replace(/[\\%_]/g, '\\$&')}/%`);
  }
  if (!o.regex) {
    if (o.matchCase) {
      where.push('instr(content, ?) > 0');
      args.push(o.q);
    } else {
      // LIKE ignores case for ASCII letters only; other text is compared as written.
      where.push(`content LIKE ? ESCAPE '\\'`);
      args.push(`%${o.q.replace(/[\\%_]/g, '\\$&')}%`);
    }
  }
  const rows = db
    .prepare(`SELECT path, start_line, content FROM chunks WHERE ${where.join(' AND ')} ORDER BY path, start_line`)
    .iterate(...args) as Iterable<ChunkRow>;
  return tests ? filterIter(rows, (r) => !tests.has(r.path)) : rows;
}

function* filterIter<T>(it: Iterable<T>, keep: (x: T) => boolean): Iterable<T> {
  for (const x of it) if (keep(x)) yield x;
}

interface MatchRun {
  out: { path: string; line: number; text: string; ranges: [number, number][] }[];
  count: number;
  /** Files with a match (all of them, not only those in `out`). */
  files: number;
  capped: boolean;
}

/** Match chunks in batches within one time budget; stops early once `maxCount` lines matched. */
function runMatch(rows: Iterable<ChunkRow>, pattern: string, flags: string, maxLines: number): MatchRun | { error: string } {
  const state: Record<string, any> = {};
  const context = vm.createContext({ state, pattern, flags, maxLines, maxCount: MAX_COUNT, rows: [] as ChunkRow[] });
  const started = Date.now();
  const tooSlow = { error: `This search took over ${BUDGET_MS / 1000}s; use a simpler pattern or a folder.` };
  const run = (batch: ChunkRow[]) => {
    const left = BUDGET_MS - (Date.now() - started);
    if (left <= 0) return false;
    context.rows = batch;
    try {
      MATCH_SCRIPT.runInContext(context, { timeout: left });
    } catch (e) {
      if ((e as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return false;
      throw e;
    }
    return true;
  };
  let batch: ChunkRow[] = [];
  for (const r of rows) {
    batch.push(r);
    if (batch.length < BATCH) continue;
    if (!run(batch)) return tooSlow;
    batch = [];
    if (state.capped) break;
  }
  if (!state.capped && !run(batch)) return tooSlow;
  return { out: state.out ?? [], count: state.count ?? 0, files: state.files?.size ?? 0, capped: Boolean(state.capped) };
}

interface SymRange {
  name: string;
  kind: string;
  line: number;
  endLine: number;
}

const CALLABLE = new Set(['function', 'method', 'route']);
const IMPORT_LINE =
  /^\s*(import\b|from\s+\S+\s+import\b|export\s+(\*|\{[^}]*\})\s+from\b|(const|let|var)\s+.*=\s*require\(|use\s|using\s|#\s*include\b|require(_relative)?[\s(]|package\s)/;

/** "in render()", "definition", "import": where a line sits, from the stored definitions. */
function annotate(db: DB, repoId: string, files: SearchFileResult[]) {
  if (!files.length) return;
  const stmt = db.prepare('SELECT name, kind, line, coalesce(end_line, line) AS endLine FROM symbols WHERE repo_id=? AND path=? ORDER BY line');
  for (const f of files) {
    const syms = stmt.all(repoId, f.path) as SymRange[];
    for (const l of f.lines) {
      if (IMPORT_LINE.test(l.text)) {
        l.where = 'import';
        continue;
      }
      const starts = syms.find((s) => s.line === l.line && s.kind !== 'route');
      if (starts) {
        l.where = 'definition';
        l.symbol = { name: starts.name, line: starts.line };
        continue;
      }
      // Innermost: the containing definition that starts last.
      const inside = syms.filter((s) => s.line < l.line && s.endLine >= l.line).pop();
      if (inside) {
        l.where = `in ${inside.name}${CALLABLE.has(inside.kind) ? '()' : ''}`;
        l.symbol = { name: inside.name, line: inside.line };
      }
    }
  }
}

function groupByFile(lines: { path: string; line: number; text: string; ranges: [number, number][] }[], perFile = MAX_LINES_PER_FILE): SearchFileResult[] {
  const byPath = new Map<string, SearchFileResult>();
  for (const l of lines) {
    const f = byPath.get(l.path) ?? byPath.set(l.path, { path: l.path, lines: [], matches: 0 }).get(l.path)!;
    f.matches++;
    if (f.lines.length < perFile) f.lines.push({ line: l.line, text: l.text, ranges: l.ranges });
  }
  return [...byPath.values()];
}

/** File paths containing `q` (any case), the file names first: the same matching the File names list uses. */
function matchingFiles(db: DB, repoId: string, q: string): { path: string; lines: number }[] {
  const lower = q.trim().toLowerCase();
  if (!lower) return [];
  const base = (p: string) => p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  return repoFacts(db, repoId)
    .files.filter((f) => f.path.toLowerCase().includes(lower))
    .sort((a, b) => Number(!base(a.path).includes(lower)) - Number(!base(b.path).includes(lower)) || a.path.length - b.path.length);
}

const empty = (mode: SearchMode, meaningAvailable: boolean, error?: string): SearchResponse => ({
  mode,
  files: [],
  total: 0,
  capped: false,
  symbolCount: 0,
  fileNameCount: 0,
  meaningAvailable,
  ...(error ? { error } : {}),
});

export async function searchText(db: DB, repoId: string, o: TextSearchOptions, embeddings: EmbeddingProvider | null): Promise<SearchResponse> {
  const mode = o.mode ?? 'exact';
  const q = o.q.slice(0, MAX_QUERY);
  if (!q.trim()) return empty(mode, Boolean(embeddings));
  const opts = { ...o, q };
  if (mode === 'exact') return exactSearch(db, repoId, opts, Boolean(embeddings));
  if (mode === 'meaning' && !embeddings) return empty(mode, false, 'Search by meaning needs embeddings (set OPENAI_API_KEY and re-analyze).');
  return rankedSearch(db, repoId, opts, mode === 'meaning' ? embeddings : null, Boolean(embeddings));
}

function exactSearch(db: DB, repoId: string, o: TextSearchOptions, meaningAvailable: boolean): SearchResponse {
  const p = searchPattern(o);
  if ('error' in p) return empty('exact', meaningAvailable, p.error);
  const rows = candidateChunks(db, repoId, o, o.includeTests ? null : repoFacts(db, repoId).tests);
  const run = runMatch(rows, p.pattern, p.flags, MAX_LINES);
  if ('error' in run) return empty('exact', meaningAvailable, run.error);
  const files = groupByFile(run.out);
  annotate(db, repoId, files);
  return {
    mode: 'exact',
    files,
    total: run.count,
    capped: run.capped || run.out.length < run.count,
    // Names containing the text, as the Symbols and File names lists show them.
    symbolCount: countSymbols(db, repoId, o.q),
    fileNameCount: matchingFiles(db, repoId, o.q).length,
    meaningAvailable,
  };
}

/** Keywords (full-text index, ranked) or meaning (embeddings): the best passages, grouped by file in rank order. */
async function rankedSearch(
  db: DB,
  repoId: string,
  o: TextSearchOptions,
  embeddings: EmbeddingProvider | null,
  meaningAvailable: boolean,
): Promise<SearchResponse> {
  const mode: SearchMode = embeddings ? 'meaning' : 'keywords';
  const terms = tokenize(o.q);
  // The folder and test filters apply inside the ranking, before its limit.
  const scope = { dir: o.dir, excludeTests: !o.includeTests };
  const ids = embeddings
    ? (await vectorSearch(db, repoId, o.q, embeddings, MAX_PASSAGES, scope)).map((x) => x.id)
    : keywordSearch(db, repoId, terms, MAX_PASSAGES, { scope });
  const get = db.prepare('SELECT path, start_line, end_line, content FROM chunks WHERE id=?');
  const chunks = ids.map((id) => get.get(id) as (ChunkRow & { end_line: number }) | undefined).filter((c): c is ChunkRow & { end_line: number } => Boolean(c));
  const termRe = terms.length ? new RegExp(terms.map(escapeRe).join('|'), 'gi') : null;
  const files = new Map<string, SearchFileResult>();
  for (const c of chunks) {
    const lines = c.content.split('\n');
    const picked: SearchLine[] = [];
    lines.forEach((text, i) => {
      if (picked.length >= 3 || !termRe) return;
      const ranges: [number, number][] = [];
      termRe.lastIndex = 0;
      for (let m = termRe.exec(text); m && ranges.length < 20; m = termRe.exec(text)) ranges.push([m.index, m.index + m[0].length]);
      if (ranges.length) picked.push({ line: c.start_line + i, text: text.slice(0, 400), ranges });
    });
    // A passage found by meaning may not contain the words: show its first lines.
    if (!picked.length)
      lines
        .map((text, i) => ({ text, i }))
        .filter((x) => x.text.trim())
        .slice(0, 3)
        .forEach((x) => picked.push({ line: c.start_line + x.i, text: x.text.slice(0, 400), ranges: [] }));
    const f = files.get(c.path) ?? files.set(c.path, { path: c.path, lines: [], matches: 0 }).get(c.path)!;
    f.matches++;
    for (const l of picked) if (!f.lines.some((x) => x.line === l.line)) f.lines.push(l);
  }
  const out = [...files.values()];
  for (const f of out) f.lines.sort((a, b) => a.line - b.line);
  annotate(db, repoId, out);
  return {
    mode,
    files: out,
    total: chunks.length,
    capped: false,
    symbolCount: countSymbols(db, repoId, o.q),
    fileNameCount: matchingFiles(db, repoId, o.q).length,
    meaningAvailable,
  };
}

/** Quick search (the header box): symbols, file names and the first few text matches, as you type. */
export function quickSearch(db: DB, repoId: string, q: string, only?: 'symbols' | 'files' | 'text'): QuickSearchResponse {
  const query = q.trim().slice(0, MAX_QUERY);
  const out: QuickSearchResponse = { symbols: [], files: [], text: { total: 0, files: 0, capped: false, lines: [] } };
  if (!query) return out;
  if (!only || only === 'symbols') out.symbols = findSymbols(db, repoId, query, only ? 20 : 6);
  if (!only || only === 'files') out.files = matchingFiles(db, repoId, query).slice(0, only ? 20 : 5);
  if ((!only || only === 'text') && query.length >= 2) {
    const p = searchPattern({ q: query });
    if ('error' in p) return out;
    const limit = only ? 20 : 4;
    // Code first: test files only when nothing else matches.
    let run = runMatch(candidateChunks(db, repoId, { q: query }, repoFacts(db, repoId).tests), p.pattern, p.flags, limit);
    if (!('error' in run) && !run.count) run = runMatch(candidateChunks(db, repoId, { q: query }, null), p.pattern, p.flags, limit);
    if (!('error' in run)) out.text = { total: run.count, files: run.files, capped: run.capped, lines: run.out };
  }
  return out;
}
