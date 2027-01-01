/** A problem the analysis carried on past, as shown in the list of warnings. */
export interface AnalysisIssue {
  level: 'error' | 'warning';
  title: string;
  /** The parts of the analysis it affected. */
  affected?: string[];
  /** The error as reported, when it is not in the title. */
  detail?: string;
  /** How many times the same thing happened. */
  count: number;
}

/** The model steps by the name the server gives them in its messages. */
const MODEL_STEPS: Record<string, string> = {
  insights_architecture: 'Architecture insights',
  insights_onboarding: 'Onboarding insights',
  insights_security: 'Security insights',
  insights_api: 'API & library insights',
  insights_repository: 'Repository insights',
  file_summaries: 'File summaries',
  component_labels: 'Component names',
  commit_types: 'Commit types',
  'Code review': 'Code review',
};
const MODEL_FAILURE = /^(?:(\w+): model call failed|(Code review): agent run failed) \((.*)\); using static analysis instead$/;

/**
 * The stored note of a ready repository (one problem per line), as a list: failed model steps first,
 * grouped by cause (a wrong API key fails them all), then other errors, then warnings.
 */
export function analysisIssues(note: string): AnalysisIssue[] {
  const modelSteps = new Map<string, Set<string>>();
  const errors: AnalysisIssue[] = [];
  const warnings: AnalysisIssue[] = [];
  for (const line of note.split('\n')) {
    if (!line.trim()) continue;
    const counted = /^(.*) \(×(\d+)\)$/.exec(line);
    const title = counted ? counted[1] : line;
    const model = MODEL_FAILURE.exec(title);
    if (model) {
      const step = model[1] ?? model[2];
      const cause = model[3];
      modelSteps.set(cause, (modelSteps.get(cause) ?? new Set()).add(MODEL_STEPS[step] ?? step));
      continue;
    }
    // Only what the message itself says counts, not the error quoted in it: that one may have been recovered from.
    const level = /\b(failed|interrupted)\b/i.test(title.replace(/\(.*\)/, '')) ? 'error' : 'warning';
    (level === 'error' ? errors : warnings).push({ level, title, count: counted ? Number(counted[2]) : 1 });
  }
  const model = [...modelSteps].map(([cause, steps]): AnalysisIssue => ({
    level: 'error',
    title: 'The AI model failed, so simpler results from static analysis were used',
    affected: [...steps],
    detail: cause,
    count: 1,
  }));
  return [...model, ...errors, ...warnings];
}
