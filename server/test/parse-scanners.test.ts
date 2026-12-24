import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { braceEnd, commentSpans, isAnalysisRuleFile, parenEnd, parseFile } from '../src/ingest/parse.js';

const L = (s: string) => s.split('\n');
const spans = (text: string, lang: string | null) => commentSpans(text, lang).map(([a, b]) => text.slice(a, b));

describe('commentSpans', () => {
  it('finds line and block comments in slash languages', () => {
    const t = 'a // one\nb /* two\nlines */ c\n// three';
    expect(spans(t, 'typescript')).toEqual(['// one', '/* two\nlines */', '// three']);
    expect(commentSpans(t, 'typescript')).toEqual([
      [2, 8],
      [11, 26],
      [29, 37],
    ]);
  });

  it('does not take // inside strings or URLs as a comment', () => {
    const t = `const u = "http://x.com"; const v = 'a // b'; const w = \`// c\`; // real`;
    expect(spans(t, 'javascript')).toEqual(['// real']);
  });

  it('honours escapes inside strings', () => {
    const t = 'const s = "a \\" // not"; // yes';
    expect(spans(t, 'javascript')).toEqual(['// yes']);
    expect(spans("const s = 'it\\'s // no'; // yes", 'javascript')).toEqual(['// yes']);
  });

  it('stops an unterminated quote at the end of the line, but lets a template literal run on', () => {
    expect(spans("let a = 'oops\n// comment\n", 'javascript')).toEqual(['// comment']);
    expect(spans('let a = "oops\n// comment\n', 'javascript')).toEqual(['// comment']);
    expect(spans('let a = `line\n// inside\n`; // out', 'javascript')).toEqual(['// out']);
  });

  it('does not let `/*/` close itself', () => {
    const t = '/*/ x */ y';
    expect(commentSpans(t, 'c')).toEqual([[0, 8]]);
  });

  it('treats an unterminated block comment as running to the end', () => {
    const t = 'a /* never closed\nmore';
    expect(commentSpans(t, 'c')).toEqual([[2, t.length]]);
  });

  it('a line comment on the last line without a newline ends at the text end', () => {
    expect(commentSpans('x // y', 'go')).toEqual([[2, 6]]);
  });

  it('uses # comments only for hash-only languages, and ignores // and /* there', () => {
    const t = '# one\nx = 1 // two\ny = 2 /* three */ # four';
    expect(spans(t, 'python')).toEqual(['# one', '# four']);
    for (const l of ['ruby', 'shell', 'bash', 'yaml', 'perl', 'r', 'elixir', 'toml', 'dockerfile', 'makefile']) expect(spans('# a\n// b', l)).toEqual(['# a']);
  });

  it('does not take # as a comment in slash languages, but does in php along with // and /* */', () => {
    expect(spans('#include <x>\n// y', 'c')).toEqual(['// y']);
    expect(spans('<?php # a\n// b\n/* c */', 'php')).toEqual(['# a', '// b', '/* c */']);
  });

  it('skips Python triple-quoted strings across lines', () => {
    const t = 'd = """\n# not a comment\n"""\n# real\n' + "e = '''x # y\n''' # tail";
    expect(spans(t, 'python')).toEqual(['# real', '# tail']);
  });

  it('does not treat a doubled quote as triple when the language is a slash language with an empty string', () => {
    expect(spans('a = ""; // c', 'javascript')).toEqual(['// c']);
  });

  it('handles null language like a slash language', () => {
    expect(spans('a // b', null)).toEqual(['// b']);
    expect(spans('a # b', null)).toEqual([]);
  });

  it('returns nothing for empty text, and a lone slash is not a comment', () => {
    expect(commentSpans('', 'typescript')).toEqual([]);
    expect(commentSpans('a / b', 'typescript')).toEqual([]);
  });

  it('keeps spans in order and non-overlapping on a mixed file', () => {
    const t = '/* a */ x // b\n"//" /* c */\n// d';
    const s = commentSpans(t, 'typescript');
    expect(s.map(([a, b]) => t.slice(a, b))).toEqual(['/* a */', '// b', '/* c */', '// d']);
  });
});

