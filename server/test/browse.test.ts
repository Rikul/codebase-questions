import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QuickSearchResponse, SearchResponse, SymbolDetail, SymbolListResponse } from '@cq/shared';

// Code › Symbols, Code › Search and quick search, over the analyzed sample app.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-browse-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.AUTH_DISABLED = 'true';
const { Auth } = await import('../src/auth.js');
const { openDb } = await import('../src/db/index.js');
const { createApp } = await import('../src/index.js');
const { analyzeDirectory } = await import('../src/ingest/pipeline.js');
const { MockProvider } = await import('../src/llm/mock.js');
const { keywordSearch } = await import('../src/qa/retrieve.js');

const FIXTURE = path.join(import.meta.dirname, 'fixtures/sample-app');
const db = openDb(':memory:');
const app = createApp(db, new MockProvider(), null, new Auth(db, crypto.randomBytes(32)));
const get = async <T>(url: string, status = 200): Promise<T> => (await request(app).get(`/api/repos/b${url}`).expect(status)).body as T;

beforeAll(async () => {
  db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('b', 'acme/sample-app', 'https://github.com/acme/sample-app', 'ready')`).run();
  await analyzeDirectory(db, new MockProvider(), null, 'b', FIXTURE, () => undefined);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('two definitions on one line', () => {
  it('are listed, counted and shown separately', async () => {
    const dir = path.join(tmp, 'same-line');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/consts.ts'), 'export const a = 1, b = 2;\n');
    fs.writeFileSync(
      path.join(dir, 'src/use.ts'),
      "import { a, b } from './consts';\nexport function onlyA() {\n  return a;\n}\nexport function both() {\n  return a + b;\n}\n",
    );
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('c', 'acme/c', 'https://github.com/acme/c', 'ready')`).run();
    await analyzeDirectory(db, new MockProvider(), null, 'c', dir, () => undefined);
    const list = (await request(app).get('/api/repos/c/symbols?group=constant').expect(200)).body as SymbolListResponse;
    expect(list.items.map((s) => `${s.name}:${s.line}:${s.uses}`).sort()).toEqual(['a:1:2', 'b:1:1']);
    const d = (await request(app).get('/api/repos/c/symbols/detail?path=src/consts.ts&line=1&name=b').expect(200)).body as SymbolDetail;
    expect(d.symbol.name).toBe('b');
    await request(app).get('/api/repos/c/symbols/detail?path=src/consts.ts&line=1&name=gone').expect(404);
  });
});

describe('symbol list', () => {
  it('lists constants from their declarations, with counts per kind', async () => {
    const r = await get<SymbolListResponse>('/symbols?group=constant');
    expect(r.items.map((s) => `${s.path}:${s.name}`)).toEqual(expect.arrayContaining(['src/auth/jwt.ts:SECRET', 'src/db/client.ts:pool']));
    expect(r.items.every((s) => s.kind === 'constant')).toBe(true);
    expect(r.groups.constant).toBe(r.total);
    expect(r.groups.function).toBeGreaterThan(0);
  });

  it('counts uses like "Called by", sorts by them, and leaves tests out unless asked', async () => {
    const r = await get<SymbolListResponse>('/symbols?group=function');
    const getUser = r.items.find((s) => s.name === 'getUser')!;
    expect(getUser.uses).toBeGreaterThan(0);
    expect(r.items.map((s) => s.uses)).toEqual([...r.items.map((s) => s.uses)].sort((a, b) => b - a));
    expect(r.items.some((s) => s.path.startsWith('tests/'))).toBe(false);
    const all = await get<SymbolListResponse>('/symbols?tests=true');
    expect(all.repoTotal).toBeGreaterThanOrEqual(r.repoTotal);
  });

  it('filters by folder, name, exported and unused, and lists the folders on the way down', async () => {
    const r = await get<SymbolListResponse>('/symbols?dir=src/auth');
    expect(new Set(r.items.map((s) => s.path))).toEqual(new Set(['src/auth/jwt.ts']));
    expect(r.dirs).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'src', depth: 0 }), expect.objectContaining({ path: 'src/auth', depth: 1 })]),
    );
    // Children follow their parent folder.
    const paths = r.dirs.map((d) => d.path);
    expect(paths.indexOf('src/auth')).toBeGreaterThan(paths.indexOf('src'));
    expect((await get<SymbolListResponse>('/symbols?q=USER')).items.every((s) => s.name.toLowerCase().includes('user'))).toBe(true);
    expect((await get<SymbolListResponse>('/symbols?exported=true')).items.every((s) => s.exported)).toBe(true);
    expect((await get<SymbolListResponse>('/symbols?unused=true')).items.every((s) => s.uses === 0)).toBe(true);
  });

  it('shows one symbol: its code, comment or docstring, callers and callees', async () => {
    const list = await get<SymbolListResponse>('/symbols?q=getUser');
    const s = list.items.find((x) => x.name === 'getUser')!;
    const d = await get<SymbolDetail>(`/symbols/detail?path=${encodeURIComponent(s.path)}&line=${s.line}&name=${s.name}`);
    expect(d.code).toMatch(/^export async function getUser/);
    expect(d.callers.length).toBeGreaterThan(0);
    expect(d.callees.map((c) => c.name)).toContain('pool');

    const py = (await get<SymbolListResponse>('/symbols?q=send_welcome')).items[0];
    const pd = await get<SymbolDetail>(`/symbols/detail?path=${encodeURIComponent(py.path)}&line=${py.line}&name=${py.name}`);
    expect(pd.doc).toBe('Send a welcome email to a newly created user.');
    await get('/symbols/detail?path=nope.ts&line=1', 404);
  });
});

