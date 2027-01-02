import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { zodToJsonSchema } from 'zod-to-json-schema';

// Point DATA_DIR at a temp dir before the app modules read their config.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-tools-'));
process.env.DATA_DIR = path.join(tmp, 'data');

const g = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync('git', args, { cwd, env: { ...process.env, ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });

function commit(cwd: string, who: 'Alice' | 'Bob', date: string, msg: string) {
  const env = {
    GIT_AUTHOR_NAME: who,
    GIT_AUTHOR_EMAIL: `${who.toLowerCase()}@example.com`,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: who,
    GIT_COMMITTER_EMAIL: `${who.toLowerCase()}@example.com`,
    GIT_COMMITTER_DATE: date,
  };
  g(cwd, ['add', '-A'], env);
  g(cwd, ['commit', '-q', '-m', msg], env);
}

const NAMES = [
  'read_file',
  'list_dir',
  'search_code',
  'grep',
  'file_info',
  'list_symbols',
  'find_definition',
  'find_references',
  'go_to_definition',
  'call_graph',
  'call_paths',
  'trace_flow',
  'list_entry_points',
  'importer_chain',
  'file_history',
  'symbol_history',
  'blame',
  'commit_details',
  'search_history',
  'list_commits',
  'get_architecture',
  'get_insights',
  'static_findings',
];

/** Inputs per tool; `$SHA` is replaced by the third commit of the history repo. */
const FIXTURE_CASES: [string, any][] = [
  ['read_file', { path: 'src/index.ts' }],
  ['read_file', { path: 'src/index.ts', start_line: 2, end_line: 4 }],
  ['list_dir', { path: '' }],
  ['list_dir', { path: 'src' }],
  ['list_dir', { path: 'src/' }],
  ['list_dir', { path: 'nope' }],
  ['search_code', { query: 'getUser', limit: 2 }],
  ['search_code', { query: 'pool', path_prefix: 'src/db' }],
  ['search_code', { query: 'zzzqqq' }],
  ['grep', { pattern: 'new Pool' }],
  ['grep', { pattern: 'getUser', path_prefix: 'src/routes' }],
  ['grep', { pattern: 'zzzqqq' }],
  ['file_info', { path: 'src/routes/users.ts' }],
  ['file_info', { path: 'src/auth/jwt.ts' }],
  ['list_symbols', { path: 'src/services/userService.ts' }],
  ['find_definition', { name: 'getUser' }],
  ['find_definition', { name: 'userService.getUser' }],
  ['find_definition', { name: 'zzz' }],
  ['find_references', { name: 'getUser', path: 'src/services/userService.ts' }],
  ['find_references', { name: 'getUser' }],
  ['find_references', { name: 'zzz' }],
  ['go_to_definition', { path: 'src/routes/users.ts', line: 7, name: 'getUser' }],
  ['go_to_definition', { path: 'src/routes/users.ts', line: 1, name: 'zzz' }],
  ['call_graph', { name: 'getUser' }],
  ['call_graph', { name: 'getUser', direction: 'callers', depth: 2 }],
  ['call_paths', { name: 'getUser' }],
  ['trace_flow', { name: 'getUser' }],
  ['trace_flow', { name: 'zzz' }],
  ['list_entry_points', {}],
  ['importer_chain', { path: 'src/db/client.ts' }],
  ['get_architecture', {}],
  ['get_insights', { category: 'security' }],
  ['get_insights', { category: 'overview' }],
  ['static_findings', { limit: 2 }],
  ['static_findings', { path: 'src/', limit: 2 }],
  ['static_findings', { path: 'src/auth/jwt.ts', min_severity: 'high' }],
  ['static_findings', { min_severity: 'medium' }],
  ['file_history', { path: 'src/index.ts' }],
  ['symbol_history', { path: 'src/index.ts', name: 'x' }],
  ['blame', { path: 'src/index.ts', start_line: 1, end_line: 3 }],
  ['commit_details', { sha: 'abc123' }],
  ['search_history', { term: 'x' }],
  ['list_commits', {}],
];

const HISTORY_CASES: [string, any][] = [
  ['file_history', { path: 'src/lib.js' }],
  ['file_history', { path: 'src/missing.js' }],
  ['symbol_history', { path: 'src/lib.js', name: 'foo' }],
  ['symbol_history', { path: 'src/lib.js', start_line: 5, end_line: 8 }],
  ['blame', { path: 'src/lib.js', start_line: 1, end_line: 10 }],
  ['blame', { path: 'src/lib.js', start_line: 4 }],
  ['commit_details', { sha: '$SHA', path: 'src/util.js' }],
  ['commit_details', { sha: '$SHA' }],
  ['search_history', { term: 'negatives' }],
  ['search_history', { term: 'BAR', path: 'src/lib.js' }],
  ['list_commits', {}],
  ['list_commits', { types: ['fix'], limit: 5 }],
  ['list_commits', { author: 'Bob', sort: 'oldest' }],
  ['list_commits', { path: 'src/lib.js', since: '2024-03-15' }],
];

describe('repoTools catalog', async () => {
  const { openDb } = await import('../src/db/index.js');
  const { analyzeDirectory } = await import('../src/ingest/pipeline.js');
  const { MockProvider } = await import('../src/llm/mock.js');
  const { finalizeHistory } = await import('../src/history/git.js');
  const { RepoIndex, repoTools } = await import('../src/agent/tools.js');
  const { repoDir } = await import('../src/paths.js');

  const FIX = path.join(import.meta.dirname, 'fixtures/sample-app');

  // The sample app, with no git history.
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('plain', 'a/b', 'https://example.com/a/b', 'running')`).run();
  await analyzeDirectory(db, new MockProvider(), null, 'plain', FIX, () => undefined);
  const plain = repoTools(new RepoIndex(db, 'plain'));

  // A repository with a known history, checked out where the history tools look for it.
  const dir = repoDir('hist');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  g(dir, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'src/util.js'), 'export function helper() {\n  return 1;\n}\n');
  commit(dir, 'Alice', '2024-01-01T10:00:00Z', 'Add util with helper');
  fs.appendFileSync(path.join(dir, 'src/util.js'), '\nexport function foo(a) {\n  return a + 1;\n}\n');
  commit(dir, 'Bob', '2024-02-01T10:00:00Z', 'Add foo');
  fs.writeFileSync(
    path.join(dir, 'src/util.js'),
    'export function helper() {\n  return 1;\n}\n\nexport function foo(a) {\n  // handle negatives\n  return Math.abs(a) + 1;\n}\n',
  );
  commit(dir, 'Alice', '2024-03-01T10:00:00Z', 'fix: foo handles negatives');
  g(dir, ['mv', 'src/util.js', 'src/lib.js']);
  commit(dir, 'Bob', '2024-04-01T10:00:00Z', 'Rename util to lib');
  fs.appendFileSync(path.join(dir, 'src/lib.js'), '\nexport const BAR = 42;\n');
  commit(dir, 'Alice', '2024-05-01T10:00:00Z', 'Add BAR constant');
  g(dir, ['remote', 'add', 'origin', 'https://user:SECRET@github.com/acme/demo']);
  const info = await finalizeHistory(dir, 'https://github.com/acme/demo', 0);
  db.prepare(`INSERT INTO repos (id, name, url, status) VALUES ('hist', 'a/b', 'https://example.com/a/b', 'running')`).run();
  await analyzeDirectory(
    db,
    new MockProvider(),
    null,
    'hist',
    dir,
    () => undefined,
    () => undefined,
    info,
  );
  const hist = repoTools(new RepoIndex(db, 'hist'));
  const sha3 = g(dir, ['rev-parse', 'HEAD~2']).trim();

  const by = (tools: typeof plain, name: string) => tools.find((t) => t.name === name)!;
  const sha = (v: unknown) =>
    JSON.parse(
      JSON.stringify(v ?? null)
        .split(sha3)
        .join('SHA3')
        // Git's output varies by version: UTC is `+00:00` before 2.45 and `Z` since, and recent
        // versions name the enclosing function after the hunk range in `git log -L`.
        .replace(/(T\d\d:\d\d:\d\d)\+00:00/g, '$1Z')
        .replace(/(@@ -[\d,]+ \+[\d,]+ @@) .*?(?=\\n|")/g, '$1'),
    );

  async function runAll(tools: typeof plain, cases: [string, any][]) {
    const out: Record<string, unknown> = {};
    for (const [name, raw] of cases) {
      const input = JSON.parse(JSON.stringify(raw).replace('$SHA', sha3));
      const tool = by(tools, name);
      let result: unknown;
      try {
        result = await tool.run(input);
      } catch (e) {
        result = { threw: (e as Error).message };
      }
      out[`${name} ${JSON.stringify(raw)}`] = { label: tool.label?.(input), result: sha(result) };
    }
    return out;
  }

  it('offers the same tools in the same order', () => {
    expect(plain.map((t) => t.name)).toEqual(NAMES);
    expect(hist.map((t) => t.name)).toEqual(NAMES);
  });

  it('keeps each tool description and input schema', () => {
    const catalog = plain.map((t) => ({
      name: t.name,
      description: t.description,
      schema: zodToJsonSchema(t.schema, { target: 'jsonSchema7', $refStrategy: 'none' }),
      hasLabel: typeof t.label === 'function',
    }));
    expect(catalog).toMatchSnapshot();
  });

  it('keeps the output of each tool on the sample app', async () => {
    expect(await runAll(plain, FIXTURE_CASES)).toMatchSnapshot();
  });

  it('keeps the output of the history tools on a repository with history', async () => {
    expect(await runAll(hist, HISTORY_CASES)).toMatchSnapshot();
  });

  it('rejects paths outside the repository', async () => {
    await expect(by(plain, 'list_dir').run({ path: '../x' })).rejects.toThrow(/\.\./);
    await expect(by(plain, 'file_info').run({ path: 'nope.ts' })).rejects.toThrow(/No such file/);
  });
});
