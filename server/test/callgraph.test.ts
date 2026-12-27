import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CallGraph } from '../src/agent/callgraph.js';
import { explain, resolveTarget, staticLinks } from '../src/agent/explain.js';
import { RepoIndex, repoTools } from '../src/agent/tools.js';
import { openDb } from '../src/db/index.js';
import { buildImportGraph } from '../src/ingest/graph.js';
import { parseFile } from '../src/ingest/parse.js';
import { buildRefs } from '../src/ingest/refs.js';
import { extractCode } from '../src/ingest/code/index.js';
import { treeSitterExtract } from '../src/ingest/code/treesitter.js';
import { analyzeDirectory } from '../src/ingest/pipeline.js';
import { AnthropicProvider } from '../src/llm/anthropic.js';
import { MockProvider } from '../src/llm/mock.js';
import { startFakeApi } from './fakeApi.js';

const POLYGLOT = path.join(import.meta.dirname, 'fixtures/polyglot');
const SAMPLE = path.join(import.meta.dirname, 'fixtures/sample-app');

function setup(id: string, dir: string) {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'acme/x', 'https://x/y', 'running')`).run(id);
  return { db, ready: analyzeDirectory(db, new MockProvider(), null, id, dir, () => undefined) };
}

describe('static references across languages', () => {
  const { db, ready } = setup('p', POLYGLOT);
  beforeAll(() => ready);
  const ref = (p: string, name: string, line?: number) =>
    db
      .prepare(`SELECT * FROM refs WHERE repo_id='p' AND path=? AND name=? ${line ? 'AND line=?' : ''} AND kind != 'import'`)
      .get(p, name, ...(line ? [line] : [])) as any;
  const sym = (p: string, name: string) => db.prepare(`SELECT * FROM symbols WHERE repo_id='p' AND path=? AND name=?`).get(p, name) as any;

  it('takes definitions from the parsers, with ranges and parents', () => {
    expect(sym('py/app/models.py', 'find_or_fail')).toMatchObject({ kind: 'method', parent: 'Repo', line: 8, end_line: 12 });
    expect(sym('go/store/store.go', 'MustGet')).toMatchObject({ kind: 'method', parent: 'Store', line: 9, end_line: 15 });
    expect(sym('java/com/acme/Api.java', 'validate')).toMatchObject({ kind: 'method', parent: 'Api', exported: 0 });
    expect(sym('rb/greeter.rb', 'format_name')).toMatchObject({ kind: 'method', parent: 'Greeter' });
    expect(sym('ts/src/billing.ts', 'audit')).toMatchObject({ kind: 'method', parent: 'Billing', exported: 0 });
  });

  it('resolves TypeScript calls through the type checker', () => {
    expect(ref('ts/src/handler.ts', 'charge')).toMatchObject({
      kind: 'call',
      from_symbol: 'POST /charge',
      target_path: 'ts/src/billing.ts',
      target_symbol: 'Billing.charge',
      confidence: 'typed',
    });
    expect(ref('ts/src/billing.ts', 'audit')).toMatchObject({ target_symbol: 'Billing.audit', confidence: 'typed' });
    // A member of an imported package's export resolves to the package.
    expect(ref('ts/src/billing.ts', 'Stripe')).toMatchObject({ kind: 'call', target_path: 'pkg:stripe', confidence: 'external' });
  });

  it('resolves self/this calls to the class, including inherited methods', () => {
    expect(ref('py/app/models.py', 'find')).toMatchObject({ target_symbol: 'Repo.find', confidence: 'member' });
    expect(ref('py/app/service.py', 'find_or_fail')).toMatchObject({
      from_symbol: 'Service.profile',
      target_path: 'py/app/models.py',
      target_symbol: 'Repo.find_or_fail',
      confidence: 'member',
    });
    expect(ref('java/com/acme/Api.java', 'validate')).toMatchObject({ target_symbol: 'Api.validate', confidence: 'member' });
    // A Go method's receiver variable acts like self.
    expect(ref('go/store/store.go', 'Get')).toMatchObject({ target_symbol: 'Store.Get', confidence: 'member' });
  });

  it('resolves imports, aliases and package members', () => {
    expect(ref('py/app/service.py', 'open_db')).toMatchObject({
      kind: 'call',
      target_path: 'py/app/models.py',
      target_symbol: 'connect',
      confidence: 'import',
    });
    expect(ref('py/app/service.py', 'get')).toMatchObject({ target_path: 'pkg:requests', target_symbol: 'requests.get', confidence: 'external' });
    expect(ref('go/cmd/main.go', 'New')).toMatchObject({ target_path: 'go/store/store.go', target_symbol: 'New', confidence: 'import' });
    expect(ref('go/cmd/main.go', 'Println')).toMatchObject({ target_path: 'pkg:fmt', confidence: 'external' });
    expect(ref('java/com/acme/Api.java', 'Repo', 6)).toMatchObject({ target_path: 'java/com/acme/Repo.java', confidence: 'import' });
  });

  it('only guesses by name for member calls on unknown receivers, and says so', () => {
    expect(ref('java/com/acme/Api.java', 'load')).toMatchObject({ target_symbol: 'Repo.load', confidence: 'name-only' });
  });

  it('keeps calls through an interface, resolved to an implementation by name', () => {
    expect(ref('ts/src/llm.ts', 'complete', 12)).toMatchObject({
      kind: 'call',
      from_symbol: 'ask',
      target_symbol: 'EchoProvider.complete',
      confidence: 'name-only',
    });
  });

  it("resolves Kotlin imports of the repository's own top-level functions instead of calling them a package", () => {
    expect(ref('kt/com/acme/app/App.kt', 'formatName', 6)).toMatchObject({
      kind: 'call',
      target_path: 'kt/com/acme/util/Strings.kt',
      target_symbol: 'formatName',
    });
  });

  it('follows only construction when a flow reaches a class', () => {
    const g = new CallGraph(new RepoIndex(db, 'p'));
    const flow = g.flow(g.resolve('checkout'), 3);
    expect(flow).toMatch(/→ line 4: Billing ts\/src\/billing\.ts/);
    expect(flow).not.toContain('Billing.audit');
    expect(flow).not.toContain('stripe');
  });

  it('runs named constructors (__init__) when a flow constructs a class, and only them', () => {
    const g = new CallGraph(new RepoIndex(db, 'p'));
    const flow = g.flow(g.resolve('run_jobs'), 3);
    expect(flow).toMatch(/→ line 15: Worker py\/app\/jobs\.py/);
    expect(flow).toMatch(/→ line 7: connect py\/app\/models\.py/);
    expect(flow).toContain('env: DB_URL');
    expect(flow).not.toContain('DRAIN_TOKEN');
  });

  it('ends call paths at main functions and decorated route handlers', () => {
    const g = new CallGraph(new RepoIndex(db, 'p'));
    const go = g.paths(g.resolve('Store.Get'));
    expect(go.note).toBeUndefined();
    expect(go.paths[0]).toMatch(/^main \[go\/cmd\/main\.go:9-12\]/);
    const py = g.paths(g.resolve('connect'));
    expect(py.note).toBeUndefined();
    expect(py.paths.join('\n')).toMatch(/list_users \[py\/app\/api\.py/);
  });

  it('does not link a member call on an imported value to an unrelated same-named definition', () => {
    const r = ref('py/app/client.py', 'get', 5);
    expect(r?.target_symbol ?? null).not.toBe('get');
  });

  it('resolves a named route handler registered over several lines', () => {
    const g = new CallGraph(new RepoIndex(db, 'p'));
    expect(g.route('POST /checkout')).toMatchObject({ path: 'ts/src/checkout.ts', name: 'POST /checkout → checkout' });
  });

  it('notes files whose parser failed in pass 1 instead of failing silently', async () => {
    const files = [{ path: 'a.ts', lang: 'typescript', content: 'export const a = 1;\n' }];
    const facts = new Map(files.map((f) => [f.path, parseFile(f.path, f.lang, f.content)]));
    const { TsProject } = await import('../src/ingest/code/typescript.js');
    const orig = TsProject.prototype.extract;
    TsProject.prototype.extract = () => {
      throw new Error('boom');
    };
    try {
      const code = await extractCode(files, facts, { tsMaxFiles: 10, tsBudgetMs: 1000 });
      expect(code.notes.join('\n')).toMatch(/Parsing a\.ts for definitions failed \(boom\)/);
      expect(facts.get('a.ts')!.symbols.map((s) => s.name)).toEqual(['a']);
    } finally {
      TsProject.prototype.extract = orig;
    }
  });

  it('binds versioned gopkg.in imports by package name', () => {
    expect(ref('go/cmd/conf.go', 'Marshal', 5)).toMatchObject({ confidence: 'external', target_symbol: 'yaml.Marshal' });
  });

  it('gives an identifier with no indexed definition no callers or callees of its file', () => {
    const links = staticLinks(
      new RepoIndex(db, 'p'),
      { kind: 'symbol', path: 'py/app/service.py', name: 'nowhere', symbolKind: 'identifier', line: 7 },
      undefined,
    );
    expect(links).toMatchObject({ callers: [], callees: [] });
  });

  it('builds call trees, paths and flows from the references', () => {
    const g = new CallGraph(new RepoIndex(db, 'p'));
    const charge = g.resolve('Billing.charge');
    expect(g.tree(charge, 'callers', 2)).toContain('POST /charge ts/src/handler.ts:7-9');
    const down = g.tree(g.resolve('POST /charge'), 'callees', 2);
    expect(down).toMatch(/→ Billing\.charge ts\/src\/billing\.ts:6-9/);
    expect(down).toMatch(/→ Billing\.audit ts\/src\/billing\.ts:11-13/);
    expect(g.paths(g.resolve('Billing.audit')).paths[0]).toMatch(/^POST \/charge .*--> Billing\.charge .*--> Billing\.audit/);
    const flow = g.flow(g.resolve('POST /charge'), 3);
    expect(flow).toContain('Billing.charge');
    expect(flow).toMatch(/env: STRIPE_KEY|uses .*stripe/);
  });
});

describe('call graph tools', () => {
  const { db, ready } = setup('s', SAMPLE);
  beforeAll(() => ready);
  const tools = () => new Map(repoTools(new RepoIndex(db, 's')).map((t) => [t.name, t]));
  const run = (name: string, input: Record<string, unknown>) =>
    tools()
      .get(name)!
      .run(input as never);

  it('lists entry points with the handler each route resolves to', async () => {
    const r = (await run('list_entry_points', {})) as any;
    expect(r.routes).toEqual(expect.arrayContaining([{ route: 'GET /users/:id', handler: 'GET /users/:id', at: 'src/routes/users.ts:6-8' }]));
    expect(r.entryFiles).toContain('src/index.ts');
  });

  it('answers callers, callees and paths', async () => {
    expect(await run('call_graph', { name: 'getUser', direction: 'callers' })).toMatch(/← GET \/users\/:id src\/routes\/users\.ts:6-8 \(line 7\)/);
    expect(await run('call_graph', { name: 'GET /users/:id', direction: 'callees', depth: 2 })).toMatch(/→ getUser src\/services\/userService\.ts:3-6/);
    const paths = (await run('call_paths', { name: 'searchUsers' })) as any;
    expect(paths.paths[0]).toMatch(/^GET \/users .*--> searchUsers/);
    expect(await run('call_paths', { name: 'searchUsers', from_name: 'getUser' })).toMatch(/No static call chain/);
  });

  it('traces a flow with its side effects', async () => {
    const flow = String(await run('trace_flow', { name: 'GET /users', depth: 3 }));
    expect(flow).toMatch(/→ line 11: searchUsers src\/services\/userService\.ts:8-12/);
    expect(flow).toMatch(/! sql-concat at line 10/);
  });

  it('goes to the definition of a use, and finds exact references', async () => {
    expect(await run('go_to_definition', { path: 'src/routes/users.ts', line: 7, name: 'getUser' })).toMatchObject({
      definedIn: 'src/services/userService.ts',
      line: 3,
      confidence: 'typed',
    });
    expect(await run('go_to_definition', { path: 'src/db/client.ts', line: 3, name: 'Pool' })).toMatchObject({ package: 'pg' });
    const refs = (await run('find_references', { name: 'getUser', path: 'src/services/userService.ts' })) as any[];
    expect(refs.map((r) => `${r.path}:${r.line}`)).toEqual(['src/routes/users.ts:7', 'tests/users.test.ts:5']);
  });

  it('bounds the work of a call path search on a graph whose callers never end', () => {
    const g = new CallGraph(new RepoIndex(db, 's'));
    let next = 1000;
    let queries = 0;
    (g as any).callers = () => {
      queries++;
      const callers = Array.from({ length: 60 }, () => {
        const line = next++;
        return {
          caller: { path: 'x.ts', name: `f${line}`, kind: 'function', line, endLine: line },
          sites: [{ path: 'x.ts', line, kind: 'call', code: '' }],
          confidence: 'typed',
        };
      });
      return { callers, total: callers.length };
    };
    const r = g.paths({ path: 'x.ts', name: 'leaf', kind: 'function', line: 1, endLine: 1 });
    expect(r.paths).toEqual([]);
    expect(queries).toBeLessThanOrEqual(400);
    // A shared budget bounds several searches together.
    queries = 0;
    const budget = { left: 100 };
    for (const line of [1, 2, 3]) g.paths({ path: 'x.ts', name: 'leaf', kind: 'function', line, endLine: line }, { budget });
    expect(queries).toBe(100);
  });

  it('limits and counts the importers of top-level code', () => {
    const g = new CallGraph(new RepoIndex(db, 's'));
    const all = g.callers({ path: 'src/services/userService.ts', name: '(top level)', kind: 'file', line: 0, endLine: 0, topLevel: true }, 100);
    expect(all.total).toBe(all.callers.length);
    expect(all.total).toBeGreaterThan(1);
    const one = g.callers({ path: 'src/services/userService.ts', name: '(top level)', kind: 'file', line: 0, endLine: 0, topLevel: true }, 1);
    expect(one).toMatchObject({ total: all.total });
    expect(one.callers).toHaveLength(1);
  });

  it('reads at most a fixed number of caller rows, most certain first', () => {
    const mem = openDb(':memory:');
    mem.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('c', 'c', 'https://x/c', 'ready')`).run();
    const ins = mem.prepare(
      `INSERT INTO refs (repo_id, path, line, name, kind, from_symbol, from_line, target_path, target_line, target_symbol, confidence) VALUES ('c', ?, ?, 'log', 'call', ?, ?, 'util.ts', 1, 'log', ?)`,
    );
    for (let i = 0; i < 1200; i++) ins.run(`a${String(i).padStart(4, '0')}.ts`, 2, `f${i}`, 1, 'name-only');
    ins.run('zz.ts', 5, 'main', 3, 'typed');
    const r = new CallGraph(new RepoIndex(mem, 'c')).callers({ path: 'util.ts', name: 'log', kind: 'function', line: 1, endLine: 3 }, 10);
    expect(r.truncated).toBe(true);
    expect(r.callers[0]).toMatchObject({ caller: { path: 'zz.ts' }, confidence: 'typed' });
  });

  it('asks for a name or path when trace_flow gets neither', () => {
    expect(tools().get('trace_flow')!.schema.safeParse({}).success).toBe(false);
    expect(tools().get('trace_flow')!.schema.safeParse({ path: 'src/index.ts' }).success).toBe(true);
  });

  it('reports ambiguity and missing symbols instead of guessing', async () => {
    await expect(run('call_graph', { name: 'noSuchThing', direction: 'callers' })).rejects.toThrow(/No symbol named/);
  });
});

