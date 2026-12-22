import { describe, expect, it } from 'vitest';
import { parseFile } from '../src/ingest/parse.js';

/** Each sample is [path, lang, source]; the output of parseFile for every one is kept as a snapshot. */
const SAMPLES: Record<string, [string, string | null, string]> = {
  'js: imports, symbols, routes, env, http calls': [
    'src/server.js',
    'javascript',
    [
      "import express from 'express';",
      "import { a, b } from './lib';",
      "const fs = require('fs');",
      "export * from './re';",
      'export default class Svc {',
      '  start() {',
      '    return fetch(`/api/items/${id}`);',
      '  }',
      '}',
      'export const helper = (x) => x + 1;',
      'function local() {}',
      'const app = express();',
      "app.get('/health', (req, res) => {",
      '  res.send(process.env.PORT);',
      '});',
      "router.post('/login', requireAuth, handler);",
      "app.use('/api', apiRouter);",
      'app.use(mw);',
      "axios.get('/api/users');",
      "const el = document.getElementById('/x');",
      "// app.get('/commented', h);",
      "/* router.put('/blocked', h) */",
      'app.listen(3000);',
    ].join('\n'),
  ],
  'ts: tests are not scanned for http calls': [
    'src/a.test.ts',
    'typescript',
    ["import { x } from './x';", "fetch('/api/ping');", "it('works', () => {});", 'const s = eval(code);'].join('\n'),
  ],
  'ts: security and infra signals': [
    'src/danger.ts',
    'typescript',
    [
      "import { exec } from 'child_process';",
      'const r = eval(input);',
      'child_process.execSync(cmd);',
      'db.query(`SELECT * FROM t WHERE id = ${id}`);',
      "const q = 'SELECT * FROM users WHERE name=\\'' + name + '\\'' + x;",
      'el.innerHTML = html;',
      "const h = createHash('md5');",
      "const password = 'abcdefghijklmnop1234';",
      'const k = AKIAABCDEFGHIJKLMNOP;',
      'const agent = { rejectUnauthorized: false };',
      "res.setHeader('Access-Control-Allow-Origin', '*');",
      'const t = jwt.sign(p, s);',
      'fs.readFile(req.query.file);',
      'fetch(req.body.url);',
      'res.redirect(req.query.next);',
      "import pg from 'pg'; const pool = new Pool();",
      "const redis = require('ioredis');",
      "import { S3Client } from '@aws-sdk/client-s3';",
      'const c = new OpenAI();',
      "const long = '" + 'x'.repeat(2100) + "'; eval(y);",
    ].join('\n'),
  ],
  'python: imports with commas, defs, decorators, routes': [
    'app/views.py',
    'python',
    [
      'import os, sys',
      'from .models import User',
      'from flask import Flask',
      'import json',
      '',
      'app = Flask(__name__)',
      '',
      "@app.route('/x', methods=['GET'])",
      'def view():',
      "    return os.environ.get('SECRET_KEY')",
      '',
      '@app.get("/items/{id}")',
      'async def item(id):',
      '    return os.getenv("DB_URL")',
      '',
      'class _Private:',
      '    def method(self):',
      '        pass',
      '    def _hidden(self):',
      '        pass',
      '',
      'MAX_SIZE = 10',
      "requests.get('/v1/things')",
      'x = pickle.loads(data)',
      'subprocess.run(cmd, shell=True)',
      "if __name__ == '__main__':",
      '    app.run()',
    ].join('\n'),
  ],
  'go: import block, funcs, entry': [
    'cmd/app/main.go',
    'go',
    [
      'package main',
      '',
      'import (',
      '  "fmt"',
      '  "github.com/acme/app/internal/db"',
      ')',
      '',
      'type Server struct {}',
      'func (s *Server) Handle() {}',
      'func main() {',
      '  fmt.Println(os.Getenv("HOME_DIR"))',
      '  http.Get("x")',
      '}',
      'func helper() {}',
    ].join('\n'),
  ],
  'go: single-line imports': [
    'pkg/x.go',
    'go',
    ['package x', '', 'import "strings"', 'import "net/http"', '', 'func Do() { strings.ToUpper("a") }'].join('\n'),
  ],
  'java: class and methods': [
    'src/main/java/App.java',
    'java',
    [
      'package a.b;',
      'import java.util.List;',
      'import static org.junit.Assert.*;',
      'public class App {',
      '  public static void main(String[] args) {',
      '    System.getenv("JAVA_HOME_X");',
      '  }',
      '  private int count() { return 1; }',
      '}',
      '@GetMapping("/hello")',
      'public String hello() { return ""; }',
    ].join('\n'),
  ],
  'rust: fns and uses': [
    'src/lib.rs',
    'rust',
    [
      'use std::io;',
      'use crate::foo::bar;',
      'pub fn run() {',
      '  let _ = std::env::var("RUST_X");',
      '}',
      'struct Thing;',
      'impl Thing { fn go(&self) {} }',
    ].join('\n'),
  ],
  'ruby: classes and end ranges': [
    'app/models/user.rb',
    'ruby',
    ["require 'json'", 'class User', '  def name', '    ENV["RB_KEY"]', '  end', 'end', "get '/ping' do", '  "pong"', 'end'].join('\n'),
  ],
  'php and csharp': ['src/a.php', 'php', ['<?php', 'use App\\Models\\User;', 'class A { public function go() {} }', "Route::get('/p', fn() => 1);"].join('\n')],
  'csharp: using and classes': [
    'Program.cs',
    'csharp',
    ['using System;', 'namespace X {', '  public class P {', '    static void Main() { Environment.GetEnvironmentVariable("CS_X"); }', '  }', '}'].join('\n'),
  ],
  'next route file with no path literal': [
    'app/api/users/route.ts',
    'typescript',
    ['export async function GET(req) { return Response.json([]); }', 'export async function POST(req) {}'].join('\n'),
  ],
  'docs and data files get no runtime signals': [
    'README.md',
    'markdown',
    ['# Title', "app.get('/doc', h);", 'eval(x);', "import x from 'y';", 'process.env.NOPE'].join('\n'),
  ],
  'json is not code': ['package.json', 'json', '{"a": "eval(x)"}'],
  'unknown language (null)': ['LICENSE', null, "app.get('/x', h); eval(y);"],
  'unsupported but code-like language': ['lib/a.lua', 'lua', "local x = require('y')\neval(z)\nprocess.env.FOO_BAR"],
  'dockerfile-ish': ['Dockerfile', 'dockerfile', 'FROM node:20\nENV PORT=3000\nRUN npm install'],
  'entry by content': ['tools/run.py', 'python', "def go():\n    pass\n\nif __name__ == '__main__':\n    go()"],
  'entry by name, deep path is not': ['a/b/c/d/main.py', 'python', 'x = 1'],
  'entry by name, shallow': ['server.ts', 'typescript', 'export {}'],
  'test path python': ['tests/test_a.py', 'python', "import pytest\nrequests.get('/x')\neval(a)"],
  'empty file': ['src/empty.ts', 'typescript', ''],
  'only newlines': ['src/nl.ts', 'typescript', '\n\n\n'],
  'duplicate infra and env': [
    'src/dup.ts',
    'typescript',
    [
      'const a = process.env.TOKEN_ONE;',
      'const b = process.env.TOKEN_ONE;',
      "import 'pg';",
      "const x = from 'pg';",
      "const r = require('redis');",
      "fetch('/a'); axios.get('/b');",
    ].join('\n'),
  ],
};

