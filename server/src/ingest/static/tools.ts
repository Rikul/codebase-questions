import fs from 'node:fs';
import path from 'node:path';
import type { StaticFinding } from '@cq/shared';
import { parseSarif } from './sarif.js';
import { findBinary, parseVersion, runTool, scratchDir, toolEnv } from './run.js';

export interface StaticToolConfig {
  timeoutMs: number;
  maxFindings: number;
  /** Rule sources: local files/folders, or registry rulesets such as p/default. Empty: semgrep is off. */
  semgrepRules?: string[];
  gitleaksConfig?: string;
  osvMode: 'off' | 'offline' | 'online';
  /** Server-owned directory for tool caches that should outlive one run (osv-scanner's offline databases). */
  cacheDir?: string;
}

export interface ToolOutcome {
  status: 'ran' | 'not-installed' | 'not-configured' | 'failed';
  version?: string | null;
  findings: StaticFinding[];
  note?: string | null;
  /** Some scans of a multi-scan tool failed (the findings come from the others). */
  partial?: boolean;
}

export interface ExternalTool {
  name: 'semgrep' | 'opengrep' | 'gitleaks' | 'osv-scanner';
  /** Why the tool is not set up to run (missing rules, mode off), or null when it can. */
  unconfigured(cfg: StaticToolConfig): string | null;
  args(ctx: { dir: string; report: string; scratch: string; hasGit: boolean; cfg: StaticToolConfig; mode?: string }): string[];
  /** Several scans whose findings are combined (gitleaks: the working tree, and the history when there is one). */
  modes?(ctx: { hasGit: boolean; cfg: StaticToolConfig }): (string | undefined)[];
  /** A note for the run from the start (semgrep/opengrep: why the registry rules were skipped). */
  startNote?(cfg: StaticToolConfig): string | null;
  /** A scan to try instead when one fails (semgrep: the local rules only, when the registry can't be reached). */
  fallback?(mode: string | undefined, cfg: StaticToolConfig): { mode: string; note: string } | null;
  /**
   * Files at the repository root that the tool reads and that no flag turns off. When one is
   * present the run is still recorded, with a note that it may have hidden findings.
   */
  repoIgnoreFiles?: string[];
  env?(ctx: { dir: string; scratch: string; cfg: StaticToolConfig }): Record<string, string>;
  /** Exit codes that mean "ran" (findings or not); anything else is a failure. */
  okCodes: number[];
  /** Exit codes that mean "nothing to scan": an empty result, not a failure. */
  emptyCodes?: number[];
  map?: (f: StaticFinding, result: any, rule: any) => StaticFinding | null;
}

/** A registry ruleset (p/default, r/...) or a URL, as opposed to a local rules file or folder. */
export const isRemoteRules = (r: string) => /^(p|r|s)\//.test(r) || /^https:\/\//i.test(r);

/**
 * When a tool last had to fall back (semgrep/opengrep: the registry rules could not be loaded).
 * For an hour after that, runs skip the registry rules and go straight to the local ones, so a
 * host without network access waits for the timeout once, not on every analysis.
 */
const fallbackSince = new Map<string, number>();
export const FALLBACK_MEMORY_MS = 60 * 60_000;
export function rememberFallback(tool: string, at: number | null = Date.now()) {
  if (at === null) fallbackSince.delete(tool);
  else fallbackSince.set(tool, at);
}
const recentFallback = (tool: string) => {
  const at = fallbackSince.get(tool);
  return at !== undefined && Date.now() - at < FALLBACK_MEMORY_MS;
};

/** Both registry and local rule sources are configured, so a local-only scan is possible. */
const canRunLocalOnly = (cfg: StaticToolConfig) => Boolean(cfg.semgrepRules?.some(isRemoteRules) && cfg.semgrepRules.some((r) => !isRemoteRules(r)));