describe('import graph aliases', () => {
  it('resolves tsconfig paths, workspace packages, and every import of the same module', () => {
    const files = [
      { path: 'tsconfig.json', lang: 'jsonc', content: '{ "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"] } } }' },
      { path: 'packages/util/package.json', lang: 'json', content: '{ "name": "@acme/util", "main": "dist/index.js" }' },
      { path: 'packages/util/src/index.ts', lang: 'typescript', content: 'export const u = 1;\n' },
      { path: 'src/lib/x.ts', lang: 'typescript', content: 'export const x = 1;\n' },
      {
        path: 'src/main.ts',
        lang: 'typescript',
        content: "import type { T } from '@app/lib/x';\nimport { x } from '@app/lib/x';\nimport { u } from '@acme/util';\n",
      },
    ];
    const facts = new Map(files.map((f) => [f.path, parseFile(f.path, f.lang, f.content)]));
    const manifests = new Map(files.filter((f) => f.path.endsWith('package.json')).map((f) => [f.path, f.content]));
    const g = buildImportGraph(files, facts, manifests, new Map([['tsconfig.json', files[0].content]]));
    expect(g.edges.map((e) => `${e.from}->${e.to}`).sort()).toEqual(['src/main.ts->packages/util/src/index.ts', 'src/main.ts->src/lib/x.ts']);
    expect(g.resolved.get('src/main.ts\0@app/lib/x')).toBe('src/lib/x.ts');
    expect(g.external.get('src/main.ts')).toBeUndefined();
  });

  it("applies a package's tsconfig only to files inside that package", () => {
    const files = [
      { path: 'web/tsconfig.json', lang: 'jsonc', content: '{ "compilerOptions": { "baseUrl": "src" } }' },
      { path: 'web/src/config.ts', lang: 'typescript', content: 'export const c = 1;\n' },
      { path: 'web/src/app.ts', lang: 'typescript', content: "import { c } from 'config';\n" },
      { path: 'api/src/index.ts', lang: 'typescript', content: "import config from 'config';\n" },
    ];
    const facts = new Map(files.map((f) => [f.path, parseFile(f.path, f.lang, f.content)]));
    const g = buildImportGraph(files, facts, new Map(), new Map([['web/tsconfig.json', files[0].content]]));
    expect(g.edges.map((e) => `${e.from}->${e.to}`)).toEqual(['web/src/app.ts->web/src/config.ts']);
    expect([...(g.external.get('api/src/index.ts') ?? [])]).toEqual(['config']);
  });

  it('resolves require() bindings in files without a parser (regex fallback)', async () => {
    const files = [
      { path: 'src/api.js', lang: 'javascript', content: 'export function fetchUsers() {\n  return [];\n}\n' },
      {
        path: 'src/App.vue',
        lang: 'vue',
        content: "<script>\nconst api = require('./api');\nexport default { created() { api.fetchUsers(); } };\n</script>\n",
      },
    ];
    const facts = new Map(files.map((f) => [f.path, parseFile(f.path, f.lang, f.content)]));
    const g = buildImportGraph(files, facts, new Map());
    const rows = await buildRefs(files, facts, g);
    expect(rows.find((r) => r.path === 'src/App.vue' && r.name === 'fetchUsers')).toMatchObject({
      targetPath: 'src/api.js',
      targetLine: 1,
      confidence: 'import',
    });
  });
});

