import { useEffect, useLayoutEffect, useState } from 'react';
import type { JobStep, RepoSummary } from '@cq/shared';
import { ANALYSIS_STEPS } from '@cq/shared';
import { duration, sourceLabel } from '../lib/format';
import { useJobProgress } from '../lib/useJobProgress';

// The code review runs in the background after results can be opened, so it is not waited for here.
const STEPS = ANALYSIS_STEPS.filter((step) => step.id !== 'review');
const SHARE = STEPS.length / ANALYSIS_STEPS.length;

type StepState = 'pending' | 'running' | 'done' | 'skipped' | 'failed';
const STATE_LABEL: Record<StepState, string> = { pending: 'Not started', running: 'In progress', done: 'Done', skipped: 'Skipped', failed: 'Failed' };

function Mark({ state }: { state: StepState }) {
  return (
    <span className="mark" role="img" aria-label={STATE_LABEL[state]}>
      {state === 'running' ? (
        <span className="spinner" />
      ) : (
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="10" cy="10" r="8" strokeWidth="1.4" opacity={state === 'pending' || state === 'skipped' ? 0.5 : 1} />
          {state === 'done' && <path d="M6.5 10.3l2.4 2.4 4.6-5" />}
          {state === 'failed' && <path d="M7.3 7.3l5.4 5.4M12.7 7.3l-5.4 5.4" />}
          {state === 'skipped' && <path d="M7 10h6" />}
        </svg>
      )}
    </span>
  );
}

/** Re-render every second while `active`, so a running step's time counts up between events. */
function useTick(active: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
}

/**
 * The analysis steps with their times. When they finish it stays up, and Continue opens the project.
 * Pull latest goes back to the project by itself: the user was already in it.
 */
export function AnalysisProgress({ repo, busy, onDone, onContinue }: { repo: RepoSummary; busy: boolean; onDone: () => void; onContinue: () => void }) {
  const ev = useJobProgress(repo.currentJobId, onDone);
  useTick(busy);
  const goBack = !busy && ev?.mode === 'update';
  useLayoutEffect(() => {
    if (goBack) onContinue();
  }, [goBack, onContinue]);
  const failed = repo.status === 'failed';
  const started = ev?.steps.filter((s) => s.id !== 'review') ?? [];
  const last = STEPS.findIndex((s) => s.id === started.at(-1)?.id);

  const stateOf = (step: JobStep | undefined, i: number): StepState => {
    if (failed && i === last) return 'failed';
    if (step) return step.running && busy ? 'running' : 'done';
    if (failed) return i < last ? 'skipped' : 'pending';
    if (!busy) return ev ? 'skipped' : 'done';
    return i < last ? 'skipped' : 'pending';
  };
  const elapsed = (s: JobStep) => s.ms + (s.running && busy && ev ? Math.max(0, Date.now() - ev.receivedAt) : 0);
  const total = duration(started.reduce((n, s) => n + elapsed(s), 0));

  const title = failed ? 'Analysis failed' : busy ? 'Building the knowledge base' : 'Your project is ready';
  let note = 'You can leave this page; the analysis keeps going.';
  if (failed) note = 'To try again, use the ⋯ menu at the top.';
  else if (!busy) note = repo.status === 'enriching' ? 'The code review is still running and will appear in the Review tab.' : '';

  return (
    <div className="analysis">
      <div className="card analysis-card">
        <h2 role="status">{title}</h2>
        <p className="muted source">
          {sourceLabel(repo.url)}
          {started.length > 0 && ` · ${busy ? `${total} so far` : `took ${total}`}`}
        </p>
        {busy && (
          <div className="progress">
            <div style={{ width: `${Math.round(Math.min(1, (ev?.progress ?? 0) / SHARE) * 100)}%` }} />
          </div>
        )}
        {failed && (
          <div className="error-box" role="alert">
            {repo.error ?? ev?.error}
          </div>
        )}
        {repo.status === 'queued' && !started.length && <p className="small muted">Waiting for other projects to finish…</p>}
        <ol className="analysis-steps">
          {STEPS.map(({ id, label }, i) => {
            const step = started.find((s) => s.id === id);
            const state = stateOf(step, i);
            const detail = state === 'running' ? ev?.message : step?.found;
            return (
              <li key={id} className={state}>
                <Mark state={state} />
                <span className="label">{label}</span>
                <span className="time">
                  {step
                    ? step.interrupted
                      ? 'Interrupted'
                      : duration(elapsed(step))
                    : state === 'skipped'
                      ? id === 'history'
                        ? 'No history'
                        : 'Skipped'
                      : ''}
                </span>
                {detail && <span className="detail">{detail}</span>}
              </li>
            );
          })}
        </ol>
        <div className="analysis-foot">
          <span className="small muted grow">{note}</span>
          <button className="btn primary" disabled={busy} onClick={onContinue}>
            Continue <span aria-hidden="true">›</span>
          </button>
        </div>
      </div>
    </div>
  );
}
