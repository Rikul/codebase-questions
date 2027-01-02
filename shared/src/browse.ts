// Code browsing: the symbol list, text search and quick search (Code tab and the header search).

/** Symbol kinds as the list groups them. Kinds not listed here fall under 'other'. */
export const SYMBOL_GROUPS = [
  { id: 'function', label: 'Functions', icon: 'ƒ', kinds: ['function'] },
  { id: 'method', label: 'Methods', icon: 'm', kinds: ['method'] },
  { id: 'class', label: 'Classes', icon: 'C', kinds: ['class', 'module'] },
  { id: 'type', label: 'Types & interfaces', icon: 'T', kinds: ['type', 'interface', 'enum', 'struct', 'trait'] },
  { id: 'constant', label: 'Constants', icon: 'K', kinds: ['constant'] },
  { id: 'variable', label: 'Variables', icon: 'v', kinds: ['variable'] },
  { id: 'route', label: 'Routes', icon: '⇄', kinds: ['route'] },
  { id: 'other', label: 'Other', icon: '·', kinds: [] as string[] },
] as const;
export type SymbolGroup = (typeof SYMBOL_GROUPS)[number]['id'];

export function symbolGroup(kind: string): SymbolGroup {
  return SYMBOL_GROUPS.find((g) => (g.kinds as readonly string[]).includes(kind))?.id ?? 'other';
}

export type SymbolSort = 'used' | 'name' | 'file';

export interface SymbolItem {
  name: string;
  kind: string;
  path: string;
  line: number;
  endLine: number;
  parent: string | null;
  signature: string | null;
  exported: boolean;
  /** Distinct places that use it (the same count as the Details panel's "Called by"). */
  uses: number;
}

export interface SymbolListResponse {
  items: SymbolItem[];
  /** Symbols matching every filter (the list is paged). */
  total: number;
  /** Per kind group, with every filter but the kind applied. */
  groups: Partial<Record<SymbolGroup, number>>;
  /**
   * Folders for the folder list: the top level, then the children of each folder on the way to the
   * selected one. Counts apply every filter but the folder.
   */
  dirs: { path: string; depth: number; count: number }[];
  /** Symbols with every filter but the folder applied (the "whole repo" count). */
  repoTotal: number;
}

export interface SymbolDetail {
  symbol: SymbolItem;
  /** The definition's first lines. */
  code: string;
  /** The comment just above (or, in Python, the docstring just inside) the definition. */
  doc: string | null;
  /** `line` is the call site; `symbolLine` the caller's definition (null: a file's top level). */
  callers: { name: string; path: string; line: number; symbolLine: number | null }[];
  callerTotal: number;
  callees: { name: string; path: string; line: number | null; package?: string }[];
}

export type SearchMode = 'exact' | 'keywords' | 'meaning';

export interface SearchLine {
  line: number;
  text: string;
  /** Character ranges of the match in `text`. */
  ranges: [number, number][];
  /** Where the line is: "in render()", "import", "definition". */
  where?: string;
  /** The definition the line is in (or starts), so opening it explains that definition. */
  symbol?: { name: string; line: number };
}

export interface SearchFileResult {
  path: string;
  /** Matching lines in this file (exact: all up to a cap; keywords/meaning: the best few). */
  lines: SearchLine[];
  matches: number;
}

export interface SearchResponse {
  mode: SearchMode;
  files: SearchFileResult[];
  /** Matching lines (exact) or passages (keywords, meaning). */
  total: number;
  /** The search stopped at its limit; there are more matches. */
  capped: boolean;
  symbolCount: number;
  fileNameCount: number;
  /** Whether search by meaning can run (embeddings are configured). */
  meaningAvailable: boolean;
  error?: string;
}

export interface QuickSearchResponse {
  symbols: SymbolItem[];
  files: { path: string; lines: number }[];
  text: { total: number; files: number; capped: boolean; lines: { path: string; line: number; text: string; ranges: [number, number][] }[] };
}
