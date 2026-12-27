import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { analyzeDirectory } from '../src/ingest/pipeline.js';
import { config } from '../src/config.js';
import { extractCode } from '../src/ingest/code/index.js';
import { buildImportGraph } from '../src/ingest/graph.js';
import { parseFile } from '../src/ingest/parse.js';
import type { FileFacts } from '../src/ingest/parse.js';
import { buildRefs, regexBindings, stripNonCode } from '../src/ingest/refs.js';
import { MockProvider } from '../src/llm/mock.js';

const FIXTURE = path.join(import.meta.dirname, 'fixtures/sample-app');

describe('symbol ranges and references', () => {
  const db = openDb(':memory:');
  beforeAll(async () => {
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('r', 'acme/sample', 'https://x/y', 'running')`).run();
    await analyzeDirectory(db, new MockProvider(), null, 'r', FIXTURE, () => undefined);
  });
  const sym = (p: string, n: string) => db.prepare('SELECT * FROM symbols WHERE repo_id=? AND path=? AND name=?').get('r', p, n) as any;
  const refs = (sql: string, ...a: unknown[]) => db.prepare(`SELECT * FROM refs WHERE repo_id='r' AND ${sql}`).all(...a) as any[];

  it('computes symbol ranges', () => {
    expect(sym('src/services/userService.ts', 'searchUsers')).toMatchObject({ line: 8, end_line: 12, kind: 'function' });
    expect(sym('src/routes/users.ts', 'GET /users/:id')).toMatchObject({ kind: 'route', line: 6, end_line: 8 });
    expect(sym('worker/tasks.py', 'send_welcome_email')).toMatchObject({ line: 8, end_line: 10 });
  });

  it('finds callers with their enclosing symbol', () => {
    const callers = refs(`target_path='src/services/userService.ts' AND name='getUser' AND kind='call'`);
    expect(callers).toEqual([
      expect.objectContaining({
        path: 'src/routes/users.ts',
        line: 7,
        from_symbol: 'GET /users/:id',
        from_line: 6,
        confidence: 'typed',
        target_symbol: 'getUser',
      }),
    ]);
  });

  it('finds callees inside a function, including external packages', () => {
    const inSearch = refs(`path='src/services/userService.ts' AND line BETWEEN 8 AND 12`);
    expect(inSearch).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'pool', target_path: 'src/db/client.ts', target_line: 3 })]));
    const ext = refs(`path='src/db/client.ts' AND name='Pool'`);
    expect(ext.some((r) => r.target_path === 'pkg:pg' && r.kind === 'call')).toBe(true);
  });

  it('ignores identifiers in strings and comments', () => {
    expect(stripNonCode("a('pool') // pool\nb", 'typescript')).not.toContain('pool');
    expect(stripNonCode('x = "pool"  # pool\ny', 'python').includes('pool')).toBe(false);
  });
});

/** Run buildRefs directly on in-memory files, with the real parsers or (`parsers: false`) the regex fallback. */
async function refsFor(sources: Record<string, string>, parsers = true) {
  const ext: Record<string, string> = { js: 'javascript', ts: 'typescript', py: 'python' };
  const files = Object.entries(sources).map(([p, content]) => ({ path: p, lang: ext[p.split('.').pop()!] ?? null, content }));
  const facts = new Map<string, FileFacts>(files.map((f) => [f.path, parseFile(f.path, f.lang, f.content)]));
  const code = parsers ? await extractCode(files, facts, config.code) : undefined;
  const graph = buildImportGraph(files, facts, new Map());
  const rows = await buildRefs(files, facts, graph, code);
  return (path: string, name: string) => rows.filter((r) => r.path === path && r.name === name);
}

describe('buildRefs resolution order', () => {
  it('resolves a name defined in the same file as local', async () => {
    const at = await refsFor({ 'a.js': 'function helper() {}\nfunction main() { helper(); }\n' }, false);
    expect(at('a.js', 'helper')).toEqual([
      expect.objectContaining({
        kind: 'call',
        line: 2,
        fromSymbol: 'main',
        fromLine: 2,
        targetPath: 'a.js',
        targetLine: 1,
        targetSymbol: 'helper',
        confidence: 'local',
      }),
    ]);
  });

  it('resolves self.x() to the enclosing class, and Foo.bar() to a class in the repository', async () => {
    const src = 'class Foo:\n    def bar(self):\n        pass\n    def baz(self):\n        self.bar()\n\ndef f():\n    Foo.bar()\n';
    const at = await refsFor({ 'a.py': src });
    expect(at('a.py', 'bar').filter((r) => r.kind === 'call')).toEqual([
      expect.objectContaining({ line: 5, fromSymbol: 'Foo.baz', targetSymbol: 'Foo.bar', confidence: 'member' }),
      expect.objectContaining({ line: 8, fromSymbol: 'f', targetSymbol: 'Foo.bar', confidence: 'member' }),
    ]);
  });

  it('follows base classes for inherited members', async () => {
    const at = await refsFor({
      'base.py': 'class Base:\n    def helper(self):\n        pass\n',
      'child.py': 'from base import Base\n\nclass Child(Base):\n    def run(self):\n        self.helper()\n',
    });
    expect(at('child.py', 'helper')).toEqual([
      expect.objectContaining({ targetPath: 'base.py', targetSymbol: 'Base.helper', fromSymbol: 'Child.run', confidence: 'member' }),
    ]);
  });

  it('resolves named imports, aliases and namespace members to the imported file', async () => {
    const at = await refsFor(
      {
        'api.js': 'export function fetchUsers() {}\nexport function other() {}\n',
        'use.js': "import { fetchUsers as fu } from './api.js';\nimport * as api from './api.js';\nfu();\napi.other();\n",
      },
      false,
    );
    expect(at('use.js', 'fu').find((r) => r.kind === 'call')).toMatchObject({ targetPath: 'api.js', targetLine: 1, confidence: 'import' });
    expect(at('use.js', 'other')).toEqual([expect.objectContaining({ targetPath: 'api.js', targetLine: 2, targetSymbol: 'other', confidence: 'import' })]);
  });

  it('marks packages external with the member they use, and drops member reads', async () => {
    const at = await refsFor({ 'a.js': "import axios from 'axios';\naxios.post(u);\nconst v = axios.defaults;\n" }, false);
    expect(at('a.js', 'post')).toEqual([
      expect.objectContaining({ targetPath: 'pkg:axios', targetLine: null, targetSymbol: 'axios.post', confidence: 'external' }),
    ]);
    expect(at('a.js', 'defaults')).toEqual([]);
  });

  it('falls back to repository-wide names, guessing only methods behind an unknown receiver', async () => {
    const at = await refsFor({
      'lib.py': 'def unique_helper_name():\n    pass\n\nclass Repo:\n    def load_thing(self):\n        pass\n',
      'use.py': 'def g(repo, other):\n    unique_helper_name()\n    repo.load_thing()\n    other.load_thing\n',
    });
    expect(at('use.py', 'unique_helper_name')).toEqual([expect.objectContaining({ targetPath: 'lib.py', confidence: 'unique' })]);
    expect(at('use.py', 'load_thing')).toEqual([expect.objectContaining({ line: 3, kind: 'call', targetSymbol: 'Repo.load_thing', confidence: 'name-only' })]);
  });

  it('never guesses names that are too common, and prefers a class named like the receiver', async () => {
    const at = await refsFor({
      'a.py': 'class Repo:\n    def load_it(self):\n        pass\n\nclass Cache:\n    def load_it(self):\n        pass\n\ndef get():\n    pass\n',
      'use.py': 'def f(repo, x):\n    repo.load_it()\n    get()\n',
    });
    expect(at('use.py', 'load_it')).toEqual([expect.objectContaining({ targetSymbol: 'Repo.load_it', confidence: 'name-only' })]);
    expect(at('use.py', 'get')).toEqual([]);
  });

  it('keeps one row per use and caps rows per file', async () => {
    const calls = Array.from({ length: 2100 }, (_, i) => `h();//${i}`).join('\n');
    const at = await refsFor({ 'a.js': `function h() {}\n${calls}\n` }, false);
    expect(at('a.js', 'h').length).toBe(2000);
  });
});

