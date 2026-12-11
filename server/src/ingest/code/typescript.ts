/**
 * JavaScript/TypeScript analysis with the TypeScript compiler API.
 *
 * Pass 1 (`TsProject.extract`) parses each file into a syntax tree: definitions with exact ranges,
 * imports and import bindings. Pass 2 (`start`, then `occurrences` per file) builds one in-memory Program over those trees and asks
 * the type checker what each identifier refers to, so `this.db.prepare()`, `ix.references()`,
 * re-exports and aliased imports resolve to their real declarations.
 *
 * Safety: the Program reads nothing from disk except TypeScript's own lib files. Repository files
 * come from memory, tsconfig files are not loaded, and module specifiers resolve only through the
 * import graph (to repository files) or not at all (packages stay external). Nothing is emitted or run.
 */
import path from 'node:path';
import ts from 'typescript';
import type { SymbolRef } from '../parse.js';
import type { Binding, CodeFacts, Occurrence, ResolvedTarget } from './types.js';

const MAX_CHARS = 300_000;
const ROOT = '/__repo__/';
export const TS_LANGS = new Set(['typescript', 'tsx', 'javascript', 'jsx']);

function scriptKind(p: string): ts.ScriptKind {
  const ext = path.posix.extname(p).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

const lineOf = (sf: ts.SourceFile, pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

function hasModifier(n: ts.Node, kind: ts.SyntaxKind): boolean {
  return Boolean(ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === kind));
}

/** Where a definition starts, after decorators and leading comments. */
function defStart(n: ts.Node, sf: ts.SourceFile): number {
  const decs = ts.canHaveDecorators(n) ? ts.getDecorators(n) : undefined;
  if (!decs?.length) return n.getStart(sf);
  let i = decs[decs.length - 1].end;
  const t = sf.text;
  while (i < t.length && /\s/.test(t[i])) i++;
  return i;
}

const isFunctionInit = (e: ts.Expression | undefined): boolean => {
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))) e = e.expression;
  return Boolean(e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e)));
};
const isClassInit = (e: ts.Expression | undefined) => Boolean(e && ts.isClassExpression(e));

/** The node a symbol row is created for, by declaration: lets pass 2 map a declaration back to its row. */
function symbolNodeOf(decl: ts.Node): ts.Node {
  if (
    ts.isVariableDeclaration(decl) &&
    ts.isVariableDeclarationList(decl.parent) &&
    ts.isVariableStatement(decl.parent.parent) &&
    decl.parent.declarations.length === 1
  )
    return decl.parent.parent;
  return decl;
}

interface Extracted {
  sf: ts.SourceFile;
  facts: CodeFacts;
}