describe('text search', () => {
  it('finds exact text, saying where each match is', async () => {
    const r = await get<SearchResponse>('/search?q=pool.query');
    expect(r.total).toBe(2);
    const f = r.files.find((x) => x.path === 'src/services/userService.ts')!;
    expect(f.lines.map((l) => l.where)).toEqual(['in getUser()', 'in searchUsers()']);
    expect(f.lines[0].text.slice(...f.lines[0].ranges[0])).toBe('pool.query');
    const imp = await get<SearchResponse>('/search?q=from%20%27../db/client%27');
    expect(imp.files[0].lines[0].where).toBe('import');
  });

  it('supports match case, whole word and regular expressions', async () => {
    expect((await get<SearchResponse>('/search?q=POOL.QUERY')).total).toBe(2);
    expect((await get<SearchResponse>('/search?q=POOL.QUERY&case=true')).total).toBe(0);
    expect((await get<SearchResponse>('/search?q=getUse')).total).toBeGreaterThan(0);
    expect((await get<SearchResponse>('/search?q=getUse&word=true')).total).toBe(0);
    expect((await get<SearchResponse>('/search?q=get%5Cw*User&regex=true')).total).toBeGreaterThan(0);
    expect((await get<SearchResponse>('/search?q=(&regex=true')).error).toMatch(/Invalid regular expression/);
  });

  it('leaves test files out unless asked, and counts matching symbol and file names', async () => {
    const r = await get<SearchResponse>('/search?q=getUser');
    expect(r.files.some((f) => f.path.startsWith('tests/'))).toBe(false);
    expect((await get<SearchResponse>('/search?q=getUser&tests=true')).files.some((f) => f.path.startsWith('tests/'))).toBe(true);
    expect(r.symbolCount).toBeGreaterThan(0);
    expect((await get<SearchResponse>('/search?q=jwt')).fileNameCount).toBe(1);
    expect((await get<SearchResponse>('/search?q=pool&dir=src/auth')).total).toBe(0);
  });

  it('applies the folder before ranking cuts the results', async () => {
    // One passage only: it must be the folder's best, not the repo's best (filtered out afterwards).
    const [id] = keywordSearch(db, 'b', ['user'], 1, { scope: { dir: 'worker' } });
    expect((db.prepare('SELECT path FROM chunks WHERE id=?').get(id) as { path: string }).path).toBe('worker/tasks.py');
    expect(keywordSearch(db, 'b', ['user'], 50, { scope: { excludeTests: true } }).length).toBeGreaterThan(0);
  });

  it('counts symbol and file names the way their lists match them, whatever the text options', async () => {
    const r = await get<SearchResponse>('/search?q=%5Eget&regex=true');
    const names = await get<QuickSearchResponse>('/search/quick?q=%5Eget&only=symbols');
    expect(r.symbolCount).toBe(names.symbols.length);
    const w = await get<SearchResponse>('/search?q=user&word=true');
    const all = await get<QuickSearchResponse>('/search/quick?q=user&only=symbols');
    expect(w.symbolCount).toBe(all.symbols.length);
  });

  it('ranks passages by keywords; by meaning says embeddings are needed', async () => {
    const r = await get<SearchResponse>('/search?q=welcome%20email&mode=keywords');
    expect(r.files[0].path).toBe('worker/tasks.py');
    expect(r.files[0].lines.some((l) => l.ranges.length)).toBe(true);
    const m = await get<SearchResponse>('/search?q=welcome&mode=meaning');
    expect(m.meaningAvailable).toBe(false);
    expect(m.error).toMatch(/embeddings/);
  });
});

describe('quick search', () => {
  it('returns symbols, file names and a few text matches', async () => {
    const r = await get<QuickSearchResponse>('/search/quick?q=getuser');
    expect(r.symbols[0].name).toBe('getUser');
    expect(r.text.total).toBeGreaterThan(0);
    expect(r.text.lines.length).toBeLessThanOrEqual(4);
    expect(r.text.files).toBeGreaterThanOrEqual(new Set(r.text.lines.map((l) => l.path)).size);
    expect((await get<QuickSearchResponse>('/search/quick?q=jwt&only=files')).files.map((f) => f.path)).toEqual(['src/auth/jwt.ts']);
    expect(await get<QuickSearchResponse>('/search/quick?q=%20')).toEqual({ symbols: [], files: [], text: { total: 0, files: 0, capped: false, lines: [] } });
  });
});
