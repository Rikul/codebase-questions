import crypto from 'node:crypto';
import type { AgentStep, AgentStreamEvent, Explanation, ExplanationProse, ExplainEvent, ExplainFacts, ExplainRequest, ExplainTarget } from '@cq/shared';
import { ExplanationProseSchema, ExplanationSchema, unwrapMarkdown } from '@cq/shared';
import type { DB } from '../db/index.js';
import type { AgentEvent, ToolCaller } from '../llm/agent.js';
import { agentGuidance, repositoryFacts } from '../llm/agent.js';
import type { EmbeddingProvider, LLMProvider } from '../llm/index.js';
import { agentWithFallback } from '../llm/index.js';
import { CallGraph, MAX_EXPANDED } from './callgraph.js';
import type { SymbolNode } from './callgraph.js';
import { RepoIndex, repoTools } from './tools.js';
import type { SymbolRow } from './tools.js';
import { OUTPUT_TOKENS } from '../llm/limits.js';

/** Convert low-level agent events into the UI stream format. */
export function agentEventMapper(emit: (e: AgentStreamEvent) => void) {
  const labels = new Map<string, { label: string; tool: string }>();
  return (e: AgentEvent) => {
    if (e.type === 'tool_call') {
      labels.set(e.id, { label: e.label, tool: e.name });
      emit({ type: 'step', step: { id: e.id, label: e.label, tool: e.name, status: 'running' } });
    } else if (e.type === 'tool_result') {
      const l = labels.get(e.id) ?? { label: e.name, tool: e.name };
      const step: AgentStep = { id: e.id, label: l.label, tool: l.tool, status: e.isError ? 'error' : 'done', summary: e.summary };
      emit({ type: 'step', step });
    } else if (e.type === 'text') emit({ type: 'token', text: e.text });
    else if (e.type === 'reset') emit({ type: 'reset', text: e.text });
  };
}

const MAX_STEPS = 12;

const SYSTEM = `You are a senior engineer explaining one part of a codebase to a colleague.
${agentGuidance(MAX_STEPS)}

The callers, callees and entry-point call paths were computed by static analysis (parsers and the type checker) and are given under "Static call graph"; they are attached to your result automatically, so do not list them. Use them as facts, and look further with call_graph, call_paths or trace_flow when you need more than one level.

Answer these and submit them with submit_explanation:
1. what — three short paragraphs:
   - what it is and its main responsibility (no label).
   - "**When:**" what makes it run or load, and under which conditions: at startup, on which HTTP routes or user actions, from which jobs/CLI commands, only in tests, at build time. Start from the call paths given; use call_paths, list_entry_points or importer_chain if they are not enough. The reader sees the call paths separately, so describe the situations instead of listing the steps.
   - "**Why:**" the reason it exists: the problem it solves, what would break or be harder without it, and why it is done this way when the code shows it. Base this on the code, comments, docs and commit messages; if the reason is only your inference, say so, and do not invent one.
2. howItFits — its place in the project: component/layer, what depends on it, what it depends on (from the static call graph and imports).
3. contains — its important functions/classes/variables (for a symbol: key parameters, fields or internal steps).
4. history — when it was created and how it evolved: call file_history (files) or symbol_history (functions/classes/selections), and commit_details on the 1-3 most significant commits to explain WHY it changed. Omit history if the tools report no git history.

Also fill, when they apply: signature (for functions/methods/classes), examples (1-3 representative call sites, taken from the callers), and gotchas (side effects, error handling, concurrency or security pitfalls you saw in the code).

Rules: read the target code first, then make independent lookups (history, deeper call graph) in the same round. Keep each paragraph of "what" to 1-3 sentences and every other prose field to 2-4 (markdown allowed). Where the static call graph marks an edge "name-only", treat it as a guess. If something cannot be determined statically (dynamic dispatch, reflection, string-based routing, framework callbacks), say so.`;

function cacheKey(t: ExplainTarget, snippet?: string) {
  if (t.kind === 'file') return `file:${t.path}`;
  if (t.kind === 'symbol') return `sym:${t.path}#${t.name}@${t.line}`;
  return `snip:${t.path}:${t.line}-${t.endLine}:${crypto
    .createHash('sha1')
    .update(snippet ?? '')
    .digest('hex')
    .slice(0, 12)}`;
}

