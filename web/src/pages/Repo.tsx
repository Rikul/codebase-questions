import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { Category, RepoSummary } from '@cq/shared';
import { post } from '../lib/api';
import { useRepoPaths, useRepoStatus } from '../lib/repoData';
import type { AskIntent, RepoCtx } from '../lib/repoContext';
import { RepoContext } from '../lib/repoContext';
import { useRepoUrl } from '../lib/repoUrl';
import { AnalysisProgress } from '../components/AnalysisProgress';
import { Chat } from '../components/Chat';
import { CommitModal } from '../components/CommitModal';
import { CodeView } from '../components/CodeView';
import { InsightsView } from '../components/InsightsView';
import { RefactorView } from '../components/RefactorView';
import { RepoHeader } from '../components/RepoHeader';
import { RepositoryView } from '../components/RepositoryView';
import { ReviewView } from '../components/ReviewView';
import { SectionTabs } from '../components/SectionTabs';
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
  const { tab, reviewPath, staticPath, setTab, showFile, openReview, openStatic, openCodeView } = url;
  // A Pull latest or re-analysis the server refused (a review is running, say).
  const [actionError, setActionError] = useState<string | null>(null);
  const [intent, setIntent] = useState<AskIntent | null>(null);
  const [commit, setCommit] = useState<{ sha: string; path?: string } | null>(null);

  // Once an analysis has been on screen it stays there when it finishes, until Continue is pressed (Pull latest needs no press).
  const busy = repo?.status === 'running' || repo?.status === 'queued';
  const [watching, setWatching] = useState<string | null>(null);
  useEffect(() => {
    if (busy) setWatching(id);
  }, [busy, id]);
  const stopWatching = useCallback(() => setWatching(null), []);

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
        // A new search: options left from an earlier one (regex, a folder, ...) would change what it finds.
        openSearch: (q: string) =>
          openCodeView('search', { q: q || null, show: null, mode: null, case: null, word: null, regex: null, qdir: null, qtests: null, qgen: null }),
      },
    [repo, paths, setTab, showFile, openReview, openStatic, openCodeView],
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

  const reanalyze = async (mode: 'update' | 'full') => {
    setActionError(null);
    await post(`/repos/${repo.id}/reanalyze`, { mode }).catch((e) => setActionError((e as Error).message));
    load();
  };
  return (
    <RepoContext.Provider value={ctx}>
      <div className="repo-shell">
        <RepoHeader repo={repo} busy={busy} searchable={!busy && watching !== repo.id} onReanalyze={reanalyze} onRenamed={load} />
        {actionError && (
          <div className="error-box row" role="alert" style={{ margin: 12 }}>
            <span className="grow">{actionError}</span>
            <button className="btn sm ghost" onClick={() => setActionError(null)}>
              Dismiss
            </button>
          </div>
        )}
        {busy || watching === repo.id ? (
          <AnalysisProgress repo={repo} busy={busy} onDone={load} onContinue={stopWatching} />
        ) : (
          <>
            <StatusNotice repo={repo} />
            <SectionTabs tab={tab} onTab={setTab} />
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
              {tab === 'files' && <CodeView url={url} />}
            </div>
          </>
        )}
        {commit && <CommitModal sha={commit.sha} path={commit.path} onClose={() => setCommit(null)} />}
      </div>
    </RepoContext.Provider>
  );
}
