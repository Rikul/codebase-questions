import fs from 'node:fs';
import path from 'node:path';
import type { RefactorReport } from '@cq/shared';
import { RefactorReportSchema } from '@cq/shared';
import { config } from '../config.js';
import type { DB } from '../db/index.js';
import { errorDetails, log } from '../logging/index.js';
import { refactorReport, saveRefactorReport } from '../routes/queries.js';
import { findBinary, runTool, scratchDir, toolEnv } from './static/run.js';
import { MAX_REPORT_BYTES } from './static/tools.js';

export interface RefactorConfig {
  /** False when SNARL=off. */
  snarl?: boolean;
  /** STATIC_TOOLS: 'auto', 'none', or a comma list; snarl runs for 'auto' or when listed. */
  tools: string;
  timeoutMs: number;
  /** Server-owned cache kept between runs: snarl downloads its parser grammars on first use. */
  snarlCacheDir?: string;
}

/** Files kept in a stored report: those with flagged functions or classes first, then worst first. */
const MAX_FILES = 5000;

const empty = (status: RefactorReport['status'], note: string | null = null, version: string | null = null): RefactorReport => ({
  status,
  version,
  note,
  summary: null,
  files: [],
});

const insideRepo = (p: unknown) => typeof p === 'string' && p !== '' && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..');

const hasUnits = (f: any) => f.classes.length > 0 || f.functions.some((fn: any) => fn.flagged);

const codeUnit = (x: any) => ({ name: x.name, startLine: x.start_line, endLine: x.end_line, sloc: x.sloc, reasons: x.reasons });

/** STATIC_TOOLS as a list of lower-case names. */
const toolNames = (tools: string) =>
  tools
    .toLowerCase()
    .split(',')
    .map((x) => x.trim());

/** The analysis warning for a report: a failure, or snarl asked for by name but missing. */
export function refactorWarning(report: RefactorReport, tools: string): string | null {
  if (report.status === 'failed') return `Refactoring analysis: snarl failed (${report.note})`;
  if (report.status === 'not-installed' && toolNames(tools).includes('snarl'))
    return 'Refactoring analysis: snarl did not run (it was requested but is not on PATH)';
  return null;
}

/** snarl's JSON (schema version 2) as the stored report: per file, the flagged functions and all classes. */
export function parseSnarl(text: string, isTest: (path: string) => boolean, version: string | null): RefactorReport {
  const raw = JSON.parse(text);
  if (String(raw.schema_version) !== '2') throw new Error('unsupported report version');
  const s = raw.summary;
  const files = (raw.files as any[])
    .filter((f) => insideRepo(f.path))
    // The cap must not drop anything the functions and classes tables list.
    .sort((a, b) => Number(hasUnits(b)) - Number(hasUnits(a)) || a.score - b.score)
    .slice(0, MAX_FILES)
    .map((f) => ({
      path: f.path,
      lang: f.lang,
      test: isTest(f.path),
      sloc: f.sloc,
      score: f.score,
      grade: f.grade,
      reasons: f.reasons,
      churn: f.churn ?? null,
      hotspot: f.hotspot ?? null,
      duplication: f.duplication,
      functionCount: f.functions.length,
      maxCcn: f.max_ccn,
      imports: f.import_count,
      todos: f.todo_count,
      commentRatio: f.comment_ratio,
      lastModified: f.last_modified ?? null,
      functions: (f.functions as any[])
        .filter((fn) => fn.flagged)
        .sort((a, b) => a.score - b.score)
        .map((fn) => ({
          ...codeUnit(fn),
          score: fn.score,
          grade: fn.grade,
          ccn: fn.ccn,
          cognitive: fn.cognitive,
          nesting: fn.nesting,
          params: fn.params,
          exits: fn.exits,
          conditionOps: fn.condition_ops,
          fanOut: fn.fan_out,
          unreachable: fn.unreachable,
        })),
      classes: (f.classes as any[]).map((c) => ({ ...codeUnit(c), methods: c.methods, wmc: c.wmc, god: c.god_class })),
    }));
  return RefactorReportSchema.parse({
    status: 'ran',
    version,
    note: null,
    summary: {
      score: s.score ?? null,
      grade: s.grade ?? null,
      files: s.files,
      functions: s.functions,
      flaggedFunctions: s.flagged_functions,
      godClasses: s.god_classes,
      sloc: s.sloc,
      since: s.git ? s.since : null,
    },
    files,
  });
}