export function resolveTarget(ix: RepoIndex, req: ExplainRequest): { target: ExplainTarget; symbol?: SymbolRow } {
  const path = ix.requireFile(req.path);
  if (req.snippet?.text) {
    return {
      target: { kind: 'snippet', path, line: req.snippet.startLine, endLine: req.snippet.endLine ?? req.snippet.startLine },
      symbol: req.snippet.startLine ? ix.findSymbol(path, undefined, req.snippet.startLine) : undefined,
    };
  }
  if (req.symbol?.name || req.symbol?.line) {
    // With a name, only a definition of that name counts: findSymbol would otherwise fall back to the
    // symbol around the line, so a call to an imported function explained the function making the call.
    const base = req.symbol.name?.split('.').pop();
    const found = ix.findSymbol(path, req.symbol.name, req.symbol.line);
    // `base` drops a receiver (`Foo.bar`); a route's name can hold a dot of its own (`GET /robots.txt`).
    const s = found && (!base || found.name === base || found.name === req.symbol.name) ? found : undefined;
    if (s)
      return {
        target: { kind: 'symbol', path, name: s.parent ? `${s.parent}.${s.name}` : s.name, symbolKind: s.kind, line: s.line, endLine: s.endLine },
        symbol: s,
      };
    if (req.symbol.name) {
      // Not defined in this file: explain what it resolves to (an import, say), if the index knows.
      const to = req.symbol.line ? ix.definitionOf(path, req.symbol.line, req.symbol.name) : null;
      if (to && 'path' in to && to.path !== path) return resolveTarget(ix, { ...req, path: to.path, symbol: { name: to.name, line: to.line } });
      const def = ix.db.prepare('SELECT path FROM symbols WHERE repo_id=? AND name=? LIMIT 1').get(ix.repoId, req.symbol.name.split('.').pop()) as
        { path: string } | undefined;
      if (def && def.path !== path) return resolveTarget(ix, { ...req, path: def.path });
      return { target: { kind: 'symbol', path, name: req.symbol.name, symbolKind: 'identifier', line: req.symbol.line } };
    }
  }
  return { target: { kind: 'file', path } };
}

type Links = Pick<Explanation, 'callers' | 'callees'> & { paths: string[]; pathsNote?: string };

const MAX_LINKS = 25;
/** Call paths shown in the panel and given to the model. */
const MAX_PATHS = 25;
/** Most caller queries for one file's paths, and the least each of its definitions gets while they last. */
const MAX_FILE_EXPANDED = 1500;
const MIN_EXPANDED = 40;
const CUT_NOTE = 'The search was cut short before it reached a route or entry point: there are too many callers, or too long a chain, to follow.';

/** The node whose callers/callees describe the target: the symbol, the snippet's enclosing symbol, or the file. */
function targetNode(g: CallGraph, target: ExplainTarget, symbol: SymbolRow | undefined): SymbolNode | null {
  if (target.kind === 'file') return null;
  if (symbol) return g.node(symbol);
  return null;
}

