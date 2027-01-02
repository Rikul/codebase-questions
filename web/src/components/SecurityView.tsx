import { useEffect, useState } from 'react';
import type { StaticFindingList } from '@cq/shared';
import { api } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import { ALL_TOOLS, type RepoUrl } from '../lib/repoUrl';
import { InsightsView } from './InsightsView';
import { SevDot } from './ReviewView';
import { SidePanel } from './SidePanel';
import { HOW_TO_ENABLE, STATUS_TEXT, StaticAnalysisView, TOOL_LABELS } from './StaticAnalysisView';

/**
 * The Security tab: the write-up (Overview), and under Tools what the static analysis tools found.
 * The open page and the file or folder the findings are narrowed to live in the URL.
 */
export function SecurityView({ url }: { url: RepoUrl }) {
  const { repo } = useRepo();
  const { securityTool: page, staticPath, openSecurity } = url;
  const [data, setData] = useState<StaticFindingList | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A link from a file or folder scopes the findings to it (an exact file, or everything under a folder).
  const scope = staticPath ? staticPath.replace(/\/+$/, '') : null;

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
  const tool = page === ALL_TOOLS ? null : page;
  const item = (id: string | null) => ({
    className: page === id ? 'active' : '',
    'aria-current': page === id ? ('page' as const) : undefined,
    // The overview covers the whole repository; moving between tools keeps the file or folder.
    onClick: () => openSecurity(id, id ? staticPath : null),
  });

  return (
    <div className="chat">
      <SidePanel className="chat-side" label="Security" current={!page ? 'Overview' : tool ? (TOOL_LABELS[tool] ?? tool) : 'All tools'}>
        <button {...item(null)}>Overview</button>
        <div className="side-label">Tools</div>
        <button {...item(ALL_TOOLS)}>All tools {data && <span className="muted small">{all.length}</span>}</button>
        {runs.map((r) => {
          const worst = all.find((f) => f.tool === r.tool)?.severity;
          return (
            <button
              key={r.tool}
              {...item(r.tool)}
              disabled={r.status !== 'ran'}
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
      {page ? (
        <StaticAnalysisView data={data} error={error} tool={tool} scope={scope} onClearScope={() => openSecurity(page)} />
      ) : (
        <InsightsView category="security" />
      )}
    </div>
  );
}
