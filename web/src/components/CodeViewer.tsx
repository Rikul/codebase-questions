import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { highlight } from '../lib/highlight';

interface Props {
  code: string;
  lang?: string | null;
  /** Line number of the first line of `code`. */
  firstLine?: number;
  highlightStart?: number | null;
  highlightEnd?: number | null;
  /** Line to scroll into view (centered) without highlighting it, instead of to the highlight. */
  scrollLine?: number | null;
  /** Change this to scroll to the same line again. */
  scrollAgain?: number;
  full?: boolean;
  title?: React.ReactNode;
  actions?: React.ReactNode;
  /** Identifiers to make clickable (e.g. symbols defined or referenced in this file). */
  identifiers?: Set<string>;
  onIdentifierClick?: (name: string, line: number) => void;
  onExplainSelection?: (sel: { text: string; startLine: number; endLine: number }) => void;
  activeLine?: number | null;
  /** Blame ranges for a gutter column (line numbers refer to `firstLine`-based lines). */
  blame?: { start: number; end: number; sha: string; author: string; date: string; summary: string }[] | null;
  onBlameClick?: (sha: string) => void;
  /** Color +/- lines of a unified diff. */
  diff?: boolean;
}

function initials(name: string) {
  return name
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');
}

function age(date: string) {
  const days = (Date.now() - new Date(date).getTime()) / 86_400_000;
  if (days < 1) return 'today';
  if (days < 60) return `${Math.round(days)}d`;
  if (days < 730) return `${Math.round(days / 30)}mo`;
  return `${Math.round(days / 365)}y`;
}

/**
 * The whole file is one scroll, rendered in blocks of lines. Off-screen blocks skip layout and paint
 * (`content-visibility: auto` on `.code-chunk`) but stay in the page, so find-in-page and selection
 * work across the file. Each block is highlighted when it first comes near the screen.
 */
const CHUNK_LINES = 200;
/** Lines highlighted before a block and then dropped, so a comment or string opened above it is colored right. */
const CONTEXT_LINES = 40;
const HIGHLIGHT_CHARS = 50_000;
/** Files longer than this get "Find in file" and "Go to line" boxes in the header (full-height viewers always get Find). */
const GOTO_MIN_LINES = 100;
/** Matches marked by Find; the count shows "+" beyond this. */
const MAX_MATCHES = 2000;
const EMPTY_LINES: ReadonlySet<number> = new Set();

type FindMatch = { line: number; col: number };

/** Case-insensitive matches of `query` in the lines, as (line number, column). */
function findMatches(lines: string[], firstLine: number, query: string): FindMatch[] {
  const q = query.toLowerCase();
  const out: FindMatch[] = [];
  if (!q) return out;
  for (let i = 0; i < lines.length && out.length < MAX_MATCHES; i++) {
    const l = lines[i].toLowerCase();
    for (let k = l.indexOf(q); k >= 0 && out.length < MAX_MATCHES; k = l.indexOf(q, k + q.length)) out.push({ line: firstLine + i, col: k });
  }
  return out;
}

/** A DOM range over columns [col, col+len) of a rendered line cell (its text is the source line). */
function rangeInCell(td: Element, col: number, len: number): Range | null {
  const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let pos = 0;
  let started = false;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const end = pos + n.data.length;
    if (!started && col < end) {
      range.setStart(n, col - pos);
      started = true;
    }
    if (started && col + len <= end) {
      range.setEnd(n, col + len - pos);
      return range;
    }
    pos = end;
  }
  return null;
}

/** The CSS Custom Highlight API, where the browser has it (it marks text without changing the DOM). */
type HighlightApi = { registry: { set(name: string, h: unknown): void; delete(name: string): void }; Highlight: new (...ranges: Range[]) => unknown };
function highlightApi(): HighlightApi | null {
  const reg = (globalThis as { CSS?: { highlights?: HighlightApi['registry'] } }).CSS?.highlights;
  const H = (globalThis as { Highlight?: HighlightApi['Highlight'] }).Highlight;
  return reg && H ? { registry: reg, Highlight: H } : null;
}
const IDENT_RE = /[A-Za-z_$][\w$]*/g;
/**
 * Above this much highlighted HTML per line, identifiers are left unlinked: walking and rebuilding
 * the DOM for very dense lines (minified code, long generated strings) stalls rendering.
 */