/** Callers, callees and entry-point paths from the static call graph: no model involved. */
export function staticLinks(ix: RepoIndex, target: ExplainTarget, symbol: SymbolRow | undefined): Links {
  // An identifier with no definition in the index has no call graph of its own; the file's would mislead.
  if (target.kind === 'symbol' && !symbol) return { callers: [], callees: [], paths: [] };
  const g = new CallGraph(ix);
  const node = targetNode(g, target, symbol);
  const callerLinks = (n: SymbolNode) =>
    g.callers(n, MAX_LINKS).callers.map((c) => ({
      path: c.sites[0].path,
      line: c.sites[0].line,
      symbol: c.caller.topLevel ? undefined : c.caller.name,
      why: `${c.sites[0].kind === 'call' ? 'calls' : 'uses'} it${c.sites.length > 1 ? ` (${c.sites.length} sites)` : ''}: \`${c.sites[0].code}\`${c.confidence === 'name-only' ? ' (matched by name only)' : ''}`,
    }));
  const calleeLinks = (n: SymbolNode, range?: [number, number]) =>
    g
      .callees(n, 80)
      .map((c) => ({ ...c, lines: range ? c.lines.filter((l) => l >= range[0] && l <= range[1]) : c.lines }))
      .filter((c) => c.lines.length)
      .slice(0, MAX_LINKS)
      .map((c) =>
        c.target
          ? {
              path: c.target.path,
              line: c.target.topLevel ? undefined : c.target.line,
              symbol: c.target.name,
              why: `${c.kind === 'call' ? 'calls' : 'uses'} \`${c.name}\` at line ${c.lines.join(', ')}${c.confidence === 'name-only' ? ' (matched by name only)' : ''}`,
            }
          : {
              path: c.package!,
              symbol: c.qualified ?? c.name,
              why: `${c.kind === 'call' ? 'calls' : 'uses'} \`${c.qualified ?? c.name}\` from package ${c.package} at line ${c.lines.join(', ')}`,
            },
      );

  if (node) {
    const range: [number, number] | undefined = target.kind === 'snippet' && target.line ? [target.line, target.endLine ?? target.line] : undefined;
    const p = g.paths(node, { max: MAX_PATHS + 1 });
    return { callers: callerLinks(node), callees: calleeLinks(node, range), ...cappedPaths(p.paths, p.cut, p.note) };
  }
  // A file (or a selection outside any symbol): uses of its definitions from other files, and what it uses elsewhere.
  const file = g.resolve(undefined, target.path);
  const callers: Explanation['callers'] = [];
  const byCaller = new Map<string, { path: string; line: number; symbol: string | null; names: Set<string> }>();
  for (const r of ix.db
    .prepare(
      `SELECT path, line, name, from_symbol, kind FROM refs WHERE repo_id=? AND target_path=? AND path != ? AND kind != 'import' ORDER BY path, line LIMIT 1000`,
    )
    .all(ix.repoId, target.path, target.path) as any[]) {
    const k = `${r.path}|${r.from_symbol ?? ''}`;
    const e = byCaller.get(k) ?? byCaller.set(k, { path: r.path, line: r.line, symbol: r.from_symbol, names: new Set() }).get(k)!;
    e.names.add(r.name);
  }
  for (const e of [...byCaller.values()].slice(0, MAX_LINKS))
    callers.push({
      path: e.path,
      line: e.line,
      symbol: e.symbol ?? undefined,
      why: `uses ${[...e.names]
        .slice(0, 4)
        .map((n) => `\`${n}\``)
        .join(', ')}: \`${ix.lineAt(e.path, e.line)}\``,
    });
  for (const i of ix.importers(target.path))
    if (callers.length < MAX_LINKS && !callers.some((c) => c.path === i.path)) callers.push({ path: i.path, line: i.line, why: 'imports this file' });
  const range: [number, number] | undefined = target.kind === 'snippet' && target.line ? [target.line, target.endLine ?? target.line] : undefined;
  const callees: Explanation['callees'] = [];
  const outward = new Map<string, { path: string; line?: number; symbol?: string; names: Set<string>; lines: number[]; pkg: boolean }>();
  for (const r of ix.db
    .prepare(
      `SELECT name, line, target_path, target_line, target_symbol FROM refs WHERE repo_id=? AND path=? AND target_path IS NOT NULL AND target_path != ? AND kind != 'import' AND (? IS NULL OR line BETWEEN ? AND ?) ORDER BY line LIMIT 2000`,
    )
    .all(ix.repoId, target.path, target.path, range?.[0] ?? null, range?.[0] ?? null, range?.[1] ?? null) as any[]) {
    const pkg = String(r.target_path).startsWith('pkg:');
    const k = pkg ? r.target_path : `${r.target_path}:${r.target_line}`;
    const e =
      outward.get(k) ??
      outward
        .set(k, {
          path: pkg ? r.target_path.slice(4) : r.target_path,
          line: pkg ? undefined : r.target_line,
          symbol: pkg ? undefined : (r.target_symbol ?? r.name),
          names: new Set(),
          lines: [],
          pkg,
        })
        .get(k)!;
    e.names.add(pkg ? (r.target_symbol ?? r.name) : r.name);
    if (e.lines.length < 4) e.lines.push(r.line);
  }
  for (const e of [...outward.values()].sort((a, b) => Number(a.pkg) - Number(b.pkg)).slice(0, MAX_LINKS))
    callees.push({
      path: e.path,
      line: e.line,
      symbol: e.symbol,
      why: `${
        e.pkg
          ? `package: uses ${[...e.names]
              .slice(0, 4)
              .map((n) => `\`${n}\``)
              .join(', ')}`
          : `uses \`${[...e.names][0]}\``
      } at line ${e.lines.join(', ')}`,
    });
  if (!range)
    for (const i of ix.imports(target.path))
      if (callees.length < MAX_LINKS && 'path' in i && i.path && !callees.some((c) => c.path === i.path))
        callees.push({ path: i.path, why: 'imported module' });
  return { callers, callees, ...filePaths(ix, g, file) };
}

/** Paths as the panel and the model get them, with a note when there are (or may be) more. */
function cappedPaths(paths: string[], cut: boolean, note?: string): Pick<Links, 'paths' | 'pathsNote'> {
  const more =
    paths.length > MAX_PATHS
      ? `Only the first ${MAX_PATHS} paths are shown.`
      : cut && paths.length
        ? 'The search was cut short at its limits, so there may be more paths.'
        : undefined;
  // A search cut short with nothing to show says so in its own note.
  return { paths: paths.slice(0, MAX_PATHS), pathsNote: [note, note && cut ? undefined : more].filter(Boolean).join(' ') || undefined };
}

/** A call path up to its first step in `file`; null if it starts there, which says nothing about how the file is reached. */
function pathIntoFile(path: string, file: string): string | null {
  let start = 0;
  for (const arrow of [...path.matchAll(/ --\(.*?\)--> /g), null]) {
    const end = arrow ? arrow.index : path.length;
    const step = path.slice(start, end);
    if (step.includes(` [${file}:`) || step.endsWith(` [${file}]`)) return start ? path.slice(0, end) : null;
    start = end + (arrow?.[0].length ?? 0);
  }
  return path;
}

/**
 * How a file's code is reached: paths from routes and entry points in other files to its exported
 * definitions, each ending where it enters the file; without any, paths to its top-level code (its
 * importers). This runs on every request (cached ones too), so the searches share one budget of caller queries.
 */
function filePaths(ix: RepoIndex, g: CallGraph, file: SymbolNode): Pick<Links, 'paths' | 'pathsNote'> {
  const budget = { left: MAX_FILE_EXPANDED };
  const paths = new Set<string>();
  const outermost = new Set<string>();
  let outermostNote: string | undefined;
  let cut = false;
  const used = ix.symbols(file.path).filter((s) => s.exported);
  for (const [i, s] of used.entries()) {
    if (paths.size > MAX_PATHS) break;
    if (budget.left <= 0) {
      cut = true;
      break;
    }
    // An even share of what is left, so one widely used definition does not starve the others, but enough to get somewhere.
    const share = { left: Math.min(budget.left, Math.max(MIN_EXPANDED, Math.ceil(budget.left / (used.length - i)))) };
    const before = share.left;
    const found = g.paths(g.node(s), { max: MAX_PATHS + 1, budget: share });
    budget.left -= before - share.left;
    cut ||= found.cut;
    for (const p of found.paths) {
      const end = pathIntoFile(p, file.path);
      if (end) (found.rooted ? paths : outermost).add(end);
    }
    if (!found.rooted && found.paths.length) outermostNote ??= found.note;
  }
  const length = (p: string) => p.split('--> ').length;
  if (paths.size)
    return cappedPaths(
      [...paths].sort((x, y) => length(x) - length(y)),
      cut,
    );
  // Its own budget: the searches above can have used theirs up.
  const top = g.paths(file, { max: MAX_PATHS + 1, budget: { left: MAX_EXPANDED } });
  if (top.rooted || !outermost.size) {
    const note = cut && !top.paths.length ? CUT_NOTE : top.note;
    return cappedPaths(top.paths, cut || top.cut, note);
  }
  return cappedPaths([...outermost], cut, cut ? CUT_NOTE : outermostNote);
}

function describeLinks(l: Links): string {
  const fmt = (xs: Explanation['callers']) => xs.map((x) => `- ${x.symbol ? `${x.symbol} ` : ''}[${x.path}${x.line ? `:${x.line}` : ''}] ${x.why}`).join('\n');
  return [
    `## Callers (${l.callers.length})\n${fmt(l.callers) || '(none found statically)'}`,
    `## Callees (${l.callees.length})\n${fmt(l.callees) || '(none)'}`,
    `## Call paths from entry points\n${l.paths.map((p) => `- ${p}`).join('\n') || '(none)'}${l.pathsNote ? `\n${l.pathsNote}` : ''}`,
  ].join('\n\n');
}

