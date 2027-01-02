import { useEffect, useState } from 'react';
import type { StaticFindingList } from '@cq/shared';
import { api } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import { ALL_TOOLS, type RepoUrl } from '../lib/repoUrl';
import { InsightsView } from './InsightsView';
import { SevDot } from './ReviewView';
import { SidePanel } from './SidePanel';
import { HOW_TO_ENABLE, STATUS_TEXT, StaticAnalysisView, toolLabel } from './StaticAnalysisView';

/**
 * The Security tab: the write-up (Overview), and under Tools what the static analysis tools found.
 * The open page and the file or folder the findings are narrowed to live in the URL.
 */
export function SecurityView({ url }: { url: RepoUrl }) {
  const { repo } = useRepo();
  const { securityTool: page, staticPath, openSecurity } = url;
  const [summary, setSummary] = useState<StaticFindingList | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A link from a file or folder scopes the findings to it (an exact file, or everything under a folder).
  const scope = staticPath ? staticPath.replace(/\/+$/, '') : null;

  useEffect(() => {
    let active = true;
    setSummary(null);
    setError(null);
    // Only the sidebar's counts and severities; the tool pages load the findings themselves.
    api<StaticFindingList>(`/repos/${repo.id}/static-findings?limit=1`)
      .then((d) => active && setSummary(d))
      .catch((e) => active && setError((e as Error).message));
    return () => {
      active = false;
    };
  }, [repo.id, repo.status]);

  const runs = summary?.runs ?? [];
  const tool = page === ALL_TOOLS ? null : page;
  const item = (id: string | null) => ({
    className: page === id ? 'active' : '',
    'aria-current': page === id ? ('page' as const) : undefined,
    // The overview covers the whole repository; moving between tools keeps the file or folder.
    onClick: () => openSecurity(id, id ? staticPath : null),
  });

  return (
    <div className="chat">
      <SidePanel className="chat-side" label="Security" current={!page ? 'Overview' : tool ? toolLabel(tool) : 'Tools'}>
        <button {...item(null)}>Overview</button>
        {/* The heading opens every tool's findings together, which links from a file or a review also do. */}
        <button {...item(ALL_TOOLS)} className={`side-label ${page === ALL_TOOLS ? 'active' : ''}`} title="Show the findings of every tool">
          Tools
        </button>
        {runs.map((r) => {
          const worst = summary?.worst[r.tool];
          return (
            <button
              key={r.tool}
              {...item(r.tool)}
              disabled={r.status !== 'ran'}
              title={[r.version ? `version ${r.version}` : '', r.note ?? '', r.status !== 'ran' ? (HOW_TO_ENABLE[r.tool] ?? '') : '']
                .filter(Boolean)
                .join(' · ')}
            >
              {r.status === 'ran' ? <SevDot sev={worst ?? null} /> : <span className="rev-dot" />} {toolLabel(r.tool)}
              <span className="muted small"> {r.status === 'ran' ? r.findings : STATUS_TEXT[r.status]}</span>
            </button>
          );
        })}
        {error && (
          <div className="error-box small" role="alert">
            The tools could not be loaded: {error}
          </div>
        )}
        {!runs.length && summary && (
          <div className="muted small" style={{ padding: 8 }}>
            Re-analyze the repository to run static analysis.
          </div>
        )}
      </SidePanel>
      {page ? <StaticAnalysisView tool={tool} scope={scope} onClearScope={() => openSecurity(page)} /> : <InsightsView category="security" />}
    </div>
  );
}