const IDENT_LINK_MAX_HTML = 20_000;

/** Wrap known identifiers inside highlighted line HTML with clickable spans. */
function markIdentifiers(html: string, idents: Set<string>): string {
  if (html.length > IDENT_LINK_MAX_HTML || !idents.size || !/[A-Za-z_$]/.test(html)) return html;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n as Text);
  for (const t of texts) {
    const s = t.data;
    let last = 0;
    const frag = document.createDocumentFragment();
    let changed = false;
    for (const m of s.matchAll(IDENT_RE)) {
      if (!idents.has(m[0])) continue;
      changed = true;
      if (m.index! > last) frag.append(s.slice(last, m.index));
      const span = document.createElement('span');
      span.className = 'ident';
      span.dataset.ident = m[0];
      span.textContent = m[0];
      frag.append(span);
      last = m.index! + m[0].length;
    }
    if (!changed) continue;
    if (last < s.length) frag.append(s.slice(last));
    t.replaceWith(frag);
  }
  return tpl.innerHTML;
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

type BlameRange = NonNullable<Props['blame']>[number];
type BlameIndex = { starts: Map<number, BlameRange>; min: number; max: number };

export function CodeViewer({
  code,
  lang,
  firstLine = 1,
  highlightStart,
  highlightEnd,
  scrollLine,
  scrollAgain,
  full,
  title,
  actions,
  identifiers,
  onIdentifierClick,
  onExplainSelection,
  activeLine,
  blame,
  onBlameClick,
  diff,
}: Props) {
  const blameAt = useMemo<BlameIndex | null>(() => {
    if (!blame?.length) return null;
    const m = new Map<number, BlameRange>();
    for (const r of blame) m.set(r.start, r);
    const times = blame.map((r) => new Date(r.date).getTime());
    return { starts: m, min: Math.min(...times), max: Math.max(...times) };
  }, [blame]);
  const rawLines = useMemo(() => code.split('\n'), [code]);
  const lastLine = firstLine + rawLines.length - 1;
  const chunkStarts = useMemo(() => Array.from({ length: Math.ceil(rawLines.length / CHUNK_LINES) }, (_, i) => i * CHUNK_LINES), [rawLines]);
  const [selection, setSelection] = useState<{ text: string; startLine: number; endLine: number; x: number; y: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Highlighted HTML lines per block (by index of its first line), for this code and language.
  const [hl, setHl] = useState<{ code: string; lang: Props['lang']; blocks: Map<number, string[]> }>({ code: '', lang: null, blocks: new Map() });
  const blocks = hl.code === code && hl.lang === lang ? hl.blocks : null;
  // Reset in render (not an effect), so blocks asking right after a file change are not forgotten.
  const requested = useMemo(() => new Set<number>(), [code, lang]); // eslint-disable-line react-hooks/exhaustive-deps
  const aborts = useRef<AbortController[]>([]);
  useEffect(
    () => () => {
      aborts.current.forEach((a) => a.abort());
      aborts.current = [];
    },
    [code, lang],
  );
  const requestBlock = useCallback(
    (start: number) => {
      if (requested.has(start)) return;
      requested.add(start);
      const from = Math.max(0, start - CONTEXT_LINES);
      const count = Math.min(CHUNK_LINES, rawLines.length - start);
      const text = rawLines.slice(from, start + count).join('\n');
      if (text.length > HIGHLIGHT_CHARS) return;
      const ctrl = new AbortController();
      aborts.current.push(ctrl);
      highlight(text, lang, ctrl.signal).then((html) => {
        aborts.current = aborts.current.filter((a) => a !== ctrl);
        if (ctrl.signal.aborted || !html) return;
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const ls = [...doc.querySelectorAll('.line')].map((l) => l.innerHTML);
        if (ls.length !== start - from + count) return;
        setHl((cur) => ({ code, lang, blocks: new Map(cur.code === code && cur.lang === lang ? cur.blocks : []).set(start, ls.slice(start - from)) }));
      });
    },
    [requested, rawLines, code, lang],
  );

  // The line Go to line jumped to, briefly flashed. Rendered by React: a class added by hand would be
  // wiped when the block re-renders (e.g. when its highlighting arrives).
  const [flashLine, setFlashLine] = useState<number | null>(null);
  useEffect(() => {
    if (flashLine === null) return;
    const t = window.setTimeout(() => setFlashLine(null), 1600);
    return () => window.clearTimeout(t);
  }, [flashLine]);
  const scrollToLine = useCallback((n: number, flash: boolean) => {
    const row = scrollRef.current?.querySelector<HTMLTableRowElement>(`tr[data-ln="${n}"]`);
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    if (flash) {
      // Null first, so jumping to the same line again restarts the animation.
      setFlashLine(null);
      requestAnimationFrame(() => setFlashLine(n));
    }
  }, []);

  // Find in file. All lines are in the page, so matches cover the whole file.
  const [query, setQuery] = useState('');
  const [current, setCurrent] = useState(0);
  useEffect(() => setQuery(''), [code]);
  const matches = useMemo(() => findMatches(rawLines, firstLine, query), [rawLines, firstLine, query]);
  const goToMatch = useCallback(
    (i: number) => {
      if (!matches.length) return;
      const next = (i + matches.length) % matches.length;
      setCurrent(next);
      scrollToLine(matches[next].line, false);
    },
    [matches, scrollToLine],
  );
  useEffect(() => {
    setCurrent(0);
    if (matches.length) scrollToLine(matches[0].line, false);
  }, [matches, scrollToLine]);
  const currentLine = matches[current]?.line ?? null;
  const matchLinesByBlock = useMemo(() => {
    const m = new Map<number, Set<number>>();
    for (const { line } of matches) {
      const start = Math.floor((line - firstLine) / CHUNK_LINES) * CHUNK_LINES;
      (m.get(start) ?? m.set(start, new Set()).get(start)!).add(line);
    }
    return m;
  }, [matches, firstLine]);
  // Mark the matched text. Blocks rebuild their lines when highlighting arrives, so the marks are
  // rebuilt whenever the code's DOM changes.
  useEffect(() => {
    const api = highlightApi();
    const root = scrollRef.current;
    if (!api || !root) return;
    const clear = () => {
      api.registry.delete('code-find');
      api.registry.delete('code-find-current');
    };
    if (!matches.length) return clear();
    let frame = 0;
    const build = () => {
      frame = 0;
      const cells = new Map<number, Element>();
      root.querySelectorAll('tr[data-ln]').forEach((tr) => cells.set(Number((tr as HTMLElement).dataset.ln), tr.lastElementChild!));
      const all: Range[] = [];
      const cur: Range[] = [];
      matches.forEach((m, i) => {
        const td = cells.get(m.line);
        const r = td && rangeInCell(td, m.col, query.length);
        if (r) (i === current ? cur : all).push(r);
      });
      api.registry.set('code-find', new api.Highlight(...all));
      api.registry.set('code-find-current', new api.Highlight(...cur));
    };
    build();
    const mo = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(build);
    });
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      mo.disconnect();
      cancelAnimationFrame(frame);
      clear();
    };
  }, [matches, current, query.length]);
  useEffect(() => {
    // scrollLine wins: it is where the user was when they left (Back), which can be away from the highlight.
    const line = scrollLine ?? highlightStart;
    if (line) scrollToLine(line, false);
  }, [scrollLine, scrollAgain, highlightStart, code, scrollToLine]);

  const lineOfNode = (n: Node | null): number | null => {
    const el = n instanceof Element ? n : n?.parentElement;
    const tr = el?.closest('tr[data-ln]') as HTMLElement | null;
    return tr ? Number(tr.dataset.ln) : null;
  };

  const onClick = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest('.ident') as HTMLElement | null;
    if (!el || !onIdentifierClick) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return; // user is selecting text
    const line = lineOfNode(el);
    if (line) onIdentifierClick(el.dataset.ident!, line);
  };

  const onMouseUp = (e: React.MouseEvent) => {
    if (!onExplainSelection) return;
    const sel = window.getSelection();
    const text = sel?.toString() ?? '';
    if (!sel || sel.isCollapsed || text.trim().length < 3 || !scrollRef.current?.contains(sel.anchorNode)) return setSelection(null);
    const a = lineOfNode(sel.anchorNode);
    const b = lineOfNode(sel.focusNode);
    if (!a || !b) return setSelection(null);
    // Line-number cells are not selectable; strip any stray gutter text.
    const box = scrollRef.current.getBoundingClientRect();
    setSelection({
      text: text.replace(/\u00a0/g, ' '),
      startLine: Math.min(a, b),
      endLine: Math.max(a, b),
      x: e.clientX - box.left + scrollRef.current.scrollLeft,
      y: e.clientY - box.top + scrollRef.current.scrollTop,
    });
  };

  const hs = highlightStart ?? -1;
  const he = highlightEnd ?? hs;
  const showGoto = rawLines.length > GOTO_MIN_LINES;
  const showFind = showGoto || Boolean(full);
  const clickable = Boolean(onIdentifierClick);
  return (
    <div className={`code-block ${full ? 'full' : ''}`}>
      {(title || actions || showGoto || showFind) && (
        <div className="head">
          <span className="grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {title}
          </span>
          {showFind && (
            <FindBox
              query={query}
              onQuery={setQuery}
              count={matches.length}
              current={current}
              capped={matches.length >= MAX_MATCHES}
              onStep={(d) => goToMatch(current + d)}
            />
          )}
          {showGoto && <GoToLine first={firstLine} last={lastLine} onGo={(n) => scrollToLine(n, true)} />}
          {actions}
        </div>
      )}
      <div
        className={`code-scroll shiki ${full ? 'full' : ''} ${clickable ? 'clickable' : ''}`}
        ref={scrollRef}
        onClick={onClick}
        onMouseUp={onMouseUp}
        style={{ position: 'relative', ['--ln-ch' as string]: String(String(lastLine).length) }}
      >
        {selection && onExplainSelection && (
          <button
            className="sel-btn"
            style={{ left: selection.x + 8, top: selection.y + 12 }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onExplainSelection({ text: selection.text, startLine: selection.startLine, endLine: selection.endLine });
              setSelection(null);
              window.getSelection()?.removeAllRanges();
            }}
          >
            ✦ Explain selection
          </button>
        )}
        {chunkStarts.map((start) => {
          const count = Math.min(CHUNK_LINES, rawLines.length - start);
          const first = firstLine + start;
          const last = first + count - 1;
          // Only the blocks a highlight or the active line falls in get them, so the others skip re-rendering.
          const hits = hs <= last && he >= first;
          return (
            <CodeBlockChunk
              key={start}
              start={start}
              lines={rawLines}
              count={count}
              firstLine={first}
              html={blocks?.get(start) ?? null}
              hs={hits ? hs : -1}
              he={hits ? he : -1}
              activeLine={activeLine != null && activeLine >= first && activeLine <= last ? activeLine : null}
              flashLine={flashLine != null && flashLine >= first && flashLine <= last ? flashLine : null}
              matchLines={matchLinesByBlock.get(start) ?? EMPTY_LINES}
              currentMatchLine={currentLine != null && currentLine >= first && currentLine <= last ? currentLine : null}
              blameAt={blameAt}
              onBlameClick={onBlameClick}
              diff={Boolean(diff)}
              identifiers={clickable ? identifiers : undefined}
              onNearScreen={requestBlock}
            />
          );
        })}
      </div>
    </div>
  );
}

