import type { ImportRef, SymbolRef } from '../parse.js';

/**
 * How a reference was resolved, most to least certain:
 * - typed: the TypeScript type checker resolved it to its declaration.
 * - local: defined in the same file.
 * - member: a method on the enclosing class (`this.x()`, `self.x()`) or on a named class (`Foo.x()`).
 * - import: through an import binding in this file.
 * - unique: the only definition with that name in the repository.
 * - name-only: one of several definitions with that name (closest directory wins).
 * - external: an imported package.
 */
export type Confidence = 'typed' | 'local' | 'member' | 'import' | 'unique' | 'name-only' | 'external';

/** A name imported into a file. */
export interface Binding {
  local: string;
  /** 'default' | '*' (namespace or module) | the exported name. */
  imported: string;
  spec: string;
  line: number;
}

export interface ResolvedTarget {
  /** Definition file, or `pkg:<name>` for an external package. */
  path: string;
  line: number | null;
  /** Qualified name of the definition ("Class.method"), or the package member called. */
  symbol: string | null;
  confidence: Confidence;
}

/** One use of an identifier found by a parser. */
export interface Occurrence {
  name: string;
  line: number;
  kind: 'call' | 'ref' | 'import';
  /** For member access (`a.b()`, `a::b()`): the receiver expression's text ("this", "self", "pool", "Foo"). */
  receiver?: string | null;
  /**
   * Set by a resolver that knows better than name matching: a target, or null when the name is
   * known not to be a repository-level symbol (a local variable, a parameter, a standard library member).
   * Undefined means unresolved: the name-based resolver in refs.ts decides.
   */
  target?: ResolvedTarget | null;
}

/** What a real parser found in a file. Replaces the regex symbols and imports when present. */
export interface CodeFacts {
  parser: 'typescript' | 'tree-sitter';
  symbols: SymbolRef[];
  imports: ImportRef[];
  bindings: Binding[];
  occurrences: Occurrence[];
  /** Base classes / implemented interfaces per class name, as written. */
  supers?: Record<string, string[]>;
}