/**
 * Score the checkout's code health with snarl (`uv tool install snarl-code`), which only parses
 * files and reads git history. Never throws: a missing or failing tool is recorded in the report.
 */
export async function runRefactorAnalysis(dir: string, cfg: RefactorConfig, isTest: (path: string) => boolean): Promise<RefactorReport> {
  if (cfg.snarl === false) return empty('disabled', 'SNARL is off');
  const names = toolNames(cfg.tools);
  if (cfg.tools && !names.includes('auto') && !names.includes('snarl')) return empty('disabled', 'snarl is not in STATIC_TOOLS');
  const bin = findBinary('snarl');
  if (!bin) return empty('not-installed');
  let scratch: ReturnType<typeof scratchDir> | null = null;
  try {
    scratch = scratchDir();
    const root = fs.realpathSync(dir);
    const report = path.join(scratch.dir, 'snarl.json');
    // Run from the scratch directory, so Python never imports modules from the analyzed repo, and
    // git never looks for a repository (or system config) outside the checkout.
    const env = toolEnv(scratch.dir, { GIT_CEILING_DIRECTORIES: path.dirname(root), GIT_CONFIG_NOSYSTEM: '1', PYTHONSAFEPATH: '1' });
    if (cfg.snarlCacheDir) {
      env.XDG_CACHE_HOME = path.resolve(cfg.snarlCacheDir);
      fs.mkdirSync(env.XDG_CACHE_HOME, { recursive: true });
    }
    const opts = { cwd: scratch.dir, env };
    const versionOut = await runTool(bin, ['--version'], { ...opts, timeoutMs: 20_000 }).catch(() => null);
    const version = /\d+\.\d+(\.\d+)?/.exec(versionOut?.stdout ?? '')?.[0] ?? null;
    const res = await runTool(bin, ['--json', '--top', '1', '--output', report, root], { ...opts, timeoutMs: cfg.timeoutMs });
    if (res.code !== 0 || !fs.existsSync(report)) return empty('failed', res.code !== 0 ? `exited with code ${res.code}` : 'wrote no report', version);
    if (fs.statSync(report).size > MAX_REPORT_BYTES) return empty('failed', 'the report was too large', version);
    return parseSnarl(fs.readFileSync(report, 'utf8'), isTest, version);
  } catch (err) {
    log('warn', 'refactor.failed', errorDetails(err));
    // Parse errors can quote the report, so the stored note keeps only our own and runTool's messages.
    const msg = (err as Error).message;
    return empty(
      'failed',
      /^(timed out|killed by|output too large|could not be started|not installed|unsupported report version)/.test(msg) ? msg : 'unreadable report',
    );
  } finally {
    scratch?.dispose();
  }
}

/**
 * Re-run only snarl over an already analyzed checkout and store the report. A run that produced no
 * scores does not replace ones that are already stored; `kept` says when that happened.
 */
export async function refreshRefactorReport(db: DB, repoId: string, dir: string): Promise<{ report: RefactorReport; kept: boolean }> {
  const tests = new Set(
    (db.prepare("SELECT path FROM files WHERE repo_id=? AND json_extract(meta, '$.isTest')").all(repoId) as { path: string }[]).map((r) => r.path),
  );
  const report = await runRefactorAnalysis(dir, config.staticAnalysis, (p) => tests.has(p));
  const kept = report.status !== 'ran' && refactorReport(db, repoId)?.status === 'ran';
  // The repository may have been deleted while the tool ran.
  if (!kept && db.prepare('SELECT 1 FROM repos WHERE id=?').get(repoId)) saveRefactorReport(db, repoId, report);
  return { report, kept };
}