function startingContext(ix: RepoIndex, target: ExplainTarget, symbol: SymbolRow | undefined, links: Links, snippet?: string): string {
  const info = ix.fileInfo(target.path);
  const outline = ix
    .symbols(target.path)
    .slice(0, 80)
    .map((s) => `- ${s.parent ? s.parent + '.' : ''}${s.name} (${s.kind}${s.exported ? ', exported' : ''}) lines ${s.line}-${s.endLine}`)
    .join('\n');
  const parts = [
    `# File facts (from static analysis)\n${JSON.stringify({ ...info, imports: info.imports.slice(0, 30), importedBy: info.importedBy.slice(0, 30) }, null, 1)}`,
    outline ? `# Symbols in ${target.path}\n${outline}` : '',
    `# Static call graph\n${describeLinks(links)}`,
  ];
  if (target.kind === 'file') {
    const r = ix.read(target.path, 1, 250);
    parts.push(`# ${target.path} (first ${r.endLine} of ${r.totalLines} lines)\n${r.text}`);
    parts.push(`Explain the FILE ${target.path}.`);
  } else if (target.kind === 'symbol') {
    if (target.line) {
      const r = ix.read(target.path, Math.max(1, target.line - 3), Math.min((target.endLine ?? target.line) + 2, target.line + 150));
      parts.push(`# Definition\n${r.text}`);
    }
    parts.push(`Explain the ${target.symbolKind ?? 'symbol'} \`${target.name}\` defined in ${target.path}${target.line ? ` at line ${target.line}` : ''}.`);
  } else {
    parts.push(`# Selected code (${target.path}:${target.line ?? '?'}-${target.endLine ?? '?'})\n\`\`\`\n${(snippet ?? '').slice(0, 6000)}\n\`\`\``);
    if (symbol) parts.push(`The selection is inside \`${symbol.parent ? symbol.parent + '.' : ''}${symbol.name}\` (lines ${symbol.line}-${symbol.endLine}).`);
    parts.push(
      'Explain the SELECTED CODE, covering what it does, when it runs and why it is there, how it fits, what it contains, and its history (use symbol_history with start_line/end_line).',
    );
  }
  // The last part is the instruction; everything before it is repository content.
  const instruction = parts.pop()!;
  return `${repositoryFacts(parts.filter(Boolean).join('\n\n'))}\n\n${instruction}`;
}