describe('tree-sitter extraction', () => {
  it('extracts Rust, C#, PHP, Kotlin and C++ definitions and calls', async () => {
    const rust = await treeSitterExtract(
      'rust',
      'use crate::db::{open, close as shut};\npub struct S;\nimpl S {\n  pub fn m(&self) { self.n(); open(); }\n  fn n(&self) {}\n}\n',
      () => true,
    );
    expect(rust!.symbols.map((s) => `${s.parent ?? ''}.${s.name}:${s.kind}:${s.exported}`)).toEqual(['.S:type:true', 'S.m:method:true', 'S.n:method:false']);
    expect(rust!.imports.map((i) => i.spec)).toEqual(['crate::db::open', 'crate::db::close']);
    expect(rust!.bindings.find((b) => b.local === 'shut')).toMatchObject({ imported: 'close' });
    expect(rust!.occurrences.filter((o) => o.kind === 'call').map((o) => `${o.receiver ?? ''}.${o.name}`)).toEqual(['self.n', '.open']);

    const cs = await treeSitterExtract(
      'csharp',
      'using App.Db;\nnamespace N {\n public class A {\n  public void M() { var c = new Conn(); c.Q(); Helper(); }\n  void Helper() {}\n }\n}\n',
      () => true,
    );
    expect(cs!.symbols.map((s) => `${s.parent ?? ''}.${s.name}:${s.exported}`)).toEqual(['.A:true', 'A.M:true', 'A.Helper:false']);
    expect(cs!.occurrences.filter((o) => o.kind === 'call').map((o) => o.name)).toEqual(['Conn', 'Q', 'Helper']);

    const php = await treeSitterExtract(
      'php',
      '<?php\nuse App\\Db\\Conn;\nclass A {\n  public function m($a) { $c = new Conn(); $c->q($a); $this->n(); }\n  private function n() {}\n}\n',
      () => true,
    );
    expect(php!.bindings).toEqual([expect.objectContaining({ local: 'Conn', spec: 'App\\Db\\Conn' })]);
    expect(php!.occurrences.filter((o) => o.kind === 'call').map((o) => `${o.receiver ?? ''}.${o.name}`)).toEqual(['.Conn', '$c.q', '$this.n']);
    expect(php!.occurrences.some((o) => o.name === 'a')).toBe(false); // $a is a variable, not a reference

    const kt = await treeSitterExtract('kotlin', 'import com.x.Foo\nclass A { fun m() { Foo().bar() } }\n', () => true);
    expect(kt!.symbols.map((s) => `${s.parent ?? ''}.${s.name}:${s.kind}`)).toEqual(['.A:class', 'A.m:method']);

    const cpp = await treeSitterExtract(
      'cpp',
      '#include "db.h"\nclass A { public: void m(); };\nvoid A::m() { helper(); }\nstatic int helper() { return 1; }\n',
      () => true,
    );
    expect(cpp!.symbols.map((s) => `${s.parent ?? ''}.${s.name}:${s.kind}:${s.exported}`)).toEqual([
      '.A:class:true',
      'A.m:method:true',
      '.helper:function:false',
    ]);
    expect(cpp!.imports).toEqual([{ spec: 'db.h', line: 1 }]);
  });
});