/** "Find in file" box: Enter / Shift+Enter step through matches, Escape clears. */
function FindBox({
  query,
  onQuery,
  count,
  current,
  capped,
  onStep,
}: {
  query: string;
  onQuery: (q: string) => void;
  count: number;
  current: number;
  capped: boolean;
  onStep: (delta: 1 | -1) => void;
}) {
  return (
    <div className="find-box" role="search">
      <input
        type="search"
        value={query}
        placeholder="Find in file"
        aria-label="Find in file"
        title="Find in file: Enter for the next match, Shift+Enter for the previous, Escape to clear"
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onStep(e.shiftKey ? -1 : 1);
          } else if (e.key === 'Escape') onQuery('');
        }}
      />
      {query && (
        <>
          <span className={`find-count ${count ? '' : 'none'}`} aria-live="polite">
            {count ? `${current + 1} / ${count}${capped ? '+' : ''}` : 'No results'}
          </span>
          <button
            type="button"
            className="find-step"
            disabled={!count}
            onClick={() => onStep(-1)}
            title="Previous match (Shift+Enter)"
            aria-label="Previous match"
          >
            ▲
          </button>
          <button type="button" className="find-step" disabled={!count} onClick={() => onStep(1)} title="Next match (Enter)" aria-label="Next match">
            ▼
          </button>
        </>
      )}
    </div>
  );
}