/** Offline investigation: the same tools, composed deterministically. */
async function scripted(call: ToolCaller, target: ExplainTarget, symbol: SymbolRow | undefined, links: Links): Promise<ExplanationProse> {
  const base = await scriptedBase(call, target, symbol, links);
  return { ...base, history: await scriptedHistory(call, target, symbol) };
}

const short = (sha: string) => sha.slice(0, 7);
const day = (d: string) => d.slice(0, 10);

async function scriptedHistory(call: ToolCaller, target: ExplainTarget, symbol: SymbolRow | undefined): Promise<Explanation['history']> {
  try {
    if (target.kind === 'file') {
      const h = await call('file_history', { path: target.path });
      if (typeof h === 'string' || !h.created) return undefined;
      const c = h.created;
      return {
        created: `${c.uncertain ? 'Created on or before' : 'Created'} ${day(c.date)} by **${c.author}** in \`${short(c.sha)}\` — “${c.subject}”.${h.renames.length ? ` Renamed ${h.renames.length} time(s), originally \`${h.renames[h.renames.length - 1].from}\`.` : ''}`,
        evolution: `Changed in ${h.commitCount} commit(s) by ${h.authors
          .slice(0, 3)
          .map((a: any) => a.name)
          .join(', ')}. Last change ${day(h.lastChanged.date)} by ${h.lastChanged.author}: “${h.lastChanged.subject}”.`,
        keyCommits: h.commits.slice(0, 5).map((x: any) => ({ sha: x.sha, date: x.date, why: x.subject })),
      };
    }
    const args =
      target.kind === 'snippet'
        ? { path: target.path, start_line: target.line, end_line: target.endLine }
        : { path: target.path, name: target.name ?? symbol?.name };
    const h = await call('symbol_history', args);
    if (typeof h === 'string' || !h.introduced) return undefined;
    const i = h.introduced;
    const what =
      target.kind === 'snippet' ? 'These lines were introduced' : `\`${h.name ?? target.name}\` was ${i.how === 'pickaxe' ? 'first mentioned' : 'introduced'}`;
    return {
      created: `${what} ${i.uncertain ? 'on or before' : 'on'} ${day(i.date)} by **${i.author}** in \`${short(i.sha)}\` — “${i.subject}”.`,
      evolution:
        h.commits.length > 1
          ? `Modified in ${h.commits.length - 1} later commit(s); most recently ${day(h.lastChanged.date)} by ${h.lastChanged.author}: “${h.lastChanged.subject}”.`
          : 'Unchanged since it was introduced.',
      keyCommits: h.commits.slice(0, 5).map((x: any) => ({ sha: x.sha, date: x.date, why: `${x.subject} (+${x.added}/−${x.deleted})` })),
    };
  } catch {
    return undefined;
  }
}

async function scriptedBase(call: ToolCaller, target: ExplainTarget, symbol: SymbolRow | undefined, links: Links): Promise<ExplanationProse> {
  const info = await call('file_info', { path: target.path });
  const outline: SymbolRow[] = await call('list_symbols', { path: target.path });
  const comp = info.component ? `It belongs to the **${info.component.name}** component (${info.component.type}).` : '';
  const routes = (info.routes ?? []) as { method: string; path: string; line: number }[];
  const role = info.isTest ? 'a test file' : info.isEntryPoint ? 'an entry point' : routes.length ? 'a route/handler module' : 'a module';
  const files = (xs: { path: string }[]) => new Set(xs.map((x) => x.path)).size;

  // When it runs, from the routes and entry points that reach it. Why it exists is not something static analysis knows.
  const starts = links.paths.map((p) => p.split(' [')[0].replace(/^\(top level of (.*)\)$/, '$1'));
  const listed = (names: string[]) => {
    const all = [...new Set(names)];
    return `${all
      .slice(0, 5)
      .map((s) => `\`${s}\``)
      .join(', ')}${all.length > 5 ? ` or ${all.length - 5} more` : ''}`;
  };
  const whenFile = [
    info.isEntryPoint && 'when the program starts',
    routes.length > 0 && `on requests to ${listed(routes.map((r) => `${r.method} ${r.path}`))}`,
  ].filter(Boolean);
  const when = info.isTest
    ? 'only under the test runner.'
    : symbol?.kind === 'route'
      ? 'on every matching HTTP request.'
      : target.kind === 'file' && whenFile.length
        ? `${whenFile.join(', and ')}.`
        : starts.length
          ? `${listed(starts)} run${new Set(starts).size === 1 ? 's' : ''}.`
          : '';
  const withWhen = (what: string) => (when ? `${what.trim()}\n\n**When:** ${when}` : what.trim());

  if (target.kind === 'file') {
    return {
      what: withWhen(
        `\`${target.path}\` is ${role} (${info.lang ?? 'text'}, ${info.lines} lines). ${String(info.summary ?? '')
          .replace(/^[\w-]+ file \(\d+ lines\)\.\s*/i, '')
          .replace(/^(Entry point|Test file) \(\d+ lines\)\.\s*/, '')}`,
      ),
      howItFits:
        `${comp} ${files(links.callers)} file(s) use it and it imports ${info.imports.filter((i: any) => i.path).length} internal module(s) and ${info.imports.filter((i: any) => i.package).length} package(s).`.trim(),
      contains: staticContains(outline, target, symbol),
      gotchas: (info.securitySignals ?? []).slice(0, 5).map((s: any) => `Security-relevant pattern (${s.kind}) at line ${s.line}; review it.`),
    };
  }

  // Symbol or snippet.
  const name = target.kind === 'symbol' ? target.name! : symbol ? symbol.name : undefined;
  const sym = symbol;
  return {
    what: withWhen(
      target.kind === 'snippet'
        ? `Selected code in \`${target.path}\` (lines ${target.line}-${target.endLine})${sym ? `, inside \`${sym.name}\`` : ''}.`
        : `\`${name}\` is a ${target.symbolKind ?? 'symbol'} in \`${target.path}\`${sym ? ` [${target.path}:${sym.line}-${sym.endLine}]` : ''}${sym?.exported ? ', exported for use by other modules' : ''}.`,
    ),
    howItFits:
      `${comp} ${links.callers.length ? `It is used by ${links.callers.length} caller(s) in ${files(links.callers)} file(s)` : 'No static references were found outside its definition'}${links.callees.length ? ` and calls or uses ${links.callees.length} other definition(s) or package(s)` : ''}.`.trim(),
    contains: staticContains(outline, target, symbol),
    signature: sym?.signature ?? undefined,
    examples: links.callers.slice(0, 3).map((c) => ({ path: c.path, line: c.line, note: c.why })),
  };
}

