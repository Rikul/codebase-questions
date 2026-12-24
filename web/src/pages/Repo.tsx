import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type { Category, RepoSummary } from '@cq/shared';
import { ANALYSIS_STEPS, isUploadUrl } from '@cq/shared';
import { api, post } from '../lib/api';
import { CATEGORY_META, sourceLabel } from '../lib/format';
import type { AskIntent, RepoCtx } from '../lib/repoContext';
import { RepoContext } from '../lib/repoContext';
import { useShell } from '../lib/shell';
import { AppControls, type AppMenuItem } from '../components/AppControls';
import { Chat } from '../components/Chat';
import { CommitModal } from '../components/CommitModal';
import { FilesView, type FileTarget } from '../components/FilesView';
import { InsightsView } from '../components/InsightsView';
import { RefactorView } from '../components/RefactorView';
import { RepositoryView } from '../components/RepositoryView';
import { ReviewView } from '../components/ReviewView';
import { StaticAnalysisView } from '../components/StaticAnalysisView';
import { useJobProgress } from './Home';

// The Architecture tab (components/ArchDiagram.tsx) is hidden for now: the diagram was not reliable
// enough to show. Onboarding is the first tab instead.
const TABS = [
  { id: 'onboarding', label: `${CATEGORY_META.onboarding.icon} Onboarding` },
  { id: 'security', label: `${CATEGORY_META.security.icon} Security` },
  { id: 'api', label: `${CATEGORY_META.api.icon} API & Libraries` },
  { id: 'repository', label: `${CATEGORY_META.repository.icon} Repository` },
  { id: 'ask', label: '✦ Ask' },
  { id: 'review', label: '✓ Review' },
  { id: 'static', label: '⚑ Static Analysis' },
  { id: 'refactor', label: '♻ Refactoring' },
  { id: 'files', label: '▤ Files' },
] as const;
type TabId = (typeof TABS)[number]['id'];

// The code review runs after results are shown (repo status 'enriching'), when this view is gone.
const FOREGROUND_STEPS = ANALYSIS_STEPS.filter((step) => step.id !== 'review');

function Progress({ repo, onDone }: { repo: RepoSummary; onDone: () => void }) {
  const ev = useJobProgress(repo.currentJobId, onDone);
  const cur = FOREGROUND_STEPS.findIndex((step) => step.id === (ev?.stage === 'embed' ? 'index' : ev?.stage));
  return (
    <div className="page" style={{ maxWidth: 640 }}>
      <div className="card" style={{ padding: 24 }}>
        <h2 style={{ fontSize: 18 }}>Building the knowledge base</h2>
        <p className="muted">{sourceLabel(repo.url)}</p>
        <div className="progress" style={{ margin: '16px 0 8px' }}>
          <div style={{ width: `${Math.round((ev?.progress ?? 0) * 100)}%` }} />
        </div>
        <div className="row small">
          <span className="spinner" /> {ev?.message ?? 'Waiting in queue…'}
        </div>
        <ol className="small" style={{ marginTop: 16, paddingLeft: 20, color: 'var(--text-3)' }}>
          {FOREGROUND_STEPS.map((step, i) => (
            <li key={step.id} style={{ color: i < cur ? 'var(--ok)' : i === cur ? 'var(--text)' : undefined, fontWeight: i === cur ? 600 : 400 }}>
              {step.label}
            </li>
          ))}
        </ol>
        <p className="small muted" style={{ marginTop: 8 }}>
          Results open once these steps finish; the code review then runs in the background.
        </p>
      </div>
    </div>
  );
}

