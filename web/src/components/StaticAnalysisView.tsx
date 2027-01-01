import { useEffect, useMemo, useState } from 'react';
import type { ReviewSeverity, StaticFinding, StaticFindingList, StaticRun } from '@cq/shared';
import { REVIEW_SEVERITIES } from '@cq/shared';
import { api } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import { CodeRef } from './CodeRef';
import { SevDot } from './ReviewView';
import { SidePanel } from './SidePanel';

type Finding = StaticFinding & { id: number };

export const TOOL_LABELS: Record<string, string> = {
  patterns: 'Built-in patterns',
  semgrep: 'Semgrep',
  opengrep: 'Opengrep',
  gitleaks: 'Gitleaks (secrets)',
  'osv-scanner': 'OSV-Scanner (dependencies)',
};

const STATUS_TEXT: Record<StaticRun['status'], string> = {
  ran: 'ran',
  'not-installed': 'not installed',
  'not-configured': 'not configured',
  disabled: 'skipped',
  failed: 'failed',
};

const HOW_TO_ENABLE: Record<string, string> = {
  semgrep:
    "Install semgrep or opengrep on the server (opengrep is used when both are). It uses the bundled rules plus semgrep's p/default ruleset unless SEMGREP_RULES says otherwise (none turns it off).",
  opengrep:
    "Install opengrep on the server. It uses the bundled rules plus semgrep's p/default ruleset unless SEMGREP_RULES says otherwise (none turns it off).",
  gitleaks: 'Install gitleaks on the server.',
  'osv-scanner': 'Install osv-scanner on the server. OSV_MODE is online by default (set offline or off to change it).',
};

const rank = (s: ReviewSeverity) => REVIEW_SEVERITIES.indexOf(s);
const loc = (f: Finding) => (f.startLine ? `:${f.startLine}${f.endLine && f.endLine !== f.startLine ? `-${f.endLine}` : ''}` : '');

/**
 * Static Analysis tab: findings from the built-in patterns and the external tools (semgrep,
 * gitleaks, osv-scanner), grouped by file, plus which tools ran. `path` narrows to one file or folder.
 */
