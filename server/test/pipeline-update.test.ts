import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { openDb } from '../src/db/index.js';
import { exportProject, importProject } from '../src/export/export.js';
import { analyzeDirectory } from '../src/ingest/pipeline.js';
import type { AnalysisMode } from '../src/ingest/pipeline.js';
import { MockProvider } from '../src/llm/mock.js';
import { retrieve } from '../src/qa/retrieve.js';
import type { JSONOptions, LLMProvider } from '../src/llm/provider.js';

const FIXTURE = path.join(import.meta.dirname, 'fixtures/sample-app');

/** The mock, under another name so the labels and insights steps call it; records which steps ran. */
function recordingLlm() {
  const mock = new MockProvider();
  const calls: string[] = [];
  const llm = Object.create(mock) as LLMProvider;
  Object.defineProperty(llm, 'name', { value: 'test' });
  llm.completeJSON = async <T>(opts: JSONOptions<T>): Promise<T> => {
    calls.push(opts.name);
    if (opts.name === 'component_labels') {
      const ids = [...String(opts.messages[0].content).matchAll(/- id: (\S+)/g)].map((m) => m[1]);
      return opts.schema.parse({ components: ids.map((id) => ({ id, label: `Label ${id}`.slice(0, 40), summary: `Summary of ${id}` })) });
    }
    return mock.completeJSON(opts);
  };
  return { llm, calls };
}

