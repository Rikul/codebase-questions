import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { BUNDLED_SEMGREP_RULES, config, parseSemgrepRules } from '../src/config.js';
import { analyzeDirectory } from '../src/ingest/pipeline.js';
import { MockProvider } from '../src/llm/mock.js';
import { parseSarif, sarifPath } from '../src/ingest/static/sarif.js';
import { patternFindings, runStaticAnalysis, selectTools } from '../src/ingest/static/index.js';
import { EXTERNAL_TOOLS, FALLBACK_MEMORY_MS, rememberFallback, runExternalTool } from '../src/ingest/static/tools.js';
import { findBinary, runTool, toolEnv } from '../src/ingest/static/run.js';
import { parseFile } from '../src/ingest/parse.js';
import { getReview, listReviews, mergeStatic, staticForReview } from '../src/agent/review.js';
import { RepoIndex, repoTools } from '../src/agent/tools.js';
import { saveStaticFindings, staticFindings } from '../src/routes/queries.js';
import { exportProject, importProject } from '../src/export/export.js';

const FIXTURE = path.join(import.meta.dirname, 'fixtures/sample-app');
const ROOT = '/work/repo';

const sarif = (results: object[], rules: object[] = [], driver: object = {}) => ({
  version: '2.1.0',
  runs: [{ tool: { driver: { name: 'x', version: '1.2.3', rules, ...driver } }, results }],
});
const result = (uri: string, extra: object = {}) => ({
  ruleId: 'r1',
  message: { text: 'Bad thing' },
  locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 4, endLine: 6 } } }],
  ...extra,
});

describe('SARIF parsing', () => {
  it('keeps paths inside the checkout and drops the rest', () => {
    expect(sarifPath('src/a.ts', ROOT)).toBe('src/a.ts');
    expect(sarifPath('./src/a.ts', ROOT)).toBe('src/a.ts');
    expect(sarifPath(`file://${ROOT}/src/a%20b.ts`, ROOT)).toBe('src/a b.ts');
    expect(sarifPath(`${ROOT}/src/a.ts`, ROOT)).toBe('src/a.ts');
    expect(sarifPath('../etc/passwd', ROOT)).toBeNull();
    expect(sarifPath('file:///etc/passwd', ROOT)).toBeNull();
    expect(sarifPath('.git/config', ROOT)).toBeNull();
    expect(sarifPath('https://example.com/a.ts', ROOT)).toBeNull();
    expect(sarifPath('', ROOT)).toBeNull();
    // Names that only start with '..' are ordinary files.
    expect(sarifPath('..env', ROOT)).toBe('..env');
    expect(sarifPath('src/..notes.txt', ROOT)).toBe('src/..notes.txt');
    expect(sarifPath('..', ROOT)).toBeNull();
  });

  it('maps severity, kind, location and rule details', () => {
    const rules = [
      {
        id: 'r1',
        shortDescription: { text: 'SQL injection' },
        helpUri: 'https://rules.example/r1',
        properties: { tags: ['security', 'CWE-89: SQL Injection'], 'security-severity': '9.1' },
      },
      { id: 'r2', defaultConfiguration: { level: 'note' }, properties: { tags: ['correctness'] } },
    ];
    const { findings, version } = parseSarif(
      sarif(
        [result('src/a.ts'), result('src/b.ts', { ruleId: 'r2', ruleIndex: 1 }), result('../outside.ts'), result('src/c.ts', { ruleId: 'r3', level: 'error' })],
        rules,
      ),
      { tool: 'semgrep', root: ROOT, maxFindings: 10 },
    );
    expect(version).toBe('1.2.3');
    expect(findings).toHaveLength(3);
    expect(findings[0]).toMatchObject({
      tool: 'semgrep',
      ruleId: 'r1',
      severity: 'critical',
      kind: 'security',
      path: 'src/a.ts',
      startLine: 4,
      endLine: 6,
      message: 'Bad thing',
    });
    expect(findings[0].extra).toMatchObject({ helpUri: 'https://rules.example/r1', rule: 'SQL injection', cwe: ['CWE-89'] });
    expect(findings[1]).toMatchObject({ ruleId: 'r2', severity: 'low', kind: 'bug' });
    expect(findings[2]).toMatchObject({ ruleId: 'r3', severity: 'high' });
  });

  it('never keeps code snippets, removes duplicates and caps the count', () => {
    const r = result('src/a.ts', {
      locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 1, snippet: { text: 'AKIASECRETSECRET' } } } }],
    });
    const { findings, truncated } = parseSarif(sarif([r, r, result('src/b.ts'), result('src/c.ts')]), { tool: 't', root: ROOT, maxFindings: 2 });
    expect(JSON.stringify(findings)).not.toContain('AKIASECRET');
    expect(findings.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(truncated).toBe(true);
  });

  it('tolerates malformed logs', () => {
    expect(parseSarif({}, { tool: 't', root: ROOT, maxFindings: 5 }).findings).toEqual([]);
    expect(parseSarif({ runs: [{ results: [{}, { locations: [] }] }] }, { tool: 't', root: ROOT, maxFindings: 5 }).findings).toEqual([]);
  });
});

