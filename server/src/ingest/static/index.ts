import type { StaticFinding, StaticRun } from '@cq/shared';
import { REVIEW_SEVERITIES } from '@cq/shared';
import { SIGNAL_SEVERITY, SIGNAL_TITLES } from '../../analyze/context.js';
import type { FileFacts } from '../parse.js';
import type { ExternalTool, StaticToolConfig, ToolOutcome } from './tools.js';
import { findBinary } from './run.js';
import { EXTERNAL_TOOLS, runExternalTool } from './tools.js';

export interface StaticAnalysisConfig extends StaticToolConfig {
  /** 'auto', 'none', or a comma list of external tool names. */
  tools: string;
}

export interface StaticAnalysisResult {
  findings: StaticFinding[];
  runs: StaticRun[];
}

/**
 * The built-in regex signals from the parse step, as findings (tool 'patterns'). Test files and
 * plain auth mentions are left out, and a matched secret's text is never stored.
 */
export function patternFindings(files: { path: string }[], facts: Map<string, FileFacts>, max: number): StaticFinding[] {
  const out: StaticFinding[] = [];
  for (const f of files) {
    const fx = facts.get(f.path);
    if (!fx || fx.isTest) continue;
    for (const s of fx.security) {
      const severity = SIGNAL_SEVERITY[s.kind];
      if (!severity) continue;
      if (out.length >= max) return out;
      const title = SIGNAL_TITLES[s.kind] ?? s.kind;
      const message = s.kind === 'hardcoded-secret' ? `${title}; the value is not shown.` : `${title}: \`${s.detail.slice(0, 160).replace(/`/g, "'")}\``;
      out.push({ tool: 'patterns', ruleId: s.kind, severity, kind: 'security', path: f.path, startLine: s.line, endLine: s.line, message });
    }
  }
  return out;
}

/** What each tool looks for, in words for the progress display. */
const LOOKS_FOR: Record<ExternalTool['name'], string> = {
  opengrep: 'risky code',
  semgrep: 'risky code',
  gitleaks: 'leaked secrets',
  'osv-scanner': 'vulnerable dependencies',
};

/** What the tools still running are looking for. */
function checkingFor(tools: Iterable<ExternalTool>): string {
  const topics = [...new Set([...tools].map((t) => LOOKS_FOR[t.name]))];
  return topics.length ? `Checking for ${new Intl.ListFormat('en').format(topics)}` : 'Collecting the results';
}

/** Which external tools to try, and whether each was asked for by name. */
export function selectTools(setting: string): { tool: ExternalTool; requested: boolean }[] {
  const s = setting.trim().toLowerCase();
  if (s === 'none' || s === 'off' || s === 'false') return [];
  if (!s || s === 'auto') return EXTERNAL_TOOLS.map((tool) => ({ tool, requested: false }));
  const names = new Set(
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );
  return EXTERNAL_TOOLS.filter((t) => names.has(t.name)).map((tool) => ({ tool, requested: true }));
}

/**
 * Run the built-in pattern scan and the configured external tools over a checkout. A tool that
 * is missing, unconfigured or fails is recorded in `runs` (and warned about when it was asked for
 * by name or failed); analysis carries on.
 */
export async function runStaticAnalysis(
  dir: string,
  files: { path: string }[],
  facts: Map<string, FileFacts>,
  cfg: StaticAnalysisConfig,
  warn: (msg: string) => void,
  progress: (msg: string, fraction: number) => void = () => undefined,
): Promise<StaticAnalysisResult> {
  const patterns = patternFindings(files, facts, cfg.maxFindings);
  const findings: StaticFinding[] = [...patterns];
  const runs: StaticRun[] = [{ tool: 'patterns', status: 'ran', version: null, findings: patterns.length, note: 'built-in regex scan', durationMs: 0 }];
  // opengrep and semgrep take the same rules: in auto mode only the first one installed runs (opengrep, then semgrep).
  let grepChosen: string | null = null;
  const selected = selectTools(cfg.tools).filter(({ tool, requested }) => {
    if ((tool.name !== 'semgrep' && tool.name !== 'opengrep') || requested) return true;
    if (grepChosen) {
      runs.push({ tool: tool.name, status: 'disabled', findings: 0, note: `${grepChosen} is used instead`, version: null, durationMs: null });
      return false;
    }
    if (findBinary(tool.name)) grepChosen = tool.name;
    return true;
  });
  // The tools run at the same time, so a slow one does not add to the others' time in the job queue.
  const pending = new Set(selected.map((t) => t.tool));
  if (pending.size) progress(checkingFor(pending), 0);
  const outcomes = await Promise.all(
    selected.map(async ({ tool, requested }) => {
      const started = Date.now();
      // A missing or failing tool is a warning: nothing it throws may fail the analysis.
      const r = await runExternalTool(tool, dir, cfg, { requested }).catch((): ToolOutcome => ({ status: 'failed', findings: [], note: 'could not run' }));
      pending.delete(tool);
      progress(checkingFor(pending), 1 - pending.size / selected.length);
      return { tool, requested, r, ms: Date.now() - started };
    }),
  );
  for (const { tool, requested, r, ms } of outcomes) {
    runs.push({
      tool: tool.name,
      status: r.status,
      version: r.version ?? null,
      findings: r.findings.length,
      note: r.note ?? null,
      durationMs: r.status === 'ran' || r.status === 'failed' ? ms : null,
    });
    findings.push(...r.findings);
    if (r.status === 'failed') warn(`Static analysis: ${tool.name} failed (${r.note})`);
    else if (r.partial) warn(`Static analysis: ${tool.name} partly failed (${r.note})`);
    else if (requested && r.status !== 'ran') warn(`Static analysis: ${tool.name} did not run (${r.note})`);
  }
  const rank = (s: string) => REVIEW_SEVERITIES.indexOf(s as any);
  findings.sort((a, b) => rank(a.severity) - rank(b.severity) || a.path.localeCompare(b.path) || (a.startLine ?? 0) - (b.startLine ?? 0));
  return { findings, runs };
}
