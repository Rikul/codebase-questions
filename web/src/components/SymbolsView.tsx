import { useEffect, useState } from 'react';
import type { SymbolDetail, SymbolGroup, SymbolItem, SymbolListResponse } from '@cq/shared';
import { SYMBOL_GROUPS } from '@cq/shared';
import { api, type ApiError } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import type { RepoUrl } from '../lib/repoUrl';
import { KindIcon, PathLabel, useDebounced } from './BrowseParts';
import { SidePanel } from './SidePanel';

const PAGE = 200;
const SORTS = [
  { id: 'used', label: 'Most used' },
  { id: 'name', label: 'Name' },
  { id: 'file', label: 'File' },
] as const;

/** Code › Symbols: every definition the parsers found, filtered by kind and folder, with a preview beside the list. */
export function SymbolsView({ url }: { url: RepoUrl }) {
  const { browse, openCodeView } = url;
  const { repo, openTarget, askAbout } = useRepo();
  const group = (SYMBOL_GROUPS.find((g) => g.id === browse('sg'))?.id ?? '') as SymbolGroup | '';
  const dir = browse('sdir');
  const sort = SORTS.find((s) => s.id === browse('ssort'))?.id ?? 'used';
  const exported = browse('sexp') === '1';
  const tests = browse('stests') === '1';
  const unused = browse('sunused') === '1';
  // The selected symbol: its file and line, and its name (two definitions can start on one line).
  const sel = browse('ssel');
  const selName = browse('sname');
  const set = (patch: Parameters<RepoUrl['openCodeView']>[1], replace = false) => openCodeView('symbols', patch, { replace });

  // The name filter updates the URL once typing pauses, replacing the history entry.
  const [name, setName] = useState(browse('sq'));
  const q = useDebounced(name, 200);
  useEffect(() => {
    if (q !== browse('sq')) set({ sq: q || null, ssel: null, sname: null }, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const [data, setData] = useState<SymbolListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = new URLSearchParams({
    ...(group ? { group } : {}),
    ...(dir ? { dir } : {}),
    ...(browse('sq') ? { q: browse('sq') } : {}),
    sort,
    ...(exported ? { exported: 'true' } : {}),
    ...(tests ? { tests: 'true' } : {}),
    ...(unused ? { unused: 'true' } : {}),
  }).toString();
  useEffect(() => {
    let active = true;
    setError(null);
    api<SymbolListResponse>(`/repos/${repo.id}/symbols?${query}&limit=${PAGE}`).then(
      (r) => active && setData(r),
      (e) => active && setError((e as Error).message),
    );
    return () => {
      active = false;
    };
  }, [repo.id, repo.status, query]);
  const more = () =>
    data &&
    api<SymbolListResponse>(`/repos/${repo.id}/symbols?${query}&limit=${PAGE}&offset=${data.items.length}`).then(
      (r) => setData({ ...data, items: [...data.items, ...r.items] }),
      (e) => setError((e as Error).message),
    );

  const [selPath, selLine] = sel ? [sel.slice(0, sel.lastIndexOf(':')), Number(sel.slice(sel.lastIndexOf(':') + 1))] : ['', 0];
  const [detail, setDetail] = useState<SymbolDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  useEffect(() => {
    setDetail(null);
    setDetailError(null);
    if (!selPath || !selLine) return;
    let active = true;
    api<SymbolDetail>(`/repos/${repo.id}/symbols/detail?path=${encodeURIComponent(selPath)}&line=${selLine}&name=${encodeURIComponent(selName)}`).then(
      (d) => active && setDetail(d),
      (e) =>
        active &&
        setDetailError(
          (e as ApiError).status === 404
            ? 'This symbol is no longer there: the code was analyzed again since. Pick it from the list again.'
            : (e as Error).message,
        ),
    );
    return () => {
      active = false;
    };
  }, [repo.id, selPath, selLine, selName]);

  const open = (s: { path: string; name: string; line: number }) => openTarget({ path: s.path, symbol: { name: s.name, line: s.line }, at: s.line });
  const maxUses = Math.max(1, ...(data?.items.map((s) => s.uses) ?? [1]));
  let lastPath = '';

  return (
    <div className="browse">
      <SidePanel
        className="chat-side browse-side"
        label="Filters"
        current={[group ? SYMBOL_GROUPS.find((g) => g.id === group)!.label : 'All kinds', dir || null].filter(Boolean).join(' · ')}
      >
        <div className="side-label">Kind</div>
        <button className={!group ? 'active' : ''} onClick={() => set({ sg: null, ssel: null, sname: null })}>
          All <span className="n">{Object.values(data?.groups ?? {}).reduce((a, b) => a + (b ?? 0), 0)}</span>
        </button>
        {SYMBOL_GROUPS.filter((g) => g.id !== 'other' || data?.groups.other).map((g) => (
          <button key={g.id} className={group === g.id ? 'active' : ''} onClick={() => set({ sg: g.id, ssel: null, sname: null })}>
            <KindIcon kind={g.kinds[0] ?? 'other'} /> {g.label} <span className="n">{data?.groups[g.id] ?? 0}</span>
          </button>
        ))}
        <div className="side-label">Folder</div>
        <button className={!dir ? 'active' : ''} onClick={() => set({ sdir: null, ssel: null, sname: null })}>
          <span className="mono">(whole repo)</span> <span className="n">{data?.repoTotal ?? ''}</span>
        </button>
        {data?.dirs.map((d) => (
          <button
            key={d.path}
            className={`mono ${dir === d.path ? 'active' : ''}`}
            style={{ paddingLeft: 10 + d.depth * 14 }}
            title={d.path}
            onClick={() => set({ sdir: dir === d.path ? d.path.split('/').slice(0, -1).join('/') || null : d.path, ssel: null, sname: null })}
          >
            {d.path.split('/').pop()} <span className="n">{d.count}</span>
          </button>
        ))}
        <div className="side-label">Show</div>
        <label className="side-check">
          <input type="checkbox" checked={exported} onChange={(e) => set({ sexp: e.target.checked ? '1' : null }, true)} /> Exported only
        </label>
        <label className="side-check">
          <input type="checkbox" checked={tests} onChange={(e) => set({ stests: e.target.checked ? '1' : null }, true)} /> Include tests
        </label>
        <label className="side-check" title="Nothing in the repository uses it: dead code, or used dynamically (by a framework, by name)">
          <input type="checkbox" checked={unused} onChange={(e) => set({ sunused: e.target.checked ? '1' : null }, true)} /> Unused only
        </label>
      </SidePanel>

      <div className={`browse-main ${sel ? 'has-sel' : ''}`}>
        <div className="browse-list">
          <div className="browse-bar">
            <input className="input grow" placeholder="Filter by name" aria-label="Filter by name" value={name} onChange={(e) => setName(e.target.value)} />
            <span className="filter-row chips" role="group" aria-label="Sort">
              {SORTS.map((s) => (
                <button
                  key={s.id}
                  className={`chip ${sort === s.id ? 'on' : ''}`}
                  aria-pressed={sort === s.id}
                  onClick={() => set({ ssort: s.id === 'used' ? null : s.id }, true)}
                >
                  {s.label}
                </button>
              ))}
            </span>
          </div>
          {error && <div className="error-box">{error}</div>}
          {data && (
            <div className="browse-summary">
              <b>
                {group ? SYMBOL_GROUPS.find((g) => g.id === group)!.label : 'All symbols'} · {data.total.toLocaleString()}
              </b>
              {(exported || unused) && <span className="muted"> ({[exported && 'exported', unused && 'unused'].filter(Boolean).join(', ')})</span>}
              {dir && <span className="muted"> in {dir}</span>}
            </div>
          )}
          {data && !data.items.length && (
            <div className="muted browse-empty">
              Nothing matches.{' '}
              {repo.status === 'imported' || !data.repoTotal ? 'Re-analyze the repository to list its symbols.' : 'Try another kind or folder.'}
            </div>
          )}
          {data && data.items.length > 0 && (
            <table className="sym-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th className="wide-only">Defined in</th>
                  <th className="num" title="Places that use it, as in the Details panel's “Called by”">
                    Used by
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((s) => {
                  const at = `${s.path}:${s.line}`;
                  const key = `${at}:${s.name}`;
                  const selected = sel === at && selName === s.name;
                  const select = () => set({ ssel: at, sname: s.name }, Boolean(sel));
                  const header = sort === 'file' && s.path !== lastPath;
                  lastPath = s.path;
                  return [
                    header && (
                      <tr key={`h:${s.path}`} className="group-row">
                        <td colSpan={3}>{s.path}</td>
                      </tr>
                    ),
                    <tr
                      key={key}
                      className={selected ? 'sel' : ''}
                      tabIndex={0}
                      onClick={select}
                      onDoubleClick={() => open(s)}
                      onKeyDown={(e) => e.key === 'Enter' && (selected ? open(s) : select())}
                    >
                      <td>
                        <div className="sym-name">
                          <KindIcon kind={s.kind} />
                          <span className="nm">
                            {s.parent && <span className="muted">{s.parent}.</span>}
                            {s.name}
                          </span>
                          {s.exported && <span className="exp">exported</span>}
                        </div>
                        <div className="narrow-only muted small mono">
                          {s.path}:{s.line}
                        </div>
                      </td>
                      <td className="loc wide-only">
                        <PathLabel path={s.path} />:{s.line}
                      </td>
                      <td className="num">
                        <span className="use-bar" style={{ width: Math.round((s.uses / maxUses) * 48) }} />
                        {s.uses}
                      </td>
                    </tr>,
                  ];
                })}
              </tbody>
            </table>
          )}
          {data && data.items.length < data.total && (
            <button className="btn sm" style={{ marginTop: 10 }} onClick={more}>
              Show more ({(data.total - data.items.length).toLocaleString()} left)
            </button>
          )}
        </div>

        {sel && (
          <aside className="sym-preview" aria-label="Symbol">
            <button className="btn sm ghost narrow-only" onClick={() => set({ ssel: null, sname: null })}>
              ← Back to the list
            </button>
            {detailError ? (
              <div className="muted">{detailError}</div>
            ) : !detail ? (
              <div className="muted">
                <span className="spinner" /> Loading…
              </div>
            ) : (
              <SymbolPreview
                d={detail}
                onOpen={open}
                onUses={(s) =>
                  openCodeView('search', { q: s.name, word: '1', case: '1', regex: null, mode: null, show: null, qdir: null, qtests: null, qgen: null })
                }
                onAsk={(s) => askAbout({ focus: { path: s.path, symbol: { name: s.name, line: s.line }, label: s.name } })}
              />
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

function SymbolPreview({
  d,
  onOpen,
  onUses,
  onAsk,
}: {
  d: SymbolDetail;
  onOpen: (s: { path: string; name: string; line: number }) => void;
  onUses: (s: SymbolItem) => void;
  onAsk: (s: SymbolItem) => void;
}) {
  const { openTarget } = useRepo();
  const s = d.symbol;
  return (
    <>
      <h3 className="sym-title">
        <KindIcon kind={s.kind} />
        {s.parent && <span className="muted">{s.parent}.</span>}
        {s.name}
      </h3>
      <div className="muted small">
        {s.kind} ·{' '}
        <button className="plain-btn link mono" onClick={() => onOpen(s)}>
          {s.path}:{s.line}
        </button>
        {s.exported && ' · exported'}
      </div>
      {d.code && <pre className="sym-code">{d.code}</pre>}
      {d.doc && <p className="sym-doc">{d.doc}</p>}
      <div className="side-label">Used by · {d.callerTotal}</div>
      {d.callers.length ? (
        <div className="sym-links">
          {d.callers.map((c, i) => (
            <button
              key={i}
              className="plain-btn"
              onClick={() =>
                openTarget(
                  c.symbolLine ? { path: c.path, symbol: { name: c.name, line: c.symbolLine }, startLine: c.line } : { path: c.path, startLine: c.line },
                )
              }
            >
              <span className="grow">{c.name}</span>
              <span className="muted mono">
                {c.path.split('/').pop()}:{c.line}
              </span>
            </button>
          ))}
          {d.callerTotal > d.callers.length && <div className="muted small">+ {d.callerTotal - d.callers.length} more</div>}
        </div>
      ) : (
        <div className="muted small">Nothing in the repository uses it: it may be an entry point, or used by a framework or by name.</div>
      )}
      {d.callees.length > 0 && (
        <>
          <div className="side-label">Uses · {d.callees.length}</div>
          <div className="sym-links">
            {d.callees.map((c, i) =>
              c.package ? (
                <div key={i} className="sym-pkg">
                  <span className="grow">{c.name}</span>
                  <span className="muted">{c.package}</span>
                </div>
              ) : (
                <button
                  key={i}
                  className="plain-btn"
                  onClick={() => openTarget(c.line ? { path: c.path, symbol: { name: c.name, line: c.line }, at: c.line } : { path: c.path })}
                >
                  <span className="grow">{c.name}</span>
                  <span className="muted mono">
                    {c.path.split('/').pop()}
                    {c.line ? `:${c.line}` : ''}
                  </span>
                </button>
              ),
            )}
          </div>
        </>
      )}
      <div className="sym-actions">
        <button className="btn sm primary" onClick={() => onOpen(s)}>
          Open in file
        </button>
        <button className="btn sm" onClick={() => onUses(s)} title="Search the code for this name">
          Find all uses
        </button>
        <button className="btn sm ghost" onClick={() => onAsk(s)}>
          ✦ Ask about it
        </button>
      </div>
    </>
  );
}
