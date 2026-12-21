import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { exportProject, importProject } from '../src/export/export.js';
import { parseSnarl, refactorWarning, refreshRefactorReport, runRefactorAnalysis } from '../src/ingest/refactor.js';
import { refactorReport, saveRefactorReport } from '../src/routes/queries.js';

const fn = (name: string, flagged: boolean, score: number) => ({
  name,
  start_line: 1,
  end_line: 9,
  sloc: 9,
  ccn: 12,
  cognitive: 20,
  nesting: 2,
  params: 1,
  exits: 1,
  condition_ops: 0,
  fan_out: 2,
  unreachable: 0,
  score,
  grade: flagged ? 'F' : 'A',
  reasons: [],
  flagged,
});
const file = (p: string, score: number) => ({
  path: p,
  lang: 'ts',
  sloc: 10,
  score,
  grade: 'D',
  reasons: ['worst function big (10)'],
  churn: 2,
  hotspot: 100,
  duplication: 0,
  max_ccn: 12,
  import_count: 3,
  todo_count: 0,
  comment_ratio: 0.1,
  last_modified: null,
  functions: [fn('small', false, 100), fn('big', true, 10)],
  classes: [{ name: 'Fine', start_line: 1, end_line: 2, sloc: 2, methods: 1, wmc: 1, reasons: [], god_class: false }],
});
const RAW = JSON.stringify({
  schema_version: 2,
  summary: { score: 44, grade: 'D', files: 2, functions: 4, flagged_functions: 2, god_classes: 0, sloc: 20, git: false, since: '1 year' },
  files: [file('src/a.ts', 50), file('../outside.ts', 1)],
});

const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
});

describe('refactoring analysis', () => {
  it('keeps flagged functions and all classes, and drops paths outside the repository', () => {
    const report = parseSnarl(RAW, () => false, '0.2.0');
    expect(report.files.map((f) => f.path)).toEqual(['src/a.ts']);
    expect(report.files[0].functions.map((f) => f.name)).toEqual(['big']);
    expect(report.files[0].classes).toMatchObject([{ name: 'Fine', god: false }]);
    expect(report.summary).toMatchObject({ score: 44, flaggedFunctions: 2, since: null });
  });

  it.skipIf(process.platform === 'win32')('says when the report version is one it cannot read', async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-snarl-'));
    const script = `#!${process.execPath}
const i = process.argv.indexOf('--output');
if (i >= 0) require('fs').writeFileSync(process.argv[i + 1], '{"schema_version":"3"}');
`;
    fs.writeFileSync(path.join(bin, 'snarl'), script, { mode: 0o755 });
    process.env.PATH = bin;
    try {
      const report = await runRefactorAnalysis(bin, { tools: 'snarl', timeoutMs: 10_000 }, () => false);
      expect(report).toMatchObject({ status: 'failed', note: 'unsupported report version' });
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it('records a missing or disabled tool instead of failing', async () => {
    process.env.PATH = '';
    expect((await runRefactorAnalysis('.', { tools: 'auto', timeoutMs: 1000 }, () => false)).status).toBe('not-installed');
    expect((await runRefactorAnalysis('.', { tools: 'none', timeoutMs: 1000 }, () => false)).status).toBe('disabled');
    expect((await runRefactorAnalysis('.', { tools: 'gitleaks', timeoutMs: 1000 }, () => false)).status).toBe('disabled');
  });

  it.skipIf(process.platform === 'win32')('runs the tool and reads its report', async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-snarl-'));
    const script = `#!${process.execPath}
const fs = require('fs');
const i = process.argv.indexOf('--output');
if (i < 0) console.log('snarl, version 0.2.0');
else fs.writeFileSync(process.argv[i + 1], ${JSON.stringify(RAW)});
`;
    fs.writeFileSync(path.join(bin, 'snarl'), script, { mode: 0o755 });
    process.env.PATH = bin;
    try {
      const report = await runRefactorAnalysis(bin, { tools: 'snarl', timeoutMs: 10_000 }, () => true);
      expect(report).toMatchObject({ status: 'ran', version: '0.2.0' });
      expect(report.files[0].test).toBe(true);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it('re-runs on its own, and stores the outcome', async () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO repos (id, name, url, status) VALUES ('r', 'r', 'upload:r', 'ready')").run();
    db.prepare("INSERT INTO files (repo_id, path, lang, size, hash, lines, meta) VALUES ('r', 'src/a.ts', 'ts', 1, 'h', 1, ?)").run('{"isTest":true}');
    process.env.PATH = '';
    // SNARL=off in tests: the outcome is stored all the same.
    const { report, kept } = await refreshRefactorReport(db, 'r', '.');
    expect(refactorReport(db, 'r')).toEqual(report);
    expect([report.status, kept]).toEqual(['disabled', false]);
  });

  it('keeps the stored scores when a re-run produces none', async () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO repos (id, name, url, status) VALUES ('r', 'r', 'upload:r', 'ready')").run();
    const good = parseSnarl(RAW, () => false, '0.2.0');
    saveRefactorReport(db, 'r', good);
    expect((await refreshRefactorReport(db, 'r', '.')).kept).toBe(true);
    expect(refactorReport(db, 'r')).toEqual(good);
  });

  it('keeps files with something to list when the report is capped', () => {
    const clean = (i: number) => ({ ...file(`clean/${i}.ts`, 1), functions: [fn('small', false, 100)], classes: [] });
    const files = [...Array.from({ length: 5000 }, (_, i) => clean(i)), file('src/healthy.ts', 99)];
    const report = parseSnarl(JSON.stringify({ ...JSON.parse(RAW), files }), () => false, null);
    expect(report.files).toHaveLength(5000);
    expect(report.files[0].path).toBe('src/healthy.ts');
  });

  it('warns about a failure, and about snarl asked for by name but missing', () => {
    const report = (status: 'failed' | 'not-installed') => ({ status, version: null, note: 'x', summary: null, files: [] });
    expect(refactorWarning(report('failed'), 'auto')).toContain('failed');
    expect(refactorWarning(report('not-installed'), 'gitleaks, Snarl')).toContain('not on PATH');
    expect(refactorWarning(report('not-installed'), 'auto')).toBeNull();
  });

  it('survives export and import', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO repos (id, name, url, status) VALUES ('r', 'r', 'upload:r', 'ready')").run();
    const report = parseSnarl(RAW, () => false, '0.2.0');
    saveRefactorReport(db, 'r', report);
    const id = importProject(db, exportProject(db, 'r', false));
    expect(refactorReport(db, id)).toEqual(report);
  });
});
