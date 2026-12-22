import { describe, expect, it } from 'vitest';
import type { FileFacts } from '../src/ingest/parse.js';
import { buildImportGraph, importKey } from '../src/ingest/graph.js';

type Src = { path: string; lang: string | null; imports?: [string, number?][] };

/** Build a graph from files that import the given specifiers (line numbers default to the import's position). */
function graph(sources: Src[], manifests: Record<string, string> = {}, tsconfigs: Record<string, string> = {}) {
  const facts = new Map<string, FileFacts>(
    sources.filter((s) => s.imports).map((s) => [s.path, { imports: s.imports!.map(([spec, line], i) => ({ spec, line: line ?? i + 1 })) } as FileFacts]),
  );
  const g = buildImportGraph(sources, facts, new Map(Object.entries(manifests)), new Map(Object.entries(tsconfigs)));
  return {
    edges: g.edges.map((e) => `${e.from}->${e.to}@${e.line}`),
    external: Object.fromEntries([...g.external].map(([f, pkgs]) => [f, [...pkgs].sort()])),
    resolved: Object.fromEntries([...g.resolved].map(([k, v]) => [k.replace('\0', ' | '), v])),
    raw: g,
  };
}
const file = (path: string, lang: string | null = null): Src => ({ path, lang });

describe('buildImportGraph: JavaScript and TypeScript', () => {
  const files: Src[] = [
    file('src/a.ts'),
    file('src/dir/index.ts'),
    file('src/legacy.ts'),
    file('src/utils/helper.ts'),
    file('lib/shared.js'),
    file('src/Card.vue'),
    {
      path: 'src/main.ts',
      lang: 'typescript',
      imports: [['./a'], ['./dir'], ['./legacy.js'], ['../lib/shared'], ['@/utils/helper'], ['~/a'], ['utils/helper'], ['./Card.vue'], ['./missing']],
    },
  ];

  it('resolves relative imports, directory indexes, .js-for-.ts, and @/ ~/ and bare paths through common roots', () => {
    const g = graph(files);
    expect(g.edges).toEqual([
      'src/main.ts->src/a.ts@1',
      'src/main.ts->src/dir/index.ts@2',
      'src/main.ts->src/legacy.ts@3',
      'src/main.ts->lib/shared.js@4',
      'src/main.ts->src/utils/helper.ts@5', // `@/utils/helper`; the bare `utils/helper` (7) is the same target
      'src/main.ts->src/Card.vue@8', // `~/a` (6) is src/a.ts again, so it adds no second edge
    ]);
    expect(g.resolved).toMatchObject({
      'src/main.ts | ./a': 'src/a.ts',
      'src/main.ts | ~/a': 'src/a.ts',
      'src/main.ts | @/utils/helper': 'src/utils/helper.ts',
      'src/main.ts | utils/helper': 'src/utils/helper.ts',
      'src/main.ts | ./Card.vue': 'src/Card.vue',
    });
    expect(g.resolved['src/main.ts | ./missing']).toBeUndefined();
  });

  it('records every specifier that resolves, but only one edge per target (the first import)', () => {
    const g = graph([
      file('x/t.ts'),
      {
        path: 'x/m.ts',
        lang: 'typescript',
        imports: [
          ['./t', 3],
          ['./t.js', 9],
        ],
      },
    ]);
    expect(g.edges).toEqual(['x/m.ts->x/t.ts@3']);
    expect(Object.keys(g.resolved)).toEqual(['x/m.ts | ./t', 'x/m.ts | ./t.js']);
  });

  it('ignores a file importing itself', () => {
    const g = graph([{ path: 'a.ts', lang: 'typescript', imports: [['./a']] }]);
    expect(g.edges).toEqual([]);
    expect(g.resolved).toEqual({});
  });

  it('lists packages as external, leaving out Node built-ins and unresolved relative paths', () => {
    const g = graph([
      { path: 'a.ts', lang: 'typescript', imports: [['react'], ['@scope/pkg/sub'], ['lodash/get'], ['fs'], ['node:path'], ['path'], ['./nope']] },
    ]);
    expect(g.external).toEqual({ 'a.ts': ['@scope/pkg', 'lodash', 'react'] });
  });

  it('only tries source roots that exist in the repository', () => {
    const noSrc = graph([file('pkg/x.ts'), { path: 'a.ts', lang: 'typescript', imports: [['pkg/x']] }]);
    expect(noSrc.edges).toEqual([]);
    expect(noSrc.external).toEqual({ 'a.ts': ['pkg'] });
    const withApp = graph([file('app/x.ts'), { path: 'a.ts', lang: 'typescript', imports: [['x']] }]);
    expect(withApp.edges).toEqual(['a.ts->app/x.ts@1']);
  });

  it('resolves tsconfig paths and baseUrl, nearest config first, and workspace packages by name', () => {
    const g = graph(
      [
        file('web/src/lib/x.ts'),
        file('web/src/config.ts'),
        file('packages/util/src/index.ts'),
        file('packages/util/src/deep.ts'),
        { path: 'web/src/app.ts', lang: 'typescript', imports: [['@app/lib/x'], ['config'], ['@w/util'], ['@w/util/deep']] },
      ],
      { 'packages/util/package.json': JSON.stringify({ name: '@w/util', main: 'dist/index.js' }) },
      { 'web/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'src', paths: { '@app/*': ['*'] } } }) },
    );
    expect(g.resolved).toEqual({
      'web/src/app.ts | @app/lib/x': 'web/src/lib/x.ts',
      'web/src/app.ts | config': 'web/src/config.ts',
      'web/src/app.ts | @w/util': 'packages/util/src/index.ts',
      'web/src/app.ts | @w/util/deep': 'packages/util/src/deep.ts',
    });
    expect(g.external).toEqual({});
  });

  it('treats Vue, Svelte and Astro files like JavaScript, and skips files without facts', () => {
    const g = graph([
      file('b.ts'),
      { path: 'a.svelte', lang: 'svelte', imports: [['./b']] },
      { path: 'c.astro', lang: 'astro', imports: [['./b']] },
      file('nofacts.ts', 'typescript'),
    ]);
    expect(g.edges).toEqual(['a.svelte->b.ts@1', 'c.astro->b.ts@1']);
  });
});

describe('buildImportGraph: Python', () => {
  const files: Src[] = [
    file('pkg/__init__.py'),
    file('pkg/mod.py'),
    file('pkg/sub/__init__.py'),
    file('pkg/sibling.py'),
    file('top.py'),
    file('src/lib/tool.py'),
    {
      path: 'pkg/main.py',
      lang: 'python',
      imports: [['pkg.mod'], ['pkg.sub'], ['.sibling'], ['..top'], ['lib.tool'], ['requests.sessions'], ['.missing'], ['os']],
    },
  ];
  it('resolves modules and packages, relative imports by leading dots, and a src/ root', () => {
    const g = graph(files);
    expect(g.edges).toEqual([
      'pkg/main.py->pkg/mod.py@1',
      'pkg/main.py->pkg/sub/__init__.py@2',
      'pkg/main.py->pkg/sibling.py@3',
      'pkg/main.py->top.py@4',
      'pkg/main.py->src/lib/tool.py@5',
    ]);
  });
  it('lists the top-level package of unresolved absolute imports as external, but not unresolved relative ones', () => {
    expect(graph(files).external).toEqual({ 'pkg/main.py': ['os', 'requests'] });
  });
});

describe('buildImportGraph: Go', () => {
  it('resolves in-module package imports to the first non-test file of the package directory', () => {
    const g = graph(
      [
        file('main.go'),
        file('internal/util/a_test.go'),
        file('internal/util/a.go'),
        file('internal/util/b.go'),
        file('svc/go.mod'),
        file('svc/api/handler.go'),
        {
          path: 'cmd/run.go',
          lang: 'go',
          imports: [['example.com/app/internal/util'], ['example.com/app'], ['fmt'], ['github.com/x/y/z/w'], ['example.com/app/none']],
        },
        { path: 'svc/main.go', lang: 'go', imports: [['example.com/svc/api']] },
      ],
      { 'go.mod': 'module example.com/app\n\ngo 1.22\n', 'svc/go.mod': 'module example.com/svc\n' },
    );
    expect(g.edges).toEqual(['cmd/run.go->internal/util/a.go@1', 'cmd/run.go->main.go@2', 'svc/main.go->svc/api/handler.go@1']);
    expect(g.external).toEqual({ 'cmd/run.go': ['github.com/x/y'] });
  });
});

describe('buildImportGraph: Rust', () => {
  const files: Src[] = [
    file('src/lib.rs'),
    file('src/util.rs'),
    file('src/net/mod.rs'),
    file('src/net/http.rs'),
    {
      path: 'src/main.rs',
      lang: 'rust',
      imports: [
        ['util'],
        ['net'],
        ['crate::net::http::get'],
        ['crate::util::helper'],
        ['super::util'],
        ['serde::Deserialize'],
        ['std::fmt'],
        ['self::x'],
        ['crate::nothing'],
      ],
    },
  ];
  it('resolves `mod x;`, crate:: and super:: paths by trimming trailing segments', () => {
    // crate::util::helper and super::util both trim to src/util.rs, which is already an edge.
    expect(graph(files).edges).toEqual(['src/main.rs->src/util.rs@1', 'src/main.rs->src/net/mod.rs@2', 'src/main.rs->src/net/http.rs@3']);
    expect(graph(files).resolved).toMatchObject({ 'src/main.rs | super::util': 'src/util.rs', 'src/main.rs | crate::util::helper': 'src/util.rs' });
  });
  it('lists other crates as external, leaving out std, core, alloc and self', () => {
    expect(graph(files).external).toEqual({ 'src/main.rs': ['serde'] });
  });
});

describe('buildImportGraph: JVM languages', () => {
  it('finds a class file whose path contains the package path; external otherwise, except java., javax. and kotlin.', () => {
    const g = graph([
      file('src/main/java/com/acme/Foo.java'),
      file('src/main/kotlin/com/acme/Bar.kt'),
      file('src/other/Foo.java'),
      {
        path: 'src/main/java/com/acme/App.java',
        lang: 'java',
        imports: [
          ['com.acme.Foo'],
          ['com.acme.Bar'],
          ['org.springframework.web.Controller'],
          ['java.util.List'],
          ['javax.inject.Inject'],
          ['kotlin.collections.List'],
        ],
      },
      { path: 'Main.scala', lang: 'scala', imports: [['com.acme.Foo']] },
    ]);
    expect(g.edges).toEqual([
      'src/main/java/com/acme/App.java->src/main/java/com/acme/Foo.java@1',
      'src/main/java/com/acme/App.java->src/main/kotlin/com/acme/Bar.kt@2',
      'Main.scala->src/main/java/com/acme/Foo.java@1',
    ]);
    expect(g.external).toEqual({ 'src/main/java/com/acme/App.java': ['org.springframework'] });
  });
});

describe('buildImportGraph: Ruby, PHP, C and C++', () => {
  it('resolves relative paths with common extensions, then falls back to a file of the same name anywhere', () => {
    const g = graph([
      file('lib/helper.rb'),
      file('lib/Util.php'),
      file('include/shared.h'),
      file('src/local.h'),
      { path: 'lib/main.rb', lang: 'ruby', imports: [['helper'], ['json']] },
      { path: 'lib/page.php', lang: 'php', imports: [['Util']] },
      { path: 'src/main.c', lang: 'c', imports: [['local.h'], ['shared.h'], ['stdio.h']] },
      { path: 'src/main.cpp', lang: 'cpp', imports: [['../include/shared.h']] },
    ]);
    expect(g.edges).toEqual([
      'lib/main.rb->lib/helper.rb@1',
      'lib/page.php->lib/Util.php@1',
      'src/main.c->src/local.h@1',
      'src/main.c->include/shared.h@2',
      'src/main.cpp->include/shared.h@1',
    ]);
    expect(g.external).toEqual({});
  });
});

describe('buildImportGraph: other languages', () => {
  it('does not resolve C# or unknown languages', () => {
    const g = graph([
      file('A.cs'),
      { path: 'B.cs', lang: 'csharp', imports: [['A']] },
      { path: 'x.zig', lang: 'zig', imports: [['./A.cs']] },
      { path: 'y', lang: null, imports: [['./A.cs']] },
    ]);
    expect(g.edges).toEqual([]);
    expect(g.external).toEqual({});
    expect(importKey('a', 'b')).toBe('a\0b');
  });
});

describe('buildImportGraph: tsconfig aliases', () => {
  const resolveWith = (tsconfigs: Record<string, string>, files: string[], from: string, specs: string[]) =>
    graph([...files.map((f) => file(f)), { path: from, lang: 'typescript', imports: specs.map((s) => [s] as [string]) }], {}, tsconfigs).resolved;
  const cfg = (compilerOptions: unknown) => JSON.stringify({ compilerOptions });

  it('maps exact patterns, wildcards with a suffix, and tries each target in order', () => {
    const r = resolveWith(
      {
        'web/tsconfig.json': cfg({
          baseUrl: '.',
          paths: { config: ['src/config.ts'], '@x/*/api': ['src/*/api.ts'], '@m/*': ['gen/*', 'src/*'], '@lib/*': ['lib/*'] },
        }),
      },
      ['web/src/config.ts', 'web/src/user/api.ts', 'web/src/m1.ts', 'web/lib/deep/index.ts'],
      'web/src/app.ts',
      ['config', '@x/user/api', '@m/m1', '@lib/deep', '@lib/none'],
    );
    expect(r).toEqual({
      'web/src/app.ts | config': 'web/src/config.ts',
      'web/src/app.ts | @x/user/api': 'web/src/user/api.ts',
      'web/src/app.ts | @m/m1': 'web/src/m1.ts',
      'web/src/app.ts | @lib/deep': 'web/lib/deep/index.ts',
    });
  });

  it('uses baseUrl alone, and also when no path pattern matches', () => {
    const files = ['web/src/utils/helper.ts', 'web/src/other.ts'];
    expect(resolveWith({ 'web/tsconfig.json': cfg({ baseUrl: './src' }) }, files, 'web/src/app.ts', ['utils/helper'])).toEqual({
      'web/src/app.ts | utils/helper': 'web/src/utils/helper.ts',
    });
    expect(resolveWith({ 'web/tsconfig.json': cfg({ baseUrl: 'src', paths: { '@z/*': ['zz/*'] } }) }, files, 'web/src/app.ts', ['other', '@z/q'])).toEqual({
      'web/src/app.ts | other': 'web/src/other.ts',
    });
  });

  it('prefers the config nearest the importing file, falls back to a farther one, and ignores configs of other directories', () => {
    const tsconfigs = {
      'tsconfig.json': cfg({ baseUrl: '.', paths: { '#a/*': ['root-src/*'], '#only-root/*': ['root-src/*'] } }),
      'web/tsconfig.json': cfg({ baseUrl: '.', paths: { '#a/*': ['web-src/*'] } }),
      'api/tsconfig.json': cfg({ baseUrl: '.', paths: { '#api/*': ['src/*'] } }),
    };
    const files = ['root-src/x.ts', 'web/web-src/x.ts', 'api/src/x.ts'];
    // web's own config wins for `#a`; `#only-root` is not in it, so the root config answers; api's config does not govern web/.
    expect(resolveWith(tsconfigs, files, 'web/app.ts', ['#a/x', '#only-root/x', '#api/x'])).toEqual({
      'web/app.ts | #a/x': 'web/web-src/x.ts',
      'web/app.ts | #only-root/x': 'root-src/x.ts',
    });
    // From outside web/ only the root config applies.
    expect(resolveWith(tsconfigs, files, 'other/app.ts', ['#a/x', '#api/x'])).toEqual({ 'other/app.ts | #a/x': 'root-src/x.ts' });
    // Files under api/ use api's config, then the root's.
    expect(resolveWith(tsconfigs, files, 'api/app.ts', ['#api/x', '#a/x'])).toEqual({
      'api/app.ts | #api/x': 'api/src/x.ts',
      'api/app.ts | #a/x': 'root-src/x.ts',
    });
  });

  it('skips malformed, option-less and path-less configs, ignores `extends`, and tolerates comments and trailing commas', () => {
    const files = ['src/x.ts'];
    const specs = ['#a/x'];
    const base = { baseUrl: '.', paths: { '#a/*': ['src/*'] } };
    expect(resolveWith({ 'tsconfig.json': '{ not json' }, files, 'a.ts', specs)).toEqual({});
    expect(resolveWith({ 'tsconfig.json': '{}' }, files, 'a.ts', specs)).toEqual({});
    expect(resolveWith({ 'tsconfig.json': cfg({ strict: true }) }, files, 'a.ts', specs)).toEqual({});
    expect(resolveWith({ 'tsconfig.json': JSON.stringify({ extends: './base.json' }) }, files, 'a.ts', specs)).toEqual({});
    expect(resolveWith({ 'tsconfig.json': cfg({ baseUrl: '.', paths: { '#a/*': 'src/*', '#b': [1, 2] } }) }, files, 'a.ts', specs)).toEqual({});
    expect(
      resolveWith({ 'tsconfig.json': `{\n // comment\n "compilerOptions": { "baseUrl": ".", "paths": { "#a/*": ["src/*",], }, },\n}` }, files, 'a.ts', specs),
    ).toEqual({
      'a.ts | #a/x': 'src/x.ts',
    });
    expect(resolveWith({ 'tsconfig.json': cfg(base) }, files, 'a.ts', specs)).toEqual({ 'a.ts | #a/x': 'src/x.ts' });
    // A target that is not a string is skipped; the next one is still tried.
    expect(resolveWith({ 'tsconfig.json': cfg({ baseUrl: '.', paths: { '#b': [1, 'src/x.ts'] } }) }, files, 'a.ts', ['#b'])).toEqual({
      'a.ts | #b': 'src/x.ts',
    });
  });
});
