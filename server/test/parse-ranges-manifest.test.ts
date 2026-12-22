import { describe, expect, it } from 'vitest';
import { computeRanges, parseManifest, type SymbolRef } from '../src/ingest/parse.js';

const sym = (name: string, kind: string, line: number, exported = true): SymbolRef => ({ name, kind, line, exported });
const ranges = (src: string, fam: string, symbols: SymbolRef[]) =>
  computeRanges(src.split('\n'), symbols, fam).map((s) => ({
    name: s.name,
    kind: s.kind,
    line: s.line,
    endLine: s.endLine,
    parent: s.parent,
    signature: s.signature,
  }));

describe('computeRanges', () => {
  it('ends brace-language definitions at the closing brace and nests members in their class', () => {
    const src = ['export class A {', '  go() {', '    if (x) {', '    }', '  }', '  stop() {}', '}', 'export function f() {', '  return "}";', '}'].join('\n');
    const r = ranges(src, 'js', [sym('A', 'class', 1), sym('go', 'method', 2), sym('stop', 'method', 6), sym('f', 'function', 8)]);
    expect(r).toEqual([
      expect.objectContaining({ name: 'A', endLine: 7, parent: undefined, signature: 'export class A {' }),
      expect.objectContaining({ name: 'go', endLine: 5, parent: 'A' }),
      expect.objectContaining({ name: 'stop', endLine: 6, parent: 'A' }),
      expect.objectContaining({ name: 'f', endLine: 10, parent: undefined }),
    ]);
  });

  it('skips braces in strings and comments when finding the end', () => {
    const src = ['function f() {', "  const s = '}';", '  // }', '  /* } */', '  const t = "{";', '}', 'function g() {}'].join('\n');
    const r = ranges(src, 'js', [sym('f', 'function', 1), sym('g', 'function', 7)]);
    expect(r.map((x) => x.endLine)).toEqual([6, 7]);
  });

  it('keeps a one-line statement as a one-line range', () => {
    const r = ranges('export const x = 1;\nexport const y = (a) => a;\n', 'js', [sym('x', 'variable', 1), sym('y', 'variable', 2)]);
    expect(r.map((x) => x.endLine)).toEqual([1, 2]);
  });

  it('sorts symbols by line and drops duplicates of the same name and line', () => {
    const r = ranges('function b() {}\nfunction a() {}\n', 'js', [sym('a', 'function', 2), sym('b', 'function', 1), sym('a', 'function', 2)]);
    expect(r.map((x) => x.name)).toEqual(['b', 'a']);
  });

  it('turns a "method" outside any container into a function in JS only', () => {
    const src = 'run() {\n}\n';
    expect(ranges(src, 'js', [sym('run', 'method', 1)])[0].kind).toBe('function');
    expect(ranges(src, 'java', [sym('run', 'method', 1)])[0].kind).toBe('method');
  });

  it('drops deeply indented JS functions that are not declarations (control flow)', () => {
    const src = ['function outer() {', '    if (a) {', '    }', '    helper() {', '    }', '    async inner() {', '    }', '}'].join('\n');
    const names = ranges(src, 'js', [sym('outer', 'function', 1), sym('if', 'function', 2), sym('helper', 'function', 4), sym('inner', 'function', 6)]).map(
      (x) => x.name,
    );
    expect(names).toEqual(['outer', 'inner']);
  });

  it('keeps a deeply indented function that has a parent, and does not drop in other families', () => {
    const src = ['class K {', '    m() {', '    }', '}'].join('\n');
    expect(ranges(src, 'js', [sym('K', 'class', 1), sym('m', 'method', 2)]).map((x) => x.name)).toEqual(['K', 'm']);
    const src2 = ['    func x() {', '    }'].join('\n');
    expect(ranges(src2, 'go', [sym('x', 'function', 1)]).map((x) => x.name)).toEqual(['x']);
  });

  it('ends Python definitions at the next line with equal or smaller indent', () => {
    const src = [
      'class A:',
      '    def m(self):',
      '        x = (',
      '            1,',
      '        )',
      '',
      '        return x',
      '',
      '    def n(self):',
      '        pass',
      '',
      'def top():',
      '    pass',
      'LIMIT = 5',
      '    # trailing',
    ].join('\n');
    const r = ranges(src, 'python', [
      sym('A', 'class', 1),
      sym('m', 'method', 2),
      sym('n', 'method', 9),
      sym('top', 'function', 12),
      sym('LIMIT', 'constant', 14),
    ]);
    expect(r.map((x) => [x.name, x.endLine, x.parent])).toEqual([
      ['A', 10, undefined],
      ['m', 7, 'A'],
      ['n', 10, 'A'],
      ['top', 13, undefined],
      ['LIMIT', 14, undefined],
    ]);
  });

  it('lets a closing bracket at the same indent stay inside a Python definition', () => {
    const src = ['x = dict(', '    a=1,', ')', 'def f():', '    return [', '    1,', '    ]'].join('\n');
    const r = ranges(src, 'python', [sym('f', 'function', 4)]);
    expect(r[0].endLine).toBe(7);
  });

  it('ends Ruby definitions at the `end` with the same indent', () => {
    const src = ['class User', '  def name', '    1', '  end', '  def other', '    2', '  end', 'end', 'def top', 'end'].join('\n');
    const r = ranges(src, 'ruby', [sym('User', 'class', 1), sym('name', 'method', 2), sym('other', 'method', 5), sym('top', 'function', 9)]);
    expect(r.map((x) => [x.name, x.endLine, x.parent])).toEqual([
      ['User', 8, undefined],
      ['name', 4, 'User'],
      ['other', 7, 'User'],
      ['top', 10, undefined],
    ]);
  });

  it('uses a single line for languages with no range rule', () => {
    const r = ranges('a = 1\nb = 2\n', 'lua', [sym('a', 'variable', 1)]);
    expect(r[0]).toMatchObject({ endLine: 1, signature: 'a = 1' });
  });

  it('counts tabs as four spaces for indent', () => {
    const src = ['def f():', '\tx = 1', '\ty = 2', 'def g():', '    pass'].join('\n');
    const r = ranges(src, 'python', [sym('f', 'function', 1), sym('g', 'function', 4)]);
    expect(r.map((x) => x.endLine)).toEqual([3, 5]);
  });

  it('picks the innermost container as parent, and only if it fully contains the symbol', () => {
    const src = ['class Outer {', '  class Inner {', '    void m() {}', '  }', '  void n() {}', '}', 'class After {}'].join('\n');
    const r = ranges(src, 'java', [sym('Outer', 'class', 1), sym('Inner', 'class', 2), sym('m', 'method', 3), sym('n', 'method', 5), sym('After', 'class', 7)]);
    expect(r.map((x) => [x.name, x.parent])).toEqual([
      ['Outer', undefined],
      ['Inner', 'Outer'],
      ['m', 'Inner'],
      ['n', 'Outer'],
      ['After', undefined],
    ]);
  });

  it('does not nest a symbol in a container that starts on the same line', () => {
    const r = ranges('class A { m() {} }', 'java', [sym('A', 'class', 1), sym('m', 'method', 1)]);
    expect(r.map((x) => [x.name, x.parent])).toEqual([
      ['A', undefined],
      ['m', undefined],
    ]);
  });

  it('truncates the signature at 200 characters and trims it', () => {
    const r = ranges(`   function f(${'a,'.repeat(150)}) {}`, 'js', [sym('f', 'function', 1)]);
    expect(r[0].signature).toHaveLength(200);
    expect(r[0].signature!.startsWith('function f(')).toBe(true);
  });

  it('handles a symbol line beyond the text', () => {
    const r = ranges('x', 'js', [sym('ghost', 'function', 5)]);
    expect(r[0]).toMatchObject({ signature: '', endLine: 5 });
  });

  it('gives up on brace blocks that never open within a few lines', () => {
    const src = ['const a = [', '1', '2', '3', '4', '5', '6', '7', '8', ']'].join('\n');
    const r = ranges(src, 'js', [sym('a', 'variable', 1)]);
    expect(r[0].endLine).toBe(1);
  });

  it('treats an expression-bodied definition spread over lines as ending at the first terminator', () => {
    const src = ['const f = (a) =>', '  a + 1;', 'const g = 2;'].join('\n');
    const r = ranges(src, 'js', [sym('f', 'variable', 1), sym('g', 'variable', 3)]);
    expect(r.map((x) => x.endLine)).toEqual([2, 3]);
  });
});

