/**
 * Code intelligence: real parsers instead of regexes for definitions, imports and references.
 * JavaScript/TypeScript use the TypeScript compiler (with its type checker for resolution); Python,
 * Go, Java, Kotlin, Rust, Ruby, PHP, C#, C and C++ use tree-sitter. Other languages keep the
 * regex extraction in parse.ts.
 */
import type { ImportGraph } from '../graph.js';
import { importKey } from '../graph.js';
import type { FileFacts } from '../parse.js';
import { linkRouteSymbols } from '../parse.js';
import { treeSitterExtract, treeSitterLanguage, treeSitterLoadError } from './treesitter.js';
import { TS_LANGS, TsProject } from './typescript.js';
import type { CodeFacts, Occurrence } from './types.js';

export type { Binding, CodeFacts, Confidence, Occurrence, ResolvedTarget } from './types.js';

export interface CodeFile {
  path: string;
  lang: string | null;
  content: string;
}

export interface CodeOptions {
  /** Most JS/TS files to type-check; above it, resolution is by imports and names. */
  tsMaxFiles: number;
  /** Time allowed for type-checked resolution, across all files. */
  tsBudgetMs: number;
}

export type Known = (name: string, receiver?: string | null) => boolean;

export class CodeIndex {
  /** Pass-1 results by path, for files a parser handled. */
  readonly facts = new Map<string, CodeFacts>();
  readonly notes: string[] = [];
  private started = false;

  constructor(private ts: TsProject) {}

  parserOf(p: string): CodeFacts['parser'] | null {
    return this.facts.get(p)?.parser ?? null;
  }

  /** Start the type checker; imports resolve to the files the import graph found. */
  prepare(graph: ImportGraph) {
    if (this.started) return;
    this.started = true;
    this.resolveImport = (from, spec) => graph.resolved.get(importKey(from, spec)) ?? null;
    this.ts.start();
    if (this.ts.note) this.notes.push(this.ts.note);
  }

  /** Filled in by prepare(): the import graph's answer for a specifier. */
  resolveImport: (from: string, spec: string) => string | null = () => null;

  /** Pass 2: identifier uses in a file, or null when no parser handled it (the caller falls back to regex). */
  async occurrences(f: CodeFile, known: Known): Promise<Occurrence[] | null> {
    const parser = this.parserOf(f.path);
    try {
      if (parser === 'typescript') {
        const out = this.ts.occurrences(f.path, known);
        if (this.ts.note && !this.notes.includes(this.ts.note)) this.notes.push(this.ts.note);
        return out;
      }
      if (parser === 'tree-sitter' && f.lang) return (await treeSitterExtract(f.lang, f.content, known))?.occurrences ?? null;
    } catch (err) {
      // One file the parser cannot handle (e.g. the WebAssembly heap runs out) falls back to regex tokenizing.
      if (this.notes.length < 20) this.notes.push(`Parsing ${f.path} for references failed (${(err as Error).message}); it was tokenized instead.`);
    }
    return null;
  }
}

/**
 * Pass 1 over every file. Parser definitions and imports replace the regex ones in `facts` (route
 * handler pseudo-symbols are linked again on top); files no parser handles keep the regex results.
 */
export async function extractCode(files: CodeFile[], facts: Map<string, FileFacts>, opts: CodeOptions): Promise<CodeIndex> {
  let index: CodeIndex | null = null;
  const tsp = new TsProject({
    resolveImport: (from: string, spec: string): string | null => index?.resolveImport(from, spec) ?? null,
    maxFiles: opts.tsMaxFiles,
    budgetMs: opts.tsBudgetMs,
  });
  index = new CodeIndex(tsp);
  let lastYield = Date.now();
  let failures = 0;
  const treeSitterLangs = new Set<string>();
  for (const f of files) {
    // Parsing is synchronous: let the server answer requests between files.
    if (Date.now() - lastYield > 50) {
      await new Promise((r) => setImmediate(r));
      lastYield = Date.now();
    }
    const fx = facts.get(f.path);
    if (!fx || !f.lang) continue;
    let cf: CodeFacts | null = null;
    try {
      if (TS_LANGS.has(f.lang)) cf = tsp.extract(f.path, f.content);
      else if (treeSitterLanguage(f.lang)) {
        treeSitterLangs.add(f.lang);
        cf = await treeSitterExtract(f.lang, f.content);
      }
    } catch (err) {
      // Keep the regex results for this file, and say so: a parser failing on every file should be visible.
      failures++;
      if (failures <= 5) index.notes.push(`Parsing ${f.path} for definitions failed (${(err as Error).message}); its regex results were kept.`);
      cf = null;
    }
    if (!cf) continue;
    index.facts.set(f.path, cf);
    fx.symbols = cf.symbols.map((s) => ({ ...s }));
    fx.imports = cf.imports;
    linkRouteSymbols(f.path, f.lang, f.content, fx);
    fx.symbols.sort((a, b) => a.line - b.line);
  }
  if (failures > 5) index.notes.push(`Parsing for definitions failed in ${failures - 5} more file(s); they kept their regex results.`);
  const err = treeSitterLoadError(treeSitterLangs);
  if (err) index.notes.push(`${err}; those languages use regex extraction.`);
  return index;
}
