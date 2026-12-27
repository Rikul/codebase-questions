import { Link } from 'react-router-dom';
import type { RepoSummary } from '@cq/shared';
import { isUploadUrl } from '@cq/shared';
import { sourceLabel } from '../lib/format';
import { useShell } from '../lib/shell';
import { AppControls, type AppMenuItem } from './AppControls';

const UNTIL_FINISHED = 'Available once the current analysis finishes';

/** Export, Pull latest and Re-analyze live in the header's overflow menu so the bar stays short. */
function repoMenu(repo: RepoSummary, busy: boolean, onReanalyze: (mode: 'update' | 'full') => void): AppMenuItem[] {
  const uploaded = isUploadUrl(repo.url);
  const settled = !busy && repo.status !== 'enriching';
  const canReanalyze = settled && (repo.url.startsWith('https://') || uploaded);
  const fullHint = uploaded
    ? 'Rebuild from the uploaded files (unchanged file summaries are reused)'
    : 'Fetch the latest commits and redo every step (unchanged file summaries are reused)';
  return [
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
            hint: settled
              ? 'Fetch the latest commits and redo only what changed; with few changed files the labels, insights and review are kept'
              : UNTIL_FINISHED,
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

export function RepoHeader({ repo, busy, onReanalyze }: { repo: RepoSummary; busy: boolean; onReanalyze: (mode: 'update' | 'full') => void }) {
  // Repo pages render the app controls here instead of the top bar.
  const { onLogout, authDisabled } = useShell();
  return (
    <div className="repo-head">
      <Link to="/" className="muted">
        Repositories
      </Link>
      <span className="muted">/</span>
      <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{repo.name}</b>
      <span className={`status ${repo.status}`}>{repo.status}</span>
      {repo.commit && <code className="small">{repo.commit.slice(0, 8)}</code>}
      <span className="grow" />
      {isUploadUrl(repo.url) ? (
        <span className="muted small" title="Uploaded as a ZIP or folder; there is no remote or git history">
          {sourceLabel(repo.url)}
        </span>
      ) : (
        <a className="btn sm ghost" href={repo.url.split('#')[0]} target="_blank" rel="noreferrer">
          Source ↗
        </a>
      )}
      <span className="bar-sep" />
      <AppControls onLogout={onLogout} authDisabled={authDisabled} items={repoMenu(repo, busy, onReanalyze)} />
    </div>
  );
}