describe('Pull latest (incremental re-analysis)', () => {
  let dir: string;
  const db = openDb(':memory:');
  let n = 0;
  let repoId: string;
  const { llm, calls } = recordingLlm();
  const limit = config.ingest.incrementalMaxChangedFiles;

  const run = async (mode: AnalysisMode, sameCommit = false) => {
    calls.length = 0;
    let reviewed = false;
    const res = await analyzeDirectory(
      db,
      llm,
      null,
      repoId,
      dir,
      () => undefined,
      undefined,
      null,
      undefined,
      (r) => {
        reviewed = true;
        void r.catch(() => undefined);
      },
      { mode, sameCommit },
    );
    return {
      ...res,
      reviewed,
      insightCalls: calls.filter((c) => c.startsWith('insights_')).length,
      labelCalls: calls.filter((c) => c === 'component_labels').length,
    };
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-update-'));
    fs.cpSync(FIXTURE, dir, { recursive: true });
    repoId = `upd${++n}`;
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'acme/app', 'https://github.com/acme/app', 'running')`).run(repoId);
    const first = await run('full');
    expect(first).toMatchObject({ plan: 'full', reviewed: true });
    expect(first.insightCalls).toBeGreaterThan(0);
    // Mark the stored insights, to tell kept ones from rewritten ones.
    db.prepare(`UPDATE insights SET title = 'kept: ' || title WHERE repo_id=?`).run(repoId);
  });
  afterEach(() => {
    config.ingest.incrementalMaxChangedFiles = limit;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const keptInsights = () => (db.prepare(`SELECT count(*) n FROM insights WHERE repo_id=? AND title NOT LIKE 'kept: %'`).get(repoId) as any).n === 0;

  it.each([
    ['without source', false],
    ['with source', true],
  ])('runs in full for a repo imported %s, though its hashes and commit match', async (_name, includeSource) => {
    const routes = (id: string) => (db.prepare(`SELECT count(*) n FROM files WHERE repo_id=? AND meta LIKE '%"routes":[{%'`).get(id) as any).n;
    expect(routes(repoId)).toBeGreaterThan(0);
    repoId = importProject(db, JSON.parse(JSON.stringify(exportProject(db, repoId, includeSource))));
    expect(routes(repoId)).toBe(0);
    expect(await run('update', true)).toMatchObject({ plan: 'full', reviewed: true });
    expect(routes(repoId)).toBeGreaterThan(0);
    // From here on it is an ordinary repo.
    expect(await run('update', true)).toMatchObject({ plan: 'unchanged' });
  });

  it('drops vectors cached while the job ran, so search finds the new chunks', async () => {
    // No file here matches the question or the category's terms, so any result comes from vector search.
    const small = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-vectors-'));
    fs.writeFileSync(path.join(small, 'a.js'), "export function alpha() {\n  return 'zebra';\n}\n");
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('vectors', 'acme/v', 'https://github.com/acme/v', 'running')`).run();
    const embeddings = { name: 'fake', model: 'm', dimensions: 3, embed: async (t: string[]) => t.map(() => new Float32Array([1, 0, 0])) };
    const analyze = () =>
      analyzeDirectory(
        db,
        llm,
        embeddings,
        'vectors',
        small,
        () => undefined,
        undefined,
        null,
        undefined,
        (r) => void r.catch(() => undefined),
        { mode: 'full' },
      );
    const search = () => retrieve(db, 'vectors', 'qqqq', { category: 'architecture', embeddings });
    await analyze();
    // An Ask during re-analysis caches the chunks that are about to be replaced.
    expect(await search()).not.toHaveLength(0);
    await analyze();
    expect(await search()).not.toHaveLength(0);
    fs.rmSync(small, { recursive: true, force: true });
  });

  it('does nothing when the commit and the files are unchanged', async () => {
    const filesBefore = db.prepare('SELECT count(*) n FROM chunks WHERE repo_id=?').get(repoId);
    const res = await run('update', true);
    expect(res).toMatchObject({ plan: 'unchanged', changed: [], reviewed: false, insightCalls: 0, labelCalls: 0 });
    expect(keptInsights()).toBe(true);
    expect(db.prepare('SELECT count(*) n FROM chunks WHERE repo_id=?').get(repoId)).toEqual(filesBefore);
  });

  it('with a few changed files, rebuilds the index but keeps labels, insights and the review', async () => {
    fs.appendFileSync(path.join(dir, 'README.md'), '\nMore docs.\n');
    fs.writeFileSync(path.join(dir, 'src/added.js'), 'export function addedHelper() {\n  return 42;\n}\n');
    const res = await run('update', false);
    expect(res.plan).toBe('partial');
    expect(res.changed.sort()).toEqual(['README.md', 'src/added.js']);
    expect(res).toMatchObject({ reviewed: false, insightCalls: 0 });
    expect(keptInsights()).toBe(true);
    // The new file is indexed, and existing components keep their labels.
    expect(db.prepare(`SELECT name FROM symbols WHERE repo_id=? AND path='src/added.js'`).all(repoId)).toEqual([{ name: 'addedHelper' }]);
    const unlabeled = db
      .prepare(`SELECT count(*) n FROM components WHERE repo_id=? AND json_extract(extra, '$.summary') IS NULL AND paths != '[]'`)
      .get(repoId) as any;
    expect(unlabeled.n).toBe(0);
  });

  it('drops references to deleted files from kept insights', async () => {
    db.prepare(`UPDATE insights SET refs = ? WHERE repo_id=?`).run(JSON.stringify([{ path: 'README.md' }, { path: 'package.json' }]), repoId);
    fs.rmSync(path.join(dir, 'README.md'));
    const res = await run('update');
    expect(res.plan).toBe('partial');
    const refs = (db.prepare('SELECT refs FROM insights WHERE repo_id=? LIMIT 1').get(repoId) as any).refs;
    expect(JSON.parse(refs)).toEqual([{ path: 'package.json' }]);
  });

  it('analyzes everything when more files changed than INCREMENTAL_MAX_CHANGED_FILES', async () => {
    config.ingest.incrementalMaxChangedFiles = 1;
    fs.appendFileSync(path.join(dir, 'README.md'), '\nMore docs.\n');
    fs.appendFileSync(path.join(dir, 'package.json'), '\n');
    const res = await run('update');
    expect(res).toMatchObject({ plan: 'full', reviewed: true });
    expect(res.insightCalls).toBeGreaterThan(0);
    expect(keptInsights()).toBe(false);
  });

  it('a full re-analysis redoes everything even when nothing changed', async () => {
    const res = await run('full', true);
    expect(res).toMatchObject({ plan: 'full', reviewed: true });
    expect(keptInsights()).toBe(false);
  });
});