describe('stripNonCode', () => {
  /** What is left once whitespace runs are collapsed: only the code. */
  const code = (s: string) => s.replace(/ +/g, '_');

  it('blanks comments and strings but keeps every character position and line break', () => {
    const src = 'a(\'x\') // note\n/* one\ntwo */ b(`t\nu`) "q\\"r"';
    const out = stripNonCode(src, 'typescript');
    expect(out).toHaveLength(src.length);
    expect([...out].flatMap((c, i) => (c === '\n' ? [i] : []))).toEqual([...src].flatMap((c, i) => (c === '\n' ? [i] : [])));
    expect(out.replace(/\s/g, '')).toBe('a()b()');
  });

  it('treats # as a comment in hash languages, not in C-like ones', () => {
    expect(code(stripNonCode('x # y // z\nw', 'python'))).toBe('x_\nw');
    expect(code(stripNonCode('x # y // z\nw', 'typescript'))).toBe('x_#_y_\nw');
  });

  it('handles Python triple quotes and does not treat // as a comment there', () => {
    const out = stripNonCode('a = """doc\n  more"""\nb = 1 // 2\n', 'python');
    expect(code(out)).toBe('a_=_\n_\nb_=_1_//_2\n');
    expect(out).toHaveLength('a = """doc\n  more"""\nb = 1 // 2\n'.length);
  });

  it('ends an unterminated string, keeps later code, and lets template strings span lines', () => {
    expect(stripNonCode("a = 'oops\nb = 1", 'typescript')).toContain('b = 1');
    expect(code(stripNonCode('a = `x\ny` + b', 'typescript'))).toBe('a_=_\n_+_b');
  });

  it('keeps the line break that ends an unterminated single-line string, so later lines keep their numbers', () => {
    const src = "<p>don't</p>\nfoo()\nit's\nbar()";
    const out = stripNonCode(src, 'vue');
    expect(out).toHaveLength(src.length);
    expect(out.split('\n').map((l) => l.trim())).toEqual(['<p>don', 'foo()', 'it', 'bar()']);
  });

  it('is not fooled by a comment marker inside a string, or a quote inside a comment', () => {
    expect(code(stripNonCode("s = '//' + t // it's", 'typescript'))).toBe('s_=_+_t_');
    expect(code(stripNonCode('/* " */ u', 'typescript'))).toBe('_u');
  });
});

