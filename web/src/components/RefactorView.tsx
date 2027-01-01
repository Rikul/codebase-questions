import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { RefactorFile, RefactorReport } from '@cq/shared';
import { api, post } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import { CodeName } from './CodeRef';
import { HotspotChart } from './HotspotChart';

type Tab = 'files' | 'functions' | 'classes' | 'hotspots';
type Fn = RefactorFile['functions'][number] & { path: string; fileGrade: string; fileScore: number };
type Cls = RefactorFile['classes'][number] & { path: string };

interface Column<Row> {
  label: string;
  /** The full name, when the header abbreviates it. */
  title?: string;
  num?: boolean;
  className?: string;
  render: (row: Row) => ReactNode;
  /** Sort key; a column without one cannot be sorted. */
  by?: (row: Row) => number | string;
}

const PAGE = 100;

/** The health score; hovering it says why points were lost. */
const Score = ({ score, reasons = [] }: { score: number; reasons?: string[] }) => <span title={reasons.join('\n') || undefined}>{score}</span>;

const todoDensity = (f: RefactorFile) => (f.sloc ? Math.round((10000 * f.todos) / f.sloc) / 100 : 0);

/** A metric, marked when it is past the value snarl accepts. */
const metric = (value: number, ok: number, name: string) =>
  value > ok ? (
    <span className="rf-over" title={`${name} > ${ok}`}>
      {value}
    </span>
  ) : (
    value
  );

/** A path that wraps after its slashes rather than in the middle of a name. */
const breakable = (path: string) =>
  path.split('/').map((part, i) => (
    <Fragment key={i}>
      {i > 0 && (
        <>
          /<wbr />
        </>
      )}
      {part}
    </Fragment>
  ));

/** Scroll position of each view, so Back returns to the same place. */
const scrolled = new Map<string, number>();