describe('braceEnd', () => {
  it('drops an unterminated quote at the end of the line', () => {
    expect(braceEnd(L("f() {\n  a = 'oops\n}\nnext() {}"), 0)).toBe(2);
  });

  it('ends a line-terminated statement even when a later line would open a block', () => {
    expect(braceEnd(L('call(a)\nb {\n}'), 0)).toBe(0);
  });

  it('resumes reading code right after a block comment closes', () => {
    expect(braceEnd(L('f() { /* c *// }\n}'), 0)).toBe(0);
  });

  it('returns the line of the matching closing brace (0-based)', () => {
    expect(braceEnd(L('function f() {\n  if (x) {\n  }\n  return 1;\n}\nnext'), 0)).toBe(4);
    expect(braceEnd(L('a {}\nb'), 0)).toBe(0);
  });

  it('starts counting at the given line', () => {
    expect(braceEnd(L('{\n}\nfn() {\n}\n'), 2)).toBe(3);
  });

  it('ignores braces in strings, templates and comments', () => {
    expect(braceEnd(L('f() {\n  a = \'}\';\n  b = "}";\n  c = `}`;\n  // }\n  /* }\n  } */\n}'), 0)).toBe(7);
  });

  it('resets an unterminated quote at each line', () => {
    expect(braceEnd(L("f() {\n  a = 'it's\n}\nnext() {}"), 0)).toBe(2);
  });

  it('honours escapes in strings', () => {
    expect(braceEnd(L("f() {\n  a = '\\\\';\n  b = '\\'}';\n}"), 0)).toBe(3);
  });

  it('ends a statement without a block at the first line that terminates it', () => {
    expect(braceEnd(L('const x = 1;\nnext {\n}'), 0)).toBe(0);
    expect(braceEnd(L('const f = (a) =>\n  a + 1;\nz'), 0)).toBe(1);
    expect(braceEnd(L('foo(a,\n  b)\n'), 0)).toBe(0);
  });

  it('does not end on a line that ends with an opening bracket', () => {
    expect(braceEnd(L('call(\n  x\n);\n'), 0)).toBe(2);
    expect(braceEnd(L('const a = [\n  1\n];\n'), 0)).toBe(2);
  });

  it('gives back the start line when nothing opens within a few lines', () => {
    expect(braceEnd(L('a\nb\nc\nd\ne\nf\ng\nh\ni'), 0)).toBe(0);
    expect(braceEnd(L('a\nb\nc\nd\ne\nf\ng\nh\n{\n}'), 0)).toBe(0);
    expect(braceEnd(L('a\nb\nc\nd\ne\nf\ng\n{\n}'), 0)).toBe(8);
  });

  it('allows a block that opens after a few non-terminating lines', () => {
    expect(braceEnd(L('a\nb\nc\n{\n}'), 0)).toBe(4);
  });

  it('returns null when a block never closes', () => {
    expect(braceEnd(L('f() {\n  x\n'), 0)).toBeNull();
    expect(braceEnd([], 0)).toBeNull();
  });

  it('stops looking after 5000 lines', () => {
    const body = Array.from({ length: 5000 }, () => 'x');
    expect(braceEnd(['f() {', ...body.slice(2), '}'], 0)).toBe(4999);
    expect(braceEnd(['f() {', ...body.slice(1), '}'], 0)).toBeNull();
  });

  it('a block comment can span lines and hide a brace', () => {
    expect(braceEnd(L('f() { /* start\n } still comment */\n}'), 0)).toBe(2);
  });

  it('a stray closing brace before any opening does not end the block', () => {
    expect(braceEnd(L('}\n{\n}'), 0)).toBe(2);
  });
});

describe('parenEnd', () => {
  it('returns the line where the first parenthesis closes (0-based)', () => {
    expect(parenEnd(L("app.get('/x', (req, res) => {\n  res.send(1);\n});\nnext()"), 0)).toBe(2);
    expect(parenEnd(L('f(a)\ng(b)'), 0)).toBe(0);
  });

  it('starts at the given line', () => {
    expect(parenEnd(L('x\nf(\n  a\n)\n'), 1)).toBe(3);
  });

  it('ignores parentheses in strings and comments', () => {
    expect(parenEnd(L('f(\n  \')\',\n  ")",\n  // )\n  /* )\n  ) */\n)'), 0)).toBe(6);
  });

  it('keeps a template literal open across lines but drops other quotes at the line end', () => {
    expect(parenEnd(L('f(`a\n)\nb`)\n'), 0)).toBe(2);
    expect(parenEnd(L("f('a\n)\nz"), 0)).toBe(1);
  });

  it('honours escapes in strings', () => {
    expect(parenEnd(L("f('\\')', 2)\nx"), 0)).toBe(0);
  });

  it('returns null when it never closes, or there is no parenthesis', () => {
    expect(parenEnd(L('f(a,\n b'), 0)).toBeNull();
    expect(parenEnd(L('no parens here'), 0)).toBeNull();
    expect(parenEnd([], 0)).toBeNull();
  });

  it('stops looking after 2000 lines', () => {
    const mid = Array.from({ length: 1998 }, () => 'x');
    expect(parenEnd(['f(', ...mid, ')'], 0)).toBe(1999);
    expect(parenEnd(['f(', ...mid, 'y', ')'], 0)).toBeNull();
  });

  it('a stray closing parenthesis before any opening is ignored', () => {
    expect(parenEnd(L(') x\nf(\n)'), 0)).toBe(2);
  });

  it('a block comment can span lines and hide a parenthesis', () => {
    expect(parenEnd(L('f( /* a\n ) b */\n)'), 0)).toBe(2);
  });
});

describe('static analysis rule files', () => {
  const bundled = fs.readFileSync(path.join(import.meta.dirname, '../rules/semgrep/security.yml'), 'utf8');

  it('are not scanned for runtime signals: a rule matches its own pattern', () => {
    expect(isAnalysisRuleFile('yaml', bundled)).toBe(true);
    const facts = parseFile('server/rules/semgrep/security.yml', 'yaml', bundled);
    expect(facts.security).toEqual([]);
    expect(facts.infra).toEqual([]);
  });

  it('other YAML is still scanned, including files with a top-level rules: list', () => {
    const ci = 'jobs:\n  build:\n    steps:\n      - run: curl -k https://x\n        env:\n          api_key: "abcdefghijklmnop1234"\n';
    expect(parseFile('.github/workflows/ci.yml', 'yaml', ci).security.map((s) => s.kind)).toEqual(['hardcoded-secret']);
    const role = 'kind: Role\nrules:\n  - apiGroups: [""]\n    resources: ["pods"]\n    verbs: ["get"]\n';
    expect(isAnalysisRuleFile('yaml', role)).toBe(false);
    // Same words as a rule file, but not YAML.
    expect(isAnalysisRuleFile('python', bundled)).toBe(false);
  });
});
