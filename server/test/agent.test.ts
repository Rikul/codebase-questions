import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DiagramEvent, ExplainEvent, ReviewEvent } from '@cq/shared';
import { openDb } from '../src/db/index.js';
import { analyzeDirectory } from '../src/ingest/pipeline.js';
import { MockProvider } from '../src/llm/mock.js';
import { AnthropicProvider } from '../src/llm/anthropic.js';
import { OpenAIProvider } from '../src/llm/openai.js';
import { explain, resolveTarget } from '../src/agent/explain.js';
import { streamReview } from '../src/agent/review.js';
import { RepoIndex, repoTools } from '../src/agent/tools.js';
import { answerOnDiagram } from '../src/agent/diagram.js';
import { getArchitecture } from '../src/routes/queries.js';
import { startFakeApi } from './fakeApi.js';

const FIXTURE = path.join(import.meta.dirname, 'fixtures/sample-app');
const VALID = {
  what: 'Service with user queries [src/services/userService.ts:3-12]',
  howItFits: 'Used by the routes.',
  contains: [{ name: 'getUser', kind: 'function', line: 3, description: 'loads one user' }],
  callers: [{ path: 'src/routes/users.ts', line: 7, why: 'route calls getUser' }],
  callees: [
    { path: 'src/db/client.ts', line: 3, why: 'queries the pool' },
    { path: 'nonexistent/file.ts', why: 'bogus' },
  ],
};