describe('built-in patterns', () => {
  it('become findings without the matched secret or test files', () => {
    const files = [{ path: 'src/config.ts' }, { path: 'tests/config.test.ts' }];
    const code = `const api_key = "abcdefghijklmnopqrstuv";\neval(userInput);\n`;
    const facts = new Map([
      ['src/config.ts', parseFile('src/config.ts', 'typescript', code)],
      ['tests/config.test.ts', parseFile('tests/config.test.ts', 'typescript', code)],
    ]);
    const found = patternFindings(files, facts, 100);
    expect(found.map((f) => f.ruleId).sort()).toEqual(['code-exec', 'hardcoded-secret']);
    expect(found.every((f) => f.path === 'src/config.ts' && f.tool === 'patterns')).toBe(true);
    expect(JSON.stringify(found)).not.toContain('abcdefghijklmnop');
  });
});

describe('default settings', () => {
  it('uses the bundled rules and p/default unless SEMGREP_RULES says otherwise', () => {
    expect(parseSemgrepRules(undefined)).toEqual([BUNDLED_SEMGREP_RULES, 'p/default']);
    expect(fs.existsSync(path.join(BUNDLED_SEMGREP_RULES, 'security.yml'))).toBe(true);
    expect(parseSemgrepRules('none')).toEqual([]);
    expect(parseSemgrepRules('bundled, /opt/rules, auto')).toEqual([BUNDLED_SEMGREP_RULES, '/opt/rules']);
  });

  it('turns osv-scanner on (online) by default', () => {
    expect(process.env.OSV_MODE === undefined ? config.staticAnalysis.osvMode : 'online').toBe('online');
  });
});

describe('tool selection and running', () => {
  it('reads STATIC_TOOLS', () => {
    expect(selectTools('none')).toEqual([]);
    expect(selectTools('auto').map((t) => t.tool.name)).toEqual(EXTERNAL_TOOLS.map((t) => t.name));
    expect(selectTools('auto').every((t) => !t.requested)).toBe(true);
    expect(selectTools('gitleaks, bogus').map((t) => [t.tool.name, t.requested])).toEqual([['gitleaks', true]]);
  });

  it("gives osv-scanner a server-written config, not the repository's", () => {
    const osv = EXTERNAL_TOOLS.find((t) => t.name === 'osv-scanner')!;
    const args = osv.args({ dir: '/repo', report: '/s/report.sarif', scratch: '/s', hasGit: true, cfg: { timeoutMs: 1, maxFindings: 1, osvMode: 'offline' } });
    expect(args[args.indexOf('--config') + 1]).toBe('/s/osv-scanner.toml');
    expect(args).toContain('--offline-vulnerabilities');
  });

  it('passes no server secrets to tools', () => {
    const before = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_should_not_leak';
    process.env.ANTHROPIC_API_KEY ??= 'sk-should-not-leak';
    try {
      const env = toolEnv('/tmp/home');
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.HOME).toBe('/tmp/home');
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      if (before === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = before;
    }
  });

  it('tells a crash from a timeout', async () => {
    const env = toolEnv(os.tmpdir());
    await expect(runTool(process.execPath, ['-e', 'process.kill(process.pid, "SIGSEGV")'], { cwd: os.tmpdir(), env, timeoutMs: 10_000 })).rejects.toThrow(
      /killed by signal SIGSEGV/,
    );
  });

  it('kills the whole process tree on timeout', async () => {
    const pidFile = path.join(os.tmpdir(), `cq-grandchild-${process.pid}.txt`);
    const script = `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(() => {}, 60000);`;
    await expect(runTool(process.execPath, ['-e', script], { cwd: os.tmpdir(), env: toolEnv(os.tmpdir()), timeoutMs: 1500 })).rejects.toThrow(/timed out/);
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
    fs.rmSync(pidFile, { force: true });
    await new Promise((r) => setTimeout(r, 200));
    // A killed process can linger as a zombie when nothing reaps it (as in some containers); that counts as dead.
    const alive = (() => {
      try {
        process.kill(grandchild, 0);
      } catch {
        return false;
      }
      const stat = `/proc/${grandchild}/stat`;
      return !(fs.existsSync(stat) && fs.readFileSync(stat, 'utf8').split(' ')[2] === 'Z');
    })();
    expect(alive).toBe(false);
  });

  it('returns non-zero exits and rejects timeouts', async () => {
    const env = toolEnv(os.tmpdir());
    await expect(
      runTool(process.execPath, ['-e', 'process.stdout.write("hi"); process.exit(3)'], { cwd: os.tmpdir(), env, timeoutMs: 10_000 }),
    ).resolves.toMatchObject({ code: 3, stdout: 'hi' });
    await expect(runTool(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { cwd: os.tmpdir(), env, timeoutMs: 200 })).rejects.toThrow(/timed out/);
    await expect(runTool('/nonexistent/tool', [], { cwd: os.tmpdir(), env, timeoutMs: 1000 })).rejects.toThrow(/not installed/);
  });
});

