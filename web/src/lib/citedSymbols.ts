import { useEffect, useReducer } from 'react';
import type { Citation, CitedName, CitedSymbol, RepoSummary } from '@cq/shared';
import { MAX_CITED, MAX_CITED_PATHS } from '@cq/shared';
import { post } from './api';

/** A line range in a file; without lines it is the whole file, which has no symbol to look up. */
export interface CodeRange {
  path: string;
  startLine?: number | null;
  endLine?: number | null;
}

type Cited = Citation | CitedName;
const keyOf = (c: Cited) => ('name' in c ? `${c.name}@${c.paths.join(',')}` : `${c.path}:${c.startLine}-${c.endLine}`);
/** Null for a whole file, and for line numbers a model got wrong in a way the server would refuse. */
function toCitation({ path, startLine, endLine }: CodeRange): Citation | null {
  if (!startLine || !Number.isInteger(startLine) || startLine < 1) return null;
  return { path, startLine, endLine: Number.isInteger(endLine) ? Math.max(startLine, endLine!) : startLine };
}

/** Looked-up ranges and names of one analysis of one repository. Links ask one by one; what a render asks for goes in one request. */
class SymbolLookup {
  private known = new Map<string, CitedSymbol | null>();
  private queue = new Map<string, Cited>();
  private sent = new Set<string>();
  private listeners = new Set<() => void>();
  private scheduled = false;
  constructor(
    private repoId: string,
    readonly version: string,
  ) {}

  get(r: Cited) {
    return this.known.get(keyOf(r));
  }
  request(r: Cited) {
    const key = keyOf(r);
    if (this.known.has(key) || this.queue.has(key) || this.sent.has(key)) return;
    this.queue.set(key, r);
    if (this.scheduled) return;
    this.scheduled = true;
    window.setTimeout(() => this.send(), 0);
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  private send() {
    this.scheduled = false;
    const all = [...this.queue.values()];
    this.queue.clear();
    all.forEach((r) => this.sent.add(keyOf(r)));
    for (let i = 0; i < all.length; i += MAX_CITED) {
      const cited = all.slice(i, i + MAX_CITED);
      post<(CitedSymbol | null)[]>(`/repos/${this.repoId}/cited-symbols`, { cited })
        .then((found) => cited.forEach((r, j) => this.known.set(keyOf(r), found[j])))
        // The links stay as they were written; they are looked up again the next time they appear.
        .catch(() => undefined)
        .finally(() => {
          cited.forEach((r) => this.sent.delete(keyOf(r)));
          this.listeners.forEach((fn) => fn());
        });
    }
  }
}

let current: { repoId: string; lookup: SymbolLookup } | null = null;
/** Re-analysis moves definitions, so its results replace the earlier ones. */
function lookupFor(repo: RepoSummary): SymbolLookup {
  const version = `${repo.updatedAt}:${repo.status}`;
  if (current?.repoId !== repo.id || current.lookup.version !== version) current = { repoId: repo.id, lookup: new SymbolLookup(repo.id, version) };
  return current.lookup;
}

/** The definition each range is about: null when there is none, undefined until it is known. */
export const useCitedSymbols = (repo: RepoSummary, ranges: CodeRange[]) => useLookup(repo, ranges.map(toCitation));

/** The definition a name in prose means, given the files mentioned beside it. */
export const useNamedSymbol = (repo: RepoSummary, name: string, paths: string[]) =>
  useLookup(repo, [name.length <= 200 ? { name, paths: paths.slice(0, MAX_CITED_PATHS) } : null])[0];

function useLookup(repo: RepoSummary, cited: (Cited | null)[]): (CitedSymbol | null | undefined)[] {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const lookup = lookupFor(repo);
  const key = cited.map((c) => c && keyOf(c)).join('|');
  useEffect(() => {
    const stop = lookup.subscribe(refresh);
    cited.forEach((c) => c && lookup.request(c));
    return stop;
    // `key` stands for `cited`, which is a new array on every render.
  }, [lookup, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return cited.map((c) => (c ? lookup.get(c) : null));
}