describe('routes in comments', () => {
  it('skips routes in block comments and after code on the same line, but not URLs in strings', () => {
    const text = [
      '/*',
      "app.get('/fake', (req, res) => res.send('x'));",
      '*/',
      "const x = 1; // router.get('/inline', h)",
      "app.get('/real', (req, res) => res.send('http://a//b'));",
      "app.post('/after', h);",
    ].join('\n');
    expect(parseFile('src/app.js', 'javascript', text).routes.map((r) => r.path)).toEqual(['/real', '/after']);
  });

  it('treats # as a comment in Python but not inside strings', () => {
    const text = ['# @app.get("/old")', '@app.get("/users#x")', 'def users():', '    return []'].join('\n');
    expect([...new Set(parseFile('app.py', 'python', text).routes.map((r) => r.path))]).toEqual(['/users#x']);
  });
});

describe('call paths into a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-paths-'));
  const names = ['one', 'two', 'three', 'four', 'five'];
  const many = Array.from({ length: 30 }, (_, i) => i);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","dependencies":{"express":"4"}}');
  fs.writeFileSync(
    path.join(dir, 'lib.ts'),
    `function inner() { return 1; }\n${names.map((n) => `export function ${n}() { return inner(); }`).join('\n')}\nexport function twice() { return one(); }\n`,
  );
  fs.writeFileSync(path.join(dir, 'busy.ts'), 'export function busy() { return 1; }\n');
  fs.writeFileSync(
    path.join(dir, 'routes.ts'),
    [
      `import express from 'express';`,
      `import { ${names.join(', ')}, twice } from './lib';`,
      `import { busy } from './busy';`,
      `const app = express();`,
      ...names.map((n) => `app.get('/${n}', (req, res) => {\n  res.json(${n}());\n});`),
      `app.get('/twice', (req, res) => {\n  res.json(twice());\n});`,
      ...many.map((i) => `app.get('/busy${i}', (req, res) => {\n  res.json(busy());\n});`),
    ].join('\n'),
  );
  const { db, ready } = setup('f', dir);
  beforeAll(() => ready);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const links = (p: string) => staticLinks(new RepoIndex(db, 'f'), { kind: 'file', path: p }, undefined);

  it('covers every exported definition, ending each path where it enters the file', () => {
    const { paths, pathsNote } = links('lib.ts');
    expect(paths.map((p) => p.split(' [')[0]).sort()).toEqual([...names, 'twice'].map((n) => `GET /${n}`).sort());
    // GET /twice enters at twice(); its call to one() inside the file is not a second path.
    expect(paths.filter((p) => p.startsWith('GET /twice '))).toEqual([expect.stringMatching(/--> twice \[lib\.ts:\d+\]$/)]);
    expect(pathsNote).toBeUndefined();
  });

  it('says when there are more paths than it lists', () => {
    const { paths, pathsNote } = links('busy.ts');
    expect(paths).toHaveLength(25);
    expect(pathsNote).toMatch(/first 25/);
  });

  it('gives the model the same paths, and says there are more', async () => {
    const fake = await startFakeApi();
    try {
      fake.anthropic.push([{ tool: 'submit_explanation', input: { what: 'w', howItFits: 'h', contains: [] } }]);
      await explain(db, new AnthropicProvider('k', 'claude-test', 'claude-test', fake.base), null, 'f', { path: 'busy.ts' }, () => undefined);
      const prompt = JSON.stringify(fake.requests[0].body.messages);
      expect(prompt.match(/- GET \/busy\d+ \[[^\]]*\] --\(/g)).toHaveLength(25);
      expect(prompt).toContain('Only the first 25 paths are shown.');
    } finally {
      await fake.close();
    }
  });
});

