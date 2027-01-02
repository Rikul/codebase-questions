import { describe, expect, it } from 'vitest';
import { treeSitterExtract } from '../src/ingest/code/treesitter.js';
import type { CodeFacts } from '../src/ingest/code/types.js';

const all = () => true;
const syms = (f: CodeFacts) => f.symbols.map((s) => `${s.parent ? `${s.parent}.` : ''}${s.name}:${s.kind}:${s.line}-${s.endLine}${s.exported ? '*' : ''}`);
const imps = (f: CodeFacts) => f.imports.map((i) => `${i.spec}@${i.line}`);
const binds = (f: CodeFacts) => f.bindings.map((b) => `${b.local}=${b.imported}@${b.spec}:${b.line}`);
const occs = (f: CodeFacts) => f.occurrences.map((o) => `${o.receiver ? `${o.receiver}.` : ''}${o.name}:${o.kind}@${o.line}`);

const PYTHON = `import os, sys as system
from pkg.mod import a, b as c
MAX_SIZE = 10
counter = 0
class Base(Parent, mixins.Mixin):
    attr = 1
    def method(self, x):
        local = helper(x)
        self.other()
        return os.path.join(local, system.argv)
    def _private(self):
        def inner(): pass
def top(a):
    c.run(a)
    return Base.method
`;

const GO = `package main
import (
  "fmt"
  str "strings"
)
type Server struct { name string }
type Handler interface { Serve() }
func (s *Server) Start() { s.stop(); fmt.Println(str.ToUpper("x")) }
func (s Server) stop() {}
func helper() { var x = 1; _ = x }
`;

const JAVA = `package a.b;
import java.util.List;
import static org.Foo.bar;
public class A extends B implements C, D {
  private int field;
  public void m() { List<String> l = new ArrayList<>(); l.add("x"); helper(); this.other(); int local = 1; }
  private static void helper() {}
}
interface I { void go(); }
`;

const RUBY = `require 'json'
require_relative 'helper'
module M
  class A < Base
    def run(x)
      helper(x)
      obj.call
    end
    def self.make; end
  end
end
`;

const C = `#include <stdio.h>
#include "local.h"
struct point { int x; };
static int count;
int add(int a, int b) { return helper(a) + b; }
static void helper(int v) { printf("%d", v); }
`;

describe('tree-sitter walk: definitions', () => {
  it('Python: functions, methods, classes with bases, constants; locals and nested defs are not symbols', async () => {
    const f = (await treeSitterExtract('python', PYTHON))!;
    expect(syms(f)).toEqual([
      'MAX_SIZE:constant:3-3*',
      'counter:variable:4-4*',
      'Base:class:5-12*',
      'Base.method:method:7-10*',
      'Base._private:method:11-12', // a leading underscore is not exported
      'top:function:13-15*',
    ]);
    expect(f.supers).toEqual({ Base: ['Parent', 'mixins', 'Mixin'] });
    expect(f.parser).toBe('tree-sitter');
  });

  it('Go: methods are parented to their receiver type; lower-case names are not exported', async () => {
    const f = (await treeSitterExtract('go', GO))!;
    expect(syms(f)).toEqual(['Server:type:6-6*', 'Handler:type:7-7*', 'Server.Start:method:8-8*', 'Server.stop:method:9-9', 'helper:function:10-10']);
  });

  it('Java: classes, methods and interfaces, with the superclass', async () => {
    const f = (await treeSitterExtract('java', JAVA))!;
    expect(syms(f)).toEqual(['A:class:4-8*', 'A.m:method:6-6*', 'A.helper:method:7-7', 'I:class:9-9', 'I.go:method:9-9']);
    expect(f.supers).toEqual({ A: ['B'] });
  });

  it('Ruby: modules, nested classes, instance and singleton methods', async () => {
    const f = (await treeSitterExtract('ruby', RUBY))!;
    expect(syms(f)).toEqual(['M:module:3-11*', 'M.A:class:4-10*', 'A.run:method:5-8*', 'A.make:method:9-9*']);
    expect(f.supers).toEqual({ A: ['Base'] });
  });

  it('C: structs, functions and file-level variables; static ones are not exported', async () => {
    const f = (await treeSitterExtract('c', C))!;
    expect(syms(f)).toEqual(['point:type:3-3*', 'count:variable:4-4', 'add:function:5-5*', 'helper:function:6-6']);
  });
});

