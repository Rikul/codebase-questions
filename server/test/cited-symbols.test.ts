import crypto from 'node:crypto';
import path from 'node:path';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

process.env.AUTH_DISABLED = 'true';
const { Auth } = await import('../src/auth.js');
const { openDb } = await import('../src/db/index.js');
const { createApp } = await import('../src/index.js');
const { analyzeDirectory } = await import('../src/ingest/pipeline.js');
const { MockProvider } = await import('../src/llm/mock.js');
const { citedSymbol } = await import('../src/routes/citedSymbols.js');

const sym = (name: string, line: number, endLine: number, kind = 'function', parent: string | null = null) => ({
  path: 'a.ts',
  name,
  kind,
  line,
  endLine,
  exported: true,
  parent,
  signature: null,
});
// Lines 1-4 are imports.
const SYMBOLS = [
  sym('load', 5, 30),
  sym('Billing', 40, 100, 'class'),
  sym('charge', 45, 70, 'method', 'Billing'),
  sym('audit', 72, 90, 'method', 'Billing'),
  sym('register', 110, 200),
  sym('GET /users', 120, 130, 'route'),
  sym('tiny', 202, 204),
] as Parameters<typeof citedSymbol>[0];
const at = (start: number, end = start) => {
  const s = citedSymbol(SYMBOLS, start, end);
  return s && `${s.name}${s.partial ? ' (part)' : ''}${s.more ? ` +${s.more}` : ''}`;
};

describe('the definition a cited range is about', () => {
  it('is the one the range matches, even a few lines off', () => {
    expect(at(5, 30)).toBe('load');
    expect(at(3, 31)).toBe('load');
    expect(at(44, 71)).toBe('Billing.charge');
    expect(at(40, 100)).toBe('Billing');
  });
  it('is the one that starts at a single cited line', () => {
    expect(at(5)).toBe('load');
    expect(at(120)).toBe('GET /users');
  });
  it('is the innermost one around lines inside it', () => {
    expect(at(12)).toBe('load (part)');
    expect(at(50, 52)).toBe('Billing.charge (part)');
    expect(at(125)).toBe('GET /users (part)');
    expect(at(150, 155)).toBe('register (part)');
    // Most of the range is load's, but it is still only some of load.
    expect(at(8, 24)).toBe('load (part)');
  });
  it('is the largest of several, with members counted as their class', () => {
    expect(at(1, 204)).toBe('register +3');
    expect(at(20, 60)).toBe('Billing +1');
  });
  it('is nothing for lines outside every definition', () => {
    expect(at(2)).toBeNull();
    expect(at(32, 38)).toBeNull();
    // One small definition does not stand for a long stretch of other code.
    expect(at(201, 400)).toBeNull();
  });
});

describe('POST /repos/:id/cited-symbols', () => {
  const db = openDb(':memory:');
  const app = createApp(db, new MockProvider(), null, new Auth(db, crypto.randomBytes(32)));
  const ask = (cited: unknown) => request(app).post('/api/repos/r/cited-symbols').send({ cited });
  beforeAll(async () => {
    db.prepare("INSERT INTO repos (id, name, url, status) VALUES ('r', 'r', 'upload:r', 'ready')").run();
    await analyzeDirectory(db, new MockProvider(), null, 'r', path.join(import.meta.dirname, 'fixtures/sample-app'), () => undefined);
  });

  it('answers in the order asked, with null for unknown files', async () => {
    const res = await ask([
      { path: 'src/services/userService.ts', startLine: 10, endLine: 10 },
      { path: 'no/such/file.ts', startLine: 1, endLine: 2 },
      { path: 'src/services/userService.ts', startLine: 3, endLine: 6 },
    ]);
    expect(res.status).toBe(200);
    expect(res.body.map((s: any) => s?.name ?? null)).toEqual(['searchUsers', null, 'getUser']);
  });
  it('finds the definition a name means, or nothing when that is unclear', async () => {
    const service = 'src/services/userService.ts';
    const insert = db.prepare("INSERT INTO symbols (repo_id, path, name, kind, line, end_line, parent) VALUES ('r', ?, ?, ?, 1, 2, ?)");
    insert.run('x.ts', 'makeThing', 'function', null);
    insert.run('y.ts', 'makeThing', 'function', null);
    insert.run('x.ts', 'content', 'method', 'Box');
    const res = await ask([
      { name: 'searchUsers', paths: [] },
      { name: 'makeThing', paths: [] },
      { name: 'makeThing', paths: ['y.ts'] },
      { name: 'content', paths: [] },
      { name: 'content', paths: ['x.ts'] },
      { name: 'Box.content', paths: [] },
      { name: 'Other.content', paths: ['x.ts'] },
    ]);
    expect(res.body.map((s: any) => s && `${s.path} ${s.name}`)).toEqual([
      `${service} searchUsers`,
      null,
      'y.ts makeThing',
      null,
      'x.ts Box.content',
      'x.ts Box.content',
      null,
    ]);
  });
  it('refuses bad ranges', async () => {
    expect((await ask([{ path: 'a.ts', startLine: 0, endLine: 1 }])).status).toBe(400);
    expect((await ask(Array.from({ length: 501 }, () => ({ path: 'a.ts', startLine: 1, endLine: 1 })))).status).toBe(400);
  });
});