const manyLines = (n: number) => Array.from({ length: n }, (_, i) => `eval(x${i});`).join('\n');

describe('parseFile', () => {
  for (const [name, [p, lang, src]] of Object.entries(SAMPLES)) {
    it(`keeps the facts for ${name}`, () => {
      expect(parseFile(p, lang, src)).toMatchSnapshot();
    });
  }

  it('keeps at most 40 security signals', () => {
    const f = parseFile('src/many.ts', 'typescript', manyLines(100));
    expect(f.security).toHaveLength(40);
    expect(f.security[39].line).toBe(40);
  });

  it('keeps one infra signal per kind, at most 20', () => {
    const src = ["import 'pg';", "const a = require('pg');", "from 'pg'", "const r = require('redis');"].join('\n');
    const f = parseFile('src/i.ts', 'typescript', src);
    expect(f.infra.map((s) => s.kind)).toEqual(['db:postgres', 'cache:redis']);
    expect(f.infra[0].line).toBe(1);
  });

  it('reads only the first 300,000 characters', () => {
    const pad = '// pad\n'.repeat(Math.ceil(300_000 / 7));
    const inside = parseFile('src/big.ts', 'typescript', `${pad.slice(0, 299_000)}\neval(a);\n`);
    expect(inside.security.map((s) => s.kind)).toContain('code-exec');
    const beyond = parseFile('src/big.ts', 'typescript', `${pad}\neval(a);\n${'x'.repeat(10)}`);
    expect(beyond.security).toEqual([]);
  });

  it('skips lines longer than 2000 characters for signals', () => {
    const f = parseFile('src/long.ts', 'typescript', `eval(a); ${'x'.repeat(2100)}\neval(b);`);
    expect(f.security.map((s) => s.line)).toEqual([2]);
  });

  it('does not report routes or calls that sit in comments', () => {
    const f = parseFile('src/c.ts', 'typescript', "// app.get('/a', h);\n/* fetch('/b') */\napp.get('/real', h);\n");
    expect(f.routes.map((r) => r.path)).toEqual(['/real']);
    expect(f.httpCalls).toEqual([]);
  });

  it('does not treat a route line as an http call', () => {
    const f = parseFile('src/r.ts', 'typescript', "app.get('/real', h);\n");
    expect(f.httpCalls).toEqual([]);
  });

  it('only records http calls for js and python families, and never in tests', () => {
    const src = "fetch('/api/a');\n";
    expect(parseFile('a.ts', 'typescript', src).httpCalls).toEqual([{ path: '/api/a', line: 1 }]);
    expect(parseFile('a.go', 'go', 'http.Get("/api/a")').httpCalls).toEqual([]);
    expect(parseFile('a.test.ts', 'typescript', src).httpCalls).toEqual([]);
  });

  it('marks tests by path', () => {
    expect(parseFile('src/a.test.ts', 'typescript', '').isTest).toBe(true);
    expect(parseFile('src/a.ts', 'typescript', '').isTest).toBe(false);
  });

  it('returns early for docs with isEntry false even for an entry-like name', () => {
    expect(parseFile('index.md', 'markdown', "if __name__ == '__main__':").isEntry).toBe(false);
  });

  it('treats a line of exactly 2000 characters as scannable, 2001 as too long', () => {
    const base = 'eval(a);';
    expect(parseFile('a.ts', 'typescript', base + ' '.repeat(2000 - base.length - 1) + 'x').security).toHaveLength(1);
    expect(parseFile('a.ts', 'typescript', base + ' '.repeat(2001 - base.length - 1) + 'x').security).toHaveLength(0);
  });

  it('cuts the text at exactly 300,000 characters', () => {
    const call = 'Math.random()';
    const at = (end: number) => '\n'.repeat((end - call.length) % 2) + 'x\n'.repeat(Math.floor((end - call.length) / 2)) + call;
    expect(parseFile('a.ts', 'typescript', at(300_000)).security).toHaveLength(1);
    // The final `)` is character 300,001 and is cut, so the call no longer matches.
    expect(parseFile('a.ts', 'typescript', at(300_001)).security).toHaveLength(0);
  });

  it('does not take control-flow keywords for symbols', () => {
    const f = parseFile('a.ts', 'typescript', 'try (x) {\n}\nclass K {\n  try() {}\n  go() {}\n}\n');
    expect(f.symbols.map((s) => s.name)).not.toContain('try');
  });

  it('skips runtime signals for xml and keeps them for yaml-like code languages', () => {
    expect(parseFile('a.xml', 'xml', 'eval(x)').security).toEqual([]);
    expect(parseFile('a.yaml', 'yaml', 'eval(x)').security).toHaveLength(1);
  });
});
