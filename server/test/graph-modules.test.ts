import { describe, expect, it } from 'vitest';
import { centrality, groupModules, moduleEdges, moduleOf } from '../src/ingest/graph.js';

const LANG: Record<string, string> = { ts: 'typescript', py: 'python', md: 'markdown', json: 'json', go: 'go', yml: 'yaml', css: 'css' };
const mk = (paths: string[]) => paths.map((p) => ({ path: p, lang: LANG[p.split('.').pop()!] ?? null }));
/** `id[code files / files]`, in the order groupModules returns them. */
const layout = (paths: string[], target?: number) => groupModules(mk(paths), target).map((g) => `${g.id}[${g.codeFiles}/${g.files.length}]`);
const many = (dir: string, n: number, ext = 'ts') => Array.from({ length: n }, (_, i) => `${dir}/f${i}.${ext}`);

describe('groupModules', () => {
  it('descends through container directories such as packages/ and src/', () => {
    expect(
      layout(['README.md', 'package.json', ...many('packages/a/src', 3), ...many('packages/b/src', 2), ...many('packages/c', 1), 'packages/a/package.json']),
    ).toEqual(['packages/a[3/4]', 'packages/b[2/2]', 'packages/c[1/1]', '(root)[0/2]']);
    expect(layout(['README.md', ...many('src/routes', 2), ...many('src/db', 2), ...many('src/auth', 1), 'src/index.ts'])).toEqual([
      'src/routes[2/2]',
      'src/db[2/2]',
      'src/auth[1/1]',
      'src[1/1]',
      '(root)[0/1]',
    ]);
    expect(layout([...many('services/api/src/routes', 2), ...many('services/api/src/db', 2), ...many('services/worker/src', 3), 'services/README.md'])).toEqual(
      ['services/api[4/4]', 'services/worker[3/3]', '(root)[0/1]'],
    );
  });

  it('splits a directory that is too big when it holds several code subdirectories, and sorts by code files', () => {
    expect(layout([...many('web', 2), ...many('server/api', 3), ...many('server/db', 3), ...many('docs', 2, 'md')])).toEqual([
      'server/api[3/3]',
      'server/db[3/3]',
      'web[2/2]',
      '(root)[0/2]',
    ]);
  });

  it('splits a big directory only when it has more than 3 code files', () => {
    expect(layout([...many('big/a', 2), ...many('big/b', 2)])).toEqual(['big/a[2/2]', 'big/b[2/2]']);
    expect(layout([...many('big/a', 2), ...many('big/b', 1), ...many('other', 1)])).toEqual(['big[3/3]', 'other[1/1]']);
  });

  it('leaves a directory alone when it has no subdirectory to split into', () => {
    expect(layout(many('src', 5))).toEqual(['src[5/5]']);
  });

  it('stops splitting once there are about target + 6 groups', () => {
    const wide = Array.from({ length: 30 }, (_, i) => `dir${i}/a.ts`).concat(many('src/x', 2), many('src/y', 2));
    const ids = layout(wide);
    expect(ids).toHaveLength(31);
    expect(ids[0]).toBe('src[4/4]'); // src is not split into src/x and src/y
    expect(layout([...many('a', 2), ...many('b', 2), ...many('c', 2), ...many('d/x', 2), ...many('d/y', 2)], 3)).toEqual([
      'd[4/4]',
      'a[2/2]',
      'b[2/2]',
      'c[2/2]',
    ]);
  });

  it('folds directories without code into the root group, creating it if needed', () => {
    expect(layout(['README.md', 'docs/guide.md', 'docs/api.md', 'config/app.yml', ...many('src', 2)])).toEqual(['src[2/2]', '(root)[0/4]']);
    expect(layout(['docs/a.md', 'docs/b.md', ...many('lib/core', 2), ...many('lib/util', 2)])).toEqual(['lib/core[2/2]', 'lib/util[2/2]', '(root)[0/2]']);
    expect(layout(['README.md', 'docs/a.md'])).toEqual(['(root)[0/2]']);
  });

  it('keeps files at the top level in the root group alongside directories', () => {
    expect(layout(['a.ts', 'b.py', 'x.md', ...many('lib', 2)])).toEqual(['(root)[2/3]', 'lib[2/2]']);
    expect(layout([])).toEqual([]);
  });

  it('does not count files under tests/, __tests__ or spec/ as code, unless that is all a group has', () => {
    expect(layout([...many('src/tests', 3), ...many('src/__tests__', 2), 'src/index.ts', 'src/spec/a.ts'])).toEqual([
      'src/tests[3/3]',
      'src/__tests__[2/2]',
      'src[1/1]',
      'src/spec[1/1]',
    ]);
    // `lib` is a container directory, so it splits into its own files and its tests.
    expect(layout(['lib/a.ts', 'lib/tests/t.ts', 'lib/tests/u.ts', ...many('other', 1)])).toEqual(['lib/tests[2/2]', 'lib[1/1]', 'other[1/1]']);
  });

  it('puts Go-style layouts under cmd/ and internal/ in their own modules', () => {
    expect(layout(['go.mod', ...many('cmd/server', 2), ...many('internal/store', 2), ...many('internal/http', 3), 'main.go'])).toEqual([
      'internal/http[3/3]',
      'internal/store[2/2]',
      'cmd/server[2/2]',
      '(root)[1/2]',
    ]);
  });
});

describe('moduleOf, moduleEdges and centrality', () => {
  const groups = groupModules(mk(['a/x.ts', 'a/y.ts', 'b/z.ts']));
  const edge = (from: string, to: string, line = 1) => ({ from, to, line, kind: 'import' as const });

  it('maps every file to its module', () => {
    expect(Object.fromEntries(moduleOf(groups))).toEqual({ 'a/x.ts': 'a', 'a/y.ts': 'a', 'b/z.ts': 'b' });
  });

  it('counts imports between modules, ignoring those inside one module or outside any, with up to five samples', () => {
    const edges = [edge('a/x.ts', 'a/y.ts'), edge('a/x.ts', 'b/z.ts', 3), edge('a/y.ts', 'b/z.ts', 4), edge('b/z.ts', 'a/x.ts', 2), edge('a/x.ts', 'ghost.ts')];
    expect(moduleEdges(edges, moduleOf(groups))).toEqual([
      {
        from: 'a',
        to: 'b',
        count: 2,
        samples: [
          { path: 'a/x.ts', line: 3, target: 'b/z.ts' },
          { path: 'a/y.ts', line: 4, target: 'b/z.ts' },
        ],
      },
      { from: 'b', to: 'a', count: 1, samples: [{ path: 'b/z.ts', line: 2, target: 'a/x.ts' }] },
    ]);
    const many6 = Array.from({ length: 7 }, (_, i) => edge('a/x.ts', 'b/z.ts', i + 1));
    const [e] = moduleEdges(many6, moduleOf(groups));
    expect([e.count, e.samples.length]).toEqual([7, 5]);
  });

  it('scores files by imports: 2 for each time it is imported, 1 for each import it makes', () => {
    const c = centrality([edge('a', 'b'), edge('c', 'b'), edge('a', 'c')]);
    expect(Object.fromEntries(c)).toEqual({ a: 2, b: 4, c: 3 });
  });
});