/** "Go to line" box: Enter scrolls to the line and flashes it. */
function GoToLine({ first, last, onGo }: { first: number; last: number; onGo: (n: number) => void }) {
  const [value, setValue] = useState('');
  return (
    <form
      className="goto-line"
      onSubmit={(e) => {
        e.preventDefault();
        const n = Number(value);
        if (Number.isInteger(n)) onGo(Math.min(last, Math.max(first, n)));
      }}
    >
      <input
        type="number"
        min={first}
        max={last}
        value={value}
        placeholder="Go to line"
        aria-label={`Go to line (${first}–${last})`}
        title={`Go to line (${first}–${last}), then press Enter`}
        onChange={(e) => setValue(e.target.value)}
      />
    </form>
  );
}

interface ChunkProps {
  /** Index in `lines` of this block's first line. */
  start: number;
  lines: string[];
  count: number;
  firstLine: number;
  /** Highlighted HTML for the block's lines, or null (plain text) until it is ready. */
  html: string[] | null;
  hs: number;
  he: number;
  activeLine: number | null;
  flashLine: number | null;
  /** Lines in this block with a Find match, and the line of the current match if it is in this block. */
  matchLines: ReadonlySet<number>;
  currentMatchLine: number | null;
  blameAt: BlameIndex | null;
  onBlameClick?: (sha: string) => void;
  diff: boolean;
  identifiers?: Set<string>;
  onNearScreen: (start: number) => void;
}

