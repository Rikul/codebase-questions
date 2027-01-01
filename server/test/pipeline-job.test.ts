import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { JobEvent } from '@cq/shared';

// Config is read when the app modules load, so set it before importing them.
process.env.DATA_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cq-job-')), 'data');

const sync = vi.hoisted(() => ({ impl: null as null | ((dir: string) => Promise<unknown>), calls: [] as string[] }));
vi.mock('../src/ingest/clone.js', async (orig) => ({
  ...(await orig<typeof import('../src/ingest/clone.js')>()),
  syncRepo: async (_repo: unknown, dir: string) => {
    sync.calls.push(dir);
    return sync.impl!(dir);
  },
}));

const { openDb } = await import('../src/db/index.js');
const { createRepo, enqueue, initJobs, jobEvents, jobState, runJob, warningNote } = await import('../src/ingest/pipeline.js');
const { MockProvider } = await import('../src/llm/mock.js');
const { repoDir } = await import('../src/paths.js');

let n = 0;
/** A repo row plus a job row; `url` decides between the clone path and the upload path. */
function setup(url: string, opts: { files?: boolean } = {}) {
  const db = openDb(':memory:');
  const repoId = `job${++n}`;
  const jobId = `j${n}`;
  db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'acme/app', ?, 'queued')`).run(repoId, url);
  db.prepare(`INSERT INTO jobs (id, repo_id, stage, status) VALUES (?, ?, 'queued', 'queued')`).run(jobId, repoId);
  if (opts.files) writeApp(repoDir(repoId));
  const events: JobEvent[] = [];
  jobEvents.on(jobId, (e: JobEvent) => events.push(e));
  return { db, repoId, jobId, events };
}

function writeApp(dir: string) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/app.js'), 'export function main() {\n  return helper();\n}\nfunction helper() {\n  return 1;\n}\n');
}

const row = (db: ReturnType<typeof openDb>, sql: string, ...a: unknown[]) => db.prepare(sql).get(...a) as any;
const settled = (db: ReturnType<typeof openDb>, jobId: string) =>
  vi.waitFor(() => expect(row(db, 'SELECT status FROM jobs WHERE id=?', jobId).status).not.toBe('running'));

describe('executeJob', () => {
  it('does nothing for a repository that no longer exists', async () => {
    const { db, jobId, events } = setup('https://github.com/acme/app');
    await runJob(db, new MockProvider(), null, jobId, 'job-gone');
    expect(events).toEqual([]);
    expect(row(db, 'SELECT status FROM jobs WHERE id=?', jobId).status).toBe('queued');
  });

  it('clones, analyzes and finishes: stages in order, then ready with the commit', async () => {
    const { db, repoId, jobId, events } = setup('https://github.com/acme/app');
    sync.impl = async (dir) => (writeApp(dir), { commit: 'abc123', history: null, updated: false, warnings: [] });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);

    const stages = events.map((e) => e.stage).filter((s, i, a) => a.indexOf(s) === i);
    expect(stages).toEqual(['clone', 'scan', 'parse', 'static', 'index', 'summarize', 'insights', 'store', 'review', 'done']);
    expect(events[0]).toMatchObject({ jobId, stage: 'clone', message: 'Cloning https://github.com/acme/app' });
    expect(events.some((e) => e.message === 'Results available; reviewing the code in the background')).toBe(true);
    expect(events.every((e, i) => i === 0 || e.progress >= events[i - 1].progress - 1e-9)).toBe(true);
    expect(events.at(-1)).toMatchObject({ stage: 'done', message: 'Ready', progress: 1, done: true });
    expect(events.filter((e) => e.done)).toHaveLength(1);

    expect(row(db, 'SELECT status, error, commit_sha, has_source FROM repos WHERE id=?', repoId)).toEqual({
      status: 'ready',
      error: null,
      commit_sha: 'abc123',
      has_source: 1,
    });
    expect(row(db, 'SELECT status, progress FROM jobs WHERE id=?', jobId)).toEqual({ status: 'done', progress: 1 });
    expect(row(db, `SELECT count(*) n FROM files WHERE repo_id=?`, repoId).n).toBe(1);
  });

  it('tells a first analysis from a Pull latest', () => {
    const db = openDb(':memory:');
    const { repoId, jobId } = createRepo(db, 'acme/app');
    expect(jobState(db, jobId)!.mode).toBe('full');
    expect(jobState(db, enqueue(db, repoId, 'update'))!.mode).toBe('update');
  });

  it('times each step, keeping the times for a page opened later', async () => {
    const { db, repoId, jobId, events } = setup('https://github.com/acme/app');
    sync.impl = async (dir) => {
      await new Promise((r) => setTimeout(r, 60));
      // A client connecting now sees the clone still running.
      expect(jobState(db, jobId)).toMatchObject({ stage: 'clone', done: false, steps: [{ id: 'clone', running: true }] });
      expect(jobState(db, jobId)!.steps[0].ms).toBeGreaterThanOrEqual(50);
      writeApp(dir);
      return { commit: 'abc123', history: null, updated: false, warnings: [] };
    };
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);
    await vi.waitFor(() => expect(events.at(-1)!.done).toBe(true));
    const { steps } = events.at(-1)!;
    // No history, so that step is not listed.
    expect(steps.map((s) => s.id)).toEqual(['clone', 'scan', 'parse', 'static', 'index', 'summarize', 'insights', 'store', 'review']);
    expect(steps.every((s) => !s.running && s.ms >= 0)).toBe(true);
    expect(steps[0].ms).toBeGreaterThanOrEqual(50);
    expect(events.every((e) => e.steps.filter((s) => s.running).length === (e.done ? 0 : 1))).toBe(true);
    expect(jobState(db, jobId)).toMatchObject({ done: true, steps });
  });

  it('gives a page opened part-way the latest message, even one too soon after the last to be stored', async () => {
    const { db, repoId, jobId } = setup('upload:app.zip', { files: true });
    const behind: string[] = [];
    jobEvents.on(jobId, (e: JobEvent) => {
      if (!e.done && jobState(db, jobId)!.message !== e.message) behind.push(e.message);
    });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);
    expect(behind).toEqual([]);
  });

  it('says what each step found, matching what was stored', async () => {
    const { db, repoId, jobId } = setup('https://github.com/acme/app');
    const found = (id: string) => Object.fromEntries(jobState(db, id)!.steps.map((s) => [s.id, s.found]));
    const count = (table: string) => row(db, `SELECT count(*) n FROM ${table} WHERE repo_id=?`, repoId).n as number;
    const amount = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
    sync.impl = async (dir) => (writeApp(dir), { commit: 'aaaaaaaaaa', history: null, updated: false, warnings: [] });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);
    const wrote = `${amount(count('insights'), 'insight')} and ${amount(count('suggested_questions'), 'suggested question')}`;
    expect(found(jobId)).toMatchObject({
      clone: 'Downloaded commit aaaaaaaa',
      scan: 'Found 1 file to analyze',
      parse: 'Found 2 definitions, 0 imports between files and 0 routes',
      static: expect.stringMatching(/^Found 0 issues \(built-in patterns/),
      index: 'Indexed 1 file for search',
      summarize: 'Summarized 1 file from the code structure, without an AI model',
      insights: `Wrote ${wrote}`,
      store: `Saved, with a map of ${amount(count('components'), 'component')} and ${amount(count('connections'), 'connection')}`,
    });

    // Pull latest with one new file keeps the insights; with nothing new it stops at the files.
    const pull = async (id: string, commit: string, change: (dir: string) => void) => {
      db.prepare(`INSERT INTO jobs (id, repo_id, mode, stage, status) VALUES (?, ?, 'update', 'queued', 'queued')`).run(id, repoId);
      sync.impl = async (dir) => (change(dir), { commit, history: null, updated: true, warnings: [] });
      await runJob(db, new MockProvider(), null, id, repoId, 'update');
      await settled(db, id);
      return found(id);
    };
    expect(await pull('pull-1', 'bbbbbbbbbb', (dir) => fs.writeFileSync(path.join(dir, 'src/b.js'), 'export const b = 1;\n'))).toMatchObject({
      clone: 'Updated from commit aaaaaaaa to bbbbbbbb',
      scan: 'Found 2 files to analyze (1 changed)',
      insights: `Kept the previous ${wrote}`,
    });
    expect(await pull('pull-2', 'bbbbbbbbbb', () => undefined)).toEqual({
      clone: 'Already at the latest commit (bbbbbbbb)',
      scan: 'No files changed since the last analysis; nothing to redo',
    });
  });

  it('stops the clock on the step that failed, and marks one cut off by a restart', async () => {
    const { db, repoId, jobId, events } = setup('https://github.com/acme/app');
    sync.impl = async () => {
      throw new Error('nope');
    };
    await runJob(db, new MockProvider(), null, jobId, repoId);
    expect(events.at(-1)!.steps).toEqual([{ id: 'clone', ms: expect.any(Number), running: false }]);
    db.prepare('UPDATE jobs SET steps=? WHERE id=?').run(
      JSON.stringify([
        { id: 'clone', startedAt: 1, ms: 5 },
        { id: 'scan', startedAt: 6, ms: null },
      ]),
      jobId,
    );
    expect(jobState(db, jobId)!.steps).toEqual([
      { id: 'clone', ms: 5, running: false },
      { id: 'scan', ms: 0, running: false, interrupted: true },
    ]);
    expect(jobState(db, 'no-such-job')).toBeNull();
  });

  it('says Updating when a checkout already exists', async () => {
    const { db, repoId, jobId, events } = setup('https://github.com/acme/app', { files: true });
    fs.mkdirSync(path.join(repoDir(repoId), '.git'), { recursive: true });
    sync.impl = async () => ({ commit: 'def456', history: null, updated: true, warnings: [] });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);
    expect(events[0].message).toBe('Updating https://github.com/acme/app');
    expect(row(db, 'SELECT commit_sha FROM repos WHERE id=?', repoId).commit_sha).toBe('def456');
  });

  it('Pull latest with the same commit and no changed files finishes as already up to date', async () => {
    const { db, repoId, jobId } = setup('https://github.com/acme/app');
    sync.impl = async (dir) => (writeApp(dir), { commit: 'same1', history: null, updated: false, warnings: [] });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);

    const again = 'j-again';
    db.prepare(`INSERT INTO jobs (id, repo_id, stage, status) VALUES (?, ?, 'queued', 'queued')`).run(again, repoId);
    const later: JobEvent[] = [];
    jobEvents.on(again, (e: JobEvent) => later.push(e));
    sync.impl = async () => ({ commit: 'same1', history: null, updated: true, warnings: [] });
    await runJob(db, new MockProvider(), null, again, repoId, 'update');
    await settled(db, again);
    expect(later.map((e) => e.stage).filter((s, i, a) => a.indexOf(s) === i)).toEqual(['clone', 'scan', 'done']);
    expect(later.at(-1)).toMatchObject({ message: 'Already up to date', mode: 'update', done: true });
    expect(row(db, 'SELECT status FROM repos WHERE id=?', repoId).status).toBe('ready');
  });

  it('keeps clone warnings as the ready repository\u2019s note', async () => {
    const { db, repoId, jobId, events } = setup('https://github.com/acme/app');
    const warnings = Array.from({ length: 7 }, (_, i) => `clone warning ${i + 1}`);
    sync.impl = async (dir) => (writeApp(dir), { commit: 'c1', history: null, updated: false, warnings });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);
    expect(row(db, 'SELECT status, error FROM repos WHERE id=?', repoId)).toEqual({ status: 'ready', error: warnings.join('\n') });
    expect(events.at(-1)).toMatchObject({ stage: 'done', message: 'Ready (with 7 warning(s))', done: true });
  });

  it('keeps the problems of results a Pull latest does not redo, even after a failed one', async () => {
    const { db, repoId, jobId } = setup('https://github.com/acme/app');
    const ok = (commit: string, change: (dir: string) => void = () => undefined, warnings: string[] = []) => {
      sync.impl = async (dir) => (change(dir), { commit, history: null, updated: true, warnings });
    };
    const note = () => row(db, 'SELECT error FROM repos WHERE id=?', repoId).error;
    const run = async (id: string, mode: 'full' | 'update') => {
      if (id !== jobId) {
        db.prepare(`INSERT INTO jobs (id, repo_id, mode, stage, status) VALUES (?, ?, ?, 'queued', 'queued')`).run(id, repoId, mode);
        // As enqueue() does.
        db.prepare(`UPDATE repos SET status='queued', error=NULL WHERE id=?`).run(repoId);
      }
      await runJob(db, new MockProvider(), null, id, repoId, mode);
      await settled(db, id);
    };
    const insights = 'insights_security: model call failed (401 bad key); using static analysis instead';
    const review = 'Code review: agent run failed (401 bad key); using static analysis instead';
    const summaries = 'file_summaries: model call failed (401 bad key); using static analysis instead (×3)';
    const fetched = 'Could not update the existing checkout (x); cloned it again instead.';
    ok('c1', writeApp, [insights, review, summaries, fetched]);
    await run(jobId, 'full');
    expect(note()).toBe([insights, review, summaries, fetched].join('\n'));

    sync.impl = async () => {
      throw new Error('offline');
    };
    await run('p-failed', 'update');
    expect(note()).toBe('offline');
    // Nothing redone: everything but the problem of that one fetch still holds.
    ok('c1');
    await run('p-unchanged', 'update');
    expect(note()).toBe([insights, review, summaries].join('\n'));
    // A partial update redoes the summaries, and keeps the insights and the review.
    ok('c2', (dir) => fs.writeFileSync(path.join(dir, 'src/b.js'), 'export const b = 1;\n'), ['new problem']);
    await run('p-partial', 'update');
    expect(note()).toBe([insights, review, 'new problem'].join('\n'));
    ok('c2');
    await run('p-full', 'full');
    expect(note()).toBeNull();
  });

  it('keeps the problems found before a restart interrupted the code review', () => {
    const { db, repoId } = setup('https://github.com/acme/app');
    const other = `${repoId}-clean`;
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'x', 'https://github.com/a/b', 'enriching')`).run(other);
    db.prepare(`UPDATE repos SET status='enriching', warnings='a problem' WHERE id=?`).run(repoId);
    initJobs(db, new MockProvider(), null);
    const interrupted = 'Background code review interrupted by server restart';
    const get = (id: string) => row(db, 'SELECT status, error, warnings FROM repos WHERE id=?', id);
    expect(get(repoId)).toEqual({ status: 'ready', error: `a problem\n${interrupted}`, warnings: `a problem\n${interrupted}` });
    expect(get(other)).toEqual({ status: 'ready', error: interrupted, warnings: interrupted });
  });

  it('notes each warning on one line, counting repeats and limiting the list', () => {
    expect(warningNote([])).toBeNull();
    expect(warningNote(['a\n  b', 'c', 'a b'])).toBe('a b (×2)\nc');
    const lines = warningNote(Array.from({ length: 60 }, (_, i) => `w${i}`))!.split('\n');
    expect(lines).toHaveLength(51);
    expect(lines.at(-1)).toBe('10 more not listed');
  });

  it('fails the job and the repository when the clone fails', async () => {
    const { db, repoId, jobId, events } = setup('https://github.com/acme/app');
    sync.impl = async () => {
      throw new Error('repository not found');
    };
    await runJob(db, new MockProvider(), null, jobId, repoId);
    expect(row(db, 'SELECT status, error FROM repos WHERE id=?', repoId)).toEqual({ status: 'failed', error: 'repository not found' });
    expect(row(db, 'SELECT status, error FROM jobs WHERE id=?', jobId)).toEqual({ status: 'failed', error: 'repository not found' });
    expect(events.at(-1)).toMatchObject({ stage: 'failed', message: 'repository not found', progress: 1, done: true, error: 'repository not found' });
  });

  it('fails when analysis finds nothing to read', async () => {
    const { db, repoId, jobId, events } = setup('https://github.com/acme/app');
    sync.impl = async (dir) => (fs.mkdirSync(dir, { recursive: true }), { commit: 'c2', history: null, updated: false, warnings: [] });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    expect(row(db, 'SELECT status, error FROM repos WHERE id=?', repoId)).toEqual({
      status: 'failed',
      error: 'No readable source files found in the repository',
    });
    expect(events.at(-1)).toMatchObject({ stage: 'failed', done: true });
  });

  it('analyzes uploaded files where they are, without cloning', async () => {
    sync.calls.length = 0;
    const { db, repoId, jobId, events } = setup('upload:app.zip', { files: true });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);
    expect(sync.calls).toEqual([]);
    expect(events[0]).toMatchObject({ stage: 'clone', message: 'Using uploaded files (app.zip)' });
    expect(row(db, 'SELECT status, commit_sha, has_source FROM repos WHERE id=?', repoId)).toEqual({ status: 'ready', commit_sha: null, has_source: 1 });
  });

  it('fails when the uploaded files are gone from the server', async () => {
    const { db, repoId, jobId, events } = setup('upload:app.zip');
    await runJob(db, new MockProvider(), null, jobId, repoId);
    const msg = 'The uploaded files are missing on the server; upload the project again.';
    expect(row(db, 'SELECT status, error FROM repos WHERE id=?', repoId)).toEqual({ status: 'failed', error: msg });
    expect(events.map((e) => e.stage)).toEqual(['failed']);
  });
});