/** Definitions inside the target, from the parsers: a file's outline, a symbol's members, a selection's definitions. */
function staticContains(outline: SymbolRow[], target: ExplainTarget, symbol: SymbolRow | undefined): Explanation['contains'] {
  const row = (s: SymbolRow, qualify: boolean) => ({
    name: qualify && s.parent ? `${s.parent}.${s.name}` : s.name,
    kind: s.kind,
    line: s.line,
    description: s.signature ?? '',
  });
  if (target.kind === 'file') return outline.slice(0, 40).map((s) => row(s, true));
  if (target.kind === 'snippet' && target.line) {
    const [a, b] = [target.line, target.endLine ?? target.line];
    return outline
      .filter((s) => s.line >= a && s.line <= b)
      .slice(0, 20)
      .map((s) => row(s, true));
  }
  if (!symbol) return [];
  return outline
    .filter((s) => s.line > symbol.line && s.endLine <= symbol.endLine)
    .slice(0, 20)
    .map((s) => row(s, false));
}

/** Everything the panel can show before the model answers. */
export function explainFacts(ix: RepoIndex, target: ExplainTarget, symbol: SymbolRow | undefined, links: Links): ExplainFacts {
  const summary = target.kind === 'file' ? ((ix.fileRow(target.path)?.summary as string | null) ?? undefined) : undefined;
  return {
    contains: staticContains(ix.symbols(target.path), target, symbol),
    callers: links.callers,
    callees: links.callees,
    paths: links.paths,
    pathsNote: links.pathsNote,
    signature: target.kind === 'symbol' ? (symbol?.signature ?? undefined) : undefined,
    summary: summary || undefined,
  };
}