describe('regexBindings', () => {
  const b = (src: string, lang: string) => regexBindings(src, lang).map((x) => `${x.local}=${x.imported}@${x.spec}:${x.line}`);

  it('reads JS default, namespace, named and aliased imports, including type-only ones', () => {
    expect(b("import React from 'react';\nimport * as fs from 'node:fs';\nimport { a, b as c } from './m';", 'javascript')).toEqual([
      'React=default@react:1',
      'fs=*@node:fs:2',
      'a=a@./m:3',
      'c=b@./m:3',
    ]);
    expect(b("import def, { x } from 'p';", 'typescript')).toEqual(['def=default@p:1', 'x=x@p:1']);
    expect(b("import type { T, type U as V } from './t';", 'typescript')).toEqual(['T=T@./t:1', 'V=U@./t:1']);
    expect(b("import type Foo from './f';", 'typescript')).toEqual(['Foo=default@./f:1']);
  });

  it('reads multi-line import clauses and reports the line of the import keyword', () => {
    expect(b("\n\nimport {\n  a,\n  b,\n} from './m';", 'javascript')).toEqual(['a=a@./m:3', 'b=b@./m:3']);
  });

  it('reads require() calls: plain, destructured and renamed', () => {
    expect(b("const fs = require('fs');\nlet { a, b: c } = require('./m');", 'javascript')).toEqual(['fs=default@fs:1', 'a=a@./m:2', 'c=b@./m:2']);
  });

  it('reads Python from-imports (with aliases, parentheses, star) and plain imports', () => {
    const src = 'from app.db import (open, close as shut)\nfrom x import *\nimport os.path\nimport numpy as np\n  from . import models';
    expect(b(src, 'python')).toEqual(['open=open@app.db:1', 'shut=close@app.db:1', 'os=*@os.path:3', 'np=*@numpy:4', 'models=models@.:5']);
  });

  it('returns nothing for other languages', () => {
    expect(b("import a from 'b';", 'ruby')).toEqual([]);
  });
});