/** Pass 1: definitions, imports and bindings from the syntax tree. */
function extract(p: string, content: string): Extracted {
  const text = content.length > MAX_CHARS ? content.slice(0, MAX_CHARS) : content;
  const sf = ts.createSourceFile(ROOT + p, text, ts.ScriptTarget.ES2022, true, scriptKind(p));
  const lines = text.split('\n');
  const facts: CodeFacts = { parser: 'typescript', symbols: [], imports: [], bindings: [], occurrences: [], supers: {} };
  const exportedNames = new Set<string>();

  const add = (node: ts.Node, nameNode: ts.Node, kind: string, parent: string | null, exported: boolean) => {
    const line = lineOf(sf, defStart(node, sf));
    const s: SymbolRef = {
      name: nameNode.getText(sf),
      kind,
      line,
      endLine: lineOf(sf, node.end),
      exported,
      signature: (lines[line - 1] ?? '').trim().slice(0, 200),
    };
    if (parent) s.parent = parent;
    facts.symbols.push(s);
  };
  const exportedDecl = (n: ts.Node) => hasModifier(n, ts.SyntaxKind.ExportKeyword);
  const heritage = (n: ts.ClassLikeDeclaration | ts.InterfaceDeclaration) =>
    (n.heritageClauses ?? []).flatMap((h) => h.types.map((t) => t.expression.getText(sf))).filter((x) => x.length < 80);

  const classMembers = (c: ts.ClassLikeDeclaration, cname: string) => {
    for (const m of c.members) {
      if (
        (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) &&
        m.name &&
        (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name) || ts.isStringLiteral(m.name))
      ) {
        add(m, m.name, 'method', cname, !hasModifier(m, ts.SyntaxKind.PrivateKeyword) && !ts.isPrivateIdentifier(m.name));
      } else if (ts.isPropertyDeclaration(m) && m.name && ts.isIdentifier(m.name) && isFunctionInit(m.initializer)) {
        add(m, m.name, 'method', cname, !hasModifier(m, ts.SyntaxKind.PrivateKeyword));
      }
    }
  };

  /** Top-level (or namespace-level) statements. */
  const visitStatements = (stmts: ts.NodeArray<ts.Statement>, parent: string | null) => {
    for (const st of stmts) {
      if (ts.isFunctionDeclaration(st) && st.name) add(st, st.name, 'function', parent, exportedDecl(st));
      else if (ts.isClassDeclaration(st) && st.name) {
        add(st, st.name, 'class', parent, exportedDecl(st));
        const supers = heritage(st);
        if (supers.length) facts.supers![st.name.text] = supers;
        classMembers(st, st.name.text);
      } else if (ts.isInterfaceDeclaration(st)) {
        add(st, st.name, 'type', parent, exportedDecl(st));
        const supers = heritage(st);
        if (supers.length) facts.supers![st.name.text] = supers;
      } else if (ts.isTypeAliasDeclaration(st)) add(st, st.name, 'type', parent, exportedDecl(st));
      else if (ts.isEnumDeclaration(st)) add(st, st.name, 'enum', parent, exportedDecl(st));
      else if (ts.isModuleDeclaration(st) && ts.isIdentifier(st.name)) {
        add(st, st.name, 'module', parent, exportedDecl(st));
        if (st.body && ts.isModuleBlock(st.body)) visitStatements(st.body.statements, st.name.text);
      } else if (ts.isVariableStatement(st)) {
        const exported = exportedDecl(st);
        const single = st.declarationList.declarations.length === 1;
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name)) continue;
          const kind = isFunctionInit(d.initializer) ? 'function' : isClassInit(d.initializer) ? 'class' : 'variable';
          add(single ? st : d, d.name, kind, parent, exported);
          if (kind === 'class') classMembers(d.initializer as ts.ClassExpression, d.name.text);
        }
      } else if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) exportedNames.add(st.expression.text);
      else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const e of st.exportClause.elements) exportedNames.add((e.propertyName ?? e.name).getText(sf));
      }
      if (ts.isExportAssignment(st) && st.expression && (ts.isFunctionExpression(st.expression) || ts.isClassExpression(st.expression)) && st.expression.name) {
        add(st, st.expression.name, ts.isClassExpression(st.expression) ? 'class' : 'function', parent, true);
      }
    }
  };
  visitStatements(sf.statements, null);
  for (const s of facts.symbols) if (exportedNames.has(s.name) && !s.parent) s.exported = true;

  // Imports and bindings, anywhere in the file (require() and import() can be nested).
  const addImport = (spec: string, at: ts.Node) => facts.imports.push({ spec, line: lineOf(sf, at.getStart(sf)) });
  const bind = (b: Omit<Binding, 'line'>, at: ts.Node) => facts.bindings.push({ ...b, line: lineOf(sf, at.getStart(sf)) });
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      addImport(spec, n);
      const c = n.importClause;
      if (c?.name) bind({ local: c.name.text, imported: 'default', spec }, n);
      if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings)) bind({ local: c.namedBindings.name.text, imported: '*', spec }, n);
      if (c?.namedBindings && ts.isNamedImports(c.namedBindings))
        for (const e of c.namedBindings.elements) bind({ local: e.name.text, imported: (e.propertyName ?? e.name).getText(sf), spec }, n);
      return;
    }
    if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      addImport(n.moduleSpecifier.text, n);
      return;
    }
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression)) {
      addImport(n.moduleReference.expression.text, n);
      bind({ local: n.name.text, imported: '*', spec: n.moduleReference.expression.text }, n);
      return;
    }
    if (ts.isCallExpression(n) && n.arguments.length >= 1 && ts.isStringLiteralLike(n.arguments[0])) {
      const isRequire = ts.isIdentifier(n.expression) && n.expression.text === 'require';
      const isDynamic = n.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynamic) {
        const spec = (n.arguments[0] as ts.StringLiteralLike).text;
        addImport(spec, n);
        const decl = n.parent;
        if (isRequire && ts.isVariableDeclaration(decl)) {
          if (ts.isIdentifier(decl.name)) bind({ local: decl.name.text, imported: 'default', spec }, n);
          else if (ts.isObjectBindingPattern(decl.name))
            for (const el of decl.name.elements)
              if (ts.isIdentifier(el.name)) bind({ local: el.name.text, imported: (el.propertyName ?? el.name).getText(sf), spec }, n);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { sf, facts };
}

// ---------- pass 2: occurrences and type-checker resolution ----------

const isDeclarationName = (id: ts.Node): boolean => {
  const p = id.parent;
  if (ts.isJsxAttribute(p) && p.name === id) return true;
  // Intrinsic JSX elements (<div>, <header>) are not references to anything in the repository.
  if ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p)) && p.tagName === id && /^[a-z]/.test(id.getText())) return true;
  return Boolean(
    p &&
    (ts.isDeclarationStatement(p) ||
      ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isPropertySignature(p) ||
      ts.isMethodSignature(p) ||
      ts.isGetAccessor(p) ||
      ts.isSetAccessor(p) ||
      ts.isEnumMember(p) ||
      ts.isBindingElement(p) ||
      ts.isTypeParameterDeclaration(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isClassExpression(p) ||
      ts.isFunctionExpression(p)) &&
    (p as ts.NamedDeclaration).name === id,
  );
};