/** One block of lines: its own small table, highlighted and linked once it first comes near the screen. */
const CodeBlockChunk = memo(function CodeBlockChunk({
  start,
  lines,
  count,
  firstLine,
  html,
  hs,
  he,
  activeLine,
  flashLine,
  matchLines,
  currentMatchLine,
  blameAt,
  onBlameClick,
  diff,
  identifiers,
  onNearScreen,
}: ChunkProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      onNearScreen(start);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        setSeen(true);
        onNearScreen(start);
      },
      { rootMargin: '1200px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [start, onNearScreen]);

  const raw = useMemo(() => lines.slice(start, start + count), [lines, start, count]);
  const shown = useMemo(() => html ?? raw.map(escapeHtml), [html, raw]);
  // Linking names walks each line's DOM, so it waits until the block is near the screen.
  const rendered = useMemo(() => (seen && identifiers ? shown.map((l) => markIdentifiers(l, identifiers)) : shown), [seen, identifiers, shown]);

  return (
    <div className="code-chunk" ref={ref} style={{ ['--rows' as string]: String(count) }}>
      <table className="code-table">
        <tbody>
          {rendered.map((l, i) => {
            const n = firstLine + i;
            const text = raw[i] ?? '';
            return (
              <tr
                key={i}
                data-ln={n}
                className={
                  [
                    n >= hs && n <= he ? 'hl' : '',
                    activeLine === n ? 'active' : '',
                    flashLine === n ? 'flash' : '',
                    matchLines.has(n) ? 'match' : '',
                    currentMatchLine === n ? 'match-current' : '',
                    diff
                      ? text.startsWith('+') && !text.startsWith('+++')
                        ? 'add'
                        : text.startsWith('-') && !text.startsWith('---')
                          ? 'del'
                          : text.startsWith('@@')
                            ? 'hunk'
                            : ''
                      : '',
                  ]
                    .join(' ')
                    .trim() || undefined
                }
              >
                {blameAt &&
                  (() => {
                    const r = blameAt.starts.get(n);
                    if (!r) return <td className="blame" />;
                    const t = (new Date(r.date).getTime() - blameAt.min) / Math.max(1, blameAt.max - blameAt.min);
                    return (
                      <td className="blame start" style={{ ['--age' as string]: String(t) }}>
                        <button
                          type="button"
                          className="blame-btn"
                          title={`${r.sha.slice(0, 8)} · ${r.author} · ${r.date.slice(0, 10)}\n${r.summary}`}
                          aria-label={`Open commit ${r.sha.slice(0, 7)} by ${r.author} on ${r.date.slice(0, 10)}: ${r.summary}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onBlameClick?.(r.sha);
                          }}
                        >
                          <span className="who">{initials(r.author)}</span>
                          <span className="when">{age(r.date)}</span>
                        </button>
                      </td>
                    );
                  })()}
                <td className="ln">{n}</td>
                <td dangerouslySetInnerHTML={{ __html: l || ' ' }} />
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});