describe('agent features', () => {
  const db = openDb(':memory:');
  const mock = new MockProvider();
  let fake: Awaited<ReturnType<typeof startFakeApi>>;
  beforeAll(async () => {
    fake = await startFakeApi();
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('r', 'acme/sample', 'https://x/y', 'ready')`).run();
    await analyzeDirectory(db, mock, null, 'r', FIXTURE, () => undefined);
  });
  afterAll(() => fake?.close());

  it('resolves a clicked name to its definition: imported, same file, package, unknown', () => {
    const ix = new RepoIndex(db, 'r');
    // `getUser(...)` at line 7 of the routes file is imported from the user service.
    expect(ix.definitionOf('src/routes/users.ts', 7, 'getUser')).toMatchObject({ path: 'src/services/userService.ts', line: 3, name: 'getUser' });
    expect(ix.definitionOf('src/routes/users.ts', 4, 'Router')).toMatchObject({ package: 'express' });
    expect(ix.definitionOf('src/routes/users.ts', 7, 'noSuchName')).toBeNull();
    expect(() => ix.definitionOf('../etc/passwd', 1, 'x')).toThrow();
  });

  it('stops a grep pattern that takes too long, and keeps the server responsive for the next one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-grep-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), `${'a'.repeat(40)}b\nplain line\n`);
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('slow', 'acme/slow', 'https://x/y', 'ready')`).run();
    await analyzeDirectory(db, mock, null, 'slow', dir, () => undefined);
    const ix = new RepoIndex(db, 'slow');
    const started = Date.now();
    expect(() => ix.grep('(a+)+$')).toThrow(/simpler/);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(ix.grep('PLAIN')).toEqual([{ path: 'a.txt', line: 2, code: 'plain line' }]);
    expect(ix.grep('PLAIN', undefined, false)).toEqual([]);
    expect(() => ix.grep('(')).toThrow(/Invalid regex/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not call a file clean in the offline review when static analysis flagged it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-clean-'));
    fs.writeFileSync(path.join(dir, 'risky.js'), 'export function run(c) {\n  return eval(c);\n}\n');
    fs.writeFileSync(path.join(dir, 'calm.js'), 'export const one = 1;\n');
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('flagged', 'acme/flagged', 'https://x/y', 'ready')`).run();
    await analyzeDirectory(db, mock, null, 'flagged', dir, () => undefined);
    const summary = async (p: string) => {
      const events: ReviewEvent[] = [];
      await streamReview(db, mock, null, 'flagged', { path: p, refresh: true }, (e) => events.push(e));
      const r = events.find((e) => e.type === 'result');
      return r?.type === 'result' ? r.review.summaryMd : '';
    };
    const risky = await summary('risky.js');
    expect(risky).not.toMatch(/No warning signs/);
    expect(risky).toMatch(/Static analysis reported 1 finding rated medium or above/);
    expect(await summary('calm.js')).toMatch(/No warning signs/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('explains a route with a dot in its path as the route', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-route-'));
    fs.writeFileSync(path.join(dir, 'app.js'), "const app = require('express')();\napp.get('/robots.txt', (req, res) => res.send('x'));\n");
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('dots', 'acme/dots', 'https://x/y', 'ready')`).run();
    await analyzeDirectory(db, mock, null, 'dots', dir, () => undefined);
    const { target } = resolveTarget(new RepoIndex(db, 'dots'), { path: 'app.js', symbol: { name: 'GET /robots.txt', line: 2 } });
    expect(target).toMatchObject({ kind: 'symbol', name: 'GET /robots.txt', symbolKind: 'route' });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('explains an imported name as its definition, not the function that calls it', () => {
    const ix = new RepoIndex(db, 'r');
    const { target } = resolveTarget(ix, { path: 'src/routes/users.ts', symbol: { name: 'getUser', line: 7 } });
    expect(target).toMatchObject({ kind: 'symbol', path: 'src/services/userService.ts', name: 'getUser', line: 3 });
  });

  it('tools are confined to the repository', async () => {
    const tools = repoTools(new RepoIndex(db, 'r'));
    const read = tools.find((t) => t.name === 'read_file')!;
    await expect(read.run({ path: '../../etc/passwd' })).rejects.toThrow(/\.\./);
    await expect(read.run({ path: '/etc/passwd' })).rejects.toThrow(/No such file/);
    expect(String(await read.run({ path: 'src/db/client.ts' }))).toContain('new Pool');
    const chain = tools.find((t) => t.name === 'importer_chain')!;
    expect(await chain.run({ path: 'src/services/userService.ts' })).toEqual(['src/index.ts → src/routes/users.ts → src/services/userService.ts']);
  });

  it('explains a file offline, then serves it from cache', async () => {
    const events: ExplainEvent[] = [];
    await explain(db, mock, null, 'r', { path: 'src/services/userService.ts' }, (e) => events.push(e));
    expect(events.filter((e) => e.type === 'step').length).toBeGreaterThan(2);
    const res = events.find((e) => e.type === 'result');
    if (res?.type !== 'result') throw new Error('no result');
    expect(res.cached).toBe(false);
    expect(res.explanation.contains.map((c) => c.name)).toEqual(['getUser', 'searchUsers']);
    expect(res.explanation.callers.some((c) => c.path === 'src/routes/users.ts' && c.symbol === 'GET /users/:id')).toBe(true);
    const again: ExplainEvent[] = [];
    await explain(db, mock, null, 'r', { path: 'src/services/userService.ts' }, (e) => again.push(e));
    expect(again.find((e) => e.type === 'result')).toMatchObject({ cached: true });
    expect(res.explanation.what).toMatch(/\*\*When:\*\* `GET \/users/);
  });

  it('shows when the code runs from explanations saved with it in a separate field', async () => {
    const req = { path: 'src/services/userService.ts' };
    const what = async () => {
      const events: ExplainEvent[] = [];
      await explain(db, mock, null, 'r', req, (e) => events.push(e));
      const res = events.find((e) => e.type === 'result') as Extract<ExplainEvent, { type: 'result' }>;
      expect(res.cached).toBe(true);
      return res.explanation.what;
    };
    await explain(db, mock, null, 'r', req, () => undefined);
    const key = `file:${req.path}`;
    const { content } = db.prepare(`SELECT content FROM explanations WHERE repo_id='r' AND key=?`).get(key) as { content: string };
    const save = (whenUsed: string) =>
      db
        .prepare(`UPDATE explanations SET content=? WHERE repo_id='r' AND key=?`)
        .run(JSON.stringify({ ...JSON.parse(content), what: 'User queries.', whenUsed }), key);
    try {
      save('On every profile page load.');
      expect(await what()).toBe('User queries.\n\n**When:** On every profile page load.');
      save('It is reached through: `GET /users [a.ts:1-2] --(a.ts:2)--> getUser [b.ts:1-2]`.');
      expect(await what()).toBe('User queries.');
    } finally {
      db.prepare(`UPDATE explanations SET content=? WHERE repo_id='r' AND key=?`).run(content, key);
    }
  });

  it('sends the static facts before the model starts, and before a cached result', async () => {
    const events: ExplainEvent[] = [];
    await explain(db, mock, null, 'r', { path: 'src/services/userService.ts', refresh: true }, (e) => events.push(e));
    const types = events.map((e) => e.type);
    expect(types.slice(0, 2)).toEqual(['target', 'facts']);
    const facts = events[1] as Extract<ExplainEvent, { type: 'facts' }>;
    expect(facts.facts.contains.map((c) => c.name)).toEqual(['getUser', 'searchUsers']);
    expect(facts.facts.callers.some((c) => c.path === 'src/routes/users.ts')).toBe(true);
    expect(facts.facts.callees.some((c) => c.path === 'src/db/client.ts')).toBe(true);
    expect(facts.facts.summary).toBeTruthy();
    const cached: ExplainEvent[] = [];
    await explain(db, mock, null, 'r', { path: 'src/services/userService.ts' }, (e) => cached.push(e));
    expect(cached.map((e) => e.type)).toEqual(['target', 'facts', 'result']);
  });

  it('gives a symbol its own callers in the facts, and no file summary', async () => {
    const events: ExplainEvent[] = [];
    await explain(db, mock, null, 'r', { path: 'src/services/userService.ts', symbol: { line: 10 } }, (e) => events.push(e));
    const facts = events.find((e) => e.type === 'facts') as Extract<ExplainEvent, { type: 'facts' }>;
    expect(facts.facts.callers[0]).toMatchObject({ path: 'src/routes/users.ts', line: 11 });
    expect(facts.facts.summary).toBeUndefined();
  });

  it('explains a symbol picked by line, with callers and callees', async () => {
    const events: ExplainEvent[] = [];
    await explain(db, mock, null, 'r', { path: 'src/services/userService.ts', symbol: { line: 10 } }, (e) => events.push(e));
    expect(events.find((e) => e.type === 'target')).toMatchObject({ target: { kind: 'symbol', name: 'searchUsers' } });
    const res = events.find((e) => e.type === 'result') as Extract<ExplainEvent, { type: 'result' }>;
    expect(res.explanation.callers[0]).toMatchObject({ path: 'src/routes/users.ts', line: 11 });
    expect(res.explanation.callees.some((c) => c.path === 'src/db/client.ts')).toBe(true);
  });

  it('runs the Anthropic tool loop: tools, rejected submission, accepted submission', async () => {
    fake.requests.length = 0;
    fake.anthropic.push(
      [
        { text: 'Let me read it.' },
        { tool: 'read_file', input: { path: 'src/services/userService.ts' } },
        { tool: 'find_references', input: { name: 'getUser' } },
      ],
      [{ tool: 'submit_explanation', input: { what: 'missing fields' } }],
      [{ tool: 'submit_explanation', input: VALID }],
    );
    const llm = new AnthropicProvider('k', 'claude-test', 'claude-test', fake.base);
    const events: ExplainEvent[] = [];
    await explain(db, llm, null, 'r', { path: 'src/services/userService.ts', refresh: true }, (e) => events.push(e));
    expect(fake.requests).toHaveLength(3);
    const second = fake.requests[1].body.messages.at(-1).content;
    expect(second.map((b: any) => b.type)).toEqual(['tool_result', 'tool_result']);
    expect(second[0].content).toContain('searchUsers');
    expect(second[1].content).toContain('src/routes/users.ts');
    expect(fake.requests[2].body.messages.at(-1).content[0]).toMatchObject({ is_error: true });
    expect(fake.requests[0].body.tools.map((t: any) => t.name)).toContain('submit_explanation');
    expect(JSON.stringify(fake.requests[0].body.system)).toMatch(/\*\*When:\*\*.*\*\*Why:\*\*/);
    expect(events.some((e) => e.type === 'reset')).toBe(true);
    const res = events.find((e) => e.type === 'result') as Extract<ExplainEvent, { type: 'result' }>;
    expect(res.explanation.what).toBe(VALID.what);
    // Links to files that do not exist are dropped.
    expect(res.explanation.callees.map((c) => c.path)).toEqual(['src/db/client.ts']);
  });

  it('runs the OpenAI tool-calls loop', async () => {
    fake.requests.length = 0;
    fake.openai.push([{ tool: 'list_symbols', input: { path: 'src/services/userService.ts' } }], [{ tool: 'submit_explanation', input: VALID }]);
    const llm = new OpenAIProvider('k', 'gpt-test', 'gpt-test', `${fake.base}/v1`);
    const events: ExplainEvent[] = [];
    await explain(db, llm, null, 'r', { path: 'src/db/client.ts', refresh: true }, (e) => events.push(e));
    const msgs = fake.requests[1].body.messages;
    expect(msgs.at(-2).tool_calls[0].function.name).toBe('list_symbols');
    expect(msgs.at(-1)).toMatchObject({ role: 'tool' });
    expect(msgs.at(-1).content).toContain('searchUsers');
    expect(events.find((e) => e.type === 'result')).toBeTruthy();
  });

  it('falls back to static analysis when the model never submits', async () => {
    fake.anthropic.push(...Array.from({ length: 20 }, () => [{ text: 'thinking' }]));
    const llm = new AnthropicProvider('k', 'claude-test', 'claude-test', fake.base);
    const events: ExplainEvent[] = [];
    await explain(db, llm, null, 'r', { path: 'src/auth/jwt.ts', refresh: true }, (e) => events.push(e));
    expect(events.some((e) => e.type === 'step' && e.step.tool === 'fallback')).toBe(true);
    expect(events.find((e) => e.type === 'result')).toBeTruthy();
    fake.anthropic.length = 0;
  });

  it('answers on the diagram with valid ids only', async () => {
    const dev: DiagramEvent[] = [];
    await answerOnDiagram(db, mock, null, 'r', 'How is a user fetched by id?', false, (e) => dev.push(e));
    const res = dev.find((e) => e.type === 'result') as Extract<DiagramEvent, { type: 'result' }>;
    const arch = getArchitecture(db, 'r');
    expect(res.answer.highlight.componentIds.length).toBeGreaterThan(1);
    for (const id of res.answer.highlight.componentIds) expect(arch.components.some((c) => c.id === id)).toBe(true);
    expect(res.answer.tour.length).toBeGreaterThan(0);

    // A model answer with unknown ids is filtered.
    fake.anthropic.push([
      {
        tool: 'submit_diagram_answer',
        input: {
          answerMd: 'x',
          highlight: { componentIds: ['nope', arch.components[0].id], connectionIds: ['bad'] },
          tour: [{ componentId: 'nope', caption: 'c' }],
        },
      },
    ]);
    const dev2: DiagramEvent[] = [];
    await answerOnDiagram(db, new AnthropicProvider('k', 'c', 'c', fake.base), null, 'r', 'anything', true, (e) => dev2.push(e));
    const r2 = dev2.find((e) => e.type === 'result') as Extract<DiagramEvent, { type: 'result' }>;
    expect(r2.answer.highlight).toEqual({ componentIds: [arch.components[0].id], connectionIds: [] });
    expect(r2.answer.tour).toEqual([]);
  });
});
