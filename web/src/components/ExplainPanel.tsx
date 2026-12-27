import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentStep, Explanation, ExplainEvent, ExplainFacts, ExplainRequest, ExplainTarget } from '@cq/shared';
import { api, streamPost } from '../lib/api';
import { timeAgo } from '../lib/format';
import { useRepo } from '../lib/repoContext';
import { DETAILS, type DetailId } from '../lib/repoUrl';
import { AgentTrace, upsertStep } from './AgentTrace';
import type { FileTarget } from './FilesView';
import { Markdown } from './Markdown';

export interface ExplainSubject {
  path: string;
  symbol?: { name?: string; line?: number };
  snippet?: { text: string; startLine?: number; endLine?: number };
}

const QUESTIONS = [
  { key: 'what', title: 'What is it?' },
  { key: 'howItFits', title: 'How does it fit in?' },
] as const;

/** A line the static analysis tools or the built-in patterns flagged. */
export interface CodeFlag {
  label: string;
  /** The built-in pattern's kind, if it was one. */
  kind?: string;
  line?: number;
  endLine?: number;
  detail?: string;
}

interface HistCommit {
  sha: string;
  /** File path at that commit (differs from today's path before a rename). */
  path?: string;
  author: string;
  date: string;
  subject: string;
  status?: string;
  added?: number | null;
  deleted?: number | null;
}
type HistoryData =
  | { available: false; reason: string }
  | {
      available: true;
      created?: (HistCommit & { uncertain: boolean }) | null;
      introduced?: (HistCommit & { uncertain: boolean; how: string }) | null;
      lastChanged: HistCommit | null;
      commitCount?: number;
      commits: HistCommit[];
      authors: { name: string; commits: number }[];
      renames?: { from: string; to: string }[];
      truncated: boolean;
    };

