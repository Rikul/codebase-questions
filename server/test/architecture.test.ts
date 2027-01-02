import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Architecture } from '@cq/shared';
import { defaultExpanded, defaultView, viewArchitecture } from '@cq/shared';
import { openDb } from '../src/db/index.js';
import { exportProject, importProject } from '../src/export/export.js';
import { buildHierarchy, flatten, MAX_CHILDREN } from '../src/ingest/hierarchy.js';
import { linkHttpCalls, pathMatches, pathSegments } from '../src/ingest/http.js';
import { parseFile } from '../src/ingest/parse.js';
import { analyzeDirectory } from '../src/ingest/pipeline.js';
import { MockProvider } from '../src/llm/mock.js';
import { getArchitecture } from '../src/routes/queries.js';

const FIXTURE = path.join(import.meta.dirname, 'fixtures/sample-app');
const ts = (p: string) => ({ path: p, lang: 'typescript' });

describe('component hierarchy', () => {
  it('uses packages as the top level in a workspace', () => {
    const files = [
      { path: 'package.json', lang: 'json', content: JSON.stringify({ name: 'root', workspaces: ['server', 'web'] }) },
      { path: 'server/package.json', lang: 'json', content: JSON.stringify({ name: '@x/server' }) },
      ts('server/src/index.ts'),
      ts('server/src/routes/a.ts'),
      ts('server/src/routes/b.ts'),
      ts('server/src/db/index.ts'),
      { path: 'web/package.json', lang: 'json', content: JSON.stringify({ name: '@x/web' }) },
      ts('web/src/main.tsx'),
      ts('web/src/components/A.tsx'),
      ts('web/src/components/B.tsx'),
      ts('shared/src/index.ts'),
    ];
    const tree = buildHierarchy(files);
    expect(tree.map((n) => [n.name, n.kind])).toEqual([
      ['@x/server', 'package'],
      ['@x/web', 'package'],
      ['Shared', 'module'],
    ]);
    const server = tree[0];
    expect(flatten(server.children).map(({ node }) => node.path)).toEqual(expect.arrayContaining(['server/src/routes', 'server/src/db']));
    // Every code file has exactly one owner.
    const owned = flatten(tree).flatMap(({ node }) => node.ownFiles);
    expect(new Set(owned).size).toBe(owned.length);
    for (const f of files.filter((x) => x.lang === 'typescript')) expect(owned).toContain(f.path);
  });

  it('uses modules as the top level for a single package, nesting subdirectories', () => {
    const tree = buildHierarchy([
      { path: 'package.json', lang: 'json', content: '{"name":"app"}' },
      ts('src/index.ts'),
      ts('src/routes/users.ts'),
      ts('src/routes/posts.ts'),
      ts('src/routes/admin/x.ts'),
      ts('src/routes/admin/y.ts'),
      ts('src/db/client.ts'),
      ts('lib/util.ts'),
    ]);
    expect(tree.every((n) => n.kind !== 'package')).toBe(true);
    const routes = flatten(tree).find(({ node }) => node.path === 'src/routes')!.node;
    expect(routes.children.map((c) => c.path)).toEqual(['src/routes/admin']);
  });

  it('keeps a lone source folder of plain files as a component with a path', () => {
    const tree = buildHierarchy([{ path: 'package.json', lang: 'json', content: '{"name":"app"}' }, ts('src/index.ts'), ts('src/utils.ts')]);
    const owner = flatten(tree).find(({ node }) => node.ownFiles.includes('src/index.ts'))!.node;
    expect(owner.path).toBe('src');
  });

  it('keeps nested directories under their parents instead of making them peers', () => {
    const tree = buildHierarchy([
      ts('server/src/index.ts'),
      ts('server/src/routes/a.ts'),
      ts('server/src/routes/b.ts'),
      ts('server/src/db/a.ts'),
      ts('server/src/db/b.ts'),
      ts('web/src/main.tsx'),
      ts('web/src/components/A.tsx'),
      ts('web/src/components/B.tsx'),
      ts('web/src/pages/Home.tsx'),
      ts('web/src/pages/Repo.tsx'),
    ]);
    expect(tree.map((n) => n.name)).toEqual(['Server', 'Web']);
    expect(flatten(tree[0].children).map(({ node }) => node.path)).toEqual(expect.arrayContaining(['server/src/routes', 'server/src/db']));
    expect(flatten(tree[1].children).map(({ node }) => node.path)).toEqual(expect.arrayContaining(['web/src/components', 'web/src/pages']));
  });

  it('treats only top-level tooling folders as tooling, not app folders with the same name', () => {
    // src/ has nine subfolders including config/ and assets/, which import the code next to them.
    const dirs = ['config', 'assets', 'a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const files = dirs.flatMap((d) => [0, 1, 2, 3].map((j) => ts(`src/${d}/m${j}.ts`)));
    const edges = [
      { from: 'src/config/m0.ts', to: 'src/a/m0.ts' },
      { from: 'src/a/m1.ts', to: 'src/config/m1.ts' },
      { from: 'src/assets/m0.ts', to: 'src/b/m0.ts' },
    ];
    const all = flatten(buildHierarchy(files, false, edges));
    const groupOf = (p: string) => all.find(({ node }) => node.kind === 'group' && node.paths!.includes(p))?.node.id;
    expect(groupOf('src/config')).toBeDefined();
    expect(groupOf('src/config')).toBe(groupOf('src/a'));
  });

  it('never groups a tests or tooling folder with application code', () => {
    // Nine siblings with no imports between them: eight code folders and one tests folder.
    const files = [...'abcdefgh'].flatMap((d) => [0, 1, 2, 3].map((j) => ts(`${d}/m${j}.ts`))).concat([ts('tests/x.ts')]);
    const tree = buildHierarchy(files);
    expect(tree.length).toBeLessThanOrEqual(MAX_CHILDREN);
    const tests = flatten(tree).find(({ node }) => node.path === 'tests')!;
    expect(tests.parent).toBeNull();
    for (const { node } of flatten(tree)) if (node.kind === 'group') expect(node.paths).not.toContain('tests');
  });

  it('keeps top-level groups of code apart from tooling folders in a workspace', () => {
    // Five packages, plus loose code folders and tooling folders outside them: the loose folders are
    // grouped first, then the top level is capped again with those groups in it.
    // Big packages and tiny tooling folders, so the tooling group is the smallest box when the top level is capped.
    const pkg = (d: string) => [
      { path: `${d}/package.json`, lang: 'json', content: JSON.stringify({ name: d }) },
      ...Array.from({ length: 12 }, (_, j) => ts(`${d}/src/m${j}.ts`)),
    ];
    const files = [
      { path: 'package.json', lang: 'json', content: JSON.stringify({ name: 'root', workspaces: ['packages/*'] }) },
      ...['p1', 'p2', 'p3', 'p4', 'p5'].flatMap((d) => pkg(`packages/${d}`)),
      ...'abcdefghij'.split('').flatMap((d) => [0, 1, 2, 3].map((j) => ts(`${d}/m${j}.ts`))),
      ...['docs', 'scripts', 'examples'].map((d) => ts(`${d}/x.ts`)),
    ];
    const tree = buildHierarchy(files);
    const meta = new Set(['docs', 'scripts', 'examples']);
    const dirsOf = (n: ReturnType<typeof flatten>[number]['node']): string[] => (n.kind === 'group' ? n.children.flatMap(dirsOf) : [n.path]);
    for (const { node } of flatten(tree)) {
      if (node.kind !== 'group') continue;
      const dirs = dirsOf(node);
      const kinds = new Set(dirs.map((d) => (meta.has(d) ? 'meta' : 'code')));
      expect(kinds.size, `group ${node.name}: ${dirs.join(', ')}`).toBe(1);
    }
  });

  it('keeps code at the repository root apart from tooling folders', () => {
    // A root index.ts next to many code folders and tiny docs/scripts/examples folders.
    const files = [
      ts('index.ts'),
      ...'abcdefghij'.split('').flatMap((d) => [0, 1, 2, 3].map((j) => ts(`${d}/m${j}.ts`))),
      ...['docs', 'scripts', 'examples'].map((d) => ts(`${d}/x.ts`)),
    ];
    const all = flatten(buildHierarchy(files));
    const root = all.find(({ node }) => node.ownFiles.includes('index.ts'))!;
    const dirsOf = (n: (typeof all)[number]['node']): string[] => (n.kind === 'group' ? n.children.flatMap(dirsOf) : [n.path]);
    for (const { node } of all)
      if (node.kind === 'group' && dirsOf(node).includes('')) expect(dirsOf(node).some((d) => ['docs', 'scripts', 'examples'].includes(d))).toBe(false);
    expect(root.node.path).toBe('');
  });

  it('caps each level at a few boxes, grouping directories that import each other', () => {
    // 30 feature folders; features 0-9 import each other, as do 10-19.
    const files = Array.from({ length: 30 }, (_, i) => [0, 1, 2].map((j) => ts(`src/features/f${String(i).padStart(2, '0')}/m${j}.ts`))).flat();
    const edges = Array.from({ length: 30 }, (_, i) => i)
      .filter((i) => i < 20 && i % 10 !== 9)
      .map((i) => ({ from: `src/features/f${String(i).padStart(2, '0')}/m0.ts`, to: `src/features/f${String(i + 1).padStart(2, '0')}/m0.ts` }));
    const tree = buildHierarchy(files, false, edges);
    const all = flatten(tree);
    expect(tree.length).toBeLessThanOrEqual(MAX_CHILDREN);
    for (const { node } of all) expect(node.children.length).toBeLessThanOrEqual(MAX_CHILDREN);
    const owned = all.flatMap(({ node }) => node.ownFiles);
    expect(new Set(owned).size).toBe(owned.length);
    expect(owned.sort()).toEqual(files.map((f) => f.path).sort());
    // Connected features end up in the same group.
    const groupOf = (p: string) => all.find(({ node }) => node.kind === 'group' && node.paths!.includes(p))?.node.id;
    expect(groupOf('src/features/f01')).toBeDefined();
    expect(groupOf('src/features/f01')).toBe(groupOf('src/features/f08'));
    expect(groupOf('src/features/f11')).toBe(groupOf('src/features/f18'));
    expect(groupOf('src/features/f01')).not.toBe(groupOf('src/features/f11'));
  });
});

describe('HTTP call matching', () => {
  it('normalizes parameters and allows a mount prefix on the client side', () => {
    expect(pathSegments('/repos/${repo.id}/reviews?x=1')).toEqual(['repos', '*', 'reviews']);
    expect(pathSegments('/repos/:id/reviews')).toEqual(['repos', '*', 'reviews']);
    expect(pathMatches(pathSegments('/api/users'), pathSegments('/users'))).toBe(true);
    expect(pathMatches(pathSegments('/repos/abc/reviews'), pathSegments('/repos/:id'))).toBe(false);
    expect(pathMatches(pathSegments('/x/y/z/users'), pathSegments('/users'))).toBe(false);
  });

  it('extracts API calls but not route declarations or navigation', () => {
    const fx = parseFile(
      'web/a.ts',
      'typescript',
      "fetch('/api/users');\napi<X>(`/repos/${id}/files?path=${p}`);\nnavigate('/home');\nimport x from '/abs.js';\n",
    );
    expect(fx.httpCalls.map((c) => c.path)).toEqual(['/api/users', '/repos/${id}/files?path=${p}']);
    const server = parseFile('server/r.ts', 'typescript', "router.get('/users', h);\n");
    expect(server.httpCalls).toEqual([]);
  });

  it('links a client call to the route that handles it', () => {
    const facts = new Map([
      ['web/App.tsx', parseFile('web/App.tsx', 'typescript', "fetch('/api/users/' + id);\nfetch('/api/users');\n")],
      ['src/routes/users.ts', parseFile('src/routes/users.ts', 'typescript', "usersRouter.get('/users/:id', h);\nusersRouter.get('/users', h);\n")],
    ]);
    const links = linkHttpCalls(facts);
    expect(links).toContainEqual(expect.objectContaining({ client: 'web/App.tsx', server: 'src/routes/users.ts', route: '/users' }));
  });
});

describe('architecture views', () => {
  const comp = (id: string, parentId?: string, extra: object = {}) => ({
    id,
    name: id,
    type: 'service' as const,
    description: '',
    responsibilities: [],
    paths: [id],
    ...(parentId ? { parentId } : {}),
    ...extra,
  });
  const link = (from: string, to: string, weight = 1) => ({
    id: `${from}--${to}`,
    from,
    to,
    kind: 'calls' as const,
    label: '',
    description: '',
    evidence: [{ path: `${from}.ts`, startLine: 1 }],
    weight,
  });
  const arch: Architecture = {
    overview: '',
    components: [
      comp('pkg', undefined, { expandByDefault: true }),
      comp('a', 'pkg'),
      comp('b', 'pkg'),
      comp('a1', 'a'),
      comp('a2', 'a'),
      comp('c'),
      comp('d'),
      comp('util'),
      comp('e'),
      comp('f'),
      comp('g'),
    ],
    connections: [
      link('a1', 'b', 2),
      link('a2', 'b', 3),
      link('a1', 'a2'),
      link('c', 'd'),
      link('d', 'b'),
      link('c', 'b'),
      link('a1', 'util'),
      link('b', 'util'),
      link('c', 'util'),
      link('d', 'util'),
    ],
  };

  it('lifts connections to visible components and merges them', () => {
    const v = viewArchitecture(arch, defaultExpanded(arch));
    expect(v.components.find((c) => c.id === 'pkg')).toMatchObject({ container: true });
    expect(v.components.some((c) => c.id === 'a1')).toBe(false);
    const ab = v.connections.find((e) => e.from === 'a' && e.to === 'b')!;
    expect(ab.weight).toBe(5);
    // a1 → a2 is internal to a once a is collapsed.
    expect(v.connections.some((e) => e.from === e.to)).toBe(false);
    // Fully collapsed: pkg stands in for a, b and their children.
    const collapsed = viewArchitecture(arch, new Set());
    expect(collapsed.visibleOf.get('a1')).toBe('pkg');
    expect(collapsed.connections.find((e) => e.from === 'c' && e.to === 'pkg')).toBeTruthy();
  });

  it('flags hub targets and edges implied by longer paths', () => {
    const v = viewArchitecture(arch, defaultExpanded(arch));
    expect(v.connections.filter((e) => e.to === 'util').every((e) => e.hub)).toBe(true);
    expect(v.connections.find((e) => e.from === 'c' && e.to === 'b')!.redundant).toBe(true);
    expect(v.connections.find((e) => e.from === 'c' && e.to === 'd')!.redundant).toBeFalsy();
    expect(defaultView(arch).connections.some((e) => e.to === 'util' || (e.from === 'c' && e.to === 'b'))).toBe(false);
  });
});

describe('static architecture from the sample app', () => {
  const db = openDb(':memory:');
  beforeAll(async () => {
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('s', 'acme/sample-app', 'https://github.com/acme/sample-app', 'running')`).run();
    await analyzeDirectory(db, new MockProvider(), null, 's', FIXTURE, () => undefined);
  });

  it('links the web client to the users routes over HTTP', () => {
    const arch = getArchitecture(db, 's');
    const http = arch.connections.filter((e) => e.kind === 'http');
    expect(http.length).toBeGreaterThan(0);
    const name = (id: string) => arch.components.find((c) => c.id === id)!.paths[0] ?? '';
    expect(http.some((e) => name(e.from).startsWith('web') && name(e.to).startsWith('src'))).toBe(true);
  });

  it('assigns every code file to a component in the tree', () => {
    const arch = getArchitecture(db, 's');
    const ids = new Set(arch.components.map((c) => c.id));
    const rows = db
      .prepare(`SELECT path, json_extract(meta, '$.component') AS c FROM files WHERE repo_id='s' AND lang IN ('typescript','tsx','python')`)
      .all() as any[];
    for (const r of rows) expect(ids.has(r.c)).toBe(true);
  });

  it('keeps the tree and weights through export and import', () => {
    const id = importProject(db, JSON.parse(JSON.stringify(exportProject(db, 's', true))));
    const a = getArchitecture(db, 's');
    const b = getArchitecture(db, id);
    expect(b.components.map((c) => c.parentId)).toEqual(a.components.map((c) => c.parentId));
    expect(b.connections.map((e) => e.weight)).toEqual(a.connections.map((e) => e.weight));
  });
});

describe('insights step', () => {
  it('asks the model only for the shown categories, with at most 4 questions each, and no component labels', async () => {
    const db = openDb(':memory:');
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('l', 'acme/sample-app', 'https://github.com/acme/sample-app', 'running')`).run();
    const mock = new MockProvider();
    const llm = Object.create(mock) as import('../src/llm/provider.js').LLMProvider;
    Object.defineProperty(llm, 'name', { value: 'test' });
    const calls: string[] = [];
    llm.completeJSON = async <T>(opts: import('../src/llm/provider.js').JSONOptions<T>): Promise<T> => {
      calls.push(opts.name);
      if (!opts.name.startsWith('insights_')) return mock.completeJSON(opts);
      const questions = Array.from({ length: 8 }, (_, i) => `${opts.name} question ${i}`);
      return opts.schema.parse({ insights: [{ kind: 'overview', title: opts.name, bodyMd: 'Text.' }], questions });
    };
    await analyzeDirectory(db, llm, null, 'l', FIXTURE, () => undefined);
    expect(calls.filter((c) => c.startsWith('insights_')).sort()).toEqual(['insights_api', 'insights_onboarding', 'insights_repository', 'insights_security']);
    expect(calls).not.toContain('component_labels');
    // The architecture write-up is static, and still there for Ask.
    const arch = db.prepare(`SELECT title FROM insights WHERE repo_id='l' AND category='architecture'`).all() as { title: string }[];
    expect(arch.map((r) => r.title)).toContain('System overview');
    const perCategory = db.prepare(`SELECT category, count(*) n FROM suggested_questions WHERE repo_id='l' GROUP BY category`).all() as { n: number }[];
    expect(perCategory.length).toBe(5);
    expect(perCategory.every((r) => r.n <= 4)).toBe(true);
    expect(getArchitecture(db, 'l').components.every((c) => !c.label)).toBe(true);
    db.close();
  });
});
