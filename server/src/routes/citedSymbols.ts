import type { Citation, CitedName, CitedSymbol } from '@cq/shared';
import type { RepoIndex, SymbolRow } from '../agent/tools.js';

/** How much of a range and a definition must coincide for the range to mean the definition. */
const SAME = 0.5;
/** How much of a definition a range must cover to mean all of it, not a part. */
const COVERS = 0.8;
/** How much of a range that covers several definitions the largest must fill to stand for it. */
const MAIN = 0.2;

const overlap = (s: SymbolRow, a: number, b: number) => Math.min(s.endLine, b) - Math.max(s.line, a) + 1;
const contains = (s: SymbolRow, a: number, b: number) => s.line <= a && s.endLine >= b;

const found = (s: SymbolRow, partial: boolean, more = 0): CitedSymbol => ({
  path: s.path,
  name: s.parent && s.kind !== 'route' ? `${s.parent}.${s.name}` : s.name,
  kind: s.kind,
  line: s.line,
  partial,
  more,
});

/**
 * The definition a cited range is about. Models cite ranges a line or two off, or just a definition's first
 * line, and search results cover several definitions, so in order: the definition that starts at a single
 * cited line, the one that nearly is the range, the innermost around it, or the largest of those it covers.
 */
export function citedSymbol(symbols: SymbolRow[], start: number, end: number): CitedSymbol | null {
  const touched = symbols.filter((s) => overlap(s, start, end) > 0);
  const innermostFirst = [...touched].sort((x, y) => x.endLine - x.line - (y.endLine - y.line));
  if (start === end) {
    const defined = innermostFirst.find((s) => s.line === start);
    if (defined) return found(defined, false);
  }
  const likeness = (s: SymbolRow) => overlap(s, start, end) / (Math.max(s.endLine, end) - Math.min(s.line, start) + 1);
  const same = innermostFirst
    .filter((s) => overlap(s, start, end) >= COVERS * (s.endLine - s.line + 1))
    .map((s) => ({ s, v: likeness(s) }))
    .sort((x, y) => y.v - x.v)[0];
  if (same && same.v >= SAME) return found(same.s, false);
  const around = innermostFirst.find((s) => contains(s, start, end));
  if (around) return found(around, true);
  // Members are counted with their class.
  const outer = touched.filter((s) => !touched.some((o) => o !== s && contains(o, s.line, s.endLine) && o.endLine - o.line > s.endLine - s.line));
  const main = outer.sort((x, y) => overlap(y, start, end) - overlap(x, start, end))[0];
  return main && overlap(main, start, end) >= MAIN * (end - start + 1) ? found(main, false, outer.length - 1) : null;
}

/** Names that read as code: `loadUser`, `load_user`, `Loader`, not `content` or `main`, which are also plain words. */
const CODE_NAME = /[a-z0-9][A-Z]|_|^[A-Z]/;

/**
 * The definition a name in prose means: the one in a file mentioned beside it, or else the only function,
 * class or type of that name in the repository. Ambiguous names and plain words mean nothing.
 */
function namedSymbol(ix: RepoIndex, symbolsOf: (path: string) => SymbolRow[], { name, paths }: CitedName): CitedSymbol | null {
  const [base, parent] = name.split('.').reverse();
  const matches = (s: SymbolRow) => s.name === base && s.kind !== 'route' && (!parent || s.parent === parent);
  for (const p of paths) {
    const own = symbolsOf(p).filter(matches);
    // Overloads and same-named members: the outermost, then the first.
    if (own.length) return found(own.find((s) => !s.parent) ?? own[0], false);
  }
  if (!parent && !CODE_NAME.test(name)) return null;
  const all = ix.definitions(base).filter((s) => matches(s) && s.kind !== 'variable' && s.kind !== 'constant');
  return all.length === 1 ? found(all[0], false) : null;
}

export function citedSymbols(ix: RepoIndex, cited: (Citation | CitedName)[]): (CitedSymbol | null)[] {
  const byPath = new Map<string, SymbolRow[]>();
  const symbolsOf = (path: string) => {
    const known = byPath.get(path) ?? ix.symbols(path);
    byPath.set(path, known);
    return known;
  };
  return cited.map((c) => ('name' in c ? namedSymbol(ix, symbolsOf, c) : citedSymbol(symbolsOf(c.path), c.startLine, Math.max(c.startLine, c.endLine))));
}
