import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { RepoSummary } from '@cq/shared';
import { isUploadUrl } from '@cq/shared';
import { sourceLabel } from '../lib/format';
import { useShell } from '../lib/shell';
import { AppControls, type AppMenuItem } from './AppControls';
import { QuickSearch } from './QuickSearch';
import { RenameForm } from './RenameForm';
import { RepoStatus } from './RepoStatus';

const UNTIL_FINISHED = 'Available once the current analysis finishes';

/** Rename, Export, Pull latest and Re-analyze live in the header's overflow menu so the bar stays short. */
function repoMenu(repo: RepoSummary, busy: boolean, onReanalyze: (mode: 'update' | 'full') => void, onRename: () => void): AppMenuItem[] {
  const uploaded = isUploadUrl(repo.url);
  const settled = !busy && repo.status !== 'enriching';
  const canReanalyze = settled && (repo.url.startsWith('https://') || uploaded);
  const fullHint = uploaded
    ? 'Rebuild from the uploaded files (unchanged file summaries are reused)'
    : 'Fetch the latest commits and redo every step (unchanged file summaries are reused)';
  return [
    ...(uploaded
      ? []
      : [
          {
            label: 'Open source repository',
            hint: `${repo.url.replace(/^https:\/\//, '')}${repo.commit ? ` · ${repo.commit.slice(0, 8)}` : ''}`,
            href: repo.url.split('#')[0],
            external: true,
            narrowOnly: true,
          },
        ]),
    { label: 'Rename', hint: 'Change the name shown for this project', onClick: onRename },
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
    ...(uploaded
      ? []
      : [
          {
            label: 'Pull latest',
            hint: settled ? 'Fetch the latest commits and redo only what changed; with few changed files the insights and review are kept' : UNTIL_FINISHED,
            disabled: !canReanalyze,
            onClick: () => onReanalyze('update'),
          },
        ]),
    {
      label: uploaded ? 'Re-analyze' : 'Full re-analysis',
      hint: settled ? fullHint : UNTIL_FINISHED,
      disabled: !canReanalyze,
      onClick: () => onReanalyze('full'),
    },
  ];
}

export function RepoHeader({
  repo,
  busy,
  searchable,
  onReanalyze,
  onRenamed,
}: {
  repo: RepoSummary;
  busy: boolean;
  /** Show the search box (not while an analysis is on screen: its results are not there yet). */
  searchable: boolean;
  onReanalyze: (mode: 'update' | 'full') => void;
  onRenamed: () => Promise<void>;
}) {
  const [renaming, setRenaming] = useState(false);
  // Repo pages render the app controls here instead of the top bar.
  const { onLogout, authDisabled } = useShell();
  return (
    <div className="repo-head">
      <Link to="/" className="back" aria-label="All projects" title="All projects">
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M15 5l-7 7 7 7" />
        </svg>
        <span className="wide-only">Projects</span>
      </Link>
      <span className="bar-sep wide-only" />
      {renaming ? (
        <RenameForm
          repo={repo}
          onDone={async (renamed) => {
            if (renamed) await onRenamed();
            setRenaming(false);
          }}
        />
      ) : (
        <b className="repo-name">{repo.name}</b>
      )}
      <RepoStatus repo={repo} />
      {repo.commit && <code className="small wide-only">{repo.commit.slice(0, 8)}</code>}
      <span className="grow" />
      {searchable && <QuickSearch />}
      {isUploadUrl(repo.url) ? (
        <span className="muted small wide-only" title="Uploaded as a ZIP or folder; there is no remote or git history">
          {sourceLabel(repo.url)}
        </span>
      ) : (
        <a className="btn sm ghost wide-only" href={repo.url.split('#')[0]} target="_blank" rel="noreferrer">
          Source ↗
        </a>
      )}
      <span className="bar-sep wide-only" />
      <AppControls onLogout={onLogout} authDisabled={authDisabled} items={repoMenu(repo, busy, onReanalyze, () => setRenaming(true))} />
    </div>
  );
}
