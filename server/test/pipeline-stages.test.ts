import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANALYSIS_STEPS } from '@cq/shared';
import { openDb } from '../src/db/index.js';
import { analyzeDirectory } from '../src/ingest/pipeline.js';
import type { EmbeddingProvider, LLMProvider } from '../src/llm/index.js';
import { MockProvider } from '../src/llm/mock.js';

const FIXTURE = path.join(import.meta.dirname, 'fixtures/sample-app');

interface Run {
  db: ReturnType<typeof openDb>;
  stages: string[];
  messages: string[];
  fractions: number[];
  warnings: string[];
  events: string[];
  review: Promise<void> | null;
}

/** Run analyzeDirectory and record everything it reports through its callbacks. */
async function run(
  opts: {
    dir?: string;
    llm?: LLMProvider;
    embeddings?: EmbeddingProvider | null;
    history?: Parameters<typeof analyzeDirectory>[7];
    awaitReview?: boolean;
    db?: ReturnType<typeof openDb>;
  } = {},
): Promise<Run> {
  const db = opts.db ?? openDb(':memory:');
  if (!db.prepare(`SELECT 1 FROM repos WHERE id='r'`).get())
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('r', 'acme/sample', 'https://github.com/acme/sample', 'running')`).run();
  const out: Run = { db, stages: [], messages: [], fractions: [], warnings: [], events: [], review: null };
  await analyzeDirectory(
    db,
    opts.llm ?? new MockProvider(),
    opts.embeddings ?? null,
    'r',
    opts.dir ?? FIXTURE,
    (stage, message, fraction) => {
      if (out.stages.at(-1) !== stage) out.stages.push(stage);
      out.messages.push(`${stage}: ${message}`);
      out.fractions.push(fraction);
    },
    (w) => out.warnings.push(w),
    opts.history ?? null,
    () => out.events.push('results'),
    opts.awaitReview ? undefined : (r) => ((out.review = r), out.events.push('review-started')),
  );
  out.events.push('returned');
  await out.review;
  return out;
}

const fakeEmbeddings = (fail = false): EmbeddingProvider & { calls: number; embedded: string[] } => ({
  name: 'fake',
  model: 'fake-1',
  dimensions: 2,
  calls: 0,
  embedded: [],
  async embed(texts: string[]) {
    this.calls++;
    this.embedded.push(...texts);
    if (fail) throw new Error('boom');
    return texts.map((t) => new Float32Array([t.length, 1]));
  },
});

describe('analyzeDirectory stages', () => {
  let main: Run;
  beforeAll(async () => {
    main = await run();
  });

  it('reports stages in pipeline order, with progress that never goes backwards', () => {
    const order = ANALYSIS_STEPS.map((s) => s.id as string);
    const seen = main.stages.filter((s, i) => main.stages.indexOf(s) === i);
    expect(seen).toEqual(order.filter((id) => seen.includes(id) || id === 'embed'));
    expect(main.stages).toEqual(['scan', 'parse', 'static', 'index', 'summarize', 'insights', 'store', 'review']);
    expect(main.fractions.every((f, i) => i === 0 || f >= main.fractions[i - 1] - 1e-9)).toBe(true);
    expect(main.fractions.every((f) => f >= 0 && f <= 1)).toBe(true);
  });

  it('calls onResultsReady before handing over the review, then returns', () => {
    expect(main.events).toEqual(['results', 'review-started', 'returned']);
  });

  it('without a review hook, waits for the review to finish', async () => {
    const r = await run({ awaitReview: true });
    expect(r.events).toEqual(['results', 'returned']);
    expect(r.db.prepare(`SELECT count(*) n FROM reviews WHERE repo_id='r'`).get()).toMatchObject({ n: 1 });
  });

  it('stores files with their module and component, symbols, edges, refs and chunks', () => {
    const q = (sql: string) => main.db.prepare(sql).get() as any;
    expect(q(`SELECT count(*) n FROM files WHERE repo_id='r'`).n).toBe(11);
    const meta = JSON.parse(q(`SELECT meta FROM files WHERE path='src/routes/users.ts'`).meta);
    expect(meta).toMatchObject({ isTest: false, module: expect.any(String), component: expect.any(String) });
    expect(meta.routes.length).toBeGreaterThan(0);
    expect(q(`SELECT count(*) n FROM symbols WHERE repo_id='r'`).n).toBeGreaterThan(10);
    expect(q(`SELECT count(*) n FROM file_edges WHERE repo_id='r' AND kind='package'`).n).toBeGreaterThan(0);
    expect(q(`SELECT count(*) n FROM refs WHERE repo_id='r'`).n).toBeGreaterThan(20);
    expect(q(`SELECT count(*) n FROM chunks WHERE repo_id='r' AND searchable=1`).n).toBeGreaterThan(10);
    expect(q(`SELECT count(*) n FROM static_runs WHERE repo_id='r' AND tool='patterns'`).n).toBe(1);
    expect(q(`SELECT count(*) n FROM refactor_reports WHERE repo_id='r'`).n).toBeLessThanOrEqual(1);
    expect(q(`SELECT count(*) n FROM insights WHERE repo_id='r'`).n).toBeGreaterThan(0);
    expect(q(`SELECT count(*) n FROM suggested_questions WHERE repo_id='r'`).n).toBeGreaterThan(0);
    expect(q(`SELECT count(*) n FROM components WHERE repo_id='r'`).n).toBeGreaterThan(3);
  });

  it('stores a heuristic summary for files and no model-summary hash when the provider is the offline mock', () => {
    const rows = main.db.prepare(`SELECT summary, summary_hash FROM files WHERE repo_id='r'`).all() as any[];
    expect(rows.some((r) => r.summary)).toBe(true);
    expect(rows.every((r) => r.summary_hash === null)).toBe(true);
  });

  it('refuses a directory with no readable files', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-empty-'));
    try {
      await expect(run({ dir: empty })).rejects.toThrow('No readable source files found in the repository');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('re-analysis replaces the stored analysis instead of adding to it', async () => {
    const count = (db: Run['db'], t: string) => (db.prepare(`SELECT count(*) n FROM ${t} WHERE repo_id='r'`).get() as any).n;
    const tables = ['files', 'symbols', 'refs', 'file_edges', 'chunks', 'insights', 'suggested_questions', 'components', 'connections'];
    const before = tables.map((t) => count(main.db, t));
    const again = await run({ db: main.db });
    expect(tables.map((t) => count(again.db, t))).toEqual(before);
  });
});

describe('analyzeDirectory embeddings', () => {
  it('embeds new chunks in batches and records the model', async () => {
    const emb = fakeEmbeddings();
    const r = await run({ embeddings: emb });
    expect(r.stages).toContain('index');
    expect(r.messages.some((m) => /^embed: Embedding \d+ new or changed chunks$/.test(m))).toBe(true);
    expect(r.messages.some((m) => /^embed: Embedded (\d+)\/\1 chunks$/.test(m))).toBe(true);
    const row = r.db.prepare(`SELECT count(*) n, count(embedding) e, min(embedding_model) m FROM chunks WHERE repo_id='r' AND searchable=1`).get() as any;
    expect(row.e).toBeGreaterThan(0);
    expect(row.m).toBe('fake:fake-1');
    expect(emb.calls).toBeGreaterThan(0);
  });

  it('keeps going with keyword search only when embedding fails, and says so', async () => {
    const r = await run({ embeddings: fakeEmbeddings(true) });
    expect(r.warnings).toContain('Embeddings failed (boom); keyword search only');
    expect(r.db.prepare(`SELECT count(embedding) e FROM chunks WHERE repo_id='r'`).get()).toMatchObject({ e: 0 });
    expect(r.events).toEqual(['results', 'review-started', 'returned']);
    expect(r.db.prepare(`SELECT count(*) n FROM insights WHERE repo_id='r'`).get()).not.toMatchObject({ n: 0 });
  });

  it('does not embed at all without a provider', async () => {
    const r = await run();
    expect(r.messages.some((m) => m.startsWith('embed:'))).toBe(false);
  });
});

describe('analyzeDirectory history', () => {
  let copy = '';
  beforeAll(() => {
    copy = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-nogit-'));
    fs.cpSync(FIXTURE, copy, { recursive: true });
  });
  afterAll(() => fs.rmSync(copy, { recursive: true, force: true }));

  it('skips the history stage when there is no history', async () => {
    const r = await run();
    expect(r.messages.some((m) => m.startsWith('history:'))).toBe(false);
  });

  it('turns a history failure into a warning and carries on', async () => {
    const r = await run({ dir: copy, history: { shallow: false, rootSha: null, boundaries: [], depth: 0 } });
    expect(r.messages).toContain('history: Indexing git history');
    expect(r.warnings.some((w) => w.startsWith('History indexing failed:'))).toBe(true);
    expect(r.stages).toContain('insights');
    expect(r.events).toEqual(['results', 'review-started', 'returned']);
  });
});

/** A provider that is not the offline mock, so key files get model-written summaries; everything else uses the mock's heuristics. */
function recordingLlm() {
  const mock = new MockProvider();
  const summarized: string[] = [];
  const llm: LLMProvider = {
    name: 'fake-llm',
    model: 'fake-1',
    complete: (o) => mock.complete(o),
    stream: (o) => mock.stream(o),
    runAgent: (o) => mock.runAgent(o),
    async completeJSON(o) {
      if (o.name !== 'file_summaries') return mock.completeJSON(o);
      const paths = [...JSON.stringify(o.messages).matchAll(/=== FILE: (.+?) \(\d+ lines\) ===/g)].map((m) => m[1]);
      summarized.push(...paths);
      return o.schema.parse({ files: paths.map((p) => ({ path: p, summary: `model summary of ${p}` })) });
    },
  };
  return { llm, summarized };
}

describe('analyzeDirectory re-analysis reuses earlier work', () => {
  let dir = '';
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-reuse-'));
    fs.cpSync(FIXTURE, dir, { recursive: true });
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps model summaries and vectors for unchanged files, and redoes only a changed file', async () => {
    const db = openDb(':memory:');
    const { llm, summarized } = recordingLlm();
    const emb = fakeEmbeddings();
    const embedded = () => emb.embedded.splice(0);

    // First analysis: key files get a model summary (and a hash), chunks get vectors.
    await run({ db, dir, llm, embeddings: emb });
    const rows = () =>
      db.prepare(`SELECT path, summary, summary_hash FROM files WHERE repo_id='r'`).all() as { path: string; summary: string; summary_hash: string | null }[];
    const withHash = rows().filter((r) => r.summary_hash !== null);
    expect(withHash.length).toBeGreaterThan(0);
    expect(withHash.every((r) => r.summary === `model summary of ${r.path}`)).toBe(true);
    expect(
      rows()
        .filter((r) => r.summary_hash === null)
        .every((r) => !r.summary.startsWith('model summary')),
    ).toBe(true);
    expect([...new Set(summarized)].sort()).toEqual(withHash.map((r) => r.path).sort());
    expect(embedded().length).toBeGreaterThan(0);
    const before = new Map(rows().map((r) => [r.path, r]));
    const vectorsBefore = (db.prepare(`SELECT count(embedding) n FROM chunks WHERE repo_id='r'`).get() as any).n;
    summarized.length = 0;

    // Nothing changed: no model summaries and no embeddings are requested again, and nothing is lost.
    const again = await run({ db, dir, llm, embeddings: emb });
    expect(summarized).toEqual([]);
    expect(embedded()).toEqual([]);
    expect(again.messages.some((m) => m.startsWith('embed:'))).toBe(false);
    expect(new Map(rows().map((r) => [r.path, r]))).toEqual(before);
    expect((db.prepare(`SELECT count(embedding) n FROM chunks WHERE repo_id='r'`).get() as any).n).toBe(vectorsBefore);

    // One summarized file changes: only it is summarized and embedded again.
    const changed = withHash[0].path;
    fs.appendFileSync(path.join(dir, changed), '\n// changed\n');
    await run({ db, dir, llm, embeddings: emb });
    expect(summarized).toEqual([changed]);
    expect([...new Set(embedded().map((t) => t.split('\n')[0]))]).toEqual([changed]);
    expect(rows().find((r) => r.path === changed)!.summary_hash).not.toBe(before.get(changed)!.summary_hash);
    expect(rows().filter((r) => r.path !== changed)).toEqual([...before.values()].filter((r) => r.path !== changed));
  });
});