describe('tree-sitter walk: imports', () => {
  it('Python: plain, aliased and from-imports', async () => {
    const f = (await treeSitterExtract('python', PYTHON))!;
    expect(imps(f)).toEqual(['os@1', 'sys@1', 'pkg.mod@2']);
    expect(binds(f)).toEqual(['os=*@os:1', 'system=*@sys:1', 'a=a@pkg.mod:2', 'c=b@pkg.mod:2']);
  });

  it('Go, Java, Ruby and C imports', async () => {
    const go = (await treeSitterExtract('go', GO))!;
    expect([imps(go), binds(go)]).toEqual([
      ['fmt@3', 'strings@4'],
      ['fmt=*@fmt:3', 'str=*@strings:4'],
    ]);
    const java = (await treeSitterExtract('java', JAVA))!;
    expect([imps(java), binds(java)]).toEqual([
      ['java.util.List@2', 'org.Foo.bar@3'],
      ['List=List@java.util.List:2', 'bar=bar@org.Foo.bar:3'],
    ]);
    const ruby = (await treeSitterExtract('ruby', RUBY))!;
    expect([imps(ruby), binds(ruby)]).toEqual([['json@1', 'helper@2'], []]);
    const c = (await treeSitterExtract('c', C))!;
    expect([imps(c), binds(c)]).toEqual([['local.h@2'], []]);
  });
});

describe('tree-sitter walk: identifier uses', () => {
  it('returns no uses unless asked, and keeps every use when everything is known', async () => {
    for (const [lang, src] of [
      ['python', PYTHON],
      ['go', GO],
      ['java', JAVA],
    ] as const) {
      expect((await treeSitterExtract(lang, src))!.occurrences).toEqual([]);
      expect((await treeSitterExtract(lang, src, all))!.occurrences.length).toBeGreaterThan(5);
    }
  });

  it('Python: calls, member accesses with their receiver, and imports as import uses', async () => {
    const f = (await treeSitterExtract('python', PYTHON, all))!;
    expect(occs(f)).toEqual([
      'os:import@1',
      'sys:import@1',
      'system:import@1',
      'pkg:import@2',
      'mod:import@2',
      'a:import@2',
      'b:import@2',
      'c:import@2',
      'Parent:ref@5',
      'mixins:ref@5',
      'mixins.Mixin:ref@5',
      'attr:ref@6',
      'self:ref@7',
      'x:ref@7',
      'local:ref@8',
      'helper:call@8',
      'x:ref@8',
      'self:ref@9',
      'self.other:call@9',
      'os:ref@10',
      'os.path:ref@10',
      'os.path.join:call@10',
      'local:ref@10',
      'system:ref@10',
      'system.argv:ref@10',
      'self:ref@11',
      'inner:ref@12',
      'a:ref@13',
      'c:ref@14',
      'c.run:call@14',
      'a:ref@14',
      'Base:ref@15',
      'Base.method:ref@15',
    ]);
  });

  it('Go: a method\u2019s receiver variable is reported as `self`; definition names are not uses', async () => {
    const f = (await treeSitterExtract('go', GO, all))!;
    const calls = f.occurrences.filter((o) => o.kind === 'call').map((o) => `${o.receiver}.${o.name}`);
    expect(calls).toEqual(['self.stop', 'fmt.Println', 'str.ToUpper']);
    expect(f.occurrences.some((o) => o.name === 'Start' || o.name === 'helper')).toBe(false);
  });

  it('Java and Ruby: calls with and without receivers, `new`, and `this`', async () => {
    const java = (await treeSitterExtract('java', JAVA, all))!;
    expect(occs(java).filter((o) => o.includes(':call@'))).toEqual(['ArrayList:call@6', 'l.add:call@6', 'helper:call@6', 'this.other:call@6']);
    const ruby = (await treeSitterExtract('ruby', RUBY, all))!;
    expect(occs(ruby)).toEqual([
      'require:import@1',
      'require_relative:import@2',
      'Base:ref@4',
      'x:ref@5',
      'helper:call@6',
      'x:ref@6',
      'obj:ref@7',
      'obj.call:call@7',
    ]);
  });

  it('only keeps uses of names that are known, asking with the receiver', async () => {
    const asked: string[] = [];
    const f = (await treeSitterExtract('python', PYTHON, (name, receiver) => {
      asked.push(`${receiver ? `${receiver}.` : ''}${name}`);
      return name === 'helper' || name === 'run';
    }))!;
    expect(occs(f)).toEqual(['helper:call@8', 'c.run:call@14']);
    expect(asked).toContain('c.run');
    expect(asked).toContain('self.other');
  });

  it('PHP: variables are not references', async () => {
    const f = (await treeSitterExtract('php', '<?php\nclass A { function m($a) { return $a + b(); } }\n', all))!;
    expect(f.occurrences.map((o) => o.name)).toEqual(expect.not.arrayContaining(['a']));
    expect(f.occurrences.some((o) => o.name === 'b' && o.kind === 'call')).toBe(true);
  });
});

describe('tree-sitter extraction limits', () => {
  it('returns null for languages without a grammar here', async () => {
    expect(await treeSitterExtract('cobol', 'x')).toBeNull();
  });

  it('only reads the first 300,000 characters', async () => {
    const big = `def early(): pass\n${'# x\n'.repeat(100_000)}def late(): pass\n`;
    expect((await treeSitterExtract('python', big))!.symbols.map((s) => s.name)).toEqual(['early']);
  });
});
