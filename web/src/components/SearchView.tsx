import { useEffect, useMemo, useState } from 'react';
import type { QuickSearchResponse, SearchLine, SearchMode, SearchResponse } from '@cq/shared';
import { api } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import type { RepoUrl } from '../lib/repoUrl';
import { Highlighted, KindIcon, PathLabel, useDebounced } from './BrowseParts';
import { SidePanel } from './SidePanel';

const MODES: { id: SearchMode; label: string; hint: string }[] = [
  { id: 'exact', label: 'Exact text', hint: 'Every line with this text (or pattern)' },
  { id: 'keywords', label: 'Keywords', hint: 'Passages with these words, best first' },
  { id: 'meaning', label: 'By meaning', hint: 'Passages about this, even in other words (needs embeddings)' },
];
const SHOW = [
  { id: 'code', label: 'Code', icon: '≡' },
  { id: 'symbols', label: 'Symbols', icon: 'ƒ' },
  { id: 'files', label: 'File names', icon: '▤' },
] as const;

/** Code › Search: text in the code (exact, keywords or meaning), symbol names and file names. */
export function SearchView({ url }: { url: RepoUrl }) {
  const { browse, openCodeView } = url;
  const { repo, openTarget, askAbout } = useRepo();
  const q = browse('q');
  const mode = MODES.find((m) => m.id === browse('mode'))?.id ?? 'exact';
  const matchCase = browse('case') === '1';
  const word = browse('word') === '1';
  const regex = browse('regex') === '1';
  const dir = browse('qdir');
  const tests = browse('qtests') === '1';
  const generated = browse('qgen') === '1';
  const show = SHOW.find((s) => s.id === browse('show'))?.id ?? 'code';
  const set = (patch: Parameters<RepoUrl['openCodeView']>[1], replace = false) => openCodeView('search', patch, { replace });

  // Typing searches once it pauses; Enter searches at once. Either replaces the history entry. A
  // regular expression searches on Enter only: it cannot be narrowed down first, so it reads every file.
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const typed = useDebounced(text, 350);
  useEffect(() => {
    if (!regex && typed !== q) set({ q: typed || null }, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed]);

  const [data, setData] = useState<SearchResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const params = useMemo(
    () =>
      new URLSearchParams({
        q,
        mode,
        ...(matchCase ? { case: 'true' } : {}),
        ...(word ? { word: 'true' } : {}),
        ...(regex ? { regex: 'true' } : {}),
        ...(dir ? { dir } : {}),
        ...(tests ? { tests: 'true' } : {}),
        ...(generated ? { generated: 'true' } : {}),
      }).toString(),
    [q, mode, matchCase, word, regex, dir, tests, generated],
  );
  useEffect(() => {
    if (!q.trim()) return void setData(null);
    let active = true;
    setBusy(true);
    setError(null);
    api<SearchResponse>(`/repos/${repo.id}/search?${params}`)
      .then(
        (r) => active && setData(r),
        (e) => active && setError((e as Error).message),
      )
      .finally(() => active && setBusy(false));
    return () => {
      active = false;
    };
  }, [repo.id, repo.status, params, q]);

  // Symbol and file names, when those are what is shown.
  const [names, setNames] = useState<QuickSearchResponse | null>(null);
  useEffect(() => {
    setNames(null);
    if (show === 'code' || !q.trim()) return;
    let active = true;
    api<QuickSearchResponse>(`/repos/${repo.id}/search/quick?only=${show}&q=${encodeURIComponent(q)}`).then(
      (r) => active && setNames(r),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [repo.id, show, q]);

  // Folders with matches, from the results: the top level, or the children of the chosen folder.
  const folders = useMemo(() => {
    const counts = new Map<string, number>();
    for (const f of data?.files ?? []) {
      const rest = (dir ? f.path.slice(dir.length + 1) : f.path).split('/');
      if (rest.length < 2) continue;
      const d = dir ? `${dir}/${rest[0]}` : rest[0];
      counts.set(d, (counts.get(d) ?? 0) + f.matches);
    }
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12);
  }, [data, dir]);

  const openLine = (path: string, l: SearchLine) => openTarget(l.symbol ? { path, symbol: l.symbol, startLine: l.line } : { path, startLine: l.line });
  const counts = { code: data?.total, symbols: data?.symbolCount, files: data?.fileNameCount };

  return (
    <div className="browse">
      <SidePanel className="chat-side browse-side" label="Filters" current={[SHOW.find((s) => s.id === show)!.label, dir || null].filter(Boolean).join(' · ')}>
        <div className="side-label">Show</div>
        {SHOW.map((s) => (
          <button key={s.id} className={show === s.id ? 'active' : ''} onClick={() => set({ show: s.id === 'code' ? null : s.id })}>
            <span className="kind-icon k-other">{s.icon}</span> {s.label}{' '}
            <span className="n">
              {counts[s.id] ?? ''}
              {s.id === 'code' && data?.capped ? '+' : ''}
            </span>
          </button>
        ))}
        <div className="side-label">Folder</div>
        <button className={!dir ? 'active' : ''} onClick={() => set({ qdir: null })}>
          <span className="mono">(whole repo)</span>
        </button>
        {dir && (
          <button className="active mono" title={dir} onClick={() => set({ qdir: dir.split('/').slice(0, -1).join('/') || null })}>
            {dir} ✕
          </button>
        )}
        {show === 'code' &&
          folders.map(([d, n]) => (
            <button key={d} className="mono" style={{ paddingLeft: dir ? 24 : 10 }} title={d} onClick={() => set({ qdir: d })}>
              {d.split('/').pop()} <span className="n">{n}</span>
            </button>
          ))}
        <div className="side-label">Include</div>
        <label className="side-check">
          <input type="checkbox" checked={tests} onChange={(e) => set({ qtests: e.target.checked ? '1' : null }, true)} /> Tests
        </label>
        <label className="side-check" title="Generated code, data files, snapshots and translations, which search leaves out by default">
          <input type="checkbox" checked={generated} onChange={(e) => set({ qgen: e.target.checked ? '1' : null }, true)} /> Generated &amp; data files
        </label>
      </SidePanel>

      <div className="browse-main">
        <div className="browse-list">
          <form
            className="browse-bar"
            onSubmit={(e) => {
              e.preventDefault();
              set({ q: text || null }, true);
            }}
          >
            <input
              className="input grow"
              type="search"
              placeholder={regex ? 'Regular expression, then Enter' : 'Search the code'}
              aria-label="Search the code"
              value={text}
              onChange={(e) => setText(e.target.value)}
              autoFocus={!q}
            />
            {mode === 'exact' && (
              <span className="filter-row chips" role="group" aria-label="Options">
                {(
                  [
                    ['case', matchCase, 'Aa', 'Match case'],
                    ['word', word, 'ab', 'Whole word'],
                    ['regex', regex, '.*', 'Regular expression'],
                  ] as const
                ).map(([k, on, label, title]) => (
                  <button
                    type="button"
                    key={k}
                    className={`chip mono ${on ? 'on' : ''}`}
                    aria-pressed={on}
                    title={title}
                    onClick={() => set({ [k]: on ? null : '1' }, true)}
                  >
                    {label}
                  </button>
                ))}
              </span>
            )}
          </form>
          <div className="filter-row" role="group" aria-label="Search by">
            {MODES.map((m) => (
              <button
                key={m.id}
                className={`chip ${mode === m.id ? 'on' : ''}`}
                aria-pressed={mode === m.id}
                title={m.id === 'meaning' && data && !data.meaningAvailable ? 'Needs embeddings: set OPENAI_API_KEY and re-analyze' : m.hint}
                disabled={m.id === 'meaning' && Boolean(data) && !data!.meaningAvailable}
                onClick={() => set({ mode: m.id === 'exact' ? null : m.id }, true)}
              >
                {m.label}
              </button>
            ))}
            {busy && <span className="spinner" />}
          </div>

          {error && <div className="error-box">{error}</div>}
          {data?.error && <div className="error-box">{data.error}</div>}
          {!q.trim() && (
            <div className="muted browse-empty">
              Search for text in the code: a name, a message, a config key. <b>Exact text</b> finds every line; <b>Keywords</b> ranks passages by the words in
              them; <b>By meaning</b> finds code about something even when it uses other words.
            </div>
          )}

          {show === 'code' && data && !data.error && q.trim() && (
            <>
              <div className="browse-summary">
                <b>
                  {mode === 'exact'
                    ? `${data.total.toLocaleString()}${data.capped ? '+' : ''} ${data.total === 1 ? 'match' : 'matches'} in ${data.files.length} ${data.files.length === 1 ? 'file' : 'files'}`
                    : `${data.total} ${data.total === 1 ? 'passage' : 'passages'} in ${data.files.length} ${data.files.length === 1 ? 'file' : 'files'}, best first`}
                </b>
                {data.capped && (
                  <span className="muted">
                    {' '}
                    · showing the first {data.files.reduce((n, f) => n + f.lines.length, 0).toLocaleString()}; narrow the search to see the rest
                  </span>
                )}
              </div>
              {data.files.map((f) => (
                <div key={f.path} className="hit">
                  <div className="hit-head">
                    <button className="plain-btn mono hit-path" onClick={() => openTarget({ path: f.path })}>
                      <PathLabel path={f.path} />
                    </button>
                    <span className="muted small">
                      {f.matches} {mode === 'exact' ? (f.matches === 1 ? 'match' : 'matches') : f.matches === 1 ? 'passage' : 'passages'}
                    </span>
                  </div>
                  {f.lines.map((l, i) => (
                    <button
                      key={l.line}
                      className={`code-line ${i > 0 && f.lines[i - 1].line < l.line - 1 ? 'gap-before' : ''}`}
                      onClick={() => openLine(f.path, l)}
                    >
                      <span className="ln">{l.line}</span>
                      <span className="tx">
                        <Highlighted text={l.text} ranges={l.ranges} />
                      </span>
                      {l.where && <span className="where">{l.where}</span>}
                    </button>
                  ))}
                  {f.lines.length < f.matches && mode === 'exact' && (
                    <div className="muted small hit-more">+ {f.matches - f.lines.length} more in this file</div>
                  )}
                </div>
              ))}
            </>
          )}

          {show !== 'code' && q.trim() && (
            <div className="hit">
              {!names && (
                <div className="muted small hit-more">
                  <span className="spinner" /> Loading…
                </div>
              )}
              {names && show === 'symbols' && !names.symbols.length && <div className="muted small hit-more">No symbol names contain “{q}”.</div>}
              {names && show === 'files' && !names.files.length && <div className="muted small hit-more">No file names contain “{q}”.</div>}
              {names?.symbols.map((s) => (
                <button
                  key={`${s.path}:${s.line}`}
                  className="code-line name-row"
                  onClick={() => openTarget({ path: s.path, symbol: { name: s.name, line: s.line }, at: s.line })}
                >
                  <KindIcon kind={s.kind} />
                  <span className="tx">
                    {s.parent && <span className="muted">{s.parent}.</span>}
                    {s.name}
                  </span>
                  <span className="where">
                    {s.path}:{s.line}
                  </span>
                </button>
              ))}
              {names?.files.map((f) => (
                <button key={f.path} className="code-line name-row" onClick={() => openTarget({ path: f.path })}>
                  <span className="kind-icon k-other">▤</span>
                  <span className="tx">
                    <PathLabel path={f.path} />
                  </span>
                  <span className="where">{f.lines} lines</span>
                </button>
              ))}
              {show === 'symbols' && names && names.symbols.length > 0 && (
                <div className="hit-more">
                  <button className="plain-btn link small" onClick={() => openCodeView('symbols', { sq: q, sg: null, sdir: null, ssel: null })}>
                    Show all in Symbols →
                  </button>
                </div>
              )}
            </div>
          )}

          {q.trim() && (
            <div className="ask-hint">
              <span className="kind-icon k-other">✦</span>
              <span className="grow">Looking for how something works, rather than where a word appears?</span>
              <button className="btn sm" onClick={() => askAbout({ question: q, autoSend: true })}>
                Ask about “{q.length > 40 ? `${q.slice(0, 40)}…` : q}”
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