function useKind(id: ts.Node): { kind: Occurrence['kind']; receiver: string | null } {
  let p = id.parent;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p) || ts.isImportEqualsDeclaration(p))
    return { kind: 'import', receiver: null };
  let receiver: string | null = null;
  let expr: ts.Node = id;
  if ((ts.isPropertyAccessExpression(p) || ts.isPropertyAccessChain(p)) && p.name === id) {
    const r = p.expression.getText();
    receiver = r.length <= 80 && !r.includes('\n') ? r : ts.SyntaxKind[p.expression.kind];
    expr = p;
    p = p.parent;
  }
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === expr) return { kind: 'call', receiver };
  if (ts.isTaggedTemplateExpression(p) && p.tag === expr) return { kind: 'call', receiver };
  if (ts.isDecorator(p)) return { kind: 'call', receiver };
  if ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p)) && p.tagName === expr) return { kind: 'call', receiver };
  return { kind: 'ref', receiver };
}

const isFunctionLike = (n: ts.Node) => ts.isFunctionLike(n) && !ts.isMethodSignature(n) && !ts.isCallSignatureDeclaration(n) && !ts.isFunctionTypeNode(n);

export interface TsResolverOptions {
  /** Repository file that a specifier imported from a file resolves to (from the import graph). */
  resolveImport: (fromPath: string, spec: string) => string | null;
  maxFiles: number;
  budgetMs: number;
}

/**
 * One analysis run's JavaScript/TypeScript files: `extract` each file (pass 1), then `start` the
 * type checker over all of them and read `occurrences` per file (pass 2). Without the checker (too
 * many files, over the time budget, or a failure) occurrences come back unresolved.
 */
export class TsProject {
  private memo = new Map<string, Extracted>();
  private program: ts.Program | null = null;
  private checker: ts.TypeChecker | null = null;
  private deadline = 0;
  /** Why typed resolution stopped or did not start, for a warning. */
  note: string | null = null;
  /** Symbol rows by "path:line:name", so typed targets point at real rows. */
  private rows = new Map<string, SymbolRef>();

  constructor(private opts: TsResolverOptions) {}

  extract(p: string, content: string): CodeFacts {
    const e = extract(p, content);
    this.memo.set(p, e);
    return e.facts;
  }

