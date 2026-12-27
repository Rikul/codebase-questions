import type { CitedSymbol } from '@cq/shared';
import { type CodeRange, useCitedSymbols, useNamedSymbol } from '../lib/citedSymbols';
import { useRepo } from '../lib/repoContext';
import type { FileTarget } from './FilesView';

const linesOf = (r: CodeRange) => (r.startLine ? `${r.startLine}${r.endLine && r.endLine !== r.startLine ? `-${r.endLine}` : ''}` : '');

/** Where a range opens: on the definition it is about, which the details panel then explains, or else on its lines. */
function targetOf(r: CodeRange, symbol: CitedSymbol | null | undefined, exact = false): FileTarget {
  const lines = { startLine: r.startLine ?? undefined, endLine: r.endLine ?? r.startLine ?? undefined };
  if (!symbol) return { path: r.path, ...lines };
  const { name, line } = symbol;
  return { path: r.path, symbol: { name, line }, ...(symbol.partial || exact ? lines : { at: line }) };
}

interface RefProps extends CodeRange {
  /** The lines as written, when there is more to them than the range (`12-30, 40`). */
  lines?: string;
  /** The path as it was cited, shown when the range is not about a definition. */
  shownPath?: string;
  /** The lines are the point (a finding), so show and highlight them even when they are a whole definition. */
  exact?: boolean;
  /** Leave out the file, where the page already names it. */
  inFile?: boolean;
  /** Added to the tooltip. */
  note?: string;
}

function RefButton({ symbol, lines, shownPath, exact, inFile, note, ...range }: RefProps & { symbol: CitedSymbol | null | undefined }) {
  const { openTarget } = useRepo();
  const at = lines ?? linesOf(range);
  const file = range.path.split('/').pop();
  // The lines still matter for a place inside a function, or when several ranges were cited.
  const place = symbol && (symbol.partial || exact || lines !== undefined) ? at : '';
  const title = [`${symbol ? `${symbol.kind} ${symbol.name} · ` : ''}${range.path}${at ? `:${at}` : ''}`, note].filter(Boolean).join('\n');
  return (
    <button className="cite" title={title} onClick={() => openTarget(targetOf(range, symbol, exact))}>
      {symbol ? (
        <>
          {symbol.name}
          {symbol.more > 0 && ` +${symbol.more}`}
          {(!inFile || place) && <span className="cite-file">{inFile ? `line ${place}` : `${file}${place ? `:${place}` : ''}`}</span>}
        </>
      ) : inFile ? (
        `line ${at}`
      ) : (
        `${shownPath ?? range.path}${at ? `:${at}` : ''}`
      )}
    </button>
  );
}

/** A link to code, named after the function (or class, route, ...) its lines are about. */
export function CodeRef(props: RefProps) {
  const { repo } = useRepo();
  const [symbol] = useCitedSymbols(repo, [props]);
  return <RefButton {...props} symbol={symbol} />;
}

/** Links to code, each function once. */
export function CodeRefs({ refs, max }: { refs: (CodeRange & { note?: string })[]; max: number }) {
  const { repo } = useRepo();
  const symbols = useCitedSymbols(repo, refs);
  const seen = new Set<string>();
  const shown = refs
    .map((r, i) => ({ r, symbol: symbols[i] }))
    .filter(({ r, symbol }) => {
      const key = symbol && !symbol.partial ? `${r.path}#${symbol.name}@${symbol.line}` : `${r.path}:${linesOf(r)}`;
      return !seen.has(key) && seen.add(key);
    });
  return (
    <>
      {shown.slice(0, max).map(({ r, symbol }) => (
        <RefButton key={`${r.path}:${linesOf(r)}`} {...r} symbol={symbol} />
      ))}
    </>
  );
}

/** A name in prose (`resolveTarget`, `Billing.charge()`): a link when it is clear which definition it means. */
export function NamedRef({ text, name, paths }: { text: string; name: string; paths: string[] }) {
  const { repo, openTarget } = useRepo();
  const symbol = useNamedSymbol(repo, name, paths);
  if (!symbol) return <code>{text}</code>;
  return (
    <button
      className="cite"
      title={`${symbol.kind} ${symbol.name} · ${symbol.path}:${symbol.line}`}
      onClick={() => openTarget(targetOf({ path: symbol.path }, symbol))}
    >
      {text}
    </button>
  );
}

/** Opens a function whose name is already known (and shown) at the definition its lines are about. */
export function CodeName({ name, ...range }: CodeRange & { name: string }) {
  const { repo, openTarget } = useRepo();
  const [symbol] = useCitedSymbols(repo, [range]);
  return (
    <button className="plain-btn link" title={`${range.path}:${linesOf(range)}`} onClick={() => openTarget(targetOf(range, symbol))}>
      {name}
    </button>
  );
}
