import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RepoSummary } from '@cq/shared';
import { analysisIssues, type AnalysisIssue } from '../lib/analysisIssues';

function IssueIcon({ level }: { level: AnalysisIssue['level'] }) {
  return (
    <svg
      className={`issue-icon ${level}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label={level === 'error' ? 'Error' : 'Warning'}
    >
      {level === 'error' ? <circle cx="12" cy="12" r="9" /> : <path d="M12 3.5L2.5 20h19z" />}
      {level === 'error' ? <path d="M12 7.5v5M12 16.2v.1" /> : <path d="M12 10v4.5M12 17.2v.1" />}
    </svg>
  );
}

function IssuesModal({ repo, issues, onClose }: { repo: RepoSummary; issues: AnalysisIssue[]; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  // The focus moves into the window, and back to the icon when it closes.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => opener?.focus();
  }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return createPortal(
    <div className="modal-back" onClick={onClose}>
      <div className="modal card issues-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Analysis problems">
        <div className="panel-head">
          <div className="grow">
            <h3 style={{ fontSize: 16 }}>Analysis problems</h3>
            <div className="muted small">{repo.name} is ready to use, but some steps had problems.</div>
          </div>
          <button ref={closeRef} className="btn sm ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <ul className="body issues">
          {issues.map((issue, i) => (
            <li key={i}>
              <IssueIcon level={issue.level} />
              <div className="grow">
                <div>
                  {issue.title}
                  {issue.count > 1 && <span className="muted"> · {issue.count} times</span>}
                </div>
                {issue.affected && <div className="muted small">Affected: {issue.affected.join(', ')}</div>}
                {issue.detail && <div className="issue-detail">{issue.detail}</div>}
              </div>
            </li>
          ))}
        </ul>
        <div className="issues-foot muted small">To try again, run a full re-analysis from the ⋯ menu inside the project.</div>
      </div>
    </div>,
    document.body,
  );
}

/** A repository's status; when it is ready but some steps had problems, an icon beside it lists them. */
export function RepoStatus({ repo }: { repo: RepoSummary }) {
  const [open, setOpen] = useState(false);
  const issues = repo.status === 'ready' && repo.error ? analysisIssues(repo.error) : [];
  const label = `${issues.length} analysis problem${issues.length === 1 ? '' : 's'}: show`;
  return (
    <span className="repo-status">
      <span className={`status ${repo.status}`}>{repo.status}</span>
      {issues.length > 0 && (
        <button type="button" className="issues-btn" onClick={() => setOpen(true)} title={label} aria-label={label} aria-haspopup="dialog">
          <IssueIcon level="warning" />
        </button>
      )}
      {open && issues.length > 0 && <IssuesModal repo={repo} issues={issues} onClose={() => setOpen(false)} />}
    </span>
  );
}