const semgrepLike = (name: 'semgrep' | 'opengrep'): ExternalTool => ({
  name,
  // Never `--config auto` (it uploads project details) and never a config shipped in the repository.
  unconfigured: (cfg) => (cfg.semgrepRules?.length ? null : 'SEMGREP_RULES is none'),
  modes: ({ cfg }) => (canRunLocalOnly(cfg) && recentFallback(name) ? ['local'] : [undefined]),
  startNote: (cfg) =>
    canRunLocalOnly(cfg) && recentFallback(name)
      ? 'the registry rules could not be loaded in the last hour, so only the local rules ran (they are tried again after that)'
      : null,
  // 'local' leaves out registry rulesets: used when they could not be downloaded.
  fallback: (mode, cfg) =>
    mode !== 'local' && canRunLocalOnly(cfg) ? { mode: 'local', note: 'the scan with the registry rules failed, so only the local rules ran' } : null,
  args: ({ report, cfg, mode }) => [
    'scan',
    ...(cfg.semgrepRules ?? []).filter((r) => mode !== 'local' || !isRemoteRules(r)).flatMap((r) => ['--config', isRemoteRules(r) ? r : path.resolve(r)]),
    '--sarif',
    '--output',
    report,
    '--quiet',
    // nosemgrep comments in the analyzed code do not hide findings.
    '--disable-nosem',
    // The checkout is the project: without this, semgrep lists files through an enclosing git repo
    // (DATA_DIR inside another checkout) and applies that repo's ignores, skipping everything.
    '--project-root',
    '.',
    ...(name === 'semgrep' ? ['--metrics=off', '--disable-version-check'] : []),
    '--timeout',
    '30',
    '--max-target-bytes',
    '1000000',
    '--exclude',
    '.git',
    '.',
  ],
  env: (): Record<string, string> => (name === 'semgrep' ? { SEMGREP_SEND_METRICS: 'off', SEMGREP_ENABLE_VERSION_CHECK: '0' } : {}),
  okCodes: [0, 1],
  repoIgnoreFiles: ['.semgrepignore'],
  map: (f, _result, rule) => {
    // A result's message fills in the rule's metavariables with the matched code (which can be a
    // secret); the rule's own message template does not, so that is what is kept.
    const template = [rule?.fullDescription?.text, rule?.help?.text].find((t) => typeof t === 'string' && t.trim()) as string | undefined;
    const { rule: _generic, ...extra } = f.extra ?? {}; // "Semgrep Finding: <id>": nothing to add
    return {
      ...f,
      // semgrep prefixes a local rule's id with its folder path (home.user....cq.js.eval): keep the rule's own id.
      ruleId: f.ruleId.replace(/^.*?\.(?=cq\.)/, ''),
      message: (template ?? f.ruleId).trim().replace(/\s+/g, ' ').slice(0, 600),
      ...(Object.keys(extra).length ? { extra } : { extra: undefined }),
    };
  },
});

/** Largest SARIF report that is read and parsed. */
export const MAX_REPORT_BYTES = 64 * 1024 * 1024;

/** Gitleaks' own rules; set through the environment so a .gitleaks.toml in the repository is not used instead. */
const GITLEAKS_DEFAULT_CONFIG = '[extend]\nuseDefault = true\n';

