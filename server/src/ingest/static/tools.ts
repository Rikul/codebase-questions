import fs from 'node:fs';
import path from 'node:path';
import type { StaticFinding } from '@cq/shared';
import { parseSarif } from './sarif.js';
import { findBinary, parseVersion, runTool, scratchDir, stderrTail, toolEnv } from './run.js';

export interface StaticToolConfig {
  timeoutMs: number;
  maxFindings: number;
  semgrepRules?: string;
  gitleaksConfig?: string;
  osvMode: 'off' | 'offline' | 'online';
}

export interface ToolOutcome {
  status: 'ran' | 'not-installed' | 'not-configured' | 'failed';
  version?: string | null;
  findings: StaticFinding[];
  note?: string | null;
}

export interface ExternalTool {
  name: 'semgrep' | 'opengrep' | 'gitleaks' | 'osv-scanner';
  /** Why the tool is not set up to run (missing rules, mode off), or null when it can. */
  unconfigured(cfg: StaticToolConfig): string | null;
  args(ctx: { dir: string; report: string; scratch: string; hasGit: boolean; cfg: StaticToolConfig }): string[];
  env?(ctx: { dir: string; scratch: string; cfg: StaticToolConfig }): Record<string, string>;
  /** Exit codes that mean "ran" (findings or not); anything else is a failure. */
  okCodes: number[];
  /** Exit codes that mean "nothing to scan": an empty result, not a failure. */
  emptyCodes?: number[];
  map?: (f: StaticFinding, result: any, rule: any) => StaticFinding | null;
}

const semgrepLike = (name: 'semgrep' | 'opengrep'): ExternalTool => ({
  name,
  // Never `--config auto` (network, registry rules) and never a config shipped in the repository.
  unconfigured: (cfg) => (cfg.semgrepRules ? null : 'SEMGREP_RULES is not set'),
  args: ({ report, cfg }) => [
    'scan', '--config', path.resolve(cfg.semgrepRules!), '--sarif', '--output', report, '--quiet',
    ...(name === 'semgrep' ? ['--metrics=off', '--disable-version-check'] : []),
    '--timeout', '30', '--max-target-bytes', '1000000', '--exclude', '.git', '.',
  ],
  env: (): Record<string, string> => (name === 'semgrep' ? { SEMGREP_SEND_METRICS: 'off', SEMGREP_ENABLE_VERSION_CHECK: '0' } : {}),
  okCodes: [0, 1],
});

/** Gitleaks' own rules; set through the environment so a .gitleaks.toml in the repository is not used instead. */
const GITLEAKS_DEFAULT_CONFIG = '[extend]\nuseDefault = true\n';

export const EXTERNAL_TOOLS: ExternalTool[] = [
  semgrepLike('semgrep'),
  semgrepLike('opengrep'),
  {
    name: 'gitleaks',
    unconfigured: () => null,
    args: ({ dir, report, scratch, hasGit, cfg }) => [
      hasGit ? 'git' : 'dir', '--no-banner', '--redact', '--exit-code', '0', '--report-format', 'sarif', '--report-path', report,
      // An empty ignore file: a .gitleaksignore in the repository does not hide findings.
      '--gitleaks-ignore-path', path.join(scratch, 'gitleaksignore'),
      ...(cfg.gitleaksConfig ? ['--config', path.resolve(cfg.gitleaksConfig)] : []),
      dir,
    ],
    env: ({ dir, cfg }) => ({
      ...(cfg.gitleaksConfig ? {} : { GITLEAKS_CONFIG_TOML: GITLEAKS_DEFAULT_CONFIG }),
      // git (used for history scans) never looks for a repository above the checkout.
      GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(dir)),
      GIT_CONFIG_NOSYSTEM: '1',
    }),
    okCodes: [0, 1],
    map: (f, result) => {
      // A leaked secret is serious wherever it is; the matched text is never kept.
      const fp = result?.partialFingerprints ?? {};
      const extra: Record<string, unknown> = { ...(f.extra ?? {}) };
      if (typeof fp.commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(fp.commitSha)) extra.commit = fp.commitSha.toLowerCase();
      return { ...f, severity: 'high', kind: 'security', message: `Possible secret (${f.ruleId}); the value is redacted.${extra.commit ? ' Found in git history.' : ''}`, extra };
    },
  },
  {
    name: 'osv-scanner',
    unconfigured: (cfg) => (cfg.osvMode === 'off' ? 'OSV_MODE is off' : null),
    args: ({ report, scratch, cfg }) => [
      'scan', 'source', '--recursive', '--format', 'sarif', '--output', report,
      // A server-written empty config: osv-scanner.toml files in the repository cannot ignore vulnerabilities.
      '--config', path.join(scratch, 'osv-scanner.toml'),
      // Offline: the public databases are downloaded, and no package list leaves the server.
      ...(cfg.osvMode === 'offline' ? ['--offline-vulnerabilities', '--download-offline-databases', '--no-resolve'] : []),
      '.',
    ],
    okCodes: [0, 1],
    // 128: no lockfiles or manifests found.
    emptyCodes: [128],
    map: (f) => ({ ...f, kind: 'security', message: f.message.replace(/\s+/g, ' ') }),
  },
];

/** Run one external tool over the checkout and parse its SARIF report. */
export async function runExternalTool(tool: ExternalTool, dir: string, cfg: StaticToolConfig, opts: { requested: boolean }): Promise<ToolOutcome> {
  const bin = findBinary(tool.name);
  if (!bin) return { status: 'not-installed', findings: [], note: opts.requested ? `${tool.name} was requested but is not on PATH` : null };
  const why = tool.unconfigured(cfg);
  if (why) return { status: 'not-configured', findings: [], note: why };
  const scratch = scratchDir();
  try {
    const report = path.join(scratch.dir, 'report.sarif');
    const ctx = { dir, scratch: scratch.dir, cfg };
    const env = toolEnv(scratch.dir, tool.env?.(ctx) ?? {});
    fs.writeFileSync(path.join(scratch.dir, 'gitleaksignore'), '');
    fs.writeFileSync(path.join(scratch.dir, 'osv-scanner.toml'), '');
    const versionOut = await runTool(bin, ['--version'], { cwd: scratch.dir, env, timeoutMs: 20_000 }).catch(() => null);
    const version = versionOut ? parseVersion(`${versionOut.stdout}\n${versionOut.stderr}`) : null;
    const hasGit = fs.existsSync(path.join(dir, '.git'));
    const res = await runTool(bin, tool.args({ ...ctx, report, hasGit }), { cwd: dir, env, timeoutMs: cfg.timeoutMs });
    if (tool.emptyCodes?.includes(res.code)) return { status: 'ran', version, findings: [], note: 'nothing to scan' };
    if (!tool.okCodes.includes(res.code)) return { status: 'failed', version, findings: [], note: `exited with code ${res.code}${res.stderr ? `: ${stderrTail(res.stderr)}` : ''}` };
    if (!fs.existsSync(report)) return { status: 'failed', version, findings: [], note: 'wrote no report' };
    const parsed = parseSarif(fs.readFileSync(report, 'utf8'), { tool: tool.name, root: dir, maxFindings: cfg.maxFindings, map: tool.map });
    return { status: 'ran', version: version ?? parsed.version, findings: parsed.findings, note: parsed.truncated ? `kept the first ${cfg.maxFindings} findings` : null };
  } catch (err) {
    return { status: 'failed', findings: [], note: (err as Error).message };
  } finally {
    scratch.dispose();
  }
}
