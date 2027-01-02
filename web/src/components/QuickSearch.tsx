import { useEffect, useMemo, useRef, useState } from 'react';
import type { QuickSearchResponse } from '@cq/shared';
import { api } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import { Highlighted, KindIcon, PathLabel, useDebounced } from './BrowseParts';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? '⌘' : 'Ctrl';

/** `@name` symbols only, `/path` file names only, `#text` text only. */
function parse(input: string): { q: string; only?: 'symbols' | 'files' | 'text' } {
  const m = input.match(/^([@/#])\s*(.*)$/);
  if (!m) return { q: input.trim() };
  return { q: m[2].trim(), only: m[1] === '@' ? 'symbols' : m[1] === '/' ? 'files' : 'text' };
}

const typingIn = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/** The search box in the project header. Ctrl+K (⌘K) or / opens it from anywhere on the page. */
export function QuickSearch() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey) && !e.altKey) {
        e.preventDefault();
        setOpen(true);
      } else if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !typingIn(e.target)) {
        e.preventDefault();
        setOpen(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  return (
    <>
      <button className="head-search" onClick={() => setOpen(true)} aria-label="Search code, symbols and files" title={`Search (${MOD}+K)`}>
        <span aria-hidden="true">⌕</span>
        <span className="grow wide-only">Search code, symbols, files…</span>
        <kbd className="wide-only">{MOD}</kbd>
        <kbd className="wide-only">K</kbd>
      </button>
      {open && <Palette onClose={() => setOpen(false)} />}
    </>
  );
}

type Item =
  | { type: 'symbol'; key: string; run: () => void; s: QuickSearchResponse['symbols'][number] }
  | { type: 'file'; key: string; run: () => void; f: QuickSearchResponse['files'][number] }
  | { type: 'text'; key: string; run: () => void; t: QuickSearchResponse['text']['lines'][number] }
  | { type: 'action'; key: string; run: () => void; label: string; icon: string; hint: string };

function Palette({ onClose }: { onClose: () => void }) {
  const { repo, openTarget, openSearch, askAbout } = useRepo();
  const [input, setInput] = useState('');
  const [data, setData] = useState<QuickSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [sel, setSel] = useState(0);
  const { q, only } = parse(input);
  const query = useDebounced(input, 120);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const p = parse(query);
    if (!p.q) {
      setData(null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    api<QuickSearchResponse>(`/repos/${repo.id}/search/quick?q=${encodeURIComponent(p.q)}${p.only ? `&only=${p.only}` : ''}`, { signal: ctrl.signal })
      .then(
        (r) => {
          setData(r);
          setSel(0);
        },
        () => undefined,
      )
      .finally(() => !ctrl.signal.aborted && setLoading(false));
    return () => ctrl.abort();
  }, [repo.id, query]);

  const go = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const searchAll = go(() => openSearch(q));
  const ask = go(() => askAbout({ question: q, autoSend: true }));

  const items = useMemo<Item[]>(() => {
    if (!q) return [];
    const out: Item[] = [];
    for (const s of data?.symbols ?? [])
      out.push({
        type: 'symbol',
        key: `s:${s.path}:${s.line}`,
        s,
        run: go(() => openTarget({ path: s.path, symbol: { name: s.name, line: s.line }, at: s.line })),
      });
    for (const f of data?.files ?? []) out.push({ type: 'file', key: `f:${f.path}`, f, run: go(() => openTarget({ path: f.path })) });
    for (const t of data?.text.lines ?? [])
      out.push({ type: 'text', key: `t:${t.path}:${t.line}`, t, run: go(() => openTarget({ path: t.path, startLine: t.line })) });
    out.push({ type: 'action', key: 'a:search', icon: '⌕', label: `Search all code for “${q}”`, hint: '⇧↵', run: searchAll });
    out.push({ type: 'action', key: 'a:ask', icon: '✦', label: `Ask: “${q}”`, hint: `${MOD} ↵`, run: ask });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, q]);

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') return onClose();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length) setSel((i) => (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
    } else if (e.key === 'Enter' && q) {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) ask();
      else if (e.shiftKey) searchAll();
      else items[sel]?.run();
    }
  };

  const group = (type: Item['type']) => items.map((it, i) => ({ it, i })).filter(({ it }) => it.type === type);
  const row = (it: Item, i: number, body: React.ReactNode, where?: React.ReactNode) => (
    <div key={it.key} role="option" aria-selected={i === sel} className={`pal-row ${i === sel ? 'sel' : ''}`} onMouseMove={() => setSel(i)} onClick={it.run}>
      {body}
      {where && <span className="pal-where">{where}</span>}
    </div>
  );
  const text = data?.text;

  return (
    <div className="modal-back pal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="pal" role="dialog" aria-label="Search" onKeyDown={onKey}>
        <div className="pal-input">
          <span aria-hidden="true" className="muted">
            ⌕
          </span>
          <input
            autoFocus
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Search code, symbols, files…"
            aria-label="Search"
            aria-controls="pal-list"
            role="combobox"
            aria-expanded={items.length > 0}
          />
          {loading && <span className="spinner" />}
          <span className="muted small wide-only">
            {only === 'symbols' ? 'symbols' : only === 'files' ? 'file names' : only === 'text' ? 'text' : 'whole repo'}
          </span>
        </div>
        <div className="pal-body" id="pal-list" role="listbox" ref={list}>
          {!q && (
            <div className="pal-empty muted small">
              Type a name, a word or some code. Start with <b>@</b> for symbols only, <b>/</b> for file names, <b>#</b> for text.
            </div>
          )}
          {q && group('symbol').length > 0 && <div className="pal-group">Symbols</div>}
          {group('symbol').map(({ it, i }) => {
            const s = (it as Extract<Item, { type: 'symbol' }>).s;
            return row(
              it,
              i,
              <>
                <KindIcon kind={s.kind} />
                <span className="pal-main">
                  <b>
                    {s.parent && <span className="muted">{s.parent}.</span>}
                    {s.name}
                  </b>
                  {s.signature && <span className="pal-sig mono"> {s.signature}</span>}
                </span>
              </>,
              `${s.path}:${s.line}`,
            );
          })}
          {q && group('file').length > 0 && <div className="pal-group">Files</div>}
          {group('file').map(({ it, i }) => {
            const f = (it as Extract<Item, { type: 'file' }>).f;
            return row(
              it,
              i,
              <>
                <span className="kind-icon k-other">▤</span>
                <span className="pal-main mono">
                  <PathLabel path={f.path} />
                </span>
              </>,
              `${f.lines} lines`,
            );
          })}
          {q && text && text.total > 0 && (
            <div className="pal-group">
              <span className="grow">
                In code · {text.total.toLocaleString()}
                {text.capped ? '+' : ''} {text.total === 1 ? 'match' : 'matches'} in {text.files} {text.files === 1 ? 'file' : 'files'}
              </span>
              <button className="plain-btn link" onClick={searchAll}>
                Show all ⇧↵
              </button>
            </div>
          )}
          {group('text').map(({ it, i }) => {
            const t = (it as Extract<Item, { type: 'text' }>).t;
            return row(
              it,
              i,
              <>
                <span className="kind-icon k-text">≡</span>
                <span className="pal-main mono pal-code">
                  <Highlighted
                    text={t.text.trim()}
                    ranges={t.ranges.map(([a, b]) => [a - (t.text.length - t.text.trimStart().length), b - (t.text.length - t.text.trimStart().length)])}
                  />
                </span>
              </>,
              `${t.path.split('/').pop()}:${t.line}`,
            );
          })}
          {q && data && !data.symbols.length && !data.files.length && !data.text.total && (
            <div className="pal-empty muted small">Nothing found by name or text.</div>
          )}
          {q && <div className="pal-group">Or</div>}
          {group('action').map(({ it, i }) => {
            const a = it as Extract<Item, { type: 'action' }>;
            return row(
              it,
              i,
              <>
                <span className="kind-icon k-other">{a.icon}</span>
                <span className="pal-main">{a.label}</span>
              </>,
              a.hint,
            );
          })}
        </div>
        <div className="pal-foot wide-only">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> move
          </span>
          <span>
            <kbd>↵</kbd> open
          </span>
          <span>
            <kbd>⇧</kbd>
            <kbd>↵</kbd> all results
          </span>
          <span>
            <kbd>{MOD}</kbd>
            <kbd>↵</kbd> ask
          </span>
          <span className="grow" />
          <span>
            <b>@</b> symbols · <b>/</b> files · <b>#</b> text
          </span>
        </div>
      </div>
    </div>
  );
}