export async function explain(
  db: DB,
  llm: LLMProvider,
  embeddings: EmbeddingProvider | null,
  repoId: string,
  req: ExplainRequest,
  emit: (e: ExplainEvent) => void,
): Promise<void> {
  const ix = new RepoIndex(db, repoId, embeddings);
  const { target, symbol } = resolveTarget(ix, req);
  emit({ type: 'target', target });
  // Callers and callees come from the static call graph, so they are shown before the model (or the cache) answers.
  const links = staticLinks(ix, target, symbol);
  emit({ type: 'facts', facts: explainFacts(ix, target, symbol, links) });
  const file = ix.fileRow(target.path);
  const key = cacheKey(target, req.snippet?.text);
  // Cache version: file content plus the newest indexed commit, so re-analysis with new history invalidates it.
  const head = db.prepare('SELECT sha FROM commits WHERE repo_id=? ORDER BY seq LIMIT 1').get(repoId) as { sha: string } | undefined;
  const version = `${file.hash}:${head?.sha ?? 'nohistory'}`;
  if (!req.refresh) {
    const hit = db.prepare('SELECT content, file_hash, created_at FROM explanations WHERE repo_id=? AND key=?').get(repoId, key) as any;
    if (hit && hit.file_hash === version) {
      const parsed = ExplanationSchema.safeParse(withSavedWhen(JSON.parse(hit.content)));
      if (parsed.success) {
        // Callers and callees are static facts: always the current call graph, even for a cached explanation.
        const explanation = cleanExplanation(ix, { ...parsed.data, callers: links.callers, callees: links.callees });
        return void emit({ type: 'result', explanation, cached: true, createdAt: hit.created_at });
      }
    }
  }
  // The model writes the prose around the static links.
  const run = await agentWithFallback(
    llm,
    {
      system: SYSTEM,
      messages: [{ role: 'user', content: startingContext(ix, target, symbol, links, req.snippet?.text) }],
      tools: repoTools(ix),
      maxSteps: MAX_STEPS,
      maxTokens: OUTPUT_TOKENS.explain,
      final: {
        name: 'explanation',
        schema: ExplanationProseSchema,
        description:
          'Submit the finished explanation (what, howItFits, contains, plus signature/examples/gotchas when they apply; history only if git history is available). Callers and callees are added from static analysis.',
      },
      onEvent: agentEventMapper(emit),
      scripted: async (call) => ({ final: await scripted(call, target, symbol, links) }),
    },
    (w) => emit({ type: 'step', step: { id: 'fallback', label: w, tool: 'fallback', status: 'error' } }),
  );
  const prose = run.final as ExplanationProse;
  const explanation = cleanExplanation(ix, { ...prose, callers: links.callers, callees: links.callees });
  db.prepare(
    `INSERT INTO explanations (repo_id, key, file_hash, content, created_at) VALUES (?, ?, ?, ?, datetime('now'))
              ON CONFLICT(repo_id, key) DO UPDATE SET file_hash=excluded.file_hash, content=excluded.content, created_at=excluded.created_at`,
  ).run(repoId, key, version, JSON.stringify(explanation));
  emit({ type: 'result', explanation, cached: false, createdAt: new Date().toISOString() });
}

