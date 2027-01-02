import { log, errorDetails, withJobLogs } from '../logging/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { Architecture, JobEvent, JobStep, RepoSummary } from '@cq/shared';
import { MAX_SUGGESTED_QUESTIONS, analysisProgress, analysisStep, defaultView, isUploadUrl, UPLOAD_URL_PREFIX } from '@cq/shared';
import { config } from '../config.js';
import type { DB } from '../db/index.js';
import { clearAnalysis } from '../db/index.js';
import type { EmbeddingProvider, LLMProvider } from '../llm/index.js';
import { startReview, waitForReview } from '../agent/review.js';
import { staticArchitecture } from '../analyze/architecture.js';
import { invalidateVectors } from '../qa/retrieve.js';
import { invalidateSymbols } from '../search/symbols.js';
import { annotateComponents } from '../analyze/labels.js';
import type { ComponentLabel } from '../analyze/labels.js';
import type { RepoContext } from '../analyze/context.js';
import { analyzeInsights } from '../analyze/insights.js';
import { summarizeFiles } from '../analyze/summarize.js';
import { chunkFile } from './chunk.js';
import { indexLevel, translationFolders } from './indexing.js';
import type { IndexLevel, SkipReason } from './indexing.js';
import { parseRepoUrl, syncRepo } from './clone.js';
import { buildImportGraph, centrality, groupModules, moduleEdges, moduleOf } from './graph.js';
import type { ImportGraph } from './graph.js';
import { MANIFEST_NAMES, parseFile, parseManifest } from './parse.js';
import type { FileFacts } from './parse.js';
import { buildRefs } from './refs.js';
import type { RefRow } from './refs.js';
import { extractCode } from './code/index.js';
import type { HistoryInfo } from '../history/git.js';
import { verifyUploadedHistory } from '../history/git.js';
import { indexHistory, repoHistorySummary, storeFileHistorySummaries, llmCommitTypes } from '../history/index.js';
import { classifyCommits } from '../history/classify.js';
import { listCommits, repoStats } from '../history/commits.js';
import { repoDir } from '../paths.js';
import { scanRepo } from './scan.js';
import type { ScannedFile } from './scan.js';
import { refactorWarning, runRefactorAnalysis } from './refactor.js';
import { runStaticAnalysis } from './static/index.js';
import { saveRefactorReport, saveStaticFindings } from '../routes/queries.js';
import type { UploadResult } from './upload.js';

export const jobEvents = new EventEmitter();
jobEvents.setMaxListeners(0);

export { repoDir };

export function rowToRepo(r: any): RepoSummary {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    commit: r.commit_sha,
    status: r.status,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    fileCount: r.file_count ?? 0,
    hasSource: Boolean(r.has_source),
    currentJobId: r.current_job_id,
  };
}

const newRepoId = (name: string) => `${name.replace(/[^\w.-]+/g, '-').toLowerCase()}-${crypto.randomBytes(3).toString('hex')}`;

/** `displayName` is what the user chose to call it; without one it is named after the repository. */
export function createRepo(db: DB, input: string, displayName?: string): { repoId: string; jobId: string } {
  const parsed = parseRepoUrl(input);
  const repoId = newRepoId(parsed.name);
  const displayUrl = parsed.branch ? `${parsed.url}#${parsed.branch}` : parsed.url;
  db.prepare('INSERT INTO repos (id, name, url, status) VALUES (?, ?, ?, ?)').run(repoId, displayName ?? parsed.name, displayUrl, 'queued');
  const jobId = enqueue(db, repoId, 'full');
  return { repoId, jobId };
}

/**
 * Create a repository from an uploaded ZIP or folder: `fill` writes the source tree into the new
 * checkout directory, then analysis is queued. It is called `displayName` if given, else a cleaned-up `name`. Uploads have no remote; they have history if they included `.git`.
 */