  start(): void {
    const memo = this.memo;
    const files = [...memo.keys()];
    if (!files.length) return;
    if (files.length > this.opts.maxFiles) {
      this.note = `Type-checked reference resolution skipped: ${files.length} JS/TS files is over the limit of ${this.opts.maxFiles} (TS_CHECKER_MAX_FILES); references are resolved by imports and names.`;
      return;
    }
    for (const [p, e] of memo) for (const s of e.facts.symbols) this.rows.set(`${p}:${s.line}:${s.name}`, s);
    const libDir = path.dirname(ts.getDefaultLibFilePath({}));
    const options: ts.CompilerOptions = {
      allowJs: true,
      checkJs: false,
      noEmit: true,
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      lib: ['lib.es2022.d.ts'],
      types: [],
      skipLibCheck: true,
      noResolve: false,
      allowNonTsExtensions: true,
      experimentalDecorators: true,
    };
    const libCache = new Map<string, ts.SourceFile | undefined>();
    const repoPath = (f: string) => (f.startsWith(ROOT) ? f.slice(ROOT.length) : null);
    const isLib = (f: string) => path.dirname(f) === libDir && /^lib\.[\w.]*d\.ts$/.test(path.basename(f));
    const host: ts.CompilerHost = {
      getSourceFile: (f) => {
        const rp = repoPath(f);
        if (rp != null) return memo.get(rp)?.sf;
        if (!isLib(f)) return undefined;
        if (!libCache.has(f)) {
          const text = ts.sys.readFile(f);
          libCache.set(f, text == null ? undefined : ts.createSourceFile(f, text, ts.ScriptTarget.ES2022, false));
        }
        return libCache.get(f);
      },
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      getDefaultLibLocation: () => libDir,
      writeFile: () => undefined,
      getCurrentDirectory: () => ROOT,
      getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (f) => (repoPath(f) != null ? memo.has(repoPath(f)!) : isLib(f) && ts.sys.fileExists(f)),
      readFile: (f) => (repoPath(f) != null ? memo.get(repoPath(f)!)?.sf.text : isLib(f) ? ts.sys.readFile(f) : undefined),
      directoryExists: () => false,
      getDirectories: () => [],
      realpath: (f) => f,
      resolveModuleNameLiterals: (literals, containingFile) =>
        literals.map((lit) => {
          const from = repoPath(containingFile);
          const target = from != null ? this.opts.resolveImport(from, lit.text) : null;
          if (!target || !memo.has(target)) return { resolvedModule: undefined };
          const ext = path.posix.extname(target);
          const extension = target.endsWith('.d.ts')
            ? ts.Extension.Dts
            : ((
                {
                  '.ts': ts.Extension.Ts,
                  '.tsx': ts.Extension.Tsx,
                  '.js': ts.Extension.Js,
                  '.jsx': ts.Extension.Jsx,
                  '.mjs': ts.Extension.Mjs,
                  '.cjs': ts.Extension.Cjs,
                  '.mts': ts.Extension.Mts,
                  '.cts': ts.Extension.Cts,
                } as Record<string, ts.Extension>
              )[ext] ?? ts.Extension.Ts);
          return { resolvedModule: { resolvedFileName: ROOT + target, extension, isExternalLibraryImport: false } };
        }),
    };
    // The budget covers building the program and binding as well as the lookups. Both are synchronous in
    // the TypeScript API and cannot be split; the files were already parsed in pass 1 and are reused here.
    this.deadline = Date.now() + this.opts.budgetMs;
    try {
      this.program = ts.createProgram({ rootNames: files.map((f) => ROOT + f), options, host });
      this.checker = this.program.getTypeChecker();
    } catch (err) {
      this.note = `Type-checked reference resolution failed (${(err as Error).message}); references are resolved by imports and names.`;
      this.program = null;
    }
  }

  /** Pass 2 for one file: identifier uses accepted by `known`, with checker targets where it can tell. */
  occurrences(p: string, known: (name: string, receiver?: string | null) => boolean): Occurrence[] {
    const e = this.memo.get(p);
    if (!e) return [];
    const { sf } = e;
    const out: Occurrence[] = [];
    let checker = this.checker && Date.now() < this.deadline ? this.checker : null;
    const stopped = () => {
      if (!this.note)
        this.note = `Type-checked reference resolution stopped after ${Math.round(this.opts.budgetMs / 1000)}s (TS_CHECKER_BUDGET_MS); the remaining files are resolved by imports and names.`;
    };
    if (this.checker && !checker) stopped();
    let lookups = 0;
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) {
        const name = n.text;
        const { kind, receiver } = isDeclarationName(n) ? { kind: null, receiver: null } : useKind(n);
        if (kind && known(name, receiver)) {
          const occ: Occurrence = { name, line: lineOf(sf, n.getStart(sf)), kind };
          if (receiver) occ.receiver = receiver;
          // The budget is checked inside a file too, so one very large file cannot overrun it.
          if (checker && ++lookups % 256 === 0 && Date.now() >= this.deadline) {
            checker = null;
            stopped();
          }
          if (checker && kind !== 'import') {
            const t = this.resolve(checker, n);
            if (t !== undefined) occ.target = t;
            else if (receiver) occ.target = this.viaExternalReceiver(checker, n) ?? this.unknowable(checker, n);
            // A bare name the checker cannot find is an undeclared global, not another module's unimported function.
            else if (ts.isExternalModule(sf) && !this.hasSymbol(checker, n)) occ.target = null;
          }
          out.push(occ);
        }
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  }