/**
 * Explanations saved before `what` covered when the code runs have that in a field of its own: add it to
 * `what`. The offline ones that only spelled out call paths are left out, as the Flow tab lists those.
 */
function withSavedWhen(saved: any): unknown {
  const when = unwrapMarkdown(saved?.whenUsed);
  if (typeof when !== 'string' || !when.trim() || when.includes(' --(')) return saved;
  return { ...saved, what: `${unwrapMarkdown(saved.what)}\n\n**When:** ${when.trim()}` };
}

/** Keep caller/callee links pointing at real files (or package names). */
function cleanExplanation(ix: RepoIndex, e: Explanation): Explanation {
  const fix = <T extends { path: string; line?: number }>(l: T): T | null => {
    const p = l.path.replace(/^\.?\//, '').replace(/:(\d+)(-\d+)?$/, '');
    if (ix.hasFile(p)) return { ...l, path: p };
    if (!p.includes('/') || p.startsWith('@')) return { ...l, path: p, line: undefined }; // package
    try {
      return { ...l, path: ix.requireFile(p) };
    } catch {
      return null;
    }
  };
  return {
    ...e,
    callers: e.callers.map(fix).filter((x): x is NonNullable<typeof x> => Boolean(x)),
    callees: e.callees.map(fix).filter((x): x is NonNullable<typeof x> => Boolean(x)),
  };
}

/** Identifiers in a file that the viewer should make clickable. */
export function clickableIdentifiers(db: DB, repoId: string, path: string) {
  const defined = db.prepare('SELECT DISTINCT name FROM symbols WHERE repo_id=? AND path=? AND kind != ?').all(repoId, path, 'route') as { name: string }[];
  const referenced = db.prepare('SELECT DISTINCT name FROM refs WHERE repo_id=? AND path=?').all(repoId, path) as { name: string }[];
  return [...new Set([...defined, ...referenced].map((r) => r.name))];
}
