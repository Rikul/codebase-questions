/**
 * Syntax-tree extraction with tree-sitter (WebAssembly grammars, run in-process: nothing from the
 * repository is executed). Gives exact definitions with ranges, imports and import bindings, and
 * identifier uses classified as calls, member accesses and plain references.
 */
// Aliased: the server bundle's banner already declares `createRequire` at the top level.
import { createRequire as createModuleRequire } from 'node:module';
import path from 'node:path';
import type { Node as SyntaxNode, TreeCursor } from 'web-tree-sitter';
import { Language, Parser } from 'web-tree-sitter';
import type { SymbolRef } from '../parse.js';
import type { Binding, CodeFacts, Occurrence } from './types.js';

const MAX_CHARS = 300_000;

interface Ctx {
  /** Name of the innermost enclosing class/module/impl, if any. */
  container: string | null;
  /** Inside a function body: definitions there are locals, not symbols. */
  inFunction: boolean;
}

interface DefSpec {
  kind: string | ((n: SyntaxNode, c: Ctx) => string);
  name: (n: SyntaxNode) => SyntaxNode | null;
  /** Members defined inside are parented to this definition. */
  container?: boolean;
  /** A function-like body: nested definitions are locals. */
  fn?: boolean;
  /** Parent name taken from the definition itself (Go receivers, C++ `A::m`). */
  parent?: (n: SyntaxNode) => string | null;
  /** A name that means "this object" inside the definition (a Go method's receiver variable). */
  selfName?: (n: SyntaxNode) => string | null;
  when?: (n: SyntaxNode, c: Ctx) => boolean;
}

interface Access {
  name: SyntaxNode | null;
  receiver: SyntaxNode | null;
}

interface LangSpec {
  grammar: string;
  defs: Record<string, DefSpec>;
  /** Containers that are not symbols themselves but name their members' parent (Rust impl blocks); null = pass through. */
  scopes?: Record<string, (n: SyntaxNode) => string | null>;
  calls: Record<string, (n: SyntaxNode) => Access | null>;
  members?: Record<string, (n: SyntaxNode) => Access | null>;
  identifiers: Set<string>;
  /** Parent node types whose identifier children are not references (PHP `$var`). */
  skipParents?: Set<string>;
  /** Handle an import node: push imports/bindings. Returns false if the node is not an import after all. */
  imports: Record<string, (n: SyntaxNode, out: ImportSink) => boolean>;
  exported: (name: string, n: SyntaxNode, nameNode: SyntaxNode) => boolean;
}

interface ImportSink {
  imports: { spec: string; line: number }[];
  bindings: Binding[];
  line: number;
}

const f = (field: string) => (n: SyntaxNode) => n.childForFieldName(field);
const firstOfType =
  (...types: string[]) =>
  (n: SyntaxNode) =>
    n.namedChildren.find((c) => c && types.includes(c.type)) ?? null;