describe('parseManifest', () => {
  const names = (p: string, c: string) => parseManifest(p, c).map((d) => `${d.ecosystem}:${d.name}@${d.version}${d.dev ? ' dev' : ''}`);

  it('reads package.json dependencies, peer and dev dependencies, in that order', () => {
    const c = JSON.stringify({ devDependencies: { v: '1' }, peerDependencies: { p: '2' }, dependencies: { d: '^3', n: 4 } });
    expect(names('web/package.json', c)).toEqual(['npm:d@^3', 'npm:n@4', 'npm:p@2', 'npm:v@1 dev']);
    expect(parseManifest('web/package.json', c)[0]).toMatchObject({ manifest: 'web/package.json' });
  });

  it('ignores a package.json that is not valid JSON, and one with no dependencies', () => {
    expect(parseManifest('package.json', '{nope')).toEqual([]);
    expect(parseManifest('package.json', '{}')).toEqual([]);
  });

  it('reads requirements files: pins, ranges, bare names, comments, options, extras, dev files', () => {
    const c = ['celery==5.3', '# c', 'redis>=5', 'flask', '-r other.txt', 'pkg[extra]~=1.0', '  spaced == 1', 'git+https://x/y', ''].join('\n');
    expect(names('requirements.txt', c)).toEqual(['pypi:celery@==5.3', 'pypi:redis@>=5', 'pypi:flask@*', 'pypi:pkg[extra]@~=1.0', 'pypi:spaced@== 1']);
    expect(parseManifest('requirements-dev.txt', 'pytest')[0].dev).toBe(true);
    expect(parseManifest('requirements-test.txt', 'pytest')[0].dev).toBe(true);
    expect(parseManifest('requirements.txt', 'pytest')[0].dev).toBe(false);
  });

  it('reads pyproject dependencies and poetry dependencies', () => {
    const c = [
      '[project]',
      'dependencies = [',
      '  "requests>=2",',
      "  'click',",
      ']',
      '',
      '[tool.poetry.dependencies]',
      'python = "^3.11"',
      'django = "^4.2"',
      'celery = { version = "5" }',
      '',
      '[tool.other]',
      'x = "y"',
    ].join('\n');
    expect(names('pyproject.toml', c)).toEqual(['pypi:requests@>=2', 'pypi:click@*', 'pypi:django@^4.2', 'pypi:celery@ version = ']);
  });

  it('reads go.mod require lines, in blocks and single lines', () => {
    const c = [
      'module x',
      'go 1.21',
      'require github.com/a/b v1.2.3',
      'require (',
      '\tgithub.com/c/d v0.1.0-rc.1',
      '\tgolang.org/x/y v0.0.0-2020+inc // indirect',
      ')',
    ].join('\n');
    expect(names('go.mod', c)).toEqual(['go:github.com/a/b@v1.2.3', 'go:github.com/c/d@v0.1.0-rc.1', 'go:golang.org/x/y@v0.0.0-2020+inc']);
  });

  it('reads Cargo.toml dependency sections, with dev sections marked', () => {
    const c = [
      '[package]',
      'name = "x"',
      '[dependencies]',
      'serde = "1.0"',
      'tokio = { version = "1", features = ["full"] }',
      'local = { path = "../l" }',
      '[dev-dependencies]',
      'insta = "1"',
      '[build-dependencies]',
      'cc = "1"',
    ].join('\n');
    expect(names('Cargo.toml', c)).toEqual(['cargo:serde@1.0', 'cargo:tokio@1', 'cargo:local@*', 'cargo:insta@1 dev', 'cargo:cc@1']);
  });

  it('reads pom.xml dependencies with and without versions', () => {
    const c =
      '<dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>1.0</version></dependency><dependency><groupId>h</groupId><artifactId>b</artifactId></dependency></dependencies>';
    expect(names('pom.xml', c)).toEqual(['maven:g:a@1.0', 'maven:h:b@*']);
  });

  it('reads Gradle dependencies, with test configurations marked dev', () => {
    const c = ["implementation 'org.x:lib:1.2'", 'api("org.y:core:3")', "testImplementation 'junit:junit:4.13'", "compile 'a:b'"].join('\n');
    expect(names('build.gradle', c)).toEqual(['maven:org.x:lib@1.2', 'maven:org.y:core@3', 'maven:junit:junit@4.13 dev', 'maven:a:b@*']);
    expect(names('app/build.gradle.kts', 'implementation("k:l:2")')).toEqual(['maven:k:l@2']);
  });

  it('reads Gemfile, composer.json and csproj', () => {
    expect(names('Gemfile', ["source 'x'", "gem 'rails', '~> 7.0'", '  gem "puma"', '# gem "no"'].join('\n'))).toEqual([
      'rubygems:rails@~> 7.0',
      'rubygems:puma@*',
    ]);
    expect(names('composer.json', JSON.stringify({ require: { 'a/b': '^1' } }))).toEqual(['packagist:a/b@^1']);
    expect(names('composer.json', 'nope')).toEqual([]);
    expect(names('src/App.csproj', '<PackageReference Include="Newtonsoft.Json" Version="13.0.1" />')).toEqual(['nuget:Newtonsoft.Json@13.0.1']);
  });

  it('skips dependencies with an empty name', () => {
    expect(names('package.json', JSON.stringify({ dependencies: { '': '1', ok: '2' } }))).toEqual(['npm:ok@2']);
  });

  it('returns nothing for other files', () => {
    expect(parseManifest('README.md', 'dependencies')).toEqual([]);
  });
});
