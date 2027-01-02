import { describe, expect, it } from 'vitest';
import { treeSitterExtract } from '../src/ingest/code/treesitter.js';
import { TsProject } from '../src/ingest/code/typescript.js';

// Constants come from how each language declares them, not from the name's spelling (except
// Python, which has no `const`: UPPER_CASE by convention, or a `Final` annotation).
const kinds = async (lang: string, src: string) =>
  (await treeSitterExtract(lang, src))!.symbols
    .filter((s) => s.kind === 'constant' || s.kind === 'variable')
    .map((s) => `${s.parent ? `${s.parent}.` : ''}${s.name}:${s.kind}`);

describe('constants and variables', () => {
  it('TypeScript/JavaScript: `const` is a constant, `let`/`var` a variable; functions stay functions', () => {
    const src =
      'export const MAX = 3;\nconst router = makeRouter();\nlet count = 0;\nvar legacy = 1;\nexport const f = () => 1;\nfunction g() { const local = 1; }\n';
    const syms = new TsProject({ resolveImport: () => null, maxFiles: 10, budgetMs: 1000 }).extract('a.ts', src).symbols.map((s) => `${s.name}:${s.kind}`);
    expect(syms).toEqual(['MAX:constant', 'router:constant', 'count:variable', 'legacy:variable', 'f:function', 'g:function']);
  });

  it('Go: package-level const and var; locals are left out', async () => {
    expect(await kinds('go', 'package x\nconst A = 1\nconst (\n  B = 2\n)\nvar V = 5\nfunc f() { const L = 1; var w = 2 }\n')).toEqual([
      'A:constant',
      'B:constant',
      'V:variable',
    ]);
  });

  it('Go and Rust: `_` is not a symbol (otherwise every `_` would be a use of it)', async () => {
    expect(await kinds('go', 'package x\nvar _ io.Reader = (*T)(nil)\nconst _ = 1\nvar V = 2\n')).toEqual(['V:variable']);
    expect(await kinds('rust', 'const _: () = ();\nconst A: u32 = 1;\n')).toEqual(['A:constant']);
  });

  it('Rust: const and static items; `static mut` is a variable', async () => {
    expect(await kinds('rust', 'const A: u32 = 1;\npub static B: &str = "x";\nstatic mut C: i32 = 0;\nfn f() { let x = 1; }\n')).toEqual([
      'A:constant',
      'B:constant',
      'C:variable',
    ]);
  });

  it('Java: static final fields and interface fields; other fields are left out', async () => {
    expect(await kinds('java', 'class A { public static final int MAX = 3; private final int x = 1; static int y; }\ninterface I { int Z = 1; }\n')).toEqual([
      'A.MAX:constant',
      'I.Z:constant',
    ]);
  });

  it('C#: const and static readonly fields', async () => {
    expect(await kinds('csharp', 'class A { public const int X = 1; static readonly int Y = 2; private int z; public static int W; }')).toEqual([
      'A.X:constant',
      'A.Y:constant',
    ]);
  });

  it('Kotlin: const val anywhere, top-level val/var; other class properties are left out', async () => {
    expect(await kinds('kotlin', 'const val K = 1\nval top = 2\nvar mutable = 3\nobject O { const val C = 4; val p = 5 }\nclass A { val q = 6 }\n')).toEqual([
      'K:constant',
      'top:constant',
      'mutable:variable',
      'O.C:constant',
    ]);
  });

  it('C/C++: #define values, const/constexpr globals; prototypes, extern and function-like macros are left out', async () => {
    const c =
      '#define MAX 10\n#define SQ(x) ((x)*(x))\nconst int LIMIT = 5;\nint counter = 0;\nint f(void);\nextern int e;\nint g(void) { const int local = 1; return local; }\n';
    expect(await kinds('c', c)).toEqual(['MAX:constant', 'LIMIT:constant', 'counter:variable']);
    expect(await kinds('cpp', 'constexpr int A = 1;\nclass K { static const int M = 2; };\nint g = 4;\n')).toEqual(['A:constant', 'g:variable']);
  });

  it('PHP: top-level and class constants', async () => {
    expect(await kinds('php', '<?php\nconst TOP = 1;\nclass A { const X = 2; public const Y = 3, Z = 4; }\n')).toEqual([
      'TOP:constant',
      'A.X:constant',
      'A.Y:constant',
    ]);
  });

  it('Ruby: constant assignments at any level outside methods', async () => {
    expect(await kinds('ruby', 'MAX = 3\nmodule M\n  LIMIT = 4\n  class A\n    NAME = "x"\n    def f; y = 1; Z = 2; end\n  end\nend\n')).toEqual([
      'MAX:constant',
      'M.LIMIT:constant',
      'A.NAME:constant',
    ]);
  });

  it('Python: UPPER_CASE or Final at module or class level; other class attributes are left out', async () => {
    const src = 'from typing import Final\nMAX = 3\nlimit: Final = 4\nname: Final[str] = "x"\nx: int = 5\nclass A:\n  Y_MAX = 1\n  attr = 2\n';
    expect(await kinds('python', src)).toEqual(['MAX:constant', 'limit:constant', 'name:constant', 'x:variable', 'A.Y_MAX:constant']);
  });
});