export const EXTERNAL_TOOLS: ExternalTool[] = [
  // opengrep first: when both are installed it is the one used (same rules, single static binary).
  semgrepLike('opengrep'),
  semgrepLike('semgrep'),
  {
    name: 'gitleaks',
    unconfigured: () => null,
    // The working tree always (an upload can hold files that were never committed), plus the history when there is one.
    modes: ({ hasGit }) => (hasGit ? ['dir', 'git'] : ['dir']),
    args: ({ dir, report, scratch, cfg, mode }) => [
      mode ?? 'dir',
      '--no-banner',
      '--ignore-gitleaks-allow',
      '--redact',
      '--exit-code',
      '0',
      '--report-format',
      'sarif',
      '--report-path',
      report,
      // An empty ignore file: a .gitleaksignore in the repository does not hide findings.
      '--gitleaks-ignore-path',
      path.join(scratch, 'gitleaksignore'),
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
    repoIgnoreFiles: ['.gitleaksignore'],
    map: (f, result) => {
      // A leaked secret is serious wherever it is; the matched text is never kept.
      const fp = result?.partialFingerprints ?? {};
      const extra: Record<string, unknown> = { ...(f.extra ?? {}) };
      if (typeof fp.commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(fp.commitSha)) extra.commit = fp.commitSha.toLowerCase();
      return {
        ...f,
        severity: 'high',
        kind: 'security',
        message: `Possible secret (${f.ruleId}); the value is redacted.${extra.commit ? ' Found in git history.' : ''}`,
        extra,
      };
    },
  },
  {
    name: 'osv-scanner',
    unconfigured: (cfg) => (cfg.osvMode === 'off' ? 'OSV_MODE is off' : null),
    args: ({ report, scratch, cfg }) => [
      'scan',
      'source',
      '--recursive',
      '--format',
      'sarif',
      '--output',
      report,
      // A server-written empty config: osv-scanner.toml files in the repository cannot ignore vulnerabilities.
      '--config',
      path.join(scratch, 'osv-scanner.toml'),
      // Offline: the public databases are downloaded, and no package list leaves the server.
      ...(cfg.osvMode === 'offline' ? ['--offline-vulnerabilities', '--download-offline-databases', '--no-resolve'] : []),
      '.',
    ],
    // The offline databases are kept between runs, in a server-owned cache.
    env: ({ cfg }): Record<string, string> => (cfg.cacheDir ? { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: path.join(cfg.cacheDir, 'osv-scanner') } : {}),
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
  let scratch: ReturnType<typeof scratchDir>;
  try {
    scratch = scratchDir();
  } catch {
    return { status: 'failed', findings: [], note: 'could not create a scratch directory' };
  }
  try {
    const ctx = { dir, scratch: scratch.dir, cfg };
    const env = toolEnv(scratch.dir, tool.env?.(ctx) ?? {});
    fs.writeFileSync(path.join(scratch.dir, 'gitleaksignore'), '');
    fs.writeFileSync(path.join(scratch.dir, 'osv-scanner.toml'), '');
    const versionOut = await runTool(bin, ['--version'], { cwd: scratch.dir, env, timeoutMs: 20_000 }).catch(() => null);
    let version = versionOut ? parseVersion(`${versionOut.stdout}\n${versionOut.stderr}`) : null;
    const hasGit = fs.existsSync(path.join(dir, '.git'));
    if (cfg.cacheDir) fs.mkdirSync(path.join(cfg.cacheDir, tool.name), { recursive: true });
    const findings: StaticFinding[] = [];
    const notes: string[] = [];
    let ran = 0;
    let failed = 0;
    const queue: (string | undefined)[] = tool.modes?.({ hasGit, cfg }) ?? [undefined];
    const startNote = tool.startNote?.(cfg);
    if (startNote) notes.push(startNote);
    for (let i = 0; i < queue.length; i++) {
      const mode = queue[i];
      const report = path.join(scratch.dir, `report-${i}.sarif`);
      const label = mode ? `${mode} scan` : 'scan';
      const res = await runTool(bin, tool.args({ ...ctx, report, hasGit, mode }), { cwd: dir, env, timeoutMs: cfg.timeoutMs }).catch((err: Error) => ({
        code: -1,
        stdout: '',
        stderr: err.message,
      }));
      if (tool.emptyCodes?.includes(res.code)) {
        ran++;
        notes.push('nothing to scan');
        continue;
      }
      // Notes are stored and shown, so they never quote tool output (stderr or a report can hold code or a secret).
      if (!tool.okCodes.includes(res.code) || !fs.existsSync(report)) {
        // A stalled registry download usually shows up as a timeout, so a timeout is retried with the
        // local rules (which need no download). A crash, an outside kill, a failure to start or
        // oversized output would happen again, so those are not.
        const retryable = res.code !== -1 || /^timed out/.test(res.stderr);
        const fb = retryable ? tool.fallback?.(mode, cfg) : null;
        if (fb) {
          // Not a failure: the fallback scan stands in for this one.
          notes.push(fb.note);
          queue.push(fb.mode);
          rememberFallback(tool.name);
          continue;
        }
        failed++;
        notes.push(
          `${label} ${res.code === -1 ? `failed (${res.stderr})` : !tool.okCodes.includes(res.code) ? `exited with code ${res.code}` : 'wrote no report'}`,
        );
        continue;
      }
      // A report bigger than this would be a large in-memory parse for findings that get capped anyway.
      if (fs.statSync(report).size > MAX_REPORT_BYTES) {
        failed++;
        notes.push(`${label} wrote a report over ${MAX_REPORT_BYTES / 1024 / 1024} MB (try narrower rules)`);
        continue;
      }
      let parsed: ReturnType<typeof parseSarif>;
      try {
        parsed = parseSarif(fs.readFileSync(report, 'utf8'), { tool: tool.name, root: dir, maxFindings: cfg.maxFindings, map: tool.map });
      } catch {
        failed++;
        notes.push(`${label} wrote an unparseable report`);
        continue;
      }
      ran++;
      // The registry rules loaded again: later runs use them.
      if (mode === undefined && tool.fallback) rememberFallback(tool.name, null);
      // The same secret found in the tree and in history is reported once (the history copy, with its commit, wins).
      for (const f of parsed.findings) {
        const key = `${f.ruleId}\0${f.path}\0${f.startLine}`;
        const prev = findings.findIndex((x) => `${x.ruleId}\0${x.path}\0${x.startLine}` === key);
        if (prev >= 0) {
          if (f.extra?.commit && !findings[prev].extra?.commit) findings[prev] = f;
          continue;
        }
        if (findings.length >= cfg.maxFindings) {
          notes.push(`kept the first ${cfg.maxFindings} findings`);
          break;
        }
        findings.push(f);
      }
      if (parsed.truncated) notes.push(`kept the first ${cfg.maxFindings} findings`);
      version ??= parsed.version;
    }
    for (const name of tool.repoIgnoreFiles ?? []) {
      if (fs.existsSync(path.join(dir, name))) notes.push(`the repository has a ${name}, which ${tool.name} may use to skip findings`);
    }
    const note = [...new Set(notes)].join('; ') || null;
    if (!ran) return { status: 'failed', version, findings: [], note };
    return { status: 'ran', version, findings, note, partial: failed > 0 };
  } catch {
    return { status: 'failed', findings: [], note: 'could not run' };
  } finally {
    scratch.dispose();
  }
}