export async function createUploadRepo(
  db: DB,
  name: string,
  source: string,
  fill: (dir: string) => Promise<UploadResult>,
  displayName?: string,
): Promise<{ repoId: string; jobId: string; files: number; warnings: string[] }> {
  const clean =
    name
      .replace(/[^\w.-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 80) || 'upload';
  const repoId = newRepoId(clean);
  const dir = repoDir(repoId);
  let result: UploadResult;
  try {
    result = await fill(dir);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  db.prepare('INSERT INTO repos (id, name, url, status) VALUES (?, ?, ?, ?)').run(
    repoId,
    displayName ?? clean,
    `${UPLOAD_URL_PREFIX}${source.slice(0, 200)}`,
    'queued',
  );
  log('info', 'upload.extracted', { repoId, files: result.files, mb: Math.round(result.bytes / 1024 / 1024), warningCount: result.warnings.length });
  return { repoId, jobId: enqueue(db, repoId, 'full'), files: result.files, warnings: result.warnings };
}

// ---------- simple sequential job queue ----------

/**
 * 'update' (Pull latest) redoes only what the changed files need: nothing when no file changed, and
 * with few changes the diagram labels, insights and code review are kept (see planAnalysis).
 * 'full' redoes every step. Without a usable previous analysis, 'update' runs in full.
 */
export type AnalysisMode = 'full' | 'update';

const queue: { jobId: string; repoId: string; mode: AnalysisMode }[] = [];
let running = false;
let deps: { db: DB; llm: LLMProvider; embeddings: EmbeddingProvider | null } | null = null;

export function initJobs(db: DB, llm: LLMProvider, embeddings: EmbeddingProvider | null) {
  deps = { db, llm, embeddings };
  // Jobs interrupted by a restart are marked failed.
  db.prepare(`UPDATE jobs SET status='failed', error='Interrupted by server restart' WHERE status IN ('queued','running')`).run();
  const interrupted = `coalesce(warnings || char(10), '') || 'Background code review interrupted by server restart'`;
  db.prepare(`UPDATE repos SET status='ready', error=${interrupted}, warnings=${interrupted} WHERE status='enriching'`).run();
  db.prepare(`UPDATE repos SET status='failed', error='Interrupted by server restart' WHERE status IN ('queued','running')`).run();
}

export function enqueue(db: DB, repoId: string, mode: AnalysisMode = 'update'): string {
  const jobId = crypto.randomUUID();
  db.prepare('INSERT INTO jobs (id, repo_id, mode, stage, status) VALUES (?, ?, ?, ?, ?)').run(jobId, repoId, mode, 'queued', 'queued');
  db.prepare(`UPDATE repos SET status='queued', error=NULL, current_job_id=?, updated_at=datetime('now') WHERE id=?`).run(jobId, repoId);
  queue.push({ jobId, repoId, mode });
  void drain();
  return jobId;
}

async function drain() {
  if (running || !deps) return;
  running = true;
  try {
    while (queue.length) {
      const { jobId, repoId, mode } = queue.shift()!;
      await runJob(deps.db, deps.llm, deps.embeddings, jobId, repoId, mode);
    }
  } finally {
    running = false;
  }
}

/** When a job's step started, how long it took once it ended, and what it found (stored in `jobs.steps`). */
interface StepTime {
  id: string;
  startedAt: number;
  ms: number | null;
  found?: string;
}

/** Elapsed times rather than timestamps, so the browser's clock does not matter. */
const toJobSteps = (steps: StepTime[]): JobStep[] =>
  steps.map((s) => ({ id: s.id, ms: s.ms ?? Math.max(0, Date.now() - s.startedAt), running: s.ms === null, found: s.found }));

/** The last event of each running job: the row is written less often, so its message can be behind. */
const latest = new Map<string, JobEvent>();

/** A job's current state, for a client that connects part-way through. */
export function jobState(db: DB, jobId: string): JobEvent | null {
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId) as any;
  if (!job) return null;
  const done = job.status === 'done' || job.status === 'failed';
  // A step still open on a finished job was cut off by a restart: how long it ran is not known.
  const steps = toJobSteps(JSON.parse(job.steps)).map((s) => (done && s.running ? { ...s, ms: 0, running: false, interrupted: true } : s));
  const { stage, message, progress } = latest.get(jobId) ?? (job as JobEvent);
  return { jobId, mode: job.mode, stage, message, progress, steps, done, error: job.error ?? undefined };
}

function emitter(db: DB, jobId: string, mode: AnalysisMode) {
  const steps: StepTime[] = [];
  let last = 0;
  let lastStage = '';
  let stageStarted = Date.now();
  return (stage: string, message: string, progress: number, extra: Partial<JobEvent> & { found?: string } = {}) => {
    const { found, ...fields } = extra;
    const now = Date.now();
    const step = analysisStep(stage);
    const open = steps.at(-1);
    if (open?.id !== step) {
      if (open && open.ms === null) open.ms = now - open.startedAt;
      if (step) steps.push({ id: step, startedAt: now, ms: null });
    }
    if (found && step) steps.at(-1)!.found = found;
    const ev: JobEvent = { jobId, mode, stage, message, progress: Math.max(0, Math.min(1, progress)), steps: toJobSteps(steps), ...fields };
    if (stage !== lastStage) {
      // A stage only ends in failure when the next event is the job's 'failed' event, so the outcome of
      // `lastStage` is decided by the incoming `stage`.
      if (lastStage)
        log('info', 'analysis.stage.finished', { stage: lastStage, durationMs: now - stageStarted, outcome: stage === 'failed' ? 'failed' : 'completed' });
      log('info', 'analysis.stage.started', { stage, progress: ev.progress });
      stageStarted = now;
    }
    if (stage !== lastStage || now - last > 250 || found || extra.done || extra.error) {
      lastStage = stage;
      last = now;
      db.prepare(`UPDATE jobs SET stage=?, message=?, progress=?, steps=?, updated_at=datetime('now') WHERE id=?`).run(
        stage,
        message,
        ev.progress,
        JSON.stringify(steps),
        jobId,
      );
    }
    if (ev.done) latest.delete(jobId);
    else latest.set(jobId, ev);
    jobEvents.emit(jobId, ev);
  };
}

export async function runJob(db: DB, llm: LLMProvider, embeddings: EmbeddingProvider | null, jobId: string, repoId: string, mode: AnalysisMode = 'full') {
  return withJobLogs(jobId, repoId, () => executeJob(db, llm, embeddings, jobId, repoId, mode));
}

type Emit = ReturnType<typeof emitter>;

interface Source {
  dir: string;
  commit: string | null;
  history: HistoryInfo | null;
}

/** Uploaded source is analyzed where it was extracted; there is nothing to fetch. */
async function useUploadedSource(repo: { url: string }, repoId: string, emit: Emit, warnings: string[]): Promise<Source> {
  const dir = repoDir(repoId);
  if (!fs.existsSync(dir)) throw new Error('The uploaded files are missing on the server; upload the project again.');
  emit('clone', `Using uploaded files (${repo.url.slice(UPLOAD_URL_PREFIX.length)})`, analysisProgress('clone'));
  // A history that came with the upload is checked on every analysis (it is kept for re-analysis).
  const uploaded = await verifyUploadedHistory(dir, { depth: config.ingest.historyDepth, maxMb: config.ingest.maxHistoryMb });
  if (uploaded.warning) warnings.push(uploaded.warning);
  return { dir, commit: null, history: uploaded.history };
}

/** Re-analysis fetches into the existing checkout when there is one; otherwise it clones. */
async function cloneOrUpdateSource(repo: { url: string }, repoId: string, emit: Emit, warnings: string[]): Promise<Source> {
  const dir = repoDir(repoId);
  const hasCheckout = fs.existsSync(path.join(dir, '.git'));
  emit('clone', `${hasCheckout ? 'Updating' : 'Cloning'} ${repo.url}`, analysisProgress('clone'));
  const synced = await syncRepo(parseRepoUrl(repo.url), dir);
  log('info', 'analysis.checkout.ready', { updated: synced.updated });
  warnings.push(...synced.warnings);
  if (synced.warnings.length) log('warn', 'analysis.clone.warnings', { count: synced.warnings.length });
  return { dir, commit: synced.commit, history: synced.history };
}

/** Get the source into the checkout: the uploaded files, or a clone or update of the repository. */
const fetchSource = (repo: { url: string }, repoId: string, emit: Emit, warnings: string[]): Promise<Source> =>
  (isUploadUrl(repo.url) ? useUploadedSource : cloneOrUpdateSource)(repo, repoId, emit, warnings);

/** Detailed LLM failures are logged at their source; only the kind of warning is logged here, never raw response data. */
const WARNING_TYPE =
  /^(insights_(?:architecture|onboarding|security|api)|agent run failed|Embeddings failed|History indexing failed|Code review|Static analysis: [\w-]+ (?:failed|partly failed|did not run))/;

function logWarning(w: string) {
  log('warn', 'analysis.warning', { stage: 'analysis', warningType: WARNING_TYPE.exec(w)?.[0] ?? 'analysis warning' });
}

/** The results can be used; the code review carries on in the background. */
function markEnriching(db: DB, repoId: string, warnings: string[], emit: Emit) {
  // The warnings so far are stored now, in case a restart interrupts the review.
  db.prepare("UPDATE repos SET status='enriching', warnings=?, updated_at=datetime('now') WHERE id=?").run(warningNote(warnings), repoId);
  emit('review', 'Results available; reviewing the code in the background', analysisProgress('review'));
}

const MAX_NOTED_WARNINGS = 50;

/** The warnings as stored in `repos.error` and listed in the UI: one per line, repeats counted ("… (×3)"). */
export function warningNote(warnings: string[]): string | null {
  const counts = new Map<string, number>();
  for (const w of warnings) {
    const line = w.replace(/\s+/g, ' ').trim();
    if (line) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const lines = [...counts].map(([line, n]) => (n > 1 ? `${line} (×${n})` : line));
  const more = lines.length - MAX_NOTED_WARNINGS;
  if (more > 0) lines.splice(MAX_NOTED_WARNINGS, more, `${more} more not listed`);
  return lines.join('\n') || null;
}

/** Warnings about results a partial update keeps: the insights and the code review. The rest is redone. */
const ABOUT_KEPT_RESULTS = /^(insights_\w+:|Code review|Background code review)/;
/** About fetching the code that one time, so never carried over. */
const ABOUT_THE_FETCH = /^Could not update the existing checkout/;

/** The previous analysis's warnings that still hold, because the results they are about were kept. */
function keptWarnings(previous: string | null, plan: AnalysisPlan, current: string[]): string[] {
  if (plan === 'full' || !previous) return [];
  const now = new Set((warningNote(current) ?? '').split('\n'));
  return previous.split('\n').filter((w) => !now.has(w) && !ABOUT_THE_FETCH.test(w) && (plan === 'unchanged' || ABOUT_KEPT_RESULTS.test(w)));
}

function finishJob(db: DB, jobId: string, repoId: string, warnings: string[], plan: AnalysisPlan, started: number, emit: Emit) {
  const readyMessage = plan === 'unchanged' ? 'Already up to date' : 'Ready';
  const previous = db.prepare('SELECT warnings FROM repos WHERE id=?').get(repoId) as { warnings: string | null } | undefined;
  const note = warningNote([...keptWarnings(previous?.warnings ?? null, plan, warnings), ...warnings]);
  db.prepare(`UPDATE repos SET status='ready', error=?, warnings=?, updated_at=datetime('now') WHERE id=?`).run(note, note, repoId);
  db.prepare(`UPDATE jobs SET status='done', progress=1 WHERE id=?`).run(jobId);
  log('info', 'analysis.job.completed', { durationMs: Date.now() - started, warningCount: warnings.length });
  emit('done', warnings.length ? `${readyMessage} (with ${warnings.length} warning(s))` : readyMessage, 1, { done: true });
}

/**
 * Finishing after the background review failed. The synchronous catch in executeJob no longer covers this,
 * so leave a final status here: the results are usable ('ready'), and the job is marked failed with the reason.
 */
function recoverFromFinishFailure(db: DB, jobId: string, repoId: string, err: unknown, emit: Emit) {
  log('error', 'analysis.finish.failed', errorDetails(err));
  const msg = `Finishing the analysis failed: ${(err as Error)?.message ?? String(err)}`;
  db.prepare(`UPDATE repos SET status='ready', error=?, updated_at=datetime('now') WHERE id=? AND status='enriching'`).run(msg, repoId);
  db.prepare(`UPDATE jobs SET status='failed', error=? WHERE id=?`).run(msg, jobId);
  emit('failed', msg, 1, { done: true, error: msg });
}

function failJob(db: DB, jobId: string, repoId: string, err: unknown, started: number, emit: Emit) {
  const msg = (err as Error).message || String(err);
  log('error', 'analysis.job.failed', { durationMs: Date.now() - started, ...errorDetails(err) });
  db.prepare(`UPDATE repos SET status='failed', error=?, updated_at=datetime('now') WHERE id=?`).run(msg, repoId);
  db.prepare(`UPDATE jobs SET status='failed', error=? WHERE id=?`).run(msg, jobId);
  emit('failed', msg, 1, { done: true, error: msg });
}

function sourceFound(url: string, before: string | null, commit: string | null): string {
  if (isUploadUrl(url)) return `Using the uploaded files (${url.slice(UPLOAD_URL_PREFIX.length)})`;
  if (!commit) return 'Downloaded the code';
  const short = commit.slice(0, 8);
  if (before === commit) return `Already at the latest commit (${short})`;
  return before ? `Updated from commit ${before.slice(0, 8)} to ${short}` : `Downloaded commit ${short}`;
}

async function executeJob(db: DB, llm: LLMProvider, embeddings: EmbeddingProvider | null, jobId: string, repoId: string, mode: AnalysisMode) {
  const started = Date.now();
  log('info', 'analysis.job.started', { provider: llm.name, model: llm.model, mode });
  const emit = emitter(db, jobId, mode);
  const repo = db.prepare('SELECT * FROM repos WHERE id=?').get(repoId) as any;
  if (!repo) return;
  db.prepare(`UPDATE jobs SET status='running' WHERE id=?`).run(jobId);
  db.prepare(`UPDATE repos SET status='running', updated_at=datetime('now') WHERE id=?`).run(repoId);
  const warnings: string[] = [];
  let review: Promise<void> | null = null;
  try {
    const previousCommit: string | null = repo.commit_sha ?? null;
    const { dir, commit, history } = await fetchSource(repo, repoId, emit, warnings);
    db.prepare('UPDATE repos SET commit_sha=?, has_source=1 WHERE id=?').run(commit, repoId);
    const got = sourceFound(repo.url, previousCommit, commit);
    emit('clone', got, analysisProgress('clone', 1), { found: got });
    const result = await analyzeDirectory(
      db,
      llm,
      embeddings,
      repoId,
      dir,
      (stage, msg, p, found) => emit(stage, msg, p, { found }),
      (w) => {
        warnings.push(w);
        logWarning(w);
      },
      history,
      () => markEnriching(db, repoId, warnings, emit),
      (r) => {
        review = r;
      },
      { mode, sameCommit: commit === previousCommit },
    );
    const finish = () => finishJob(db, jobId, repoId, warnings, result.plan, started, emit);
    // The background review runs outside the job queue, so other repositories are not held up.
    // The repo stays 'enriching' (re-analysis is refused) until it finishes.
    const pending = review as Promise<void> | null; // assigned by the callback above
    if (pending) void settleAfterReview(pending, finish, (err) => recoverFromFinishFailure(db, jobId, repoId, err, emit));
    else finish();
  } catch (err) {
    failJob(db, jobId, repoId, err, started, emit);
  }
}

/**
 * Run `finish` once the background review settles. If `finish` throws, `recover` runs so the
 * repo and job still end in a final status; a failure in `recover` itself is only logged.
 */
export async function settleAfterReview(review: Promise<void>, finish: () => void, recover: (err: unknown) => void): Promise<void> {
  try {
    await review;
    finish();
  } catch (err) {
    try {
      recover(err);
    } catch (again) {
      log('error', 'analysis.recover.failed', errorDetails(again));
    }
  }
}

const SKIP_LABEL: Record<SkipReason, string> = { snapshot: 'test snapshots', translation: 'translations', generated: 'generated', data: 'data files' };

/** `found`: what the step found or did, shown under it once it is done. */
type Progress = (stage: string, message: string, fraction?: number, found?: string) => void;

/** Report what a step found; it is also the step's last message. */
const reportFound = (progress: Progress, stage: string, found: string, fraction = 1) => progress(stage, found, fraction, found);

/** "1 file", "1,204 files" */
const plural = (n: number, noun: string) => `${n.toLocaleString('en')} ${noun}${n === 1 ? '' : 's'}`;
type Warn = (message: string) => void;

/** Everything read from the checkout before anything is stored. */
interface ParsedRepo {
  files: ScannedFile[];
  facts: Map<string, FileFacts>;
  deps: ReturnType<typeof parseManifest>;
  graph: ImportGraph;
  refs: RefRow[];
}

/** Scan, parse (regex, then real parsers), build the import graph and resolve references. */
function scanStage(dir: string, progress: Progress): ScannedFile[] {
  progress('scan', 'Scanning files', 0.0);
  const files = scanRepo(dir, { maxFileBytes: config.ingest.maxFileBytes, maxFiles: config.ingest.maxRepoFiles });
  if (!files.length) throw new Error('No readable source files found in the repository');
  return files;
}

/**
 * How much of the analysis to redo:
 * - 'full': every step (asked for, or no usable previous analysis, or many files changed);
 * - 'partial': few files changed: the index, static analysis and summaries are rebuilt (unchanged
 *   summaries and embeddings are reused as always), the diagram labels, insights and review are kept;
 * - 'unchanged': same commit and same files: nothing to redo.
 * A previous analysis is usable when it got as far as saving the diagram and insights, and its index
 * was built here: an imported repo has the stored hashes but not the parse results (`files.meta`).
 */
export type AnalysisPlan = 'full' | 'partial' | 'unchanged';

function planAnalysis(
  db: DB,
  repoId: string,
  files: ScannedFile[],
  opts: { mode: AnalysisMode; sameCommit: boolean },
): { plan: AnalysisPlan; changed: string[] } {
  if (opts.mode === 'full') return { plan: 'full', changed: [] };
  const count = (table: string) => (db.prepare(`SELECT count(*) n FROM ${table} WHERE repo_id=?`).get(repoId) as { n: number }).n;
  if (!count('components') || !count('insights')) return { plan: 'full', changed: [] };
  if (db.prepare('SELECT 1 FROM files WHERE repo_id=? AND meta IS NULL LIMIT 1').get(repoId)) return { plan: 'full', changed: [] };
  const before = new Map(
    (db.prepare('SELECT path, hash FROM files WHERE repo_id=?').all(repoId) as { path: string; hash: string | null }[]).map((r) => [r.path, r.hash]),
  );
  if (!before.size) return { plan: 'full', changed: [] };
  const changed = files.filter((f) => before.get(f.path) !== f.hash).map((f) => f.path);
  const present = new Set(files.map((f) => f.path));
  for (const p of before.keys()) if (!present.has(p)) changed.push(p);
  if (!changed.length && opts.sameCommit) return { plan: 'unchanged', changed };
  return { plan: changed.length <= config.ingest.incrementalMaxChangedFiles ? 'partial' : 'full', changed };
}

async function parseRepo(files: ScannedFile[], progress: Progress, warn: Warn): Promise<ParsedRepo> {
  progress('parse', `Parsing ${files.length} files`, 0);
  const facts = new Map<string, FileFacts>();
  for (const f of files) facts.set(f.path, parseFile(f.path, f.lang, f.content));
  // Real parsers (TypeScript compiler, tree-sitter) replace the regex definitions and imports.
  progress('parse', 'Parsing definitions and imports', 0.3);
  const code = await extractCode(files, facts, config.code);
  const manifestFiles = new Map<string, string>();
  const deps = files
    .filter((f) => MANIFEST_NAMES.test(f.path))
    .flatMap((f) => {
      manifestFiles.set(f.path, f.content);
      return parseManifest(f.path, f.content);
    });
  const tsconfigs = new Map(files.filter((f) => /(^|\/)[tj]sconfig[\w.-]*\.json$/.test(f.path)).map((f) => [f.path, f.content]));
  const graph = buildImportGraph(files, facts, manifestFiles, tsconfigs);
  progress('parse', 'Resolving references and calls', 0.6);
  const refs = await buildRefs(files, facts, graph, code);
  for (const n of code.notes) {
    log('info', 'analysis.code.note', { note: n });
    if (/failed/.test(n)) warn(n);
  }
  log('info', 'analysis.refs', { refs: refs.length, parsed: code.facts.size, byConfidence: countBy(refs.map((r) => r.confidence)) });
  const all = [...facts.values()];
  const routes = all.reduce((n, f) => n + f.routes.length, 0);
  // Inline route handlers are stored as symbols too; they are counted as routes.
  const definitions = all.reduce((n, f) => n + f.symbols.filter((s) => s.kind !== 'route').length, 0);
  const links = graph.edges.length;
  reportFound(progress, 'parse', `Found ${plural(definitions, 'definition')}, ${plural(links, 'import')} between files and ${plural(routes, 'route')}`);
  return { files, facts, deps, graph, refs };
}

/** The shared context the LLM and heuristic analysis steps read from. */
function buildRepoContext(repoName: string, parsed: ParsedRepo, llm: LLMProvider, warn: Warn): RepoContext {
  const { files, facts, deps, graph } = parsed;
  const groups = groupModules(files);
  const fileToModule = moduleOf(groups);
  const readmeFile = files.find((f) => /^readme(\.\w+)?$/i.test(f.path)) ?? files.find((f) => /(^|\/)readme(\.\w+)?$/i.test(f.path));
  return {
    repoName,
    files,
    fileByPath: new Map(files.map((f) => [f.path, f])),
    facts,
    deps,
    graph,
    groups,
    fileToModule,
    moduleEdges: moduleEdges(graph.edges, fileToModule),
    centrality: centrality(graph.edges),
    readme: readmeFile?.content ?? null,
    summaries: new Map(),
    llm,
    warn,
    progress: () => undefined,
  };
}

/** Built-in patterns plus any configured external tools (semgrep, gitleaks, ...), and the refactoring scores. */
async function runStaticStage(dir: string, ctx: RepoContext, progress: Progress, warn: Warn) {
  progress('static', 'Checking for risky code', 0);
  let scoring = true;
  const [staticResult, refactor] = await Promise.all([
    runStaticAnalysis(dir, ctx.files, ctx.facts, config.staticAnalysis, warn, (m, f) => progress('static', m, f)).then((r) => {
      if (scoring) progress('static', 'Scoring code health', 1);
      return r;
    }),
    runRefactorAnalysis(dir, config.staticAnalysis, (p) => Boolean(ctx.facts.get(p)?.isTest)).finally(() => (scoring = false)),
  ]);
  const refactorProblem = refactorWarning(refactor, config.staticAnalysis.tools);
  if (refactorProblem) warn(refactorProblem);
  ctx.staticFindings = staticResult.findings;
  log('info', 'analysis.static', { findings: staticResult.findings.length, runs: staticResult.runs.map((r) => `${r.tool}:${r.status}`) });
  const ran = staticResult.runs.filter((r) => r.status === 'ran').map((r) => (r.tool === 'patterns' ? 'built-in patterns' : r.tool));
  reportFound(progress, 'static', `Found ${plural(staticResult.findings.length, 'issue')} (${ran.join(', ')})`);
  return { staticResult, refactor };
}

const chunkKey = (p: string, content: string) => crypto.createHash('sha1').update(`${p}\n${content}`).digest('hex');

/** What the previous analysis of this repo left behind that re-analysis can reuse. */
interface PreviousAnalysis {
  /** File summaries, reused when the file content hash is unchanged. */
  summaries: Map<string, { hash: string; summary: string }>;
  /** LLM-assigned commit types: clearAnalysis empties `commits`, so they are read first. */
  commitTypes: Map<string, string>;
  /** Embeddings by chunk text, for the same embedding model only. */
  vectors: Map<string, Buffer>;
  embeddingModel: string | null;
  /** Component labels by id, kept by a partial update. */
  labels: Map<string, ComponentLabel>;
  /** Insights and suggested questions, kept by a partial update. */
  insights: Parameters<typeof saveAnalysis>[3];
  questions: Parameters<typeof saveAnalysis>[4];
}

/**
 * Embeddings of chunks whose text is unchanged are reused (same embedding model only), so
 * re-analysis only embeds what changed. Vectors stored before the model was recorded are not
 * reused: the model may have changed since, and reusing would record them as the current one.
 * The first re-analysis after upgrading embeds them again, with the model recorded.
 */
function readPreviousAnalysis(db: DB, repoId: string, embeddings: EmbeddingProvider | null): PreviousAnalysis {
  const summaries = new Map<string, { hash: string; summary: string }>();
  for (const r of db.prepare('SELECT path, summary, summary_hash FROM files WHERE repo_id=? AND summary_hash IS NOT NULL').all(repoId) as any[]) {
    summaries.set(r.path, { hash: r.summary_hash, summary: r.summary });
  }
  const commitTypes = llmCommitTypes(db, repoId);
  const embeddingModel = embeddings ? `${embeddings.name}:${embeddings.model}` : null;
  const vectors = new Map<string, Buffer>();
  if (embeddingModel) {
    for (const r of db
      .prepare('SELECT path, content, embedding FROM chunks WHERE repo_id=? AND embedding IS NOT NULL AND embedding_model=?')
      .iterate(repoId, embeddingModel) as Iterable<{ path: string; content: string; embedding: Buffer }>) {
      vectors.set(chunkKey(r.path, r.content), r.embedding);
    }
  }
  const labels = new Map<string, ComponentLabel>();
  for (const r of db
    .prepare(`SELECT id, json_extract(extra, '$.label') AS label, json_extract(extra, '$.summary') AS summary FROM components WHERE repo_id=?`)
    .all(repoId) as { id: string; label: string | null; summary: string | null }[]) {
    if (r.summary) labels.set(r.id, { label: r.label ?? undefined, summary: r.summary });
  }
  const insights = (
    db.prepare('SELECT category, kind, title, body_md, severity, refs FROM insights WHERE repo_id=? ORDER BY position').all(repoId) as any[]
  ).map((i) => ({
    category: i.category,
    kind: i.kind,
    title: i.title,
    bodyMd: i.body_md,
    severity: i.severity ?? undefined,
    refs: JSON.parse(i.refs ?? '[]'),
  }));
  const questions = db.prepare('SELECT category, question FROM suggested_questions WHERE repo_id=? ORDER BY rowid').all(repoId) as {
    category: string;
    question: string;
  }[];
  return { summaries, commitTypes, vectors, embeddingModel, labels, insights, questions };
}

/** What storing the search index found out, for the log, the progress message and embedding. */
interface IndexStats {
  /** Chunks to embed: new or changed text in fully indexed files. */
  toEmbed: { id: number; text: string }[];
  reusedVectors: number;
  skipped: Map<SkipReason, number>;
  keywordOnly: number;
}

function prepareIndexStatements(db: DB) {
  return {
    file: db.prepare(
      `INSERT INTO files (repo_id, path, lang, size, hash, lines, meta) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_id, path) DO UPDATE SET lang=excluded.lang, size=excluded.size, hash=excluded.hash, lines=excluded.lines, meta=excluded.meta`,
    ),
    edge: db.prepare('INSERT OR IGNORE INTO file_edges (repo_id, src, dst, kind, line) VALUES (?, ?, ?, ?, ?)'),
    symbol: db.prepare('INSERT INTO symbols (repo_id, path, name, kind, line, exported, end_line, parent, signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    ref: db.prepare(
      'INSERT INTO refs (repo_id, name, path, line, kind, from_symbol, target_path, target_line, confidence, from_line, target_symbol) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    chunk: db.prepare(
      'INSERT INTO chunks (repo_id, path, start_line, end_line, content, embedding, embedding_model, searchable) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
  };
}

/** What storing the files shares: statements, the previous analysis to reuse, and the running stats. */
interface IndexWriter {
  stmts: ReturnType<typeof prepareIndexStatements>;
  repoId: string;
  previous: PreviousAnalysis;
  catalogFolders: Set<string>;
  stats: IndexStats;
}

/** Store one file with its symbols and chunks. */
function storeFile(w: IndexWriter, f: ScannedFile, fx: FileFacts, module: string | undefined) {
  const { stmts, repoId, catalogFolders, stats } = w;
  const meta = { routes: fx.routes, security: fx.security, infra: fx.infra, env: fx.envVars, isEntry: fx.isEntry, isTest: fx.isTest, module };
  stmts.file.run(repoId, f.path, f.lang, f.size, f.hash, f.lines, JSON.stringify(meta));
  for (const s of fx.symbols)
    stmts.symbol.run(repoId, f.path, s.name, s.kind, s.line, s.exported ? 1 : 0, s.endLine ?? s.line, s.parent ?? null, s.signature ?? null);
  // Snapshots, other-language translations and generated or data files stay out of search;
  // tests are searchable by keyword but not embedded.
  // Left-out files are still stored (not searchable) so they can be read, grepped and exported.
  const { level, reason } = indexLevel(f.path, f.content, fx.isTest, catalogFolders);
  if (level === 'skip') stats.skipped.set(reason!, (stats.skipped.get(reason!) ?? 0) + 1);
  if (level === 'keyword') stats.keywordOnly++;
  storeChunks(w, f, level);
}

function storeChunks(w: IndexWriter, f: ScannedFile, level: IndexLevel) {
  const { stmts, repoId, previous, stats } = w;
  for (const c of chunkFile(f.path, f.content)) {
    const reuse = level === 'full' && previous.embeddingModel ? previous.vectors.get(chunkKey(c.path, c.content)) : undefined;
    const info = stmts.chunk.run(
      repoId,
      c.path,
      c.startLine,
      c.endLine,
      c.content,
      reuse ?? null,
      reuse ? previous.embeddingModel : null,
      level === 'skip' ? 0 : 1,
    );
    if (reuse) stats.reusedVectors++;
    else if (level === 'full') stats.toEmbed.push({ id: Number(info.lastInsertRowid), text: `${c.path}\n${c.content}` });
  }
}

/** Replace the stored files, symbols, chunks, import edges and references with this analysis. */
function storeIndex(db: DB, repoId: string, parsed: ParsedRepo, fileToModule: Map<string, string>, previous: PreviousAnalysis): IndexStats {
  const { files, facts, graph, refs } = parsed;
  clearAnalysis(db, repoId);
  const stmts = prepareIndexStatements(db);
  const stats: IndexStats = { toEmbed: [], reusedVectors: 0, skipped: new Map(), keywordOnly: 0 };
  const writer: IndexWriter = { stmts, repoId, previous, catalogFolders: translationFolders(files.map((f) => f.path)), stats };
  db.transaction(() => {
    const present = new Set(files.map((f) => f.path));
    for (const r of db.prepare('SELECT path FROM files WHERE repo_id=?').all(repoId) as { path: string }[]) {
      if (!present.has(r.path)) db.prepare('DELETE FROM files WHERE repo_id=? AND path=?').run(repoId, r.path);
    }
    for (const f of files) storeFile(writer, f, facts.get(f.path)!, fileToModule.get(f.path));
    for (const e of graph.edges) stmts.edge.run(repoId, e.from, e.to, e.kind, e.line);
    for (const r of refs)
      stmts.ref.run(repoId, r.name, r.path, r.line, r.kind, r.fromSymbol, r.targetPath, r.targetLine, r.confidence, r.fromLine, r.targetSymbol);
    for (const [f, pkgs] of graph.external) for (const p of pkgs) stmts.edge.run(repoId, f, `pkg:${p}`, 'package', null);
  })();
  return stats;
}

/** `meaning`: the files can be searched by meaning (embeddings) as well as by keyword. */
function indexedText(stats: IndexStats, fileCount: number, meaning: boolean): string {
  const left = [...stats.skipped.values()].reduce((a, b) => a + b, 0);
  const why = [...stats.skipped].map(([r, n]) => `${n} ${SKIP_LABEL[r]}`).join(', ');
  return `Indexed ${plural(fileCount - left, 'file')} for search${meaning ? ' by keyword and meaning' : ''}${left ? `; left out ${left} (${why})` : ''}`;
}

function reportIndexed(stats: IndexStats, fileCount: number, willEmbed: boolean, progress: Progress) {
  log('info', 'analysis.index', {
    files: fileCount,
    keywordOnly: stats.keywordOnly,
    skipped: Object.fromEntries(stats.skipped),
    reusedVectors: stats.reusedVectors,
    toEmbed: willEmbed ? stats.toEmbed.length : 0,
  });
  // Everything may be embedded already, from the previous analysis.
  reportFound(progress, 'index', indexedText(stats, fileCount, !stats.toEmbed.length && stats.reusedVectors > 0), 0.5);
}

/** Embed the new or changed chunks in batches. A failure leaves keyword search only. */
async function embedChunks(db: DB, embeddings: EmbeddingProvider, model: string | null, stats: IndexStats, fileCount: number, progress: Progress, warn: Warn) {
  const { toEmbed, reusedVectors } = stats;
  progress('embed', `Preparing search by meaning: 0 of ${toEmbed.length} passages${reusedVectors ? ` (${reusedVectors} reused)` : ''}`, 0.5);
  try {
    const upd = db.prepare('UPDATE chunks SET embedding=?, embedding_model=? WHERE id=?');
    for (let i = 0; i < toEmbed.length; i += 256) {
      const slice = toEmbed.slice(i, i + 256);
      const vecs = await embeddings.embed(slice.map((c) => c.text));
      db.transaction(() => slice.forEach((c, j) => upd.run(Buffer.from(vecs[j].buffer), model, c.id)))();
      progress(
        'embed',
        `Preparing search by meaning: ${Math.min(i + 256, toEmbed.length)} of ${toEmbed.length} passages`,
        0.5 + 0.5 * (Math.min(i + 256, toEmbed.length) / toEmbed.length),
      );
    }
    reportFound(progress, 'embed', indexedText(stats, fileCount, true));
  } catch (err) {
    log('warn', 'analysis.embeddings.failed', errorDetails(err));
    warn(`Embeddings failed (${(err as Error).message}); keyword search only`);
  }
}

async function indexHistoryStage(db: DB, repoId: string, dir: string, history: HistoryInfo, commitTypes: Map<string, string>, progress: Progress, warn: Warn) {
  progress('history', 'Reading commits', 0);
  try {
    const { commits } = await indexHistory(db, repoId, dir, history, config.ingest.historyIndexCommits, commitTypes);
    storeFileHistorySummaries(db, repoId);
    reportFound(progress, 'history', `Read ${plural(commits, 'commit')}`);
  } catch (err) {
    log('warn', 'analysis.history.failed', errorDetails(err));
    warn(`History indexing failed: ${(err as Error).message}`);
    reportFound(progress, 'history', 'The git history could not be read');
  }
}

/** Per-file summaries (reusing unchanged ones), with commit types for unmatched messages alongside. */
async function summarizeStage(db: DB, repoId: string, ctx: RepoContext, previous: PreviousAnalysis, progress: Progress, warn: Warn) {
  progress('summarize', 'Summarizing key files', 0);
  ctx.progress = (m, p) => progress('summarize', m, p);
  const [fromModel] = await Promise.all([
    summarizeFiles(ctx, { max: config.ingest.maxLlmFiles, concurrency: config.llm.concurrency, cached: previous.summaries }),
    classifyCommits(db, ctx.llm, repoId, { concurrency: config.llm.concurrency, warn }).catch((err) => {
      log('warn', 'analysis.commit_types.failed', errorDetails(err));
      return 0;
    }),
  ]);
  const updSummary = db.prepare('UPDATE files SET summary=?, summary_hash=? WHERE repo_id=? AND path=?');
  db.transaction(() => {
    for (const f of ctx.files) {
      const s = ctx.summaries.get(f.path) ?? null;
      updSummary.run(s, fromModel.has(f.path) ? f.hash : null, repoId, f.path);
    }
  })();
  const reused = ctx.files.filter((f) => fromModel.has(f.path) && previous.summaries.get(f.path)?.hash === f.hash).length;
  reportFound(
    progress,
    'summarize',
    fromModel.size
      ? `Summarized ${plural(fromModel.size, 'key file')} with the AI model${reused ? ` (${reused.toLocaleString('en')} unchanged, reused)` : ''}`
      : `Summarized ${plural(ctx.files.length, 'file')} from the code structure, without an AI model`,
  );
}

/** The static diagram with readable labels, then the insights and suggested questions; saves all of it. */
async function architectureStage(
  db: DB,
  repoId: string,
  ctx: RepoContext,
  progress: Progress,
  previous: PreviousAnalysis,
  plan: { plan: AnalysisPlan; changed: string[] },
): Promise<Architecture> {
  const partial = plan.plan === 'partial';
  ctx.repo = { stats: repoStats(db, repoId), recent: listCommits(db, repoId, { limit: 40 }).commits };
  // The diagram itself is static and always rebuilt; a partial update keeps the labels it already has.
  const { architecture: staticArch, owner: fileComp } = staticArchitecture(ctx);
  // Readable labels for the static components (names and structure stay as found in the code).
  progress('insights', 'Naming the main parts of the code', 0);
  ctx.progress = (m) => progress('insights', m, 0);
  const arch = await annotateComponents(ctx, staticArch, config.llm.concurrency, partial ? previous.labels : undefined);

  let insights: Parameters<typeof saveAnalysis>[3];
  let questions: Parameters<typeof saveAnalysis>[4];
  if (partial) {
    // References to files that are gone are dropped; the rest of each insight is kept as written.
    const present = new Set(ctx.files.map((f) => f.path));
    insights = previous.insights.map((i) => ({ ...i, refs: (i.refs as { path?: string }[]).filter((r) => r.path && present.has(r.path)) }));
    // Analyses from before the limit stored more questions per category.
    const perCategory = new Map<string, number>();
    questions = previous.questions.filter((q) => {
      const n = (perCategory.get(q.category) ?? 0) + 1;
      perCategory.set(q.category, n);
      return n <= MAX_SUGGESTED_QUESTIONS;
    });
    reportFound(progress, 'insights', `Kept the previous ${plural(insights.length, 'insight')} and ${plural(questions.length, 'suggested question')}`);
  } else {
    progress('insights', 'Writing onboarding, security, API and other insights', 0);
    // Only the repository write-up uses these.
    ctx.repo = { stats: repoStats(db, repoId), recent: listCommits(db, repoId, { limit: 40 }).commits };
    ctx.progress = (m, p) => progress('insights', m, p);
    ({ insights, questions } = await analyzeInsights(ctx, defaultView(arch)));
    reportFound(progress, 'insights', `Wrote ${plural(insights.length, 'insight')} and ${plural(questions.length, 'suggested question')}`);
  }

  progress('store', 'Saving', 0);
  saveAnalysis(db, repoId, arch, insights, questions);
  const updMeta = db.prepare(`UPDATE files SET meta=json_set(coalesce(meta,'{}'), '$.component', ?) WHERE repo_id=? AND path=?`);
  db.transaction(() => {
    for (const [p, c] of fileComp) updMeta.run(c, repoId, p);
  })();
  reportFound(progress, 'store', `Saved, with a map of ${plural(arch.components.length, 'component')} and ${plural(arch.connections.length, 'connection')}`);
  return arch;
}

/** The full codebase review. It never throws: a failure becomes a warning. */
async function backgroundReview(db: DB, llm: LLMProvider, embeddings: EmbeddingProvider | null, repoId: string, progress: Progress, warn: Warn) {
  progress('review', 'Reviewing the codebase in the background', 0);
  let steps = 0;
  try {
    // Registered like a user-started review, so the Review tab can follow it live. If a full review
    // is still running (startReview would hand that run back instead of starting one), wait for it
    // to finish so this review covers the code just analyzed, not the version that run started from.
    await waitForReview(repoId, null);
    const run = startReview(db, llm, embeddings, repoId, null, (w) => warn(`Code review: ${w}`));
    run.listeners.add((e) => {
      if (e.type === 'step' && e.step.status === 'running') progress('review', `Reviewing: ${e.step.label}`, Math.min(0.95, ++steps / 24));
      if (e.type === 'error') warn(`Code review failed: ${e.message}`);
    });
    await run.done;
  } catch (err) {
    log('warn', 'analysis.review.failed', errorDetails(err));
    warn(`Code review failed: ${(err as Error).message}`);
  }
}

interface IndexInputs {
  parsed: ParsedRepo;
  ctx: RepoContext;
  staticResult: Awaited<ReturnType<typeof runStaticStage>>['staticResult'];
  refactor: Awaited<ReturnType<typeof runStaticStage>>['refactor'];
  embeddings: EmbeddingProvider | null;
  history: HistoryInfo | null;
}

/** Store the search index, static findings and refactoring scores, then embed chunks and index git history. */
async function indexStage(db: DB, repoId: string, dir: string, inputs: IndexInputs, progress: Progress, warn: Warn): Promise<PreviousAnalysis> {
  const { parsed, ctx, staticResult, refactor, embeddings, history } = inputs;
  progress('index', 'Building search index', 0);
  const previous = readPreviousAnalysis(db, repoId, embeddings);
  const stats = storeIndex(db, repoId, parsed, ctx.fileToModule, previous);
  saveStaticFindings(db, repoId, staticResult.findings, staticResult.runs);
  saveRefactorReport(db, repoId, refactor);
  reportIndexed(stats, parsed.files.length, Boolean(embeddings), progress);
  if (embeddings && stats.toEmbed.length) await embedChunks(db, embeddings, previous.embeddingModel, stats, parsed.files.length, progress, warn);
  if (history) await indexHistoryStage(db, repoId, dir, history, previous.commitTypes, progress, warn);
  return previous;
}

/** Run static ingestion + LLM analysis over a checked-out directory and persist everything. */
export async function analyzeDirectory(
  db: DB,
  llm: LLMProvider,
  embeddings: EmbeddingProvider | null,
  repoId: string,
  dir: string,
  reportProgress: (stage: string, message: string, fraction: number, found?: string) => void,
  warn: Warn = () => undefined,
  history: HistoryInfo | null = null,
  onResultsReady: () => void = () => undefined,
  /**
   * When given, the background code review is handed over here instead of awaited, so the caller
   * (the job queue) can move on while it runs. Without it, analyzeDirectory waits for the review.
   */
  onReviewStarted?: (review: Promise<void>) => void,
  /**
   * `mode` (default 'full'): see AnalysisMode. `sameCommit`: the checkout is at the commit analyzed
   * last time, so an update with no changed files has nothing to do.
   */
  opts: { mode?: AnalysisMode; sameCommit?: boolean } = {},
): Promise<{ architecture: Architecture | null; plan: AnalysisPlan; changed: string[] }> {
  const progress: Progress = (stage, message, fraction = 0, found) => reportProgress(stage, message, analysisProgress(stage, fraction), found);
  const repo = db.prepare('SELECT name FROM repos WHERE id=?').get(repoId) as { name: string };
  const files = scanStage(dir, progress);
  const plan = planAnalysis(db, repoId, files, { mode: opts.mode ?? 'full', sameCommit: opts.sameCommit ?? false });
  log('info', 'analysis.plan', { plan: plan.plan, changed: plan.changed.length });
  if (plan.plan === 'unchanged') {
    reportFound(progress, 'scan', 'No files changed since the last analysis; nothing to redo');
    return { architecture: null, ...plan };
  }
  reportFound(
    progress,
    'scan',
    `Found ${plural(files.length, 'file')} to analyze${plan.changed.length ? ` (${plan.changed.length.toLocaleString('en')} changed)` : ''}`,
  );
  if (opts.mode === 'update')
    progress(
      'scan',
      plan.plan === 'partial'
        ? `${plan.changed.length} file(s) changed; keeping the diagram labels, insights and code review`
        : `${plan.changed.length ? `${plan.changed.length} files changed` : 'No usable previous analysis'}; analyzing everything`,
      1,
    );
  const parsed = await parseRepo(files, progress, warn);
  const ctx = buildRepoContext(repo.name, parsed, llm, warn);
  const { staticResult, refactor } = await runStaticStage(dir, ctx, progress, warn);

  const previous = await indexStage(db, repoId, dir, { parsed, ctx, staticResult, refactor, embeddings, history }, progress, warn);
  // The chunks and their ids were replaced. An Ask during the job may have cached the old ones, so this is
  // the point to drop the caches: not when re-analysis is requested.
  invalidateVectors(repoId);
  invalidateSymbols(repoId);

  ctx.history = repoHistorySummary(db, repoId);
  await summarizeStage(db, repoId, ctx, previous, progress, warn);
  const arch = await architectureStage(db, repoId, ctx, progress, previous, plan);

  // A partial update keeps the previous code review; it shows as made for an older version and can be refreshed.
  if (plan.plan === 'partial') return { architecture: arch, ...plan };
  onResultsReady();
  const review = backgroundReview(db, llm, embeddings, repoId, progress, warn);
  if (onReviewStarted) onReviewStarted(review);
  else await review;
  return { architecture: arch, ...plan };
}

function countBy(xs: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
}

export function saveAnalysis(
  db: DB,
  repoId: string,
  arch: Architecture | null,
  insights: { category: string; kind: string; title: string; bodyMd: string; severity?: string; refs: unknown[] }[],
  questions: { category: string; question: string }[],
) {
  db.transaction(() => {
    for (const t of ['insights', 'suggested_questions']) db.prepare(`DELETE FROM ${t} WHERE repo_id=?`).run(repoId);
    if (arch) saveArchitecture(db, repoId, arch);
    else clearArchitecture(db, repoId);
    const ii = db.prepare('INSERT INTO insights (repo_id, category, kind, title, body_md, severity, refs, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insights.forEach((i, n) => ii.run(repoId, i.category, i.kind, i.title, i.bodyMd, i.severity ?? null, JSON.stringify(i.refs), n));
    const iq = db.prepare('INSERT INTO suggested_questions (repo_id, category, question) VALUES (?, ?, ?)');
    for (const q of questions) iq.run(repoId, q.category, q.question);
  })();
}

export function deleteRepo(db: DB, repoId: string) {
  db.prepare('DELETE FROM repos WHERE id=?').run(repoId);
  fs.rmSync(repoDir(repoId), { recursive: true, force: true });
}

/** Remove the diagram and everything cached against its component/connection ids. */
function clearArchitecture(db: DB, repoId: string) {
  for (const table of ['connections', 'components', 'diagram_answers']) db.prepare(`DELETE FROM ${table} WHERE repo_id=?`).run(repoId);
}

/** Replace the diagram. */
function saveArchitecture(db: DB, repoId: string, arch: Architecture) {
  clearArchitecture(db, repoId);

  db.prepare('UPDATE repos SET overview=? WHERE id=?').run(arch.overview, repoId);
  const ic = db.prepare('INSERT INTO components (repo_id, id, name, type, description, responsibilities, paths, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const c of arch.components) {
    const { id, name, type, description, responsibilities, paths, ...extra } = c;
    ic.run(repoId, id, name, type, description, JSON.stringify(responsibilities ?? []), JSON.stringify(paths ?? []), JSON.stringify(extra));
  }
  const ie = db.prepare('INSERT INTO connections (repo_id, id, src, dst, kind, label, description, evidence, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const e of arch.connections) {
    const { id, from, to, kind, label, description, evidence, ...extra } = e;
    ie.run(repoId, id, from, to, kind, label, description, JSON.stringify(evidence ?? []), JSON.stringify(extra));
  }
}