/**
 * Stand-ins for the external tools: small scripts that write a SARIF report where the real tool
 * would (the path after --output / --report-path) and record their arguments and environment.
 */
function writeStubs(binDir: string, logFile: string) {
  const stub = (name: string, results: string) => {
    const file = path.join(binDir, name);
    fs.writeFileSync(
      file,
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('${name} version 9.8.7'); process.exit(0); }
if (args.includes('p/default')) { console.error('could not download p/default'); process.exit(2); }
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ name: ${JSON.stringify(name)}, args, cwd: process.cwd(), token: process.env.GITHUB_TOKEN ?? null, home: process.env.HOME, gitleaksConfig: process.env.GITLEAKS_CONFIG_TOML ?? null }) + '\\n');
const at = (flag) => args[args.indexOf(flag) + 1];
const out = args.includes('--output') ? at('--output') : at('--report-path');
fs.writeFileSync(out, JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: ${JSON.stringify(name)}, rules: [{ id: 'sql-injection', shortDescription: { text: 'SQL built from user input' }, properties: { tags: ['security'] } }] } }, results: ${results} }] }));
process.exit(1);
`,
      { mode: 0o755 },
    );
  };
  const loc = (uri: string, line: number) =>
    `[{ physicalLocation: { artifactLocation: { uri: ${JSON.stringify(uri)} }, region: { startLine: ${line}, snippet: { text: 'SNIPPET' } } } }]`;
  stub(
    'semgrep',
    `[{ ruleId: 'sql-injection', level: 'error', message: { text: 'User input reaches a SQL query' }, locations: ${loc('src/services/userService.ts', 4)} }, { ruleId: 'sql-injection', level: 'error', message: { text: 'outside' }, locations: ${loc('../../etc/passwd', 1)} }]`,
  );
  stub(
    'gitleaks',
    `[{ ruleId: 'aws-access-token', message: { text: 'aws-access-token has detected secret AKIAABCDEFGHIJKLMNOP for file' }, partialFingerprints: { commitSha: 'ABCDEF1234567' }, locations: ${loc('src/index.ts', 1)} }]`,
  );
}

describe('external tools in the pipeline', () => {
  const db = openDb(':memory:');
  const repoId = 'static-sample';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-static-test-'));
  const binDir = path.join(tmp, 'bin');
  const logFile = path.join(tmp, 'calls.jsonl');
  const rules = path.join(tmp, 'rules.yml');
  const saved = { ...config.staticAnalysis };
  const savedPath = process.env.PATH;
  const savedToken = process.env.GITHUB_TOKEN;
  const calls = () =>
    fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));

  beforeAll(async () => {
    fs.mkdirSync(binDir);
    fs.writeFileSync(rules, 'rules: []\n');
    writeStubs(binDir, logFile);
    process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
    process.env.GITHUB_TOKEN = 'ghp_must_not_reach_tools';
    Object.assign(config.staticAnalysis, { tools: 'auto', semgrepRules: [rules], osvMode: 'off' });
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'acme/sample-app', 'https://github.com/acme/sample-app', 'running')`).run(repoId);
    await analyzeDirectory(db, new MockProvider(), null, repoId, FIXTURE, () => undefined);
  });

  afterAll(() => {
    Object.assign(config.staticAnalysis, saved);
    process.env.PATH = savedPath;
    if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedToken;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('finds the stub tools on PATH', () => {
    expect(findBinary('semgrep')).toBe(path.join(binDir, 'semgrep'));
    expect(findBinary('definitely-not-a-tool')).toBeNull();
  });

  it('runs tools with fixed arguments, the given rules, and no server secrets', () => {
    const byName = new Map(calls().map((c) => [c.name, c]));
    const semgrep = byName.get('semgrep');
    expect(semgrep.args).toEqual(expect.arrayContaining(['scan', '--config', rules, '--sarif', '--metrics=off']));
    expect(semgrep.args).not.toContain('auto');
    expect(semgrep.cwd).toBe(FIXTURE);
    expect(semgrep.home).not.toBe(os.homedir());
    const gitleaks = byName.get('gitleaks');
    expect(gitleaks.args).toEqual(expect.arrayContaining(['--redact', '--report-format', 'sarif']));
    // Gitleaks' own rules, not a .gitleaks.toml from the repository.
    expect(gitleaks.gitleaksConfig).toContain('useDefault = true');
    expect(calls().every((c) => c.token === null)).toBe(true);
  });

  it('stores tool findings next to the built-in patterns, and records each tool run', () => {
    const all = staticFindings(db, repoId);
    const runs = new Map(all.runs.map((r) => [r.tool, r]));
    expect(runs.get('patterns')?.status).toBe('ran');
    expect(runs.get('semgrep')).toMatchObject({ status: 'ran', version: '9.8.7', findings: 1 });
    expect(runs.get('opengrep')?.status).toBe('not-installed'); // only semgrep is installed here, so semgrep runs
    expect(runs.get('gitleaks')).toMatchObject({ status: 'ran', findings: 1 });
    expect(runs.get('osv-scanner')?.status).toBe('not-installed');

    // The sidebar asks for one finding: the worst severities still cover every tool.
    expect(staticFindings(db, repoId, { limit: 1 }).worst).toEqual(
      Object.fromEntries([...new Set(all.findings.map((f) => f.tool))].map((t) => [t, all.findings.find((f) => f.tool === t)!.severity])),
    );
    const semgrep = staticFindings(db, repoId, { tool: 'semgrep' }).findings;
    expect(semgrep).toHaveLength(1); // the finding outside the checkout was dropped
    expect(semgrep[0]).toMatchObject({ path: 'src/services/userService.ts', startLine: 4, severity: 'high', kind: 'security' });

    const [secret] = staticFindings(db, repoId, { tool: 'gitleaks' }).findings;
    expect(secret).toMatchObject({ severity: 'high', path: 'src/index.ts' });
    expect(secret.extra?.commit).toBe('abcdef1234567');
    const stored = JSON.stringify(db.prepare('SELECT * FROM static_findings').all());
    expect(stored).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(stored).not.toContain('SNIPPET');

    expect(staticFindings(db, repoId, { tool: 'patterns' }).total).toBeGreaterThan(0);
    expect(staticFindings(db, repoId, { toolsOnly: true }).findings.every((f) => f.tool !== 'patterns')).toBe(true);
    expect(staticFindings(db, repoId, { minSeverity: 'high' }).findings.every((f) => ['critical', 'high'].includes(f.severity))).toBe(true);
  });

  it('keeps static findings out of the stored review, and lists them on request', () => {
    const review = getReview(db, repoId, null)!.review;
    expect(review.findings.filter((f) => f.source === 'static')).toEqual([]);
    expect(review.summaryMd).not.toMatch(/Static analysis tools/);

    // The Review tab's button: high or above for the full review, patterns and tools, each with its tool name.
    const { findings, total } = staticForReview(db, repoId, null);
    expect(total).toBeGreaterThan(0);
    expect(findings.every((f) => f.source === 'static' && f.tool && ['critical', 'high'].includes(f.severity))).toBe(true);
    expect(findings.map((f) => f.tool)).toEqual(expect.arrayContaining(['gitleaks', 'semgrep', 'patterns']));
    expect(findings.find((f) => f.tool === 'semgrep')).toMatchObject({ path: 'src/services/userService.ts', startLine: 4, kind: 'security' });
    // A file review gets medium or above in that file.
    const file = staticForReview(db, repoId, 'src/services/userService.ts').findings;
    expect(file.length).toBeGreaterThan(0);
    expect(file.every((f) => f.path === 'src/services/userService.ts' && f.severity !== 'low' && f.severity !== 'info')).toBe(true);
  });

  it('hides static findings merged into reviews stored before, and leaves them out of the sidebar counts', () => {
    const id = 'old-review';
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'old', 'upload:old', 'ready')`).run(id);
    const old = {
      summaryMd: "Model summary.\n\nStatic analysis tools (semgrep) reported 1 more finding, listed with the tool's name.",
      findings: [
        { severity: 'low', kind: 'bug', title: 'model', detail: 'x' },
        { severity: 'high', kind: 'security', title: 'tool', detail: 'y', source: 'static', tool: 'semgrep' },
      ],
    };
    db.prepare(`INSERT INTO reviews (repo_id, key, version, content, created_at) VALUES (?, 'full', 'v', ?, 't')`).run(id, JSON.stringify(old));
    const review = getReview(db, id, null)!.review;
    expect(review.summaryMd).toBe('Model summary.');
    expect(review.findings.map((f) => f.title)).toEqual(['model']);
    expect(listReviews(db, id)[0]).toMatchObject({ findings: 1, worst: 'low' });
  });

  it("cleans static findings like the model's: no unindexed paths, no lines past the end", async () => {
    const id = 'merge-clean';
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'mc', 'upload:mc', 'running')`).run(id);
    await analyzeDirectory(db, new MockProvider(), null, id, FIXTURE, () => undefined);
    const base = { severity: 'critical' as const, kind: 'security' as const, message: 'm' };
    saveStaticFindings(
      db,
      id,
      [
        { ...base, tool: 'osv-scanner', ruleId: 'GHSA-aaaa', path: 'package-lock.json' },
        { ...base, tool: 'semgrep', ruleId: 'r-eof', path: 'src/services/userService.ts', startLine: 9999, endLine: 10000 },
      ],
      [],
    );
    const { findings } = staticForReview(db, id, null);
    const osv = findings.find((f) => f.tool === 'osv-scanner')!;
    expect(osv.path).toBeUndefined();
    const eof = findings.find((f) => f.tool === 'semgrep')!;
    expect(eof.path).toBe('src/services/userService.ts');
    expect(eof.startLine).toBeUndefined();
  });

  it('does not repeat a tool finding the review already covers', () => {
    const tool = staticFindings(db, repoId, { tool: 'semgrep' }).findings;
    const covered = mergeStatic(
      {
        summaryMd: '',
        findings: [{ severity: 'high', kind: 'security', title: 'SQLi', path: 'src/services/userService.ts', startLine: 3, endLine: 5, detail: 'x' }],
      },
      tool,
    );
    expect(covered.findings).toHaveLength(1);
    // Nearby but not overlapping: a different issue, so the tool finding is kept.
    expect(
      mergeStatic(
        { summaryMd: '', findings: [{ severity: 'high', kind: 'security', title: 'SQLi', path: 'src/services/userService.ts', startLine: 5, detail: 'x' }] },
        tool,
      ).findings,
    ).toHaveLength(2);
    // Naming the rule covers it wherever the review put it.
    expect(
      mergeStatic(
        {
          summaryMd: '',
          findings: [
            { severity: 'low', kind: 'bug', title: 'x', path: 'src/services/userService.ts', detail: 'Semgrep sql-injection is a false positive here' },
          ],
        },
        tool,
      ).findings,
    ).toHaveLength(1);
    // A file-level review finding (no line) does not hide a tool finding at a specific line.
    const fileLevel = mergeStatic(
      { summaryMd: '', findings: [{ severity: 'low', kind: 'maintainability', title: 'Large file', path: 'src/services/userService.ts', detail: 'x' }] },
      tool,
    );
    expect(fileLevel.findings.map((f) => f.tool)).toEqual(['semgrep', undefined]);
    // An unrelated or less severe finding nearby does not hide the tool finding either.
    expect(
      mergeStatic(
        { summaryMd: '', findings: [{ severity: 'low', kind: 'security', title: 'x', path: 'src/services/userService.ts', startLine: 4, detail: 'x' }] },
        tool,
      ).findings,
    ).toHaveLength(2);
    expect(
      mergeStatic(
        { summaryMd: '', findings: [{ severity: 'high', kind: 'bug', title: 'x', path: 'src/services/userService.ts', startLine: 4, detail: 'x' }] },
        tool,
      ).findings,
    ).toHaveLength(2);
    // A tool finding without a line (e.g. a CVE in a lockfile) is covered only by a finding that names it.
    const cve = {
      tool: 'osv-scanner',
      ruleId: 'GHSA-xxxx-yyyy',
      severity: 'high' as const,
      kind: 'security' as const,
      path: 'package-lock.json',
      message: 'lodash vulnerable',
    };
    const lockNote = { severity: 'high' as const, kind: 'security' as const, title: 'Outdated lockfile', path: 'package-lock.json', detail: 'Old packages' };
    expect(mergeStatic({ summaryMd: '', findings: [lockNote] }, [cve]).findings).toHaveLength(2);
    expect(mergeStatic({ summaryMd: '', findings: [{ ...lockNote, detail: 'lodash is affected by GHSA-xxxx-yyyy' }] }, [cve]).findings).toHaveLength(1);
    const elsewhere = mergeStatic(
      { summaryMd: '', findings: [{ severity: 'low', kind: 'bug', title: 'x', path: 'src/other.ts', startLine: 10, detail: 'x' }] },
      tool,
    );
    expect(elsewhere.findings.map((f) => f.tool)).toEqual(['semgrep', undefined]);
  });

  it('feeds the security insights and the agent tool', async () => {
    const insights = db.prepare(`SELECT title FROM insights WHERE repo_id=? AND category='security'`).all(repoId) as { title: string }[];
    expect(insights.map((i) => i.title)).toEqual(expect.arrayContaining(['Static analysis findings (semgrep)', 'Possible secrets (gitleaks)']));
    const tool = repoTools(new RepoIndex(db, repoId)).find((t) => t.name === 'static_findings')!;
    const out = (await tool.run({ path: 'src/services/', min_severity: 'high' })) as any;
    expect(out.findings.some((f: any) => f.tool === 'semgrep')).toBe(true);
    expect(out.findings.every((f: any) => f.path.startsWith('src/services/'))).toBe(true);
    expect(out.tools.join('\n')).toContain('semgrep: ran');
    await expect(tool.run({ path: '../etc' })).rejects.toThrow();
  });

  it('round-trips through export and import', () => {
    const exported = exportProject(db, repoId, false);
    expect(exported.staticFindings?.length).toBe(staticFindings(db, repoId).total);
    const newId = importProject(db, JSON.parse(JSON.stringify(exported)));
    const imported = staticFindings(db, newId);
    expect(imported.total).toBe(exported.staticFindings!.length);
    expect(imported.runs.map((r) => r.tool).sort()).toEqual(exported.staticRuns!.map((r) => r.tool).sort());
  });

  it('drops non-https help links from imported findings', () => {
    const exported = exportProject(db, repoId, false);
    const [first, ...rest] = exported.staticFindings!;
    const crafted = { ...exported, staticFindings: [{ ...first, extra: { helpUri: 'javascript:alert(document.cookie)', rule: 'x' } }, ...rest] };
    const newId = importProject(db, JSON.parse(JSON.stringify(crafted)));
    const extras = (db.prepare('SELECT extra FROM static_findings WHERE repo_id=?').all(newId) as { extra: string | null }[]).map((r) =>
      JSON.parse(r.extra ?? '{}'),
    );
    expect(JSON.stringify(extras)).not.toContain('javascript:');
    expect(extras).toContainEqual({ rule: 'x' });
  });

  it('scans the working tree and the history with gitleaks, ignoring allow comments, and notes a repo ignore file', async () => {
    const repo = path.join(tmp, 'repo-with-git');
    fs.cpSync(FIXTURE, repo, { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'));
    fs.writeFileSync(path.join(repo, '.gitleaksignore'), 'abc:src/index.ts:aws-access-token:1\n');
    const before = calls().length;
    const [gitleaks] = selectTools('gitleaks');
    const out = await runExternalTool(gitleaks.tool, repo, config.staticAnalysis, { requested: true });
    const runs = calls().slice(before);
    expect(runs.map((c) => c.args[0])).toEqual(['dir', 'git']);
    expect(runs.every((c) => c.args.includes('--ignore-gitleaks-allow'))).toBe(true);
    // The same secret from both scans is reported once.
    expect(out).toMatchObject({ status: 'ran' });
    expect(out.findings).toHaveLength(1);
    expect(out.note).toContain('.gitleaksignore');
  });

  it('keeps the good scan when the other writes a broken report, without quoting it', async () => {
    const bin2 = path.join(tmp, 'bin-broken');
    fs.mkdirSync(bin2);
    fs.writeFileSync(
      path.join(bin2, 'gitleaks'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('8.0.0'); process.exit(0); }
const out = args[args.indexOf('--report-path') + 1];
if (args[0] === 'git') { fs.writeFileSync(out, '{"runs": SECRET_FRAGMENT'); console.error('SECRET_IN_STDERR'); process.exit(0); }
fs.writeFileSync(out, JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'gitleaks' } }, results: [{ ruleId: 'generic-api-key', message: { text: 'x' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/index.ts' }, region: { startLine: 2 } } }] }] }] }));
`,
      { mode: 0o755 },
    );
    const repo = path.join(tmp, 'repo-broken');
    fs.cpSync(FIXTURE, repo, { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'));
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin2}${path.delimiter}${oldPath}`;
    try {
      const [gitleaks] = selectTools('gitleaks');
      const out = await runExternalTool(gitleaks.tool, repo, config.staticAnalysis, { requested: true });
      expect(out).toMatchObject({ status: 'ran', partial: true });
      expect(out.findings).toHaveLength(1);
      expect(out.note).toContain('git scan wrote an unparseable report');
      expect(out.note).not.toContain('SECRET');
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it("keeps semgrep's message template, not the message with the matched code filled in", () => {
    const semgrep = EXTERNAL_TOOLS.find((t) => t.name === 'semgrep')!;
    const log = sarif(
      [
        {
          ruleId: 'home.user.app.rules.cq.py.leak',
          message: { text: 'Found token "SECRET123" here' },
          locations: [{ physicalLocation: { artifactLocation: { uri: 'a.py' }, region: { startLine: 1 } } }],
        },
      ],
      [
        {
          id: 'home.user.app.rules.cq.py.leak',
          shortDescription: { text: 'Semgrep Finding: home.user.app.rules.cq.py.leak' },
          fullDescription: { text: 'Found token $X here' },
          properties: { tags: ['security'] },
        },
      ],
    );
    const [f] = parseSarif(log, { tool: 'semgrep', root: ROOT, maxFindings: 5, map: semgrep.map }).findings;
    expect(f).toMatchObject({ ruleId: 'cq.py.leak', message: 'Found token $X here' });
    expect(JSON.stringify(f)).not.toContain('SECRET123');
    expect(f.extra?.rule).toBeUndefined();
  });

  it('turns off nosemgrep comments', () => {
    const semgrep = EXTERNAL_TOOLS.find((t) => t.name === 'semgrep')!;
    expect(
      semgrep.args({
        dir: '/repo',
        report: '/s/r',
        scratch: '/s',
        hasGit: false,
        cfg: { timeoutMs: 1, maxFindings: 1, osvMode: 'off', semgrepRules: ['/rules'] },
      }),
    ).toContain('--disable-nosem');
  });

  it('exports every finding, and findings without runs', () => {
    const id = 'many-findings';
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'many', 'upload:many', 'ready')`).run(id);
    const many = Array.from({ length: 5003 }, (_, i) => ({
      tool: 'semgrep',
      ruleId: 'r',
      severity: 'low' as const,
      kind: 'bug' as const,
      path: `f${i}.ts`,
      startLine: 1,
      message: 'm',
    }));
    saveStaticFindings(db, id, many, []);
    const exported = exportProject(db, id, false);
    expect(exported.staticFindings).toHaveLength(5003);
    expect(exported.staticRuns).toBeUndefined();
    const again = exportProject(db, importProject(db, JSON.parse(JSON.stringify(exported))), false);
    expect(again.staticFindings).toHaveLength(5003);
  });

  it('filters by folder and scope with non-BMP characters in paths', () => {
    const id = 'astral';
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, 'astral', 'upload:astral', 'ready')`).run(id);
    const f = (p: string) => ({ tool: 'semgrep', ruleId: 'r', severity: 'low' as const, kind: 'bug' as const, path: p, startLine: 1, message: 'm' });
    saveStaticFindings(db, id, [f('docs/😀/a.ts'), f('docs/😀x/b.ts'), f('docs/😀')], []);
    expect(staticFindings(db, id, { prefix: 'docs/😀/' }).findings.map((x) => x.path)).toEqual(['docs/😀/a.ts']);
    expect(
      staticFindings(db, id, { scope: 'docs/😀' })
        .findings.map((x) => x.path)
        .sort(),
    ).toEqual(['docs/😀', 'docs/😀/a.ts']);
  });

  it('falls back to the local rules when the registry ruleset cannot be loaded', async () => {
    rememberFallback('semgrep', null);
    const before = calls().length;
    const [semgrep] = selectTools('semgrep');
    const out = await runExternalTool(semgrep.tool, FIXTURE, { ...config.staticAnalysis, semgrepRules: [rules, 'p/default'] }, { requested: true });
    const runs = calls()
      .slice(before)
      .filter((c) => c.name === 'semgrep');
    expect(runs).toHaveLength(1); // the first scan exits before logging (it asked for p/default)
    expect(runs[0].args).not.toContain('p/default');
    expect(out).toMatchObject({ status: 'ran' });
    expect(out.partial).toBe(false);
    expect(out.findings).toHaveLength(1);
    expect(out.note).toContain('the scan with the registry rules failed, so only the local rules ran');
  });

  it('skips the registry rules for an hour after they failed to load, then tries them again', async () => {
    rememberFallback('semgrep', null);
    const [semgrep] = selectTools('semgrep');
    const cfg = { ...config.staticAnalysis, semgrepRules: [rules, 'p/default'] };
    const scans = () => calls().filter((c) => c.name === 'semgrep').length;
    // First run: the registry scan fails (the stub exits before logging) and the local retry runs.
    let before = scans();
    await runExternalTool(semgrep.tool, FIXTURE, cfg, { requested: true });
    expect(scans() - before).toBe(1);
    // Within the hour: straight to the local rules, with a note, and no registry attempt at all.
    before = calls().length;
    const second = await runExternalTool(semgrep.tool, FIXTURE, cfg, { requested: true });
    const run = calls()
      .slice(before)
      .filter((c) => c.name === 'semgrep');
    expect(run).toHaveLength(1);
    expect(run[0].args).not.toContain('p/default');
    expect(second).toMatchObject({ status: 'ran' });
    expect(second.note).toContain('could not be loaded in the last hour');
    // After the hour, the registry rules are tried again.
    rememberFallback('semgrep', Date.now() - FALLBACK_MEMORY_MS - 1);
    const third = await runExternalTool(semgrep.tool, FIXTURE, cfg, { requested: true });
    expect(third.note).toContain('the scan with the registry rules failed');
    rememberFallback('semgrep', null);
  });

  it('retries a timed-out semgrep scan with the local rules only', async () => {
    rememberFallback('semgrep', null);
    const bin3 = path.join(tmp, 'bin-slow');
    fs.mkdirSync(bin3);
    const log3 = path.join(tmp, 'slow.jsonl');
    // Hangs while "downloading" the registry ruleset; with local rules only it answers at once.
    fs.writeFileSync(
      path.join(bin3, 'semgrep'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.0.0'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(log3)}, JSON.stringify(args) + '\\n');
if (args.includes('p/default')) { setTimeout(() => {}, 60000); return; }
fs.writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'semgrep' } }, results: [] }] }));
`,
      { mode: 0o755 },
    );
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin3}${path.delimiter}${oldPath}`;
    try {
      const [semgrep] = selectTools('semgrep');
      const out = await runExternalTool(
        semgrep.tool,
        FIXTURE,
        { ...config.staticAnalysis, semgrepRules: [rules, 'p/default'], timeoutMs: 800 },
        { requested: true },
      );
      const runs = fs
        .readFileSync(log3, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as string[]);
      expect(runs).toHaveLength(2);
      expect(runs[0]).toContain('p/default');
      expect(runs[1]).not.toContain('p/default');
      expect(out).toMatchObject({ status: 'ran', partial: false });
      expect(out.note).toContain('only the local rules ran');
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it('prefers opengrep over semgrep when both are installed', async () => {
    const bin4 = path.join(tmp, 'bin-both');
    fs.mkdirSync(bin4);
    for (const name of ['opengrep', 'semgrep']) {
      fs.writeFileSync(
        path.join(bin4, name),
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.0.0'); process.exit(0); }
// Like real opengrep: exit at startup when the configured XDG folders do not exist.
for (const v of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) if (!fs.existsSync(process.env[v])) { console.error('Sys_error ' + v); process.exit(2); }
fs.writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: ${JSON.stringify(name)} } }, results: [] }] }));
`,
        { mode: 0o755 },
      );
    }
    const oldPath = process.env.PATH;
    process.env.PATH = bin4;
    try {
      const { runs } = await runStaticAnalysis(
        FIXTURE,
        [],
        new Map(),
        { ...config.staticAnalysis, tools: 'auto', semgrepRules: [rules], osvMode: 'off' },
        () => undefined,
      );
      const byTool = new Map(runs.map((r) => [r.tool, r]));
      expect(byTool.get('opengrep')?.status).toBe('ran');
      expect(byTool.get('semgrep')).toMatchObject({ status: 'disabled', note: 'opengrep is used instead' });
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it('reports a tool asked for by name that is not installed, or one without rules', async () => {
    const [osv] = selectTools('osv-scanner');
    expect(await runExternalTool(osv.tool, FIXTURE, { ...config.staticAnalysis, osvMode: 'online' }, { requested: true })).toMatchObject({
      status: 'not-installed',
    });
    const [semgrep] = selectTools('semgrep');
    expect(await runExternalTool(semgrep.tool, FIXTURE, { ...config.staticAnalysis, semgrepRules: [] }, { requested: true })).toMatchObject({
      status: 'not-configured',
      note: 'SEMGREP_RULES is none',
    });
  });
});