  /** What the checker says an identifier is. undefined = unknown (let names decide); null = not a repository symbol. */
  private resolve(checker: ts.TypeChecker, id: ts.Identifier | ts.PrivateIdentifier): ResolvedTarget | null | undefined {
    let sym: ts.Symbol | undefined;
    try {
      sym = ts.isShorthandPropertyAssignment(id.parent) ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
      if (!sym) return undefined;
      if (sym.flags & ts.SymbolFlags.Alias) {
        const aliased = checker.getAliasedSymbol(sym);
        if (aliased && !(aliased.flags & ts.SymbolFlags.Alias) && aliased.declarations?.length) sym = aliased;
        else return this.external(sym);
      }
    } catch {
      return undefined;
    }
    const decl = sym.valueDeclaration ?? sym.declarations?.[0];
    if (!decl) return undefined;
    const file = decl.getSourceFile().fileName;
    if (!file.startsWith(ROOT)) return null; // standard library
    const target = file.slice(ROOT.length);
    // Walk up to the declaration that has a symbol row; a function body on the way means a local.
    for (let n: ts.Node | undefined = decl; n && !ts.isSourceFile(n); n = n.parent) {
      const node = symbolNodeOf(n);
      const tsf = node.getSourceFile();
      const line = lineOf(tsf, defStart(node, tsf));
      const nameNode = (n as ts.NamedDeclaration).name;
      const name = nameNode && (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode) || ts.isStringLiteral(nameNode)) ? nameNode.text : null;
      const row = name ? this.rows.get(`${target}:${line}:${name}`) : undefined;
      // The declaration itself, or a member of an object literal held by a top-level variable.
      if (row && (n === decl || ts.isVariableDeclaration(n)))
        return { path: target, line, symbol: row.parent ? `${row.parent}.${row.name}` : row.name, confidence: 'typed' };
      // A member of an interface or object type (`p.complete()` with `p: Provider`): the implementation is
      // chosen at run time, so let the name-based resolver pick a method rather than dropping the call.
      if (ts.isInterfaceDeclaration(n) || ts.isTypeLiteralNode(n)) return undefined;
      // A local, a parameter, or a class field: not a symbol of its own.
      if (n !== decl && (isFunctionLike(n) || ts.isClassLike(n))) return null;
    }
    // A repository declaration without a row of its own (e.g. a destructured top-level binding): unknown.
    return undefined;
  }

  /**
   * A member of a value whose type comes from a package that is not installed (the checker's error
   * type): `db.prepare()` with `db: Database`. Matching the member by name would only guess, so
   * this returns null (not a repository symbol). An implicit `any` stays undefined: names decide.
   */
  private unknowable(checker: ts.TypeChecker, id: ts.Identifier | ts.PrivateIdentifier): null | undefined {
    const pa = id.parent;
    if (!ts.isPropertyAccessExpression(pa)) return undefined;
    try {
      const t = checker.getTypeAtLocation(pa.expression) as ts.Type & { intrinsicName?: string };
      return t.flags & ts.TypeFlags.Any && t.intrinsicName === 'error' ? null : undefined;
    } catch {
      return undefined;
    }
  }

  private hasSymbol(checker: ts.TypeChecker, id: ts.Identifier | ts.PrivateIdentifier): boolean {
    try {
      return Boolean(checker.getSymbolAtLocation(id));
    } catch {
      return true;
    }
  }

  /** `pkg.member()` / `pkg.a.b()` where `pkg` is imported from an external package. */
  private viaExternalReceiver(checker: ts.TypeChecker, id: ts.Identifier | ts.PrivateIdentifier): ResolvedTarget | undefined {
    let e: ts.Expression = id.parent as ts.Expression;
    while (ts.isPropertyAccessExpression(e)) e = e.expression;
    if (!ts.isIdentifier(e)) return undefined;
    try {
      const sym = checker.getSymbolAtLocation(e);
      if (!sym || !(sym.flags & ts.SymbolFlags.Alias)) return undefined;
      const aliased = checker.getAliasedSymbol(sym);
      if (aliased?.declarations?.length && !(aliased.flags & ts.SymbolFlags.Alias)) return undefined;
      const ext = this.external(sym);
      return ext ? { ...ext, symbol: `${e.text}.${id.text}` } : undefined;
    } catch {
      return undefined;
    }
  }

  /** An import from a package the repository does not contain. */
  private external(sym: ts.Symbol): ResolvedTarget | undefined {
    const d = sym.declarations?.[0];
    let spec: string | null = null;
    for (let n: ts.Node | undefined = d; n; n = n.parent) {
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) spec = n.moduleSpecifier.text;
      else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression))
        spec = n.moduleReference.expression.text;
      if (spec) break;
    }
    if (!spec || spec.startsWith('.')) return undefined;
    return { path: `pkg:${packageName(spec)}`, line: null, symbol: sym.name, confidence: 'external' };
  }
}

export function packageName(spec: string): string {
  if (spec.startsWith('node:')) return spec;
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}