const lastSegment = (s: string, sep: RegExp) => s.split(sep).filter(Boolean).pop() ?? s;
/** Text between a definition's start and its name: where modifiers live. */
const prefix = (n: SyntaxNode, nameNode: SyntaxNode) => n.text.slice(0, Math.max(0, nameNode.startIndex - n.startIndex));
const stripQuotes = (s: string) => s.replace(/^[`'"<]|[`'">]$/g, '');
const fnKind = (_n: SyntaxNode, c: Ctx) => (c.container ? 'method' : 'function');
/** Direct children of these types (modifier keywords), as text. */
const modifiers = (n: SyntaxNode, ...types: string[]) =>
  n.namedChildren.filter((c): c is SyntaxNode => Boolean(c) && types.includes(c!.type)).flatMap((c) => c.text.split(/\s+/));
/** PEP 8 names constants in UPPER_CASE; `typing.Final` marks one explicitly. */
const pyConstant = (n: SyntaxNode) =>
  /^[A-Z][A-Z0-9_]{2,}$/.test(n.childForFieldName('left')?.text ?? '') || /^(typing\.)?Final\b/.test(n.childForFieldName('type')?.text ?? '');
/** Innermost simple name of a (possibly generic or qualified) type node. */
function typeName(n: SyntaxNode | null): SyntaxNode | null {
  if (!n) return null;
  if (['identifier', 'type_identifier', 'name', 'simple_identifier', 'constant'].includes(n.type)) return n;
  const named = n.namedChildren.filter((c): c is SyntaxNode => Boolean(c));
  if (n.type === 'generic_type' || n.type === 'generic_name' || n.type === 'template_type') return typeName(named[0] ?? null);
  return typeName(named[named.length - 1] ?? null);
}
const access =
  (nameField: string, receiverField?: string) =>
  (n: SyntaxNode): Access => ({
    name: n.childForFieldName(nameField),
    receiver: receiverField ? n.childForFieldName(receiverField) : null,
  });

const PY: LangSpec = {
  grammar: 'python',
  defs: {
    function_definition: { kind: fnKind, name: f('name'), fn: true },
    class_definition: { kind: 'class', name: f('name'), container: true },
    // Module-level assignments, and constants in a class body (plain class attributes are left out).
    assignment: {
      kind: (n) => (pyConstant(n) ? 'constant' : 'variable'),
      name: f('left'),
      when: (n, c) =>
        !c.inFunction &&
        n.childForFieldName('left')?.type === 'identifier' &&
        (c.container ? n.parent?.parent?.parent?.type === 'class_definition' && pyConstant(n) : n.parent?.parent?.type === 'module'),
    },
  },
  calls: {
    call: (n) => {
      const fn = n.childForFieldName('function');
      if (fn?.type === 'identifier') return { name: fn, receiver: null };
      if (fn?.type === 'attribute') return { name: fn.childForFieldName('attribute'), receiver: fn.childForFieldName('object') };
      return null;
    },
  },
  members: { attribute: access('attribute', 'object') },
  identifiers: new Set(['identifier']),
  imports: {
    import_statement: (n, out) => {
      for (const c of n.namedChildren) {
        if (!c) continue;
        const spec = c.type === 'aliased_import' ? c.childForFieldName('name')?.text : c.text;
        if (!spec) continue;
        out.imports.push({ spec, line: out.line });
        const local = c.type === 'aliased_import' ? c.childForFieldName('alias')?.text : spec.split('.')[0];
        if (local) out.bindings.push({ local, imported: '*', spec, line: out.line });
      }
      return true;
    },
    import_from_statement: (n, out) => {
      const spec = n.childForFieldName('module_name')?.text;
      if (!spec) return true;
      out.imports.push({ spec, line: out.line });
      for (const c of n.childrenForFieldName('name')) {
        if (!c) continue;
        const imported = c.type === 'aliased_import' ? c.childForFieldName('name')?.text : c.text;
        const local = c.type === 'aliased_import' ? c.childForFieldName('alias')?.text : imported;
        if (imported && local) out.bindings.push({ local, imported, spec, line: out.line });
      }
      return true;
    },
  },
  exported: (name) => !name.startsWith('_'),
};

const GO: LangSpec = {
  grammar: 'go',
  defs: {
    function_declaration: { kind: 'function', name: f('name'), fn: true },
    method_declaration: {
      kind: 'method',
      name: f('name'),
      fn: true,
      parent: (n) => {
        const recv = n.childForFieldName('receiver');
        const t = recv?.descendantsOfType('type_identifier')[0];
        return t?.text ?? null;
      },
      selfName: (n) => n.childForFieldName('receiver')?.descendantsOfType('parameter_declaration')[0]?.childForFieldName('name')?.text ?? null,
    },
    type_spec: { kind: 'type', name: f('name') },
    // Package-level `const` and `var` (one symbol per spec, named by its first name).
    const_spec: { kind: 'constant', name: f('name') },
    var_spec: { kind: 'variable', name: f('name') },
  },
  calls: {
    call_expression: (n) => {
      const fn = n.childForFieldName('function');
      if (fn?.type === 'identifier') return { name: fn, receiver: null };
      if (fn?.type === 'selector_expression') return { name: fn.childForFieldName('field'), receiver: fn.childForFieldName('operand') };
      return null;
    },
  },
  members: { selector_expression: access('field', 'operand'), qualified_type: access('name', 'package') },
  identifiers: new Set(['identifier', 'type_identifier', 'field_identifier']),
  imports: {
    import_spec: (n, out) => {
      const spec = stripQuotes(n.childForFieldName('path')?.text ?? '');
      if (!spec) return true;
      out.imports.push({ spec, line: out.line });
      const alias = n.childForFieldName('name')?.text;
      const segs = spec.split('/');
      // The package name, as Go names it by default: `example.com/x/v2` → x, `gopkg.in/yaml.v2` → yaml.
      const local = alias ?? (/^v\d+$/.test(segs[segs.length - 1]) && segs.length > 1 ? segs[segs.length - 2] : segs[segs.length - 1]).replace(/\.v\d+$/, '');
      if (local && local !== '_' && local !== '.')
        out.bindings.push({ local: local.replace(/^go-|-go$/g, '').replace(/[^\w]/g, '_'), imported: '*', spec, line: out.line });
      return true;
    },
  },
  exported: (name) => /^[A-Z]/.test(name),
};

const JAVA: LangSpec = {
  grammar: 'java',
  defs: {
    ...Object.fromEntries(
      ['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration', 'annotation_type_declaration'].map((t) => [
        t,
        { kind: 'class', name: f('name'), container: true },
      ]),
    ),
    method_declaration: { kind: 'method', name: f('name'), fn: true },
    constructor_declaration: { kind: 'method', name: () => null, fn: true },
    // `static final` fields are constants (other fields are left out); interface fields always are.
    field_declaration: {
      kind: 'constant',
      name: (n) => n.childForFieldName('declarator')?.childForFieldName('name') ?? null,
      when: (n) => {
        const mods = modifiers(n, 'modifiers');
        return mods.includes('static') && mods.includes('final');
      },
    },
    constant_declaration: { kind: 'constant', name: (n) => n.childForFieldName('declarator')?.childForFieldName('name') ?? null },
  },
  calls: {
    method_invocation: access('name', 'object'),
    object_creation_expression: (n) => ({ name: typeName(n.childForFieldName('type')), receiver: null }),
  },
  members: { field_access: access('field', 'object') },
  identifiers: new Set(['identifier', 'type_identifier']),
  imports: {
    import_declaration: (n, out) => {
      const target = n.namedChildren.find((c) => c && (c.type === 'scoped_identifier' || c.type === 'identifier'));
      if (!target) return true;
      const wildcard = n.namedChildren.some((c) => c?.type === 'asterisk');
      out.imports.push({ spec: target.text, line: out.line });
      if (!wildcard) {
        const local = lastSegment(target.text, /\./);
        out.bindings.push({ local, imported: local, spec: target.text, line: out.line });
      }
      return true;
    },
  },
  exported: (_name, n, nameNode) => n.type === 'constant_declaration' || /\bpublic\b/.test(prefix(n, nameNode)),
};

const KOTLIN: LangSpec = {
  grammar: 'kotlin',
  defs: {
    class_declaration: { kind: 'class', name: firstOfType('type_identifier'), container: true },
    object_declaration: { kind: 'class', name: firstOfType('type_identifier'), container: true },
    function_declaration: { kind: fnKind, name: firstOfType('simple_identifier'), fn: true },
    // `const val` anywhere, and top-level properties: `val` is read-only (a constant), `var` a variable.
    property_declaration: {
      kind: (n) =>
        modifiers(n.namedChildren.find((c) => c?.type === 'modifiers') ?? n, 'property_modifier').includes('const') ||
        n.namedChildren.find((c) => c?.type === 'binding_pattern_kind')?.text === 'val'
          ? 'constant'
          : 'variable',
      name: (n) => n.namedChildren.find((c) => c?.type === 'variable_declaration')?.namedChildren.find((c) => c?.type === 'simple_identifier') ?? null,
      when: (n, c) => !c.container || modifiers(n.namedChildren.find((x) => x?.type === 'modifiers') ?? n, 'property_modifier').includes('const'),
    },
  },
  calls: {
    call_expression: (n) => {
      const c = n.namedChild(0);
      if (c?.type === 'simple_identifier') return { name: c, receiver: null };
      if (c?.type === 'navigation_expression') {
        const suffix = c.namedChildren.filter(Boolean).pop();
        return { name: suffix?.namedChildren.find((x) => x?.type === 'simple_identifier') ?? null, receiver: c.namedChild(0) };
      }
      return null;
    },
  },
  members: {
    navigation_expression: (n) => {
      const suffix = n.namedChildren.filter(Boolean).pop();
      return { name: suffix?.namedChildren.find((x) => x?.type === 'simple_identifier') ?? null, receiver: n.namedChild(0) };
    },
  },
  identifiers: new Set(['simple_identifier', 'type_identifier']),
  imports: {
    import_header: (n, out) => {
      const id = n.namedChildren.find((c) => c?.type === 'identifier');
      if (!id) return true;
      const spec = id.text.replace(/\s+/g, '');
      out.imports.push({ spec, line: out.line });
      const alias = n.namedChildren.find((c) => c?.type === 'import_alias')?.namedChildren.find((c) => c?.type === 'type_identifier')?.text;
      const local = alias ?? lastSegment(spec, /\./);
      if (!/\*\s*$/.test(n.text)) out.bindings.push({ local, imported: lastSegment(spec, /\./), spec, line: out.line });
      return true;
    },
  },
  exported: (_name, n, nameNode) => !/\b(private|internal)\b/.test(prefix(n, nameNode)),
};

function rustUseLeaves(n: SyntaxNode, base: string, out: { path: string; alias?: string }[]) {
  const join = (a: string, b: string) => (a ? `${a}::${b}` : b);
  switch (n.type) {
    case 'scoped_use_list': {
      const p = n.childForFieldName('path')?.text ?? '';
      const list = n.childForFieldName('list');
      for (const c of list?.namedChildren ?? []) if (c) rustUseLeaves(c, join(base, p), out);
      return;
    }
    case 'use_list':
      for (const c of n.namedChildren) if (c) rustUseLeaves(c, base, out);
      return;
    case 'use_as_clause':
      out.push({ path: join(base, n.childForFieldName('path')?.text ?? ''), alias: n.childForFieldName('alias')?.text });
      return;
    case 'use_wildcard':
      out.push({ path: join(base, (n.namedChild(0)?.text ?? '').replace(/::\*$/, '')) });
      return;
    default:
      out.push({ path: join(base, n.text) });
  }
}

const RUST: LangSpec = {
  grammar: 'rust',
  defs: {
    function_item: { kind: fnKind, name: f('name'), fn: true },
    ...Object.fromEntries(['struct_item', 'enum_item', 'union_item', 'type_item'].map((t) => [t, { kind: 'type', name: f('name') }])),
    trait_item: { kind: 'type', name: f('name'), container: true },
    mod_item: { kind: 'module', name: f('name'), container: true, when: (n) => Boolean(n.childForFieldName('body')) },
    const_item: { kind: 'constant', name: f('name') },
    static_item: { kind: (n) => (n.namedChildren.some((c) => c?.type === 'mutable_specifier') ? 'variable' : 'constant'), name: f('name') },
  },
  scopes: { impl_item: (n) => typeName(n.childForFieldName('type'))?.text ?? null },
  calls: {
    call_expression: (n) => {
      let fn = n.childForFieldName('function');
      if (fn?.type === 'generic_function') fn = fn.childForFieldName('function');
      if (fn?.type === 'identifier') return { name: fn, receiver: null };
      if (fn?.type === 'scoped_identifier') return { name: fn.childForFieldName('name'), receiver: fn.childForFieldName('path') };
      if (fn?.type === 'field_expression') return { name: fn.childForFieldName('field'), receiver: fn.childForFieldName('value') };
      return null;
    },
  },
  members: { field_expression: access('field', 'value'), scoped_identifier: access('name', 'path'), scoped_type_identifier: access('name', 'path') },
  identifiers: new Set(['identifier', 'type_identifier', 'field_identifier']),
  imports: {
    use_declaration: (n, out) => {
      const arg = n.childForFieldName('argument');
      if (!arg) return true;
      const leaves: { path: string; alias?: string }[] = [];
      rustUseLeaves(arg, '', leaves);
      for (const l of leaves) {
        out.imports.push({ spec: l.path, line: out.line });
        const last = lastSegment(l.path, /::/);
        if (last !== 'self' && last !== '*') out.bindings.push({ local: l.alias ?? last, imported: last, spec: l.path, line: out.line });
      }
      return true;
    },
    mod_item: (n, out) => {
      if (n.childForFieldName('body')) return false;
      const name = n.childForFieldName('name')?.text;
      if (name) {
        out.imports.push({ spec: name, line: out.line });
        out.bindings.push({ local: name, imported: '*', spec: name, line: out.line });
      }
      return true;
    },
  },
  exported: (_name, n) => n.namedChild(0)?.type === 'visibility_modifier',
};

const RUBY: LangSpec = {
  grammar: 'ruby',
  defs: {
    class: { kind: 'class', name: (n) => typeName(n.childForFieldName('name')), container: true },
    module: { kind: 'module', name: (n) => typeName(n.childForFieldName('name')), container: true },
    method: { kind: 'method', name: f('name'), fn: true },
    singleton_method: { kind: 'method', name: f('name'), fn: true },
    // `NAME = ...` assigns a constant (Ruby constants are capitalized).
    assignment: { kind: 'constant', name: f('left'), when: (n) => n.childForFieldName('left')?.type === 'constant' },
  },
  calls: { call: access('method', 'receiver') },
  identifiers: new Set(['identifier', 'constant']),
  imports: {
    call: (n, out) => {
      const m = n.childForFieldName('method')?.text;
      if (m !== 'require' && m !== 'require_relative' && m !== 'load') return false;
      const s = n.childForFieldName('arguments')?.descendantsOfType('string_content')[0]?.text;
      if (s) out.imports.push({ spec: s, line: out.line });
      return true;
    },
  },
  exported: () => true,
};

const PHP: LangSpec = {
  grammar: 'php',
  defs: {
    ...Object.fromEntries(
      ['class_declaration', 'interface_declaration', 'trait_declaration', 'enum_declaration'].map((t) => [
        t,
        { kind: 'class', name: f('name'), container: true },
      ]),
    ),
    method_declaration: { kind: 'method', name: f('name'), fn: true },
    function_definition: { kind: 'function', name: f('name'), fn: true },
    // `const X = 1;` at the top level or in a class (one symbol per declaration, named by its first constant).
    const_declaration: {
      kind: 'constant',
      name: (n) => n.namedChildren.find((c) => c?.type === 'const_element')?.namedChildren.find((c) => c?.type === 'name') ?? null,
    },
  },
  calls: {
    function_call_expression: (n) => ({ name: typeName(n.childForFieldName('function')), receiver: null }),
    member_call_expression: access('name', 'object'),
    nullsafe_member_call_expression: access('name', 'object'),
    scoped_call_expression: access('name', 'scope'),
    object_creation_expression: (n) => ({
      name: typeName(n.namedChildren.find((c) => c && (c.type === 'name' || c.type === 'qualified_name')) ?? null),
      receiver: null,
    }),
  },
  members: {
    member_access_expression: access('name', 'object'),
    class_constant_access_expression: (n) => ({ name: n.namedChild(1), receiver: n.namedChild(0) }),
  },
  identifiers: new Set(['name']),
  skipParents: new Set(['variable_name', 'namespace_name', 'namespace_name_as_prefix']),
  imports: {
    namespace_use_clause: (n, out) => {
      const q = n.namedChildren.find((c) => c && (c.type === 'qualified_name' || c.type === 'name'));
      if (!q) return true;
      const spec = q.text.replace(/^\\/, '');
      out.imports.push({ spec, line: out.line });
      const alias = n.namedChildren.find((c) => c?.type === 'namespace_aliasing_clause')?.namedChild(0)?.text;
      const last = lastSegment(spec, /\\/);
      out.bindings.push({ local: alias ?? last, imported: last, spec, line: out.line });
      return true;
    },
    ...Object.fromEntries(
      ['include_expression', 'include_once_expression', 'require_expression', 'require_once_expression'].map((t) => [
        t,
        (n: SyntaxNode, out: ImportSink) => {
          const s = n.descendantsOfType('string_content')[0]?.text ?? n.descendantsOfType('string_value')[0]?.text;
          if (s) out.imports.push({ spec: s, line: out.line });
          return true;
        },
      ]),
    ),
  },
  exported: (_name, n, nameNode) => !/\b(private|protected)\b/.test(prefix(n, nameNode)),
};

const CSHARP: LangSpec = {
  grammar: 'c_sharp',
  defs: {
    ...Object.fromEntries(
      ['class_declaration', 'interface_declaration', 'struct_declaration', 'record_declaration', 'record_struct_declaration', 'enum_declaration'].map((t) => [
        t,
        { kind: 'class', name: f('name'), container: true },
      ]),
    ),
    method_declaration: { kind: 'method', name: f('name'), fn: true },
    constructor_declaration: { kind: 'method', name: () => null, fn: true },
    // `const` and `static readonly` fields are constants; other fields are left out.
    field_declaration: {
      kind: 'constant',
      name: (n) => n.descendantsOfType('variable_declarator')[0]?.namedChildren.find((c) => c?.type === 'identifier') ?? null,
      when: (n) => {
        const mods = modifiers(n, 'modifier');
        return mods.includes('const') || (mods.includes('static') && mods.includes('readonly'));
      },
    },
  },
  calls: {
    invocation_expression: (n) => {
      const fn = n.childForFieldName('function');
      if (fn?.type === 'identifier') return { name: fn, receiver: null };
      if (fn?.type === 'generic_name') return { name: typeName(fn), receiver: null };
      if (fn?.type === 'member_access_expression') return { name: typeName(fn.childForFieldName('name')), receiver: fn.childForFieldName('expression') };
      return null;
    },
    object_creation_expression: (n) => ({ name: typeName(n.childForFieldName('type')), receiver: null }),
  },
  members: { member_access_expression: (n) => ({ name: typeName(n.childForFieldName('name')), receiver: n.childForFieldName('expression') }) },
  identifiers: new Set(['identifier']),
  imports: {
    using_directive: (n, out) => {
      const q = n.namedChildren.filter((c) => c && (c.type === 'qualified_name' || c.type === 'identifier')).pop();
      if (q) out.imports.push({ spec: q.text, line: out.line });
      return true;
    },
  },
  exported: (_name, n, nameNode) => /\b(public|internal)\b/.test(prefix(n, nameNode)),
};

/** The name node of a C/C++ declarator chain, and the class it is qualified with (`A::m`). */
function cDeclName(n: SyntaxNode): { name: SyntaxNode | null; scope: string | null } {
  let d = n.childForFieldName('declarator');
  let scope: string | null = null;
  for (let i = 0; d && i < 12; i++) {
    if (d.type === 'identifier' || d.type === 'field_identifier' || d.type === 'operator_name' || d.type === 'destructor_name') return { name: d, scope };
    if (d.type === 'qualified_identifier') {
      scope = d.childForFieldName('scope')?.text ?? scope;
      d = d.childForFieldName('name');
      continue;
    }
    d = d.childForFieldName('declarator') ?? d.namedChild(0);
  }
  return { name: null, scope };
}

const C_LIKE = (grammar: string): LangSpec => ({
  grammar,
  defs: {
    function_definition: {
      kind: (n, c) => (c.container || cDeclName(n).scope ? 'method' : 'function'),
      name: (n) => cDeclName(n).name,
      parent: (n) => cDeclName(n).scope,
      fn: true,
    },
    ...Object.fromEntries(
      ['class_specifier', 'struct_specifier', 'union_specifier', 'enum_specifier'].map((t) => [
        t,
        { kind: t === 'class_specifier' ? 'class' : 'type', name: f('name'), container: true, when: (n: SyntaxNode) => Boolean(n.childForFieldName('body')) },
      ]),
    ),
    // `#define NAME value` (not function-like macros).
    preproc_def: { kind: 'constant', name: f('name') },
    // File- or namespace-level variables: `const`/`constexpr` ones are constants. Prototypes and `extern` declarations are left out.
    declaration: {
      kind: (n) => (modifiers(n, 'type_qualifier').some((q) => q === 'const' || q === 'constexpr') ? 'constant' : 'variable'),
      name: (n) => cDeclName(n).name,
      when: (n, c) => !c.container && n.descendantsOfType('function_declarator').length === 0 && !modifiers(n, 'storage_class_specifier').includes('extern'),
    },
  },
  calls: {
    call_expression: (n) => {
      let fn = n.childForFieldName('function');
      if (fn?.type === 'template_function') fn = fn.childForFieldName('name');
      if (fn?.type === 'identifier') return { name: fn, receiver: null };
      if (fn?.type === 'field_expression') return { name: fn.childForFieldName('field'), receiver: fn.childForFieldName('argument') };
      if (fn?.type === 'qualified_identifier') return { name: typeName(fn.childForFieldName('name')), receiver: fn.childForFieldName('scope') };
      return null;
    },
  },
  members: { field_expression: access('field', 'argument'), qualified_identifier: access('name', 'scope') },
  identifiers: new Set(['identifier', 'type_identifier', 'field_identifier']),
  imports: {
    preproc_include: (n, out) => {
      const p = n.childForFieldName('path');
      if (p?.type === 'string_literal') out.imports.push({ spec: stripQuotes(p.text), line: out.line });
      return true;
    },
  },
  exported: (_name, n, nameNode) => !/\bstatic\b/.test(prefix(n, nameNode)),
});

const SPECS: Record<string, LangSpec> = {
  python: PY,
  go: GO,
  java: JAVA,
  kotlin: KOTLIN,
  rust: RUST,
  ruby: RUBY,
  php: PHP,
  csharp: CSHARP,
  c: C_LIKE('c'),
  cpp: C_LIKE('cpp'),
};

export function treeSitterLanguage(lang: string | null): boolean {
  return Boolean(lang && SPECS[lang]);
}

// ---------- loading ----------

let init: Promise<boolean> | null = null;
const languages = new Map<string, Promise<Language | null>>();
const parsers = new Map<string, Parser>();
let initError: string | null = null;
/** Why each grammar that failed to load did. */
const grammarErrors = new Map<string, string>();

function grammarDir(): string {
  const require = createModuleRequire(import.meta.url);
  return path.join(path.dirname(require.resolve('tree-sitter-wasms/package.json')), 'out');
}

async function parserFor(grammar: string): Promise<Parser | null> {
  init ??= Parser.init().then(
    () => true,
    (err) => {
      initError = `tree-sitter failed to load: ${(err as Error).message}`;
      return false;
    },
  );
  if (!(await init)) return null;
  if (!languages.has(grammar)) {
    languages.set(
      grammar,
      Language.load(path.join(grammarDir(), `tree-sitter-${grammar}.wasm`)).catch((err) => {
        // web-tree-sitter throws an error without a message for a grammar format it cannot read.
        grammarErrors.set(grammar, (err as Error).message || 'the grammar file is not compatible with this version of web-tree-sitter');
        return null;
      }),
    );
  }
  const language = await languages.get(grammar)!;
  if (!language) return null;
  let p = parsers.get(grammar);
  if (!p) {
    p = new Parser();
    p.setLanguage(language);
    parsers.set(grammar, p);
  }
  return p;
}

/**
 * Why tree-sitter could not parse some of `langs`, or null. Load failures are kept for the life of
 * the server, so only the languages asked about are reported.
 */
export function treeSitterLoadError(langs: Iterable<string>): string | null {
  const grammars = [...new Set([...langs].flatMap((l) => SPECS[l]?.grammar ?? []))].sort();
  if (!grammars.length) return null;
  if (initError) return initError;
  const byReason = new Map<string, string[]>();
  for (const g of grammars) {
    const reason = grammarErrors.get(g);
    if (reason) byReason.set(reason, [...(byReason.get(reason) ?? []), g]);
  }
  if (!byReason.size) return null;
  return [...byReason].map(([reason, names]) => `tree-sitter grammar${names.length > 1 ? 's' : ''} ${names.join(', ')} failed to load: ${reason}`).join('; ');
}

// ---------- extraction ----------

/**
 * Parse a file. Without `known`, returns definitions, imports and bindings. With `known`, also
 * returns uses of identifiers for which `known(name)` is true (a second pass, once every file's
 * definitions are known, so unrelated identifiers are never kept in memory).
 */
export async function treeSitterExtract(lang: string, content: string, known?: (name: string, receiver?: string | null) => boolean): Promise<CodeFacts | null> {
  const spec = SPECS[lang];
  if (!spec) return null;
  const parser = await parserFor(spec.grammar);
  if (!parser) return null;
  const text = content.length > MAX_CHARS ? content.slice(0, MAX_CHARS) : content;
  const tree = parser.parse(text);
  if (!tree) return null;
  try {
    return walk(spec, tree.rootNode, text.split('\n'), known);
  } finally {
    tree.delete();
  }
}

interface Frame {
  key: string;
  container?: string | null;
  fn?: boolean;
  importNode?: boolean;
  selfName?: string | null;
}

type KnownFn = (name: string, receiver?: string | null) => boolean;

/** How an identifier is used, found from the call or member node that contains it. */
interface Use {
  kind: 'call' | 'ref';
  receiver: string | null;
}

/**
 * Walks a syntax tree once, turning definitions, imports and (when `known` is given) identifier uses
 * into facts. `frames` mirrors the nesting of the nodes being walked: what the innermost definition is,
 * whether we are inside a function body, and whether we are inside an import.
 */
class TreeWalker {
  private readonly out: CodeFacts = { parser: 'tree-sitter', symbols: [], imports: [], bindings: [], occurrences: [], supers: {} };
  private readonly defNames = new Set<number>();
  /** Identifier start index -> how it is used. */
  private readonly uses = new Map<number, Use>();
  private readonly frames: Frame[] = [];
  private importDepth = 0;
  private readonly cursor: TreeCursor;

  constructor(
    private readonly spec: LangSpec,
    root: SyntaxNode,
    private readonly lines: string[],
    private readonly known?: KnownFn,
  ) {
    this.cursor = root.walk();
  }

  run(): CodeFacts {
    try {
      this.enter();
      outer: for (;;) {
        if (this.cursor.gotoFirstChild()) {
          this.enter();
          continue;
        }
        for (;;) {
          this.exit();
          if (this.cursor.gotoNextSibling()) {
            this.enter();
            continue outer;
          }
          if (!this.cursor.gotoParent()) break outer;
        }
      }
      return this.out;
    } finally {
      // Always free the wasm-side cursor, even if a language handler throws.
      this.cursor.delete();
    }
  }

  private nodeKey(): string {
    return `${this.cursor.nodeType}:${this.cursor.startIndex}:${this.cursor.endIndex}`;
  }

  private context(): Ctx {
    let container: string | null = null;
    let inFunction = false;
    for (const fr of this.frames) {
      if (fr.container !== undefined) container = fr.container;
      if (fr.fn) inFunction = true;
    }
    return { container, inFunction };
  }

  /** The receiver as written, or `self` when it is the enclosing method's receiver variable (Go). */
  private receiverText(r: SyntaxNode | null): string | null {
    if (!r) return null;
    const t = r.text;
    for (let i = this.frames.length - 1; i >= 0; i--)
      if (this.frames[i].selfName) {
        if (this.frames[i].selfName === t) return 'self';
        break;
      }
    return t.length <= 80 && !t.includes('\n') ? t : r.type;
  }

  private enter() {
    const { cursor, spec } = this;
    if (!cursor.nodeIsNamed) return;
    const type = cursor.nodeType;
    const imp = spec.imports[type];
    const def = spec.defs[type];
    const scope = spec.scopes?.[type];
    const call = spec.calls[type];
    const member = spec.members?.[type];
    if (!imp && !def && !scope && !call && !member && !spec.identifiers.has(type)) return;
    const key = this.nodeKey();
    const node = cursor.currentNode;

    if (imp && this.enterImport(imp, node, key)) return;
    if (def) {
      this.enterDefinition(def, node, key);
      return;
    }
    if (scope) {
      this.frames.push({ key, container: scope(node) });
      return;
    }
    if (!this.known) return;
    if (call) this.recordCall(call, node);
    else if (member) this.recordMember(member, node);
    else this.recordIdentifier(node, this.known);
  }

  private exit() {
    const top = this.frames[this.frames.length - 1];
    if (!top || top.key !== this.nodeKey()) return;
    this.frames.pop();
    if (top.importNode) this.importDepth--;
  }

  /** An import node (unless the language's handler says it is not one after all). */
  private enterImport(imp: LangSpec['imports'][string], node: SyntaxNode, key: string): boolean {
    if (!imp(node, { imports: this.out.imports, bindings: this.out.bindings, line: node.startPosition.row + 1 })) return false;
    this.importDepth++;
    this.frames.push({ key, importNode: true });
    return true;
  }

  /** A definition becomes a symbol, unless it is a local (inside a function) or its `when` rejects it. */
  private enterDefinition(def: DefSpec, node: SyntaxNode, key: string) {
    const c = this.context();
    const nameNode = def.name(node);
    // `_` (Go `var _ Iface = ...`, Rust `const _`) names nothing: as a symbol, every `_` in the repo would become a use of it.
    if (c.inFunction || !nameNode || nameNode.text === '_' || (def.when && !def.when(node, c))) {
      this.frames.push({ key, fn: def.fn || c.inFunction });
      return;
    }
    const name = nameNode.text;
    this.defNames.add(nameNode.startIndex);
    this.out.symbols.push(this.symbolFor(def, node, nameNode, c));
    if (def.container) {
      const supers = superTypes(node);
      if (supers.length) this.out.supers![name] = supers;
    }
    this.frames.push({ key, container: def.container ? name : undefined, fn: def.fn, selfName: def.selfName?.(node) });
  }

  private symbolFor(def: DefSpec, node: SyntaxNode, nameNode: SyntaxNode, c: Ctx): SymbolRef {
    const name = nameNode.text;
    const line = node.startPosition.row + 1;
    const sym: SymbolRef = {
      name,
      kind: typeof def.kind === 'string' ? def.kind : def.kind(node, c),
      line,
      endLine: node.endPosition.row + 1,
      exported: this.spec.exported(name, node, nameNode),
      signature: (this.lines[line - 1] ?? '').trim().slice(0, 200),
    };
    const parent = def.parent?.(node) ?? c.container;
    if (parent) sym.parent = parent;
    return sym;
  }

  private recordCall(call: (n: SyntaxNode) => Access | null, node: SyntaxNode) {
    const a = call(node);
    if (a?.name) this.uses.set(a.name.startIndex, { kind: 'call', receiver: this.receiverText(a.receiver) });
  }

  private recordMember(member: (n: SyntaxNode) => Access | null, node: SyntaxNode) {
    const a = member(node);
    if (a?.name && !this.uses.has(a.name.startIndex)) this.uses.set(a.name.startIndex, { kind: 'ref', receiver: this.receiverText(a.receiver) });
  }

  private recordIdentifier(node: SyntaxNode, known: KnownFn) {
    const start = this.cursor.startIndex;
    if (this.defNames.has(start)) return;
    const name = node.text;
    const use = this.uses.get(start);
    if (!known(name, use?.receiver)) return;
    if (this.spec.skipParents && node.parent && this.spec.skipParents.has(node.parent.type)) return;
    const occ: Occurrence = { name, line: node.startPosition.row + 1, kind: this.importDepth ? 'import' : (use?.kind ?? 'ref') };
    if (use?.receiver) occ.receiver = use.receiver;
    this.out.occurrences.push(occ);
  }
}

function walk(spec: LangSpec, root: SyntaxNode, lines: string[], known?: KnownFn): CodeFacts {
  return new TreeWalker(spec, root, lines, known).run();
}

/** Base classes / interfaces named in a class header (best effort, as written). */
function superTypes(n: SyntaxNode): string[] {
  const field = n.childForFieldName('superclasses') ?? n.childForFieldName('superclass') ?? n.childForFieldName('bases') ?? n.childForFieldName('interfaces');
  const holder =
    field ??
    n.namedChildren.find((c) => c && /^(superclass|base_list|base_class_clause|delegation_specifier|class_heritage|super_interfaces)$/.test(c.type)) ??
    null;
  if (!holder) return [];
  const names = holder.descendantsOfType(['identifier', 'type_identifier', 'constant', 'name']).map((x) => x?.text ?? '');
  return [...new Set(names.filter((x) => /^[A-Za-z_]\w*$/.test(x)))].slice(0, 6);
}