describe('explaining code with lookalikes and many callers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-many-'));
  const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  write('package.json', '{"name":"x","dependencies":{"express":"4"}}');
  write('target.ts', 'export function target() { return 1; }\n');
  // A.render calls target() on its last line, right before B.render starts.
  write(
    'views.ts',
    `import { target } from './target';\nexport class A {\n  render() {\n${'    void 0;\n'.repeat(40)}    return target();\n  }\n}\nexport class B {\n  render() {\n    return 2;\n  }\n}\n`,
  );
  // 150 exports, each used through its own chain of 5 functions that ends at a route.
  write(
    'many.ts',
    range(150)
      .map((i) => `export function e${i}() { return ${i}; }`)
      .join('\n'),
  );
  write(
    'chains.ts',
    `import { ${range(150)
      .map((i) => `e${i}`)
      .join(', ')} } from './many';\n` +
      range(150)
        .map(
          (i) =>
            `function a${i}() { return e${i}(); }\nfunction b${i}() { return a${i}(); }\nfunction c${i}() { return b${i}(); }\nexport function d${i}() { return c${i}(); }`,
        )
        .join('\n'),
  );
  write(
    'routes.ts',
    `import express from 'express';\nimport { d0, d149 } from './chains';\nconst router = express.Router();\nrouter.get('/first', (req, res) => {\n  res.json(d0());\n});\nrouter.get('/last', (req, res) => {\n  res.json(d149());\n});\nexport default router;\n`,
  );
  write('index.ts', `import express from 'express';\nimport router from './routes';\nconst app = express();\napp.use(router);\napp.listen(1);\n`);
  const { db, ready } = setup('m', dir);
  beforeAll(() => ready);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ix = () => new RepoIndex(db, 'm');

  it('resolves a caller to its own method, not a same-named one nearer the call', () => {
    const caller = staticLinks(ix(), { kind: 'file', path: 'target.ts' }, undefined).callers[0];
    expect(caller.symbol).toBe('A.render');
    const at = (name: string) => resolveTarget(ix(), { path: caller.path, symbol: { name, line: caller.line } }).target.name;
    expect(at('A.render')).toBe('A.render');
    expect(at('render')).toBe('A.render');
    expect(at('B.render')).toBe('B.render');
  });

  it('reaches routes from every one of many used exports', () => {
    const { paths } = staticLinks(ix(), { kind: 'file', path: 'many.ts' }, undefined);
    expect(paths.map((p) => p.split(' [')[0])).toEqual(expect.arrayContaining(['GET /first', 'GET /last']));
  });

  it('says when a search was cut short instead of that there is no path', () => {
    const g = new CallGraph(ix());
    const e149 = g.resolve('e149');
    const short = g.paths(e149, { budget: { left: 2 } });
    expect(short).toMatchObject({ paths: [], rooted: false, cut: true, note: expect.stringMatching(/cut short/) });
    expect(new CallGraph(ix()).paths(e149)).toMatchObject({ rooted: true, cut: false });
  });

  it('names the routes a route file handles, offline', async () => {
    let what = '';
    await explain(db, new MockProvider(), null, 'm', { path: 'routes.ts' }, (e) => {
      if (e.type === 'result') what = e.explanation.what;
    });
    expect(what).toContain('**When:** on requests to `GET /first`, `GET /last`.');
  });
});
