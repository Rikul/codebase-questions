import { describe, expect, it } from 'vitest';
import { TsProject } from '../src/ingest/code/typescript.js';
import type { CodeFacts } from '../src/ingest/code/types.js';

const extract = (path: string, content: string): CodeFacts => new TsProject({ resolveImport: () => null, maxFiles: 10, budgetMs: 1000 }).extract(path, content);

/** `Parent.name:kind:start-end`, with `*` when exported. */
const syms = (f: CodeFacts) => f.symbols.map((s) => `${s.parent ? `${s.parent}.` : ''}${s.name}:${s.kind}:${s.line}-${s.endLine}${s.exported ? '*' : ''}`);
const imports = (f: CodeFacts) => f.imports.map((i) => `${i.spec}@${i.line}`);
const bindings = (f: CodeFacts) => f.bindings.map((b) => `${b.local}=${b.imported}@${b.spec}:${b.line}`);

const SRC = `import def, { a, b as c } from './m';
import * as ns from 'pkg';
import type { T } from './t';
import './side';
import eq = require('eqmod');
export * from './all';
export { x as y } from './re';
const r1 = require('r1');
const { p, q: z, ...rest } = require('./destr');
function nested() {
  const lazy = require('lazy');
  return import('./dyn');
}
const notLit = require(name);
import(variable);

@Dec()
export class Foo extends Base implements I, J {
  private secret() {}
  #hidden() {}
  public get value() { return 1; }
  set value(v) {}
  'quoted'() {}
  handler = () => 1;
  private priv = function () {};
  plain = 5;
  static make() {}
}
class VeryLong extends mixin(AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA) {}
export interface Shape extends Base, Other { area(): number }
interface Local {}
export type Alias = string;
export enum Color { Red }
export namespace NS {
  export function inNs() {}
  export class InNsClass {}
}
declare module 'ambient' {}
export default function main() {}
export const arrow = async (x: number) => x;
const fn = function () {};
let multi1 = 1, multi2 = () => 2;
const Klass = class { m() {} };
const [d1, d2] = [1, 2];
var plainVar = 1;
function internal() {}
export { internal };
export default internal;
const wrapped = (() => 1) as any;
const sat = (() => 1) satisfies Function;
`;

describe('TypeScript extract (pass 1)', () => {
  const f = extract('a.ts', SRC);

  it('finds definitions with exact line ranges, parents and export flags', () => {
    expect(syms(f)).toEqual([
      'r1:variable:8-8',
      'nested:function:10-13',
      'notLit:variable:14-14',
      'Foo:class:18-28*', // starts after the decorator on line 17
      'Foo.secret:method:19-19',
      'Foo.#hidden:method:20-20',
      'Foo.value:method:21-21*',
      'Foo.value:method:22-22*',
      "Foo.'quoted':method:23-23*",
      'Foo.handler:method:24-24*', // a property holding a function is a method
      'Foo.priv:method:25-25',
      'Foo.make:method:27-27*',
      'VeryLong:class:29-29',
      'Shape:type:30-30*',
      'Local:type:31-31',
      'Alias:type:32-32*',
      'Color:enum:33-33*',
      'NS:module:34-37*',
      'NS.inNs:function:35-35*',
      'NS.InNsClass:class:36-36*',
      'main:function:39-39*',
      'arrow:function:40-40*',
      'fn:function:41-41',
      'multi1:variable:42-42',
      'multi2:function:42-42',
      'Klass:class:43-43',
      'Klass.m:method:43-43*',
      'plainVar:variable:45-45',
      'internal:function:46-46*', // `export { internal }` / `export default internal`
      'wrapped:function:49-49', // through `as` and parentheses
      'sat:function:50-50', // and `satisfies`
    ]);
  });

  it('skips plain properties, destructuring, unnamed defaults and ambient modules', () => {
    const names = f.symbols.map((s) => s.name);
    for (const skipped of ['plain', 'd1', 'd2', 'p', 'ambient', 'x', 'y']) expect(names).not.toContain(skipped);
    expect(syms(extract('d.ts', 'export default function () {}\nexport default function* gen() {}\n'))).toEqual(['gen:function:2-2*']);
  });

  it('records the first line of each definition as its signature', () => {
    const sig = (name: string) => f.symbols.find((s) => s.name === name)!.signature;
    expect(sig('Foo')).toBe('export class Foo extends Base implements I, J {');
    expect(sig('secret')).toBe('private secret() {}');
    expect(sig('multi2')).toBe('let multi1 = 1, multi2 = () => 2;');
    expect(extract('long.ts', `function f(${'a'.repeat(300)}) {}\n`).symbols[0].signature).toHaveLength(200);
  });

  it('records base classes and interfaces, leaving out long expressions', () => {
    expect(f.supers).toEqual({ Foo: ['Base', 'I', 'J'], Shape: ['Base', 'Other'] });
  });

  it('finds every import, including require(), import() and re-exports, wherever they are', () => {
    expect(imports(f)).toEqual(['./m@1', 'pkg@2', './t@3', './side@4', 'eqmod@5', './all@6', './re@7', 'r1@8', './destr@9', 'lazy@11', './dyn@12']);
  });

  it('binds imported names: default, namespace, named, aliased, require and destructured require', () => {
    expect(bindings(f)).toEqual([
      'def=default@./m:1',
      'a=a@./m:1',
      'c=b@./m:1',
      'ns=*@pkg:2',
      'T=T@./t:3',
      'eq=*@eqmod:5',
      'r1=default@r1:8',
      'p=p@./destr:9',
      'z=q@./destr:9',
      'rest=rest@./destr:9',
      'lazy=default@lazy:11',
    ]);
  });

  it('parses TSX, and files named .js or .jsx', () => {
    expect(syms(extract('b.tsx', 'export const C = () => <div/>;\n'))).toEqual(['C:function:1-1*']);
    expect(syms(extract('c.jsx', 'export function App() { return <p/>; }\n'))).toEqual(['App:function:1-1*']);
    expect(syms(extract('d.js', 'function f() {}\nmodule.exports = f;\n'))).toEqual(['f:function:1-1']);
  });

  it('labels the result as TypeScript-parsed and starts with no occurrences', () => {
    expect(f.parser).toBe('typescript');
    expect(f.occurrences).toEqual([]);
  });

  it('only reads the first 300,000 characters of a file', () => {
    const filler = `// ${'x'.repeat(100)}\n`.repeat(3000);
    const big = extract('big.ts', `export function early() {}\n${filler}export function late() {}\n`);
    expect(big.symbols.map((s) => s.name)).toEqual(['early']);
  });
});
