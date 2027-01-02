import { afterEach, describe, expect, it, vi } from 'vitest';
import { Language } from 'web-tree-sitter';
import { extractCode } from '../src/ingest/code/index.js';
import { parseFile } from '../src/ingest/parse.js';

const SOURCES: Record<string, [string, string]> = {
  python: ['a.py', 'def f():\n  pass\n'],
  go: ['a.go', 'package a\nfunc F() {}\n'],
  ruby: ['a.rb', 'def f; end\n'],
  java: ['A.java', 'class A {}\n'],
};

async function notes(...langs: string[]) {
  const files = langs.map((lang) => ({ lang, path: SOURCES[lang][0], content: SOURCES[lang][1] }));
  const facts = new Map(files.map((f) => [f.path, parseFile(f.path, f.lang, f.content)]));
  return (await extractCode(files, facts, { tsMaxFiles: 10, tsBudgetMs: 1000 })).notes;
}

describe('tree-sitter grammars that fail to load', () => {
  afterEach(() => vi.restoreAllMocks());

  it('names each one with its own reason, and only those of the languages in the project', async () => {
    const load = Language.load.bind(Language);
    vi.spyOn(Language, 'load').mockImplementation(async (file) => {
      if (/-(go|ruby)\.wasm$/.test(String(file))) throw new Error('');
      if (/-java\.wasm$/.test(String(file))) throw new Error('no such file');
      return load(file);
    });
    const incompatible = 'the grammar file is not compatible with this version of web-tree-sitter';
    expect(await notes('ruby', 'java', 'go', 'python')).toEqual([
      `tree-sitter grammars go, ruby failed to load: ${incompatible}; tree-sitter grammar java failed to load: no such file; those languages use regex extraction.`,
    ]);
    // The failures are remembered, but are no concern of a project without those languages.
    expect(await notes('ruby')).toEqual([`tree-sitter grammar ruby failed to load: ${incompatible}; those languages use regex extraction.`]);
    expect(await notes('python')).toEqual([]);
  });
});