export function Repo() {
  const { id = '' } = useParams();
  // Repo pages render the app controls in the header below instead of the top bar.
  const { onLogout, authDisabled } = useShell();
  const [params, setParams] = useSearchParams();
  // Unknown tabs (including the hidden 'architecture', from old links) open Onboarding.
  const tab: TabId = TABS.find((t) => t.id === params.get('tab'))?.id ?? 'onboarding';
  const [repo, setRepo] = useState<RepoSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [intent, setIntent] = useState<AskIntent | null>(null);
  const [commit, setCommit] = useState<{ sha: string; path?: string } | null>(null);

  const load = useCallback(() => api<RepoSummary>(`/repos/${id}`).then(setRepo, (e) => setError(e.message)), [id]);
  useEffect(() => {
    load();
  }, [load]);

  useJobProgress(repo?.status === 'enriching' ? repo.currentJobId : null, load);
  useEffect(() => {
    if (repo?.status !== 'enriching') return;
    const timer = window.setInterval(load, 3000);
    return () => window.clearInterval(timer);
  }, [repo?.status, load]);

  // Tabs and the open file live in the URL, and each change adds a history entry,
  // so the browser's Back button steps back through them.
  const setTab = useCallback(
    (t: TabId) =>
      setParams((p) => {
        p.set('tab', t);
        return p;
      }),
    [setParams],
  );
  const showFile = useCallback(
    (t: FileTarget) =>
      setParams((p) => {
        p.set('tab', 'files');
        p.set('path', t.path);
        const put = (k: string, v: string | undefined) => (v ? p.set(k, v) : p.delete(k));
        put('lines', t.startLine ? (t.endLine && t.endLine !== t.startLine ? `${t.startLine}-${t.endLine}` : String(t.startLine)) : undefined);
        put('sym', t.symbol?.name);
        put('symLine', t.symbol?.line ? String(t.symbol.line) : undefined);
        put('at', t.at ? String(t.at) : undefined);
        return p;
      }),
    [setParams],
  );
  const openReview = useCallback(
    (path?: string) =>
      setParams((p) => {
        p.set('tab', 'review');
        if (path) p.set('rpath', path);
        else p.delete('rpath');
        return p;
      }),
    [setParams],
  );
  const openStatic = useCallback(
    (path?: string | null) =>
      setParams((p) => {
        p.set('tab', 'static');
        if (path) p.set('spath', path);
        else p.delete('spath');
        return p;
      }),
    [setParams],
  );
  const reviewPath = params.get('rpath');
  const staticPath = params.get('spath');
  const [fPath, fLines, fSym, fSymLine, fAt] = ['path', 'lines', 'sym', 'symLine', 'at'].map((k) => params.get(k));
  const fileTarget = useMemo<FileTarget | null>(() => {
    if (!fPath) return null;
    const [start, end] = (fLines ?? '').split('-').map(Number);
    const symbol = fSym || fSymLine ? { name: fSym ?? undefined, line: fSymLine ? Number(fSymLine) : undefined } : undefined;
    return { path: fPath, symbol, startLine: start || undefined, endLine: end || start || undefined, at: Number(fAt) || undefined };
  }, [fPath, fLines, fSym, fSymLine, fAt]);
  // Replaces the current history entry (no new one): the next navigation pushes, and Back returns here.
  const markFilePosition = useCallback(
    (line: number) =>
      setParams(
        (p) => {
          p.set('at', String(line));
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  const [paths, setPaths] = useState<Set<string> | null>(null);
  const pathsKey = repo ? `${repo.id}:${repo.status}` : '';
  useEffect(() => {
    if (!pathsKey) return;
    let active = true;
    // Never judge citations against another repository's files (or a list that failed to load).
    setPaths(null);
    api<string[]>(`/repos/${pathsKey.split(':')[0]}/paths`)
      .then((p) => active && setPaths(new Set(p)))
      .catch(() => active && setPaths(null));
    return () => {
      active = false;
    };
  }, [pathsKey]);
  const ctx = useMemo<RepoCtx | null>(
    () =>
      repo && {
        repo,
        paths,
        // File links open in the Files tab (scrolled to and highlighting the cited lines).
        openCode: (path, startLine, endLine) => showFile({ path, startLine, endLine }),
        askAbout: (i) => {
          setIntent(i);
          setTab('ask');
        },
        openCommit: (sha, path) => setCommit({ sha, path }),
        openFile: (p, symbol, at) => showFile({ path: p, symbol, at }),
        markFilePosition,
        openReview,
        openStatic: (p?: string) => openStatic(p),
      },
    [repo, paths, setTab, showFile, markFilePosition, openReview, openStatic],
  );

  if (error)
    return (
      <div className="page">
        <div className="error-box">{error}</div>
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
  const uploading = isUploadUrl(repo.url);
  const settled = !busy && repo.status !== 'enriching';
  const canReanalyze = settled && (repo.url.startsWith('https://') || uploading);
  // Export, Pull latest and Re-analyze live in the header's overflow menu so the bar stays short.
  const menuItems: AppMenuItem[] = [
    {
      label: 'Export knowledge base',
      hint: 'JSON: architecture, insights, summaries, chats',
      href: `/api/repos/${repo.id}/export`,
      disabled: busy,
    },
    {
      label: 'Export with source code',
      hint: 'Larger; the code viewer works after import',
      href: `/api/repos/${repo.id}/export?includeSource=true`,
      disabled: busy,
    },
    // Uploaded files cannot change, so only a full re-run makes sense for them.
    ...(uploading
      ? []
      : [
          {
            label: 'Pull latest',
            hint: !settled
              ? 'Available once the current analysis finishes'
              : 'Fetch the latest commits and redo only what changed; with few changed files the labels, insights and review are kept',
            disabled: !canReanalyze,
            onClick: async () => {
              await post(`/repos/${repo.id}/reanalyze`, { mode: 'update' });
              load();
            },
          },
        ]),
    {
      label: uploading ? 'Re-analyze' : 'Full re-analysis',
      hint: !settled
        ? 'Available once the current analysis finishes'
        : uploading
          ? 'Rebuild from the uploaded files (unchanged file summaries are reused)'
          : 'Fetch the latest commits and redo every step (unchanged file summaries are reused)',
      disabled: !canReanalyze,
      onClick: async () => {
        await post(`/repos/${repo.id}/reanalyze`, { mode: 'full' });
        load();
      },
    },
  ];
  return (
    <RepoContext.Provider value={ctx}>
      <div className="repo-shell">
        <div className="repo-head">
          <Link to="/" className="muted">
            Repositories
          </Link>
          <span className="muted">/</span>
          <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{repo.name}</b>
          <span className={`status ${repo.status}`}>{repo.status}</span>
          {repo.commit && <code className="small">{repo.commit.slice(0, 8)}</code>}
          <span className="grow" />
          {uploading ? (
            <span className="muted small" title="Uploaded as a ZIP or folder; there is no remote or git history">
              {sourceLabel(repo.url)}
            </span>
          ) : (
            <a className="btn sm ghost" href={repo.url.split('#')[0]} target="_blank" rel="noreferrer">
              Source ↗
            </a>
          )}
          <span className="bar-sep" />
          <AppControls onLogout={onLogout} authDisabled={authDisabled} items={menuItems} />
        </div>
        {busy ? (
          <Progress repo={repo} onDone={load} />
        ) : (
          <>
            {repo.status === 'enriching' && (
              <div className="small muted" style={{ padding: '8px 16px' }}>
                <span className="spinner" /> Results are available. The code review is running in the background; the Review tab updates when it is done.
              </div>
            )}
            {repo.status === 'failed' && (
              <div className="error-box" style={{ margin: 12 }}>
                Analysis failed: {repo.error}
              </div>
            )}
            {repo.status === 'ready' && repo.error && (
              <details className="small muted" style={{ padding: '6px 16px', background: 'var(--surface-2)' }}>
                <summary>⚠ Analysis completed with warnings — show details</summary>
                <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 8 }}>{repo.error}</div>
              </details>
            )}
            {repo.status === 'imported' && !repo.hasSource && (
              <div className="small muted" style={{ padding: '6px 16px', background: 'var(--surface-2)' }}>
                Imported without source code. Search uses file summaries, and Re-analyze will clone the repository again.
              </div>
            )}
            <nav className="tabs">
              {TABS.map((t) => (
                <button key={t.id} className={`tab ${tab === t.id ? 'active' : ''}`} onClick={() => setTab(t.id)}>
                  {t.label}
                </button>
              ))}
            </nav>
            <div className="repo-body">
              {(['onboarding', 'security', 'api'] as Category[]).includes(tab as Category) && (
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
              {tab === 'files' && <FilesView target={fileTarget} />}
            </div>
          </>
        )}
        {commit && <CommitModal sha={commit.sha} path={commit.path} onClose={() => setCommit(null)} />}
      </div>
    </RepoContext.Provider>
  );
}
