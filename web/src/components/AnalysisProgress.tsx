import type { RepoSummary } from '@cq/shared';
import { ANALYSIS_STEPS } from '@cq/shared';
import { sourceLabel } from '../lib/format';
import { useJobProgress } from '../lib/useJobProgress';

// The code review runs after results are shown (repo status 'enriching'), when this view is gone.
const FOREGROUND_STEPS = ANALYSIS_STEPS.filter((step) => step.id !== 'review');

export function AnalysisProgress({ repo, onDone }: { repo: RepoSummary; onDone: () => void }) {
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