export function StaticAnalysisView({ path, onPath }: { path: string | null; onPath: (p: string | null) => void }) {
  const { repo, paths, openCode, openReview, askAbout } = useRepo();
  // Tools also scan files the index leaves out (lockfiles, generated files): those cannot be opened or reviewed.
  // Until the indexed paths have loaded (or if they fail to), nothing is treated as openable.
  const indexed = (p: string) => Boolean(paths?.has(p));
  const [data, setData] = useState<StaticFindingList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tool, setTool] = useState<string | null>(null);
  const [sev, setSev] = useState<ReviewSeverity | null>(null);
  const [kind, setKind] = useState<string>('');
  const [text, setText] = useState('');
  // A link from a file or folder scopes the list to it (an exact file, or everything under a folder).
  const scope = path ? path.replace(/\/+$/, '') : null;

  useEffect(() => {
    let active = true;
    setData(null);
    setError(null);
    // The scope is applied on the server, before the result limit.
    api<StaticFindingList>(`/repos/${repo.id}/static-findings?limit=5000${scope ? `&scope=${encodeURIComponent(scope)}` : ''}`)
      .then((d) => active && setData(d))
      .catch((e) => active && setError((e as Error).message));
    return () => {
      active = false;
    };
  }, [repo.id, repo.status, scope]);

  const all = data?.findings ?? [];
  const runs = data?.runs ?? [];
  const q = text.trim().toLowerCase();
  const inScope = useMemo(
    () =>
      all.filter(
        (f) =>
          (!scope || f.path === scope || f.path.startsWith(`${scope}/`)) &&
          (!tool || f.tool === tool) &&
          (!kind || f.kind === kind) &&
          (!q || f.path.toLowerCase().includes(q) || f.message.toLowerCase().includes(q) || f.ruleId.toLowerCase().includes(q)),
      ),
    [all, tool, kind, q, scope],
  );
  const shown = useMemo(() => inScope.filter((f) => !sev || f.severity === sev), [inScope, sev]);
  const byFile = useMemo(() => {
    const m = new Map<string, Finding[]>();
    for (const f of shown) (m.get(f.path) ?? m.set(f.path, []).get(f.path)!).push(f);
    // Files with the most severe findings first, then the most findings.
    return [...m].sort(([, a], [, b]) => rank(a[0].severity) - rank(b[0].severity) || b.length - a.length);
  }, [shown]);
  const kinds = useMemo(() => [...new Set(all.map((f) => f.kind))].sort(), [all]);
  const counts = (list: Finding[]) => REVIEW_SEVERITIES.map((s) => [s, list.filter((f) => f.severity === s).length] as const).filter(([, n]) => n);
  const toolsRan = runs.filter((r) => r.status === 'ran' && r.tool !== 'patterns');
  const truncated = data && data.total > all.length;

  return (
    <div className="chat">
      <SidePanel className="chat-side" label="Tool" current={tool ? (TOOL_LABELS[tool] ?? tool) : 'All tools'}>
        <button className={!tool ? 'active' : ''} onClick={() => setTool(null)}>
          <b>All tools</b> <span className="muted small">{all.length}</span>
        </button>
        <div className="side-label">Tools</div>
        {runs.map((r) => {
          const worst = all.find((f) => f.tool === r.tool)?.severity;
          return (
            <button
              key={r.tool}
              className={tool === r.tool ? 'active' : ''}
              disabled={r.status !== 'ran'}
              onClick={() => setTool(r.tool)}
              title={[r.version ? `version ${r.version}` : '', r.note ?? '', r.status !== 'ran' ? (HOW_TO_ENABLE[r.tool] ?? '') : '']
                .filter(Boolean)
                .join(' · ')}
            >
              {r.status === 'ran' ? <SevDot sev={worst ?? null} /> : <span className="rev-dot" />} {TOOL_LABELS[r.tool] ?? r.tool}
              <span className="muted small"> {r.status === 'ran' ? r.findings : STATUS_TEXT[r.status]}</span>
            </button>
          );
        })}
        {!runs.length && data && (
          <div className="muted small" style={{ padding: 8 }}>
            Re-analyze the repository to run static analysis.
          </div>
        )}
      </SidePanel>
      <div className="insights-main">
        <div className="insights-inner">
          <div>
            <div className="muted small" style={{ fontWeight: 600 }}>
              ⚑ Static analysis
            </div>
            <h2 style={{ fontSize: 22, letterSpacing: '-0.01em' }}>{tool ? (TOOL_LABELS[tool] ?? tool) : 'Static Analysis'}</h2>
            <div className="muted small">
              {toolsRan.length
                ? `Built-in patterns plus ${toolsRan.map((r) => `${TOOL_LABELS[r.tool] ?? r.tool}${r.version ? ` ${r.version}` : ''}`).join(', ')}.`
                : 'Only the built-in patterns ran. These are regex matches, so check each one in the code.'}{' '}
              Findings are leads, not verdicts; the code review confirms the important ones.
            </div>
          </div>
          {error && <div className="error-box">{error}</div>}
          {!data && !error && (
            <div className="empty">
              <span className="spinner" />
            </div>
          )}
          {data && !toolsRan.length && runs.some((r) => r.tool !== 'patterns' && r.status !== 'ran') && (
            <details className="card insight small">
              <summary>Enable more tools</summary>
              <ul>
                {runs
                  .filter((r) => r.tool !== 'patterns' && r.status !== 'ran' && r.status !== 'disabled')
                  .map((r) => (
                    <li key={r.tool}>
                      <b>{TOOL_LABELS[r.tool] ?? r.tool}</b> ({STATUS_TEXT[r.status]}
                      {r.note ? `: ${r.note}` : ''}). {HOW_TO_ENABLE[r.tool]}
                    </li>
                  ))}
              </ul>
              <div className="muted">Then re-analyze the repository.</div>
            </details>
          )}
          {runs
            .filter((r) => r.status === 'ran' && r.note && r.tool !== 'patterns')
            .map((r) => (
              <div key={`n-${r.tool}`} className="small muted">
                {TOOL_LABELS[r.tool] ?? r.tool}: {r.note}.
              </div>
            ))}
          {runs
            .filter((r) => r.status === 'failed')
            .map((r) => (
              <div key={r.tool} className="error-box small">
                {TOOL_LABELS[r.tool] ?? r.tool} failed: {r.note}
              </div>
            ))}
          {data && (
            <div className="card insight">
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <input
                  className="input grow"
                  style={{ minWidth: 160 }}
                  placeholder="Filter by path, rule or message"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
                <select className="input" style={{ width: 'auto' }} value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind">
                  <option value="">All kinds</option>
                  {kinds.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
                {scope && (
                  <button className="chip on" onClick={() => onPath(null)} title="Show every file">
                    <span className="mono">{scope}</span> ✕
                  </button>
                )}
              </div>
              <div className="row" style={{ flexWrap: 'wrap', marginTop: 8 }}>
                <b className="grow">
                  {shown.length
                    ? `${shown.length} finding${shown.length === 1 ? '' : 's'} in ${byFile.length} file${byFile.length === 1 ? '' : 's'}`
                    : 'No findings'}
                </b>
                <div className="sev-summary">
                  {counts(inScope).map(([s, n]) => (
                    <button
                      key={s}
                      className={`sev ${s} sev-btn ${sev && sev !== s ? 'dim' : ''}`}
                      onClick={() => setSev((x) => (x === s ? null : s))}
                      title={`Show only ${s}`}
                    >
                      {n} {s}
                    </button>
                  ))}
                </div>
              </div>
              {truncated && (
                <div className="small muted">
                  Showing the {all.length} most severe of {data.total} findings.
                </div>
              )}
            </div>
          )}
          {byFile.map(([file, list]) => (
            <article key={file} className="card insight">
              <div className="insight-head">
                <SevDot sev={list[0].severity} />
                <h3 className="grow" style={{ fontFamily: 'var(--mono)', fontSize: 14, wordBreak: 'break-all' }}>
                  {indexed(file) ? (
                    <button className="plain-btn link" onClick={() => openCode(file)}>
                      {file}
                    </button>
                  ) : (
                    <span title="Not in the index (e.g. a lockfile), so it cannot be opened here">{file}</span>
                  )}
                </h3>
                <span className="muted small">{list.length}</span>
                {indexed(file) && (
                  <button className="btn sm ghost" onClick={() => openReview(file)} title="Review this file with the LLM, using these findings">
                    ✓ Review file
                  </button>
                )}
              </div>
              {list.slice(0, 50).map((f) => (
                <div key={f.id} className="static-row">
                  <span className={`sev ${f.severity}`}>{f.severity}</span>
                  <span className="chip" title={TOOL_LABELS[f.tool] ?? f.tool}>
                    {f.tool}
                  </span>
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="small" style={{ overflowWrap: 'anywhere' }}>
                      {f.startLine ? (
                        indexed(f.path) ? (
                          <CodeRef path={f.path} startLine={f.startLine} endLine={f.endLine} exact inFile />
                        ) : (
                          <span className="mono muted">{loc(f).slice(1)}</span>
                        )
                      ) : null}{' '}
                      {f.message}
                    </div>
                    <div className="muted small" style={{ overflowWrap: 'anywhere' }}>
                      <span className="mono">{f.ruleId}</span>
                      {typeof f.extra?.helpUri === 'string' && /^https:\/\//i.test(f.extra.helpUri) && (
                        <>
                          {' '}
                          ·{' '}
                          <a href={f.extra.helpUri} target="_blank" rel="noreferrer noopener">
                            rule docs
                          </a>
                        </>
                      )}
                      {Array.isArray(f.extra?.cwe) && <> · {(f.extra!.cwe as string[]).join(', ')}</>}
                      {typeof f.extra?.commit === 'string' && (
                        <>
                          {' '}
                          · in commit <span className="mono">{(f.extra.commit as string).slice(0, 10)}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <button
                    className="btn sm ghost"
                    onClick={() =>
                      askAbout({
                        // The tool's message stays out of the question (it is untrusted text); the agent reads the finding with its static_findings tool.
                        question: `Is the ${f.tool} finding for rule ${f.ruleId} at ${f.path}${loc(f)} a real problem, and how should I fix it? Look it up with the static_findings tool.`,
                        autoSend: true,
                        focus: indexed(f.path) ? { path: f.path, label: `${f.path}${loc(f)}` } : undefined,
                      })
                    }
                  >
                    Ask
                  </button>
                </div>
              ))}
              {list.length > 50 && <div className="muted small">…and {list.length - 50} more in this file.</div>}
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}
