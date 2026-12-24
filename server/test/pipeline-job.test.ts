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
const { jobEvents, runJob } = await import('../src/ingest/pipeline.js');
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
    expect(later.at(-1)).toMatchObject({ message: 'Already up to date', done: true });
    expect(row(db, 'SELECT status FROM repos WHERE id=?', repoId).status).toBe('ready');
  });

  it('keeps clone warnings, at most five, as the ready repository\u2019s note', async () => {
    const { db, repoId, jobId, events } = setup('https://github.com/acme/app');
    const warnings = Array.from({ length: 7 }, (_, i) => `clone warning ${i + 1}`);
    sync.impl = async (dir) => (writeApp(dir), { commit: 'c1', history: null, updated: false, warnings });
    await runJob(db, new MockProvider(), null, jobId, repoId);
    await settled(db, jobId);
    expect(row(db, 'SELECT status, error FROM repos WHERE id=?', repoId)).toEqual({ status: 'ready', error: warnings.slice(0, 5).join('\n') });
    expect(events.at(-1)).toMatchObject({ stage: 'done', message: 'Ready (with 7 warning(s))', done: true });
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