function HistorySection({
  data,
  narrative,
  onCommit,
}: {
  data: HistoryData | null;
  narrative?: { created: string; evolution: string; keyCommits: { sha: string; date?: string; why: string }[] };
  onCommit: (sha: string, path?: string) => void;
}) {
  const [all, setAll] = useState(false);
  if (!data)
    return (
      <div className="muted small">
        <span className="spinner" /> Loading history…
      </div>
    );
  if (!data.available) return <div className="muted small">{data.reason}</div>;
  const first = data.created ?? data.introduced ?? null;
  const count = data.commitCount ?? data.commits.length;
  const list = all ? data.commits : data.commits.slice(0, 8);
  return (
    <div className="history">
      <div className="hist-facts">
        {first && (
          <button className="hist-fact" onClick={() => onCommit(first.sha, first.path)} title={first.subject}>
            <span className="k">{data.introduced?.how === 'pickaxe' ? 'First appeared' : 'Created'}</span>
            <span className="v">
              {first.uncertain ? '≤ ' : ''}
              {first.date.slice(0, 10)}
            </span>
            <span className="s">
              {first.author} · <code className="plain">{first.sha.slice(0, 7)}</code>
            </span>
          </button>
        )}
        {data.lastChanged && (
          <button className="hist-fact" onClick={() => onCommit(data.lastChanged!.sha, data.lastChanged!.path)} title={data.lastChanged.subject}>
            <span className="k">Last changed</span>
            <span className="v">{data.lastChanged.date.slice(0, 10)}</span>
            <span className="s">
              {data.lastChanged.author} · {timeAgo(data.lastChanged.date)}
            </span>
          </button>
        )}
        <div className="hist-fact static">
          <span className="k">Commits</span>
          <span className="v">{count}</span>
          <span className="s">
            {data.authors
              .slice(0, 3)
              .map((a) => a.name)
              .join(', ')}
            {data.authors.length > 3 ? ` +${data.authors.length - 3}` : ''}
          </span>
        </div>
      </div>
      {first?.uncertain && <div className="muted small">History is truncated (shallow clone), so this may be older. Set HISTORY_DEPTH=0 for full history.</div>}
      {data.renames?.length ? <div className="muted small">Renamed: {data.renames.map((r) => `${r.from} → ${r.to}`).join(', ')}</div> : null}
      {narrative && (
        <>
          <Markdown>{narrative.created}</Markdown>
          <Markdown>{narrative.evolution}</Markdown>
          {narrative.keyCommits.length > 0 && (
            <div className="refs">
              {narrative.keyCommits.slice(0, 6).map((k) => (
                <button
                  key={k.sha}
                  className="cite"
                  title={k.why}
                  onClick={() => onCommit(k.sha, data.commits.find((c) => c.sha.startsWith(k.sha) || k.sha.startsWith(c.sha))?.path)}
                >
                  {k.sha.slice(0, 7)}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      <ol className="timeline">
        {list.map((c) => (
          <li key={c.sha}>
            <button
              className="plain-btn"
              onClick={() => onCommit(c.sha, c.path)}
              title={c.path && data.commits[0]?.path && c.path !== data.commits[0].path ? `as ${c.path}` : undefined}
            >
              <span className="mono small muted">{c.date.slice(0, 10)}</span>
              <span className="grow tl-subject">{c.subject}</span>
              {c.status && c.status !== 'M' && (
                <span className={`chip st-${c.status}`}>
                  {c.status === 'A' ? 'added' : c.status === 'R' ? 'renamed' : c.status === 'D' ? 'deleted' : c.status}
                </span>
              )}
              {(c.added != null || c.deleted != null) && (
                <span className="small diffstat">
                  <span className="plus">+{c.added ?? 0}</span> <span className="minus">−{c.deleted ?? 0}</span>
                </span>
              )}
              <span className="small muted">{c.author}</span>
            </button>
          </li>
        ))}
      </ol>
      {data.commits.length > 8 && (
        <button className="btn sm ghost" onClick={() => setAll((a) => !a)}>
          {all ? 'Show fewer' : `Show all ${data.commits.length}`}
        </button>
      )}
    </div>
  );
}

/**
 * The parsers' list of definitions, with the model's descriptions merged in once it answers. What
 * the model lists that the parsers do not (parameters, inner steps) is kept after them.
 */
function mergeContains(facts: Explanation['contains'] | undefined, model: Explanation['contains'] | undefined): Explanation['contains'] {
  if (!facts?.length) return model ?? [];
  if (!model?.length) return facts;
  const short = (n: string) => n.split('.').pop()!;
  const byName = new Map(model.map((c) => [c.name, c]));
  const used = new Set<string>();
  const merged = facts.map((c) => {
    const m = byName.get(c.name) ?? model.find((x) => short(x.name) === short(c.name) && (!x.line || x.line === c.line));
    if (!m) return c;
    used.add(m.name);
    return { ...c, description: m.description || c.description };
  });
  return [...merged, ...model.filter((m) => !used.has(m.name) && !facts.some((c) => c.name === m.name))];
}

const TAB_COLUMNS = 4; // as in .detail-tabs
const baseName = (p: string) => p.split('/').pop() ?? p;
const isTestPath = (p: string) => /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.\w+$/.test(p);
const isPkg = (p: string) => !p.includes('/') && !/\.\w{1,5}$/.test(p);

export function ExplainPanel({
  subject,
  flags,
  tab,
  onTab,
  onOpen,
  onStatic,
  onClose,
}: {
  subject: ExplainSubject;
  /** Flagged lines of the subject's file. */
  flags: CodeFlag[];
  tab: DetailId;
  onTab: (t: DetailId) => void;
  /** Open a file, symbol or line; the panel then explains it. */
  onOpen: (t: FileTarget) => void;
  /** Open the file's static analysis findings. */
  onStatic: () => void;
  onClose: () => void;
}) {
  const { repo, askAbout, openCommit } = useRepo();
  const [history, setHistory] = useState<HistoryData | null>(null);
  const [target, setTarget] = useState<ExplainTarget | null>(null);
  const [facts, setFacts] = useState<ExplainFacts | null>(null);
  const [steps, setSteps] = useState<AgentStep[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [narration, setNarration] = useState('');
  const [result, setResult] = useState<{ explanation: Explanation; cached: boolean; createdAt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const run = useCallback(
    (refresh = false) => {
      abort.current?.abort();
      const ctrl = new AbortController();
      abort.current = ctrl;
      setSteps([]);
      if (!refresh) setFacts(null); // a refresh keeps showing the static facts while the model re-runs
      setNotes([]);
      setNarration('');
      setResult(null);
      setError(null);
      setRunning(true);
      const body: ExplainRequest = { path: subject.path, symbol: subject.symbol, snippet: subject.snippet, refresh };
      streamPost<ExplainEvent>(
        `/repos/${repo.id}/explain`,
        body,
        (e) => {
          if (e.type === 'target') setTarget(e.target);
          else if (e.type === 'facts') setFacts(e.facts);
          else if (e.type === 'step') setSteps((s) => upsertStep(s, e.step));
          else if (e.type === 'token') setNarration((n) => n + e.text);
          else if (e.type === 'reset') {
            setNotes((n) => [...n, e.text.trim()].filter(Boolean));
            setNarration('');
          } else if (e.type === 'result') setResult(e);
          else if (e.type === 'error') setError(e.message);
        },
        ctrl.signal,
      )
        .catch((err) => (err as Error).name !== 'AbortError' && setError((err as Error).message))
        .finally(() => !ctrl.signal.aborted && setRunning(false));
    },
    [repo.id, subject.path, subject.symbol?.name, subject.symbol?.line, subject.snippet?.text],
  );

  useEffect(() => {
    run(false);
    return () => abort.current?.abort();
  }, [run]);

  // Git facts load independently of (and usually faster than) the model's explanation.
  useEffect(() => {
    if (!target) return;
    setHistory(null);
    const q = new URLSearchParams({ path: target.path });
    let url = `/repos/${repo.id}/history/file`;
    if (target.kind === 'symbol') {
      url = `/repos/${repo.id}/history/symbol`;
      if (target.name) q.set('name', target.name);
      if (target.line) q.set('line', String(target.line));
    } else if (target.kind === 'snippet' && target.line) {
      url = `/repos/${repo.id}/history/symbol`;
      q.set('start', String(target.line));
      q.set('end', String(target.endLine ?? target.line));
    }
    api<HistoryData>(`${url}?${q}`).then(setHistory, (e) => setHistory({ available: false, reason: e.message }));
  }, [repo.id, target?.kind, target?.path, target?.name, target?.line, target?.endLine]);

  const x = result?.explanation;
  // Structure, callers and callees are static: shown as soon as they arrive, before the model answers.
  const contains = mergeContains(facts?.contains, x?.contains);
  const callers = x?.callers ?? facts?.callers;
  const callees = x?.callees ?? facts?.callees;
  const signature = x?.signature ?? facts?.signature;
  const path = target?.path ?? subject.path;
  const heading =
    target?.kind === 'symbol' ? target.name : target?.kind === 'snippet' ? `Lines ${target.line}-${target.endLine}` : (subject.symbol?.name ?? baseName(path));
  const focus = { path: subject.path, symbol: subject.symbol, snippet: subject.snippet, label: heading ?? subject.path };

  // The file's flags, or those inside the symbol or selection.
  const inTarget = (f: CodeFlag) =>
    path === subject.path && (target?.kind === 'file' || Boolean(target?.line && f.line && f.line >= target.line && f.line <= (target.endLine ?? target.line)));
  const ownFlags = target ? flags.filter(inTarget) : [];
  // The offline explanation repeats the flagged patterns as text.
  const gotchas = (x?.gotchas ?? []).filter((g) => !ownFlags.some((f) => f.kind && g.startsWith(`Security-relevant pattern (${f.kind}) at line ${f.line};`)));

  const counts: Partial<Record<DetailId, number>> = {
    contains: facts || x ? contains.length : undefined,
    callers: callers?.length,
    callees: callees?.length,
    flow: facts?.paths.length,
    gotchas: x || ownFlags.length ? gotchas.length + ownFlags.length : undefined,
    examples: x ? (x.examples?.length ?? 0) : undefined,
    history: history ? (history.available ? (history.commitCount ?? history.commits.length) : 0) : undefined,
  };

  const waiting = (what: string) =>
    running ? (
      <div className="muted small">
        <span className="spinner" /> {what}
      </div>
    ) : null;
  const sections: Record<DetailId, () => React.ReactNode> = {
    overview: () => (
      <>
        {signature && (
          <pre className="sig">
            <code>{signature}</code>
          </pre>
        )}
        {x
          ? QUESTIONS.map((q) => (
              <section key={q.key}>
                <h4>{q.title}</h4>
                <Markdown>{x[q.key]}</Markdown>
              </section>
            ))
          : facts?.summary && (
              <section>
                <h4>What is it?</h4>
                <div>{facts.summary}</div>
                {running && <div className="muted small">Summary from analysis; the full explanation is still being written.</div>}
              </section>
            )}
        <AgentTrace steps={steps} running={running} notes={notes} />
        {running && narration && <div className="muted small narration">{narration}</div>}
        {result && (
          <div className="muted small">
            {result.cached ? 'Saved explanation, generated' : 'Generated'} {timeAgo(result.createdAt)}. Click an underlined name in the code, or select some
            code, to explain it.
          </div>
        )}
      </>
    ),
    contains: () =>
      facts || x ? (
        contains.length ? (
          <div className="detail-rows">
            {contains.map((c, i) => (
              <button key={i} className="detail-row" onClick={() => onOpen({ path, symbol: { name: c.name, line: c.line }, at: c.line })}>
                <span className="detail-main">
                  <b>{c.name}</b>
                  <span>
                    {c.kind}
                    {c.line ? ` · line ${c.line}` : ''}
                  </span>
                </span>
                {c.description && <span className="muted small clamp">{c.description}</span>}
              </button>
            ))}
          </div>
        ) : (
          <div className="muted">No definitions inside it.</div>
        )
      ) : (
        waiting('Reading the code…')
      ),
    callers: () => {
      if (!callers) return waiting('Finding callers…');
      if (!callers.length) return <div className="muted">No callers found. It may be an entry point, used dynamically, or unused.</div>;
      const tests = callers.filter((c) => isTestPath(c.path));
      // The calling line is highlighted, and the panel moves on to the function it is in.
      const open = (c: CodeLink) =>
        onOpen({ path: c.path, symbol: c.symbol ? { name: c.symbol, line: c.line } : undefined, startLine: c.line, endLine: c.line });
      return (
        <>
          <LinkList items={callers.filter((c) => !tests.includes(c))} onOpen={open} />
          {tests.length > 0 && (
            <section>
              <h4>In tests</h4>
              <LinkList items={tests} onOpen={open} />
            </section>
          )}
        </>
      );
    },
    callees: () => {
      if (!callees) return waiting('Finding calls…');
      if (!callees.length) return <div className="muted">It doesn't call anything notable.</div>;
      return (
        <LinkList
          items={callees}
          onOpen={(c) => onOpen({ path: c.path, symbol: c.symbol || c.line ? { name: c.symbol, line: c.line } : undefined, at: c.line })}
        />
      );
    },
    flow: () =>
      facts ? (
        <>
          {facts.pathsNote && <div className="muted small">{facts.pathsNote}</div>}
          {facts.paths.map((p, i) => (
            <CallPath key={p} path={p} defaultOpen={i === 0 || facts.paths.length <= 3} onOpen={onOpen} />
          ))}
          {!facts.paths.length && !facts.pathsNote && <div className="muted">No path from a route or entry point was found.</div>}
        </>
      ) : (
        waiting('Tracing call paths…')
      ),
    gotchas: () => (
      <>
        {gotchas.length > 0 && (
          <ul>
            {gotchas.map((g, i) => (
              <li key={i}>
                <Markdown>{g}</Markdown>
              </li>
            ))}
          </ul>
        )}
        {ownFlags.length > 0 && (
          <section>
            <h4>Flagged by static analysis</h4>
            <div className="detail-rows">
              {ownFlags.map((f, i) => (
                <button
                  key={i}
                  className="detail-row"
                  onClick={() => (f.line ? onOpen({ path, startLine: f.line, endLine: f.endLine ?? f.line }) : onStatic())}
                >
                  <span className="detail-main">
                    <span className="grow detail-text">{f.label}</span>
                    {f.line && <span>line {f.line}</span>}
                  </span>
                  {f.detail && <span className="detail-code">{f.detail}</span>}
                </button>
              ))}
            </div>
            <button className="plain-btn link small" onClick={onStatic}>
              Static analysis →
            </button>
          </section>
        )}
        {waiting('The explanation is still being written; it may add more.')}
        {x && !gotchas.length && !ownFlags.length && <div className="muted">Nothing to watch out for was found.</div>}
      </>
    ),
    examples: () =>
      x?.examples?.length ? (
        <LinkList items={x.examples.map((e) => ({ ...e, why: e.note }))} onOpen={(e) => onOpen({ path: e.path, startLine: e.line, endLine: e.line })} />
      ) : (
        (waiting('The explanation is still being written.') ?? <div className="muted">No usage examples.</div>)
      ),
    history: () => <HistorySection data={history} narrative={x?.history} onCommit={(sha, p) => openCommit(sha, p ?? path)} />,
  };

  const onTabKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: TAB_COLUMNS, ArrowUp: -TAB_COLUMNS }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (DETAILS.findIndex((d) => d.id === tab) + step + DETAILS.length) % DETAILS.length;
    onTab(DETAILS[next].id);
    (e.currentTarget.children[next] as HTMLElement).focus();
  };

  return (
    <aside className="panel explain" aria-label="Details">
      <div className="explain-head">
        <div className="grow">
          <h3 className="x-title">{heading}</h3>
          <div className="small muted">
            {target?.kind === 'symbol' || target?.kind === 'snippet' ? (
              <>
                {target.kind === 'snippet' ? 'selection' : (target.symbolKind ?? 'symbol')} in{' '}
                <button className="plain-btn link" onClick={() => onOpen({ path })} title="Explain the whole file">
                  {baseName(path)}
                </button>
              </>
            ) : (
              'file'
            )}
          </div>
        </div>
        {running && <span className="spinner" role="status" aria-label="Explaining" />}
        {(result || error) && (
          <button className="btn sm ghost" onClick={() => run(true)} disabled={running} aria-label="Explain again" title="Explain again">
            ↻
          </button>
        )}
        <button className="btn sm ghost" onClick={onClose} aria-label="Hide details">
          ✕
        </button>
      </div>
      <div className="detail-tabs" role="tablist" aria-label="Details" onKeyDown={onTabKey}>
        {DETAILS.map((d) => (
          <button
            key={d.id}
            role="tab"
            id={`detail-${d.id}`}
            aria-selected={tab === d.id}
            aria-controls="detail-panel"
            tabIndex={tab === d.id ? 0 : -1}
            className={counts[d.id] === 0 ? 'zero' : d.id === 'gotchas' && counts.gotchas ? 'alert' : undefined}
            onClick={() => onTab(d.id)}
          >
            {d.label}
            {counts[d.id] !== undefined && <span className="n">{counts[d.id]}</span>}
          </button>
        ))}
      </div>
      <div className="panel-body" role="tabpanel" id="detail-panel" aria-labelledby={`detail-${tab}`} key={tab}>
        {error && <div className="error-box">{error}</div>}
        {sections[tab]()}
      </div>
      <div className="explain-foot">
        <button className="btn sm" onClick={() => askAbout({ focus })}>
          Ask a question
        </button>
        <button
          className="btn sm ghost"
          onClick={() => askAbout({ focus, question: `Show me an example of how to use ${heading}.`, autoSend: true, category: 'api' })}
        >
          Example usage
        </button>
        <button
          className="btn sm ghost"
          onClick={() =>
            askAbout({ focus, question: `What could go wrong with ${heading}? Any edge cases or security concerns?`, autoSend: true, category: 'security' })
          }
        >
          What could go wrong?
        </button>
      </div>
    </aside>
  );
}

type CodeLink = { path: string; line?: number; symbol?: string; why: string };

/** One call chain, written by the server (`CallGraph.paths`) as `name [path:start-end] --(call site)--> name [path:start-end]`. */
function CallPath({ path, defaultOpen, onOpen }: { path: string; defaultOpen: boolean; onOpen: (t: FileTarget) => void }) {
  // Top-level code has no line: it is the file itself.
  const steps = path.split(/ --\(.*?\)--> /).map((step) => {
    const m = /^(.*) \[(.+?)(?::(\d+)(?:-\d+)?)?\]$/.exec(step);
    return m ? { name: m[3] ? m[1] : baseName(m[2]), file: m[2], line: m[3] ? Number(m[3]) : undefined } : { name: step };
  });
  return (
    <details className="call-path" open={defaultOpen}>
      <summary>
        <b>{steps[0].name}</b>
        {steps.length > 1 && <span className="muted small"> → {steps[steps.length - 1].name}</span>}
        <span className="muted small">
          {' '}
          · {steps.length} step{steps.length === 1 ? '' : 's'}
        </span>
      </summary>
      <ol>
        {steps.map(({ name, file, line }, i) => (
          <li key={i}>
            {file ? (
              <button className="detail-row" onClick={() => onOpen({ path: file, symbol: line ? { name, line } : undefined, at: line })}>
                <b>{name}</b>
                <span className="detail-path">
                  {file}
                  {line ? `:${line}` : ''}
                </span>
              </button>
            ) : (
              name
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

function LinkList({ items, onOpen }: { items: CodeLink[]; onOpen: (c: CodeLink) => void }) {
  return (
    <div className="detail-rows">
      {items.map((c, i) => {
        if (isPkg(c.path) || c.path.startsWith('@'))
          return (
            <div key={i} className="detail-row static">
              <span className="detail-main">
                <b>{c.symbol ?? c.path}</b>
                <span>package</span>
              </span>
              {c.symbol && <span className="detail-path">{c.path}</span>}
              <span className="muted small">{c.why}</span>
            </div>
          );
        // "calls it (2 sites): `code` (matched by name only)": the code, plus what is worth saying about it.
        const m = /^(.*?): `(.*)`( \(matched by name only\))?$/s.exec(c.why);
        const note = m ? [/\(\d+ sites\)/.exec(m[1])?.[0].slice(1, -1), m[3] && 'matched by name only'].filter(Boolean).join(' · ') : c.why;
        return (
          <button key={i} className="detail-row" onClick={() => onOpen(c)}>
            <b>{c.symbol ?? baseName(c.path)}</b>
            <span className="detail-path">
              {c.path}
              {c.line ? `:${c.line}` : ''}
            </span>
            {m && (
              <span className="detail-code" title={m[2]}>
                {m[2]}
              </span>
            )}
            {note && <span className="muted small">{note}</span>}
          </button>
        );
      })}
    </div>
  );
}
