import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { Category, RepoSummary } from '@cq/shared';
import { post } from '../lib/api';
import { useRepoPaths, useRepoStatus } from '../lib/repoData';
import type { AskIntent, RepoCtx } from '../lib/repoContext';
import { RepoContext } from '../lib/repoContext';
import { TABS, useRepoUrl } from '../lib/repoUrl';
import { AnalysisProgress } from '../components/AnalysisProgress';
import { Chat } from '../components/Chat';
import { CommitModal } from '../components/CommitModal';
import { FilesView } from '../components/FilesView';
import { InsightsView } from '../components/InsightsView';
import { RefactorView } from '../components/RefactorView';
import { RepoHeader } from '../components/RepoHeader';
import { RepositoryView } from '../components/RepositoryView';
import { ReviewView } from '../components/ReviewView';
import { StaticAnalysisView } from '../components/StaticAnalysisView';

const INSIGHT_TABS: readonly string[] = ['onboarding', 'security', 'api'] satisfies Category[];

/** What the repository's status means for the results below it. */
function StatusNotice({ repo }: { repo: RepoSummary }) {
  if (repo.status === 'enriching')
    return (
      <div className="small muted" style={{ padding: '8px 16px' }}>
        <span className="spinner" /> Results are available. The code review is running in the background; the Review tab updates when it is done.
      </div>
    );
  if (repo.status === 'failed')
    return (
      <div className="error-box" style={{ margin: 12 }}>
        Analysis failed: {repo.error}
      </div>
    );
  if (repo.status === 'ready' && repo.error)
    return (
      <details className="small muted" style={{ padding: '6px 16px', background: 'var(--surface-2)' }}>
        <summary>⚠ Analysis completed with warnings — show details</summary>
        <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 8 }}>{repo.error}</div>
      </details>
    );
  if (repo.status === 'imported' && !repo.hasSource)
    return (
      <div className="small muted" style={{ padding: '6px 16px', background: 'var(--surface-2)' }}>
        Imported without source code. Search uses file summaries, and Re-analyze will clone the repository again.
      </div>
    );
  return null;
}

export function Repo() {
  const { id = '' } = useParams();
  const { repo, fatalError, load } = useRepoStatus(id);
  const paths = useRepoPaths(repo);
  const url = useRepoUrl();
  const { tab, reviewPath, staticPath, setTab, showFile, openReview, openStatic } = url;
  // A Pull latest or re-analysis the server refused (a review is running, say).
  const [actionError, setActionError] = useState<string | null>(null);
  const [intent, setIntent] = useState<AskIntent | null>(null);
  const [commit, setCommit] = useState<{ sha: string; path?: string } | null>(null);

  const ctx = useMemo<RepoCtx | null>(
    () =>
      repo && {
        repo,
        paths,
        openCode: (path) => showFile({ path }),
        askAbout: (i) => {
          setIntent(i);
          setTab('ask');
        },
        openCommit: (sha, path) => setCommit({ sha, path }),
        openTarget: showFile,
        openReview,
        openStatic: (p?: string) => openStatic(p),
      },
    [repo, paths, setTab, showFile, openReview, openStatic],
  );

  if (fatalError)
    return (
      <div className="page">
        <div className="error-box">{fatalError}</div>
        <p>
          <Link to="/">← Back</Link>
        </p>
      </div>
    );
  if (!repo || !ctx)
    return (
      <div className="empty">
        <span className="spinner" />
      </div>
    );

  const busy = repo.status === 'running' || repo.status === 'queued';
  const reanalyze = async (mode: 'update' | 'full') => {
    setActionError(null);
    await post(`/repos/${repo.id}/reanalyze`, { mode }).catch((e) => setActionError((e as Error).message));
    load();
  };
  return (
    <RepoContext.Provider value={ctx}>
      <div className="repo-shell">
        <RepoHeader repo={repo} busy={busy} onReanalyze={reanalyze} />
        {actionError && (
          <div className="error-box row" role="alert" style={{ margin: 12 }}>
            <span className="grow">{actionError}</span>
            <button className="btn sm ghost" onClick={() => setActionError(null)}>
              Dismiss
            </button>
          </div>
        )}
        {busy ? (
          <AnalysisProgress repo={repo} onDone={load} />
        ) : (
          <>
            <StatusNotice repo={repo} />
            <nav className="tabs">
              {TABS.map((t) => (
                <button key={t.id} className={`tab ${tab === t.id ? 'active' : ''}`} onClick={() => setTab(t.id)}>
                  {t.label}
                </button>
              ))}
            </nav>
            <div className="repo-body">
              {INSIGHT_TABS.includes(tab) && (
                <div className="insights-layout">
                  <InsightsView category={tab as Category} />
                </div>
              )}
              {tab === 'repository' && (
                <div className="insights-layout">
                  <RepositoryView />
                </div>
              )}
              {tab === 'ask' && <Chat intent={intent} onIntentConsumed={() => setIntent(null)} />}
              {tab === 'review' && <ReviewView path={reviewPath} />}
              {tab === 'static' && <StaticAnalysisView path={staticPath} onPath={openStatic} />}
              {tab === 'refactor' && <RefactorView />}
              {tab === 'files' && <FilesView url={url} />}
            </div>
          </>
        )}
        {commit && <CommitModal sha={commit.sha} path={commit.path} onClose={() => setCommit(null)} />}
      </div>
    </RepoContext.Provider>
  );
}
