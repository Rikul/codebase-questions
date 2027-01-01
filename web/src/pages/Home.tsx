import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { RepoSummary } from '@cq/shared';
import { AddProject } from '../components/AddProject';
import { SyncIcon } from '../components/AppControls';
import { RenameForm } from '../components/RenameForm';
import { RepoStatus } from '../components/RepoStatus';
import { api, post } from '../lib/api';
import { sourceLabel, timeAgo } from '../lib/format';
import { useJobProgress } from '../lib/useJobProgress';

function RepoRow({ repo, onChange }: { repo: RepoSummary; onChange: () => Promise<void> }) {
  const active = repo.status === 'running' || repo.status === 'queued' || repo.status === 'enriching';
  const analyzing = repo.status === 'running' || repo.status === 'enriching';
  const [renaming, setRenaming] = useState(false);
  // The Pull latest started from this row: followed to its end, so the row can say how it went.
  const [pull, setPull] = useState<{ jobId?: string; error?: string } | null>(null);
  const pulledHere = Boolean(pull?.jobId) && pull?.jobId === repo.currentJobId;
  // The pull's own job is followed from the start: the list may not show it yet, or fail to refresh.
  const ev = useJobProgress(active ? repo.currentJobId : (pull?.jobId ?? null), onChange);
  const pullDone = Boolean(pull?.jobId) && ev?.jobId === pull?.jobId && Boolean(ev?.done);
  const pulling = pull !== null && !pull.error && !pullDone;
  const working = active || pulling;
  const pullLatest = async () => {
    setPull({});
    try {
      setPull(await post<{ jobId: string }>(`/repos/${repo.id}/reanalyze`, { mode: 'update' }));
    } catch (e) {
      setPull({ error: (e as Error).message });
    }
    await onChange();
  };
  return (
    <div className="card repo-item">
      <div className="grow">
        {renaming ? (
          <RenameForm
            repo={repo}
            onDone={async (renamed) => {
              // Refresh first, so the old name does not flash back.
              if (renamed) await onChange();
              setRenaming(false);
            }}
          />
        ) : (
          <div className="row">
            <Link to={`/repo/${repo.id}`} className="name">
              {repo.name}
            </Link>
            <RepoStatus repo={repo} />
          </div>
        )}
        <div className="muted small" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {sourceLabel(repo.url)} · {repo.fileCount} files{repo.commit ? ` · ${repo.commit.slice(0, 8)}` : ''} · {timeAgo(repo.updatedAt)}
        </div>
        {working && (
          <div style={{ marginTop: 8 }}>
            <div className="progress">
              <div style={{ width: `${Math.round((ev?.progress ?? 0) * 100)}%` }} />
            </div>
            <div className="muted small" style={{ marginTop: 4 }}>
              {ev?.message || 'Queued'}
            </div>
          </div>
        )}
        {pulledHere && pullDone && !active && ev && !ev.error && (
          <div className="small" role="status" style={{ color: 'var(--ok)', marginTop: 4 }}>
            {ev.message.startsWith('Already up to date') ? 'Already up to date' : 'Updated to the latest code'}
          </div>
        )}
        {pull?.error && (
          <div className="small" role="alert" style={{ color: 'var(--danger)', marginTop: 4 }}>
            {pull.error}
          </div>
        )}
        {repo.status === 'failed' && repo.error && (
          <div className="small" style={{ color: 'var(--danger)', marginTop: 4 }}>
            {repo.error}
          </div>
        )}
      </div>
      {!renaming && (
        <div className="row">
          <Link className="btn sm" to={`/repo/${repo.id}`}>
            Open
          </Link>
          {repo.url.startsWith('https://') && (
            <button
              className="btn sm ghost"
              disabled={working}
              title={working ? 'Available once the current analysis finishes' : 'Fetch the latest commits and redo only what changed'}
              onClick={pullLatest}
            >
              <SyncIcon /> Pull latest
            </button>
          )}
          <button className="btn sm ghost" onClick={() => setRenaming(true)}>
            Rename
          </button>
          <button
            className="btn sm ghost danger"
            disabled={analyzing}
            title={analyzing ? 'Available once the current analysis finishes' : undefined}
            onClick={async () => {
              if (!confirm(`Delete ${repo.name} and its knowledge base?`)) return;
              await api(`/repos/${repo.id}`, { method: 'DELETE' }).catch((e) => alert((e as Error).message));
              onChange();
            }}
          >
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

export function Home() {
  const [repos, setRepos] = useState<RepoSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cfg, setCfg] = useState<{ provider: string; model: string; embeddings: string | null; maxUploadMb: number } | null>(null);
  const listed = useRef(false);
  const load = () =>
    api<RepoSummary[]>('/repos')
      .then((r) => {
        listed.current = true;
        setRepos(r);
      })
      // With a list showing, a failed refresh is not worth an error: the next one replaces it.
      .catch((e) => {
        if (!listed.current) setError(e.message);
      });
  useEffect(() => {
    load();
    api<any>('/config')
      .then(setCfg)
      .catch(() => undefined);
  }, []);

  return (
    <div className="page">
      <section className="hero">
        <h1>Understand any codebase</h1>
        <p>
          Paste a Git repository URL, or upload a ZIP or folder. The app maps its structure with static analysis and an LLM, and builds a knowledge base you can
          explore and ask questions about.
        </p>
      </section>
      <AddProject maxUploadMb={cfg?.maxUploadMb ?? null} />
      {error && (
        <div className="error-box" style={{ marginTop: 10 }}>
          {error}
        </div>
      )}
      {cfg?.provider === 'mock' && (
        <div className="card small" style={{ padding: '10px 14px', marginTop: 10, borderColor: 'color-mix(in srgb, var(--warn) 40%, var(--border))' }}>
          <b style={{ color: 'var(--warn)' }}>Offline mode.</b> No LLM API key is configured, so analysis uses static heuristics only. Set{' '}
          <code>ANTHROPIC_API_KEY</code> or <code>OPENAI_API_KEY</code> for richer architecture, insights and answers.
        </div>
      )}

      <div className="repo-list">
        {repos?.map((r) => (
          <RepoRow key={r.id} repo={r} onChange={load} />
        ))}
        {repos && !repos.length && (
          <div className="card empty">
            No repositories yet. Try <code>expressjs/cors</code> or <code>pallets/click</code>.
          </div>
        )}
        {!repos && !error && (
          <div className="empty">
            <span className="spinner" />
          </div>
        )}
      </div>

      {cfg && (
        <div className="muted small" style={{ marginTop: 18 }}>
          LLM: {cfg.provider} ({cfg.model}) · search: {cfg.embeddings ? `hybrid (${cfg.embeddings} embeddings)` : 'keyword'}
        </div>
      )}
    </div>
  );
}