/** A table sorted by clicking its headers, a page at a time. */
function Table<Row>({
  columns,
  rows,
  sort: [label, dir],
  onSort,
  limit,
  onMore,
  rowKey,
}: {
  columns: Column<Row>[];
  rows: Row[];
  sort: [string, 1 | -1];
  onSort: (label: string, dir: 1 | -1) => void;
  limit: number;
  onMore: () => void;
  rowKey: (r: Row) => string;
}) {
  const by = columns.find((c) => c.label === label)?.by;
  const sorted = by
    ? [...rows].sort((a, b) => {
        const [x, y] = [by(a), by(b)];
        return (x < y ? -1 : x > y ? 1 : 0) * dir;
      })
    : rows;
  if (!rows.length) return <div className="card insight small">Nothing to show.</div>;
  return (
    <>
      {/* Narrow screens show each row as a card, without the headers to sort by. */}
      <div className="rf-sort narrow-only">
        <select
          className="input"
          value={label}
          aria-label="Sort by"
          onChange={(e) => onSort(e.target.value, columns.find((c) => c.label === e.target.value)?.num ? -1 : 1)}
        >
          {columns
            .filter((c) => c.by)
            .map((c) => (
              <option key={c.label} value={c.label}>
                Sort by: {c.title ?? c.label}
              </option>
            ))}
        </select>
        <button
          className="btn"
          onClick={() => onSort(label, -dir as 1 | -1)}
          aria-label={dir < 0 ? 'Descending; switch to ascending' : 'Ascending; switch to descending'}
        >
          {dir < 0 ? '▼' : '▲'}
        </button>
      </div>
      <div className="rf-scroll">
        <table className="rf-table">
          <thead>
            <tr>
              {columns.map((c) => (
                <th
                  key={c.label}
                  title={c.title}
                  className={c.num ? 'num' : undefined}
                  aria-sort={c.label === label ? (dir < 0 ? 'descending' : 'ascending') : undefined}
                >
                  {c.by ? (
                    // Numbers start with the largest, names from A.
                    <button className="plain-btn" onClick={() => onSort(c.label, c.label === label ? (-dir as 1 | -1) : c.num ? -1 : 1)}>
                      {c.label}
                      {c.label === label ? (dir < 0 ? ' ▼' : ' ▲') : ''}
                    </button>
                  ) : (
                    c.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.slice(0, limit).map((r) => (
              <tr key={rowKey(r)}>
                {columns.map((c) => (
                  <td key={c.label} data-label={c.label || undefined} className={[c.num ? 'num' : '', c.className ?? ''].join(' ').trim() || undefined}>
                    {c.render(r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > limit && (
        <button className="btn" onClick={onMore}>
          Show more ({rows.length - limit} left)
        </button>
      )}
    </>
  );
}

/** Refactoring tab: snarl's code health scores as files, functions, classes and a hotspot chart. */
export function RefactorView() {
  const { repo, paths, openCode, askAbout } = useRepo();
  const [report, setReport] = useState<RefactorReport | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  // The view (sub-tab, sort, filters) lives in the URL, so Back returns to it.
  const [params, setParams] = useSearchParams();
  const tab = (params.get('rtab') as Tab) || 'files';
  const text = params.get('rq') ?? '';
  const tests = params.has('rtests');
  const godOnly = params.has('rgod');
  /** Set from the Files table: the Functions table shows only this file's. */
  const onlyFile = params.get('rfile');
  const limit = Number(params.get('rn')) || PAGE;
  // Changing view adds a history entry; sorting and filtering update the current one.
  const update = (values: Record<string, string | null>, push = false) =>
    setParams(
      (p) => {
        for (const [k, v] of Object.entries(values))
          if (v) p.set(k, v);
          else p.delete(k);
        return p;
      },
      { replace: !push },
    );
  const tableProps = (initial: [string, 1 | -1]) => {
    const [label, dir] = (params.get('rsort') ?? '').split(':');
    return {
      sort: label ? ([label, Number(dir) < 0 ? -1 : 1] as [string, 1 | -1]) : initial,
      onSort: (l: string, d: 1 | -1) => update({ rsort: `${l}:${d}` }),
      limit,
      onMore: () => update({ rn: String(limit + PAGE) }),
    };
  };

  const scroller = useRef<HTMLDivElement>(null);
  const viewKey = [repo.id, ...['rtab', 'rsort', 'rq', 'rtests', 'rgod', 'rfile'].map((k) => params.get(k))].join('|');
  useLayoutEffect(() => {
    if (report && scroller.current) scroller.current.scrollTop = scrolled.get(viewKey) ?? 0;
    // Only when the view changes: not on every render while scrolling.
  }, [report, viewKey]);

  useEffect(() => {
    let active = true;
    setReport(undefined);
    setError(null);
    api<RefactorReport | null>(`/repos/${repo.id}/refactor`)
      .then((r) => active && setReport(r))
      .catch((e) => active && setError((e as Error).message));
    return () => {
      active = false;
    };
  }, [repo.id, repo.status]);

  const [running, setRunning] = useState(false);
  const rerun = async () => {
    setRunning(true);
    setError(null);
    try {
      setReport(await post<RefactorReport>(`/repos/${repo.id}/refactor`));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  };

  const q = text.trim().toLowerCase();
  const match = (...values: string[]) => !q || values.some((v) => v.toLowerCase().includes(q));
  // Memoized so the hotspot chart lays its dots out only when the list changes.
  const scoped = useMemo(() => (report?.files ?? []).filter((f) => tests || !f.test), [report, tests]);
  const files = useMemo(() => scoped.filter((f) => [f.path, ...f.functions.map((fn) => fn.name)].some((v) => v.toLowerCase().includes(q))), [scoped, q]);
  const functions: Fn[] = scoped
    .flatMap((f) => f.functions.map((fn) => ({ ...fn, path: f.path, fileGrade: f.grade, fileScore: f.score })))
    .filter((fn) => (!onlyFile || fn.path === onlyFile) && match(fn.path, fn.name));
  const classes: Cls[] = scoped.flatMap((f) => f.classes.map((c) => ({ ...c, path: f.path }))).filter((c) => (!godOnly || c.god) && match(c.path, c.name));
  const summary = report?.summary;

  // snarl also scores files the index leaves out; those cannot be opened.
  const link = (path: string, label: ReactNode) =>
    paths?.has(path) ? (
      <button className="plain-btn link" onClick={() => openCode(path)}>
        {label}
      </button>
    ) : (
      label
    );
  /** A function or class, which opens it, with its file on a second line, so long paths do not widen the table. */
  const named = (u: Fn | Cls) => (
    <>
      <div>{paths?.has(u.path) ? <CodeName name={u.name} path={u.path} startLine={u.startLine} endLine={u.endLine} /> : u.name}</div>
      <div className="rf-loc">{link(u.path, breakable(u.path))}</div>
    </>
  );
  const askButton = (u: Fn | Cls, what: string) => (
    <button
      className="btn sm ghost"
      onClick={() =>
        askAbout({
          question: `How should I refactor ${what} ${u.name} in ${u.path}?${u.reasons.length ? ` It was flagged for: ${u.reasons.join(', ')}.` : ''}`,
          autoSend: true,
          focus: { path: u.path, symbol: { line: u.startLine }, label: u.name },
        })
      }
    >
      Ask
    </button>
  );
  const showFunctions = (path: string) => update({ rtab: 'functions', rfile: path, rq: null, rsort: null, rn: null }, true);

  const fileColumns: Column<RefactorFile>[] = [
    { label: 'File', className: 'name', render: (f) => link(f.path, breakable(f.path)), by: (f) => f.path },
    { label: 'Score', num: true, render: (f) => <Score score={f.score} reasons={f.reasons} />, by: (f) => f.score },
    {
      label: '⚠ Fns',
      title: 'Flagged functions',
      num: true,
      render: (f) =>
        f.functions.length ? (
          <button className="plain-btn link" onClick={() => showFunctions(f.path)} title="Show these functions">
            {f.functions.length}
          </button>
        ) : (
          0
        ),
      by: (f) => f.functions.length,
    },
    { label: 'Lang', title: 'Language', render: (f) => f.lang, by: (f) => f.lang },
    { label: 'Lines', num: true, render: (f) => metric(f.sloc, 400, 'lines'), by: (f) => f.sloc },
    { label: 'Fns', title: 'Functions', num: true, render: (f) => metric(f.functionCount, 30, 'functions'), by: (f) => f.functionCount },
    { label: 'Max CCN', title: 'Highest cyclomatic complexity of any function', num: true, render: (f) => f.maxCcn, by: (f) => f.maxCcn },
    { label: 'Dup %', title: 'Duplicated lines', num: true, render: (f) => metric(f.duplication, 5, 'duplication %'), by: (f) => f.duplication },
    { label: 'TODO %', title: 'TODOs per 100 lines', num: true, render: (f) => metric(todoDensity(f), 1, 'TODOs per 100 lines'), by: todoDensity },
    { label: 'Imports', num: true, render: (f) => f.imports, by: (f) => f.imports },
    {
      label: 'Cmt %',
      title: 'Comment lines',
      num: true,
      render: (f) => {
        const pct = Math.round(f.commentRatio * 1000) / 10;
        // Low is the problem here, unlike every other metric.
        return pct < 5 && f.sloc ? (
          <span className="rf-over" title="comment % < 5">
            {pct}
          </span>
        ) : (
          pct
        );
      },
      by: (f) => f.commentRatio,
    },
    ...(summary?.since
      ? ([
          { label: 'Commits', num: true, render: (f) => f.churn ?? 0, by: (f) => f.churn ?? 0 },
          { label: 'Hotspot', title: 'Commits × (100 − score)', num: true, render: (f) => f.hotspot ?? 0, by: (f) => f.hotspot ?? 0 },
          {
            label: 'Changed',
            title: 'Last commit',
            render: (f) => (f.lastModified ? new Date(f.lastModified * 1000).toISOString().slice(0, 10) : ''),
            by: (f) => f.lastModified ?? 0,
          },
        ] as Column<RefactorFile>[])
      : []),
  ];
  const functionColumns: Column<Fn>[] = [
    { label: 'Function', className: 'name', render: (fn) => named(fn), by: (fn) => fn.name },
    { label: 'Score', num: true, render: (fn) => <Score score={fn.score} reasons={fn.reasons} />, by: (fn) => fn.score },
    { label: 'Cogn', title: 'Cognitive complexity', num: true, render: (fn) => metric(fn.cognitive, 15, 'cognitive complexity'), by: (fn) => fn.cognitive },
    { label: 'CCN', title: 'Cyclomatic complexity', num: true, render: (fn) => metric(fn.ccn, 10, 'CCN'), by: (fn) => fn.ccn },
    { label: 'Nest', title: 'Nesting depth', num: true, render: (fn) => metric(fn.nesting, 3, 'nesting depth'), by: (fn) => fn.nesting },
    { label: 'Lines', num: true, render: (fn) => metric(fn.sloc, 30, 'lines'), by: (fn) => fn.sloc },
    { label: 'Params', title: 'Parameters', num: true, render: (fn) => metric(fn.params, 4, 'params'), by: (fn) => fn.params },
    { label: 'Exits', title: 'return and throw statements', num: true, render: (fn) => metric(fn.exits, 4, 'exits'), by: (fn) => fn.exits },
    {
      label: 'Bool ops',
      title: 'Most boolean operators in one condition',
      num: true,
      render: (fn) => metric(fn.conditionOps, 3, 'boolean ops in one condition'),
      by: (fn) => fn.conditionOps,
    },
    { label: 'Fan-out', title: 'Distinct functions called', num: true, render: (fn) => metric(fn.fanOut, 12, 'fan-out'), by: (fn) => fn.fanOut },
    {
      label: 'Unreach',
      title: 'Unreachable statements',
      num: true,
      render: (fn) => metric(fn.unreachable, 0, 'unreachable statements'),
      by: (fn) => fn.unreachable,
    },
    { label: 'File', title: "The file's score", num: true, render: (fn) => <Score score={fn.fileScore} />, by: (fn) => fn.fileScore },
    { label: '', render: (fn) => askButton(fn, 'the function') },
  ];
  const classColumns: Column<Cls>[] = [
    { label: 'Class', className: 'name', render: (c) => named(c), by: (c) => c.name },
    {
      label: 'God',
      title: 'God class: both complex and big',
      render: (c) =>
        c.god ? (
          <span className="sev high" title={c.reasons.join('\n')}>
            god
          </span>
        ) : null,
      by: (c) => (c.god ? 0 : 1),
    },
    { label: 'WMC', title: 'Complexity summed over methods', num: true, render: (c) => (c.god ? metric(c.wmc, 49, 'WMC') : c.wmc), by: (c) => c.wmc },
    { label: 'Methods', num: true, render: (c) => (c.god ? metric(c.methods, 19, 'methods') : c.methods), by: (c) => c.methods },
    { label: 'Lines', num: true, render: (c) => (c.god ? metric(c.sloc, 499, 'lines') : c.sloc), by: (c) => c.sloc },
    { label: '', render: (c) => askButton(c, 'the class') },
  ];

  const tabs: [Tab, string][] = [
    ['files', `Files (${files.length})`],
    ['functions', `Flagged functions (${functions.length})`],
    ['classes', `Classes (${classes.length})`],
    ...(summary?.since ? ([['hotspots', 'Hotspots']] as [Tab, string][]) : []),
  ];

  return (
    <div className="insights-layout">
      <div className="insights-main" ref={scroller} onScroll={(e) => scrolled.set(viewKey, e.currentTarget.scrollTop)}>
        <div className="insights-inner rf-inner">
          <div>
            <button
              className="btn sm"
              style={{ float: 'right' }}
              onClick={rerun}
              disabled={running || (report === undefined && !error)}
              title="Run snarl again on the code already on the server. Nothing else is re-analyzed, and no new commits are fetched."
            >
              {running ? <span className="spinner" /> : '↻'} Re-run scores
            </button>
            <h2 style={{ fontSize: 22, letterSpacing: '-0.01em' }}>♻ What to refactor first</h2>
            {summary && (
              <div className="muted small">
                Code health {summary.score ?? '–'}/100 (grade {summary.grade ?? '–'}) · {summary.flaggedFunctions} of {summary.functions} functions flagged ·{' '}
                {summary.godClasses} god class{summary.godClasses === 1 ? '' : 'es'} · {summary.files} files, {summary.sloc.toLocaleString()} lines
                {summary.since ? ` · churn over ${summary.since}` : ' · no git history, so no churn'}. Scored by snarl
                {report?.version ? ` ${report.version}` : ''}.
              </div>
            )}
          </div>
          {error && <div className="error-box">{error}</div>}
          {report === undefined && !error && (
            <div className="empty">
              <span className="spinner" />
            </div>
          )}
          {report === null && <div className="card insight small">No scores yet. Use “Re-run scores” to create them.</div>}
          {report?.status === 'not-installed' && (
            <div className="card insight small">
              snarl is not installed on the server. Install it with <code>uv tool install snarl-code</code>, then use “Re-run scores”.
            </div>
          )}
          {report?.status === 'disabled' && <div className="card insight small">Turned off: {report.note}.</div>}
          {report?.status === 'failed' && <div className="error-box small">snarl failed: {report.note}</div>}
          {report?.status === 'ran' && (
            <>
              <div className="rf-tabs">
                {tabs.map(([id, label]) => (
                  <button
                    key={id}
                    className={`tab ${tab === id ? 'active' : ''}`}
                    onClick={() => update({ rtab: id, rsort: null, rfile: null, rn: null }, true)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <input
                  className="input grow"
                  style={{ minWidth: 160 }}
                  placeholder={tab === 'classes' ? 'Filter by path or class' : 'Filter by path or function'}
                  value={text}
                  onChange={(e) => update({ rq: e.target.value })}
                />
                {tab === 'functions' && onlyFile && (
                  <button className="chip on" onClick={() => update({ rfile: null })} title="Show every file">
                    <span className="mono">{onlyFile}</span> ✕
                  </button>
                )}
                {tab === 'classes' && (
                  <label className="row small">
                    <input type="checkbox" checked={godOnly} onChange={(e) => update({ rgod: e.target.checked ? '1' : null })} /> God classes only
                  </label>
                )}
                <label className="row small">
                  <input type="checkbox" checked={tests} onChange={(e) => update({ rtests: e.target.checked ? '1' : null })} /> Include tests
                </label>
              </div>
              {tab === 'files' && (
                <Table columns={fileColumns} rows={files} {...tableProps(summary?.since ? ['Hotspot', -1] : ['Score', 1])} rowKey={(f) => f.path} />
              )}
              {tab === 'functions' && (
                <Table columns={functionColumns} rows={functions} {...tableProps(['Score', 1])} rowKey={(f) => `${f.path}:${f.startLine}:${f.name}`} />
              )}
              {tab === 'classes' && (
                <Table columns={classColumns} rows={classes} {...tableProps(['WMC', -1])} rowKey={(c) => `${c.path}:${c.startLine}:${c.name}`} />
              )}
              {tab === 'hotspots' && (
                <HotspotChart
                  files={files}
                  onPick={(f) => {
                    if (f.functions.length) showFunctions(f.path);
                    // Files the index leaves out cannot be opened.
                    else if (paths?.has(f.path)) openCode(f.path);
                  }}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
