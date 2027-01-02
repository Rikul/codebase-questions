import { useEffect, useState } from 'react';
import type { Category, Insight } from '@cq/shared';
import { MAX_SUGGESTED_QUESTIONS } from '@cq/shared';
import { api } from '../lib/api';
import { CATEGORY_META } from '../lib/format';
import { useRepo } from '../lib/repoContext';
import { CodeRefs } from './CodeRef';
import { Markdown } from './Markdown';
import { SidePanel } from './SidePanel';

const SEV_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

export function InsightsView({ category }: { category: Category }) {
  const { repo, askAbout } = useRepo();
  const [data, setData] = useState<{ insights: Insight[]; questions: { question: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setData(null);
    api<any>(`/repos/${repo.id}/insights?category=${category}`).then(setData, (e) => setError(e.message));
  }, [repo.id, category, repo.updatedAt]);

  if (error) return <div className="empty">{error}</div>;
  if (!data)
    return (
      <div className="empty">
        <span className="spinner" />
      </div>
    );

  let insights = data.insights;
  const findings = insights.filter((i) => i.kind === 'finding');
  if (category === 'security') {
    insights = [
      ...insights.filter((i) => i.kind !== 'finding'),
      ...findings.sort((a, b) => SEV_ORDER.indexOf(a.severity ?? 'info') - SEV_ORDER.indexOf(b.severity ?? 'info')),
    ];
  }
  const meta = CATEGORY_META[category];
  return (
    <>
      <div className="insights-main">
        <div className="insights-inner">
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <div className="grow">
              <div className="muted small" style={{ fontWeight: 600 }}>
                {meta.icon} Knowledge base
              </div>
              <h2 style={{ fontSize: 22, letterSpacing: '-0.01em' }}>{meta.label}</h2>
            </div>
            <button className="btn primary" onClick={() => askAbout({ category })}>
              Ask
              <span className="wide-only">
                {/^[aeiou]/i.test(meta.short) ? 'an' : 'a'} {category === 'api' ? 'API' : meta.short.toLowerCase()} question
              </span>
            </button>
          </div>
          {category === 'security' && findings.length > 0 && (
            <div className="card insight">
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <b className="grow">
                  {findings.length} potential finding{findings.length > 1 ? 's' : ''}
                </b>
                <div className="sev-summary">
                  {SEV_ORDER.map((s) => {
                    const n = findings.filter((f) => (f.severity ?? 'info') === s).length;
                    return n ? (
                      <span key={s} className={`sev ${s}`}>
                        {n} {s}
                      </span>
                    ) : null;
                  })}
                </div>
              </div>
              <div className="muted small" style={{ marginTop: 6 }}>
                Findings come from code-pattern detection plus model review. Check each one against the cited code before acting on it.
              </div>
            </div>
          )}
          {insights.map((ins, i) => (
            <InsightCard key={ins.id ?? i} ins={ins} category={category} />
          ))}
          {!insights.length && <div className="empty">No insights for this category.</div>}
        </div>
      </div>
      <SuggestedQuestions category={category} questions={data.questions} />
    </>
  );
}

/**
 * Suggested questions for a category, as a sidebar next to the page (a sibling of `.insights-main`
 * inside `.insights-layout`), so they do not push the content down. Each one opens Ask and sends it.
 */
export function SuggestedQuestions({ category, questions }: { category: Category; questions: { question: string }[] }) {
  const { askAbout } = useRepo();
  // Analyses from before the limit stored more.
  questions = questions.slice(0, MAX_SUGGESTED_QUESTIONS);
  if (!questions.length) return null;
  return (
    <SidePanel className="suggest-side" label={`Suggested questions (${questions.length})`}>
      <h4>Suggested questions</h4>
      <div className="suggest-list">
        {questions.map((q, i) => (
          <button key={i} onClick={() => askAbout({ category, question: q.question, autoSend: true })}>
            {q.question}
          </button>
        ))}
      </div>
    </SidePanel>
  );
}

/** One knowledge-base section: title, markdown body, code references and an "Ask more" button. */
export function InsightCard({ ins, category }: { ins: Insight; category: Category }) {
  const { askAbout } = useRepo();
  return (
    <article className="card insight">
      <div className="insight-head">
        {ins.severity && ins.kind === 'finding' && <span className={`sev ${ins.severity}`}>{ins.severity}</span>}
        <h3 className="grow">{ins.title}</h3>
        <button className="btn sm ghost" onClick={() => askAbout({ category, question: `Tell me more about "${ins.title}".`, autoSend: true })}>
          Ask more
        </button>
      </div>
      <Markdown>{ins.bodyMd}</Markdown>
      {ins.refs.length > 0 && (
        <div className="refs">
          <CodeRefs refs={ins.refs} max={12} />
        </div>
      )}
    </article>
  );
}
