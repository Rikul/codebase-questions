import fs from 'node:fs';
import type { Architecture, FileNode, ReviewSeverity, RefactorReport, StaticFinding, StaticFindingList, StaticRun } from '@cq/shared';
import { REVIEW_SEVERITIES, RefactorReportSchema } from '@cq/shared';
import type { DB } from '../db/index.js';
import { json } from '../db/index.js';
import { repoDir } from '../paths.js';
import { safeJoin } from '../ingest/scan.js';

export function getArchitecture(db: DB, repoId: string): Architecture {
  const repo = db.prepare('SELECT overview FROM repos WHERE id=?').get(repoId) as any;
  const components = (db.prepare('SELECT * FROM components WHERE repo_id=?').all(repoId) as any[]).map((c) => ({
    id: c.id,
    name: c.name,
    type: c.type,
    description: c.description,
    responsibilities: json<string[]>(c.responsibilities, []),
    paths: json<string[]>(c.paths, []),
    ...json<Record<string, unknown>>(c.extra, {}),
  }));
  const connections = (db.prepare('SELECT * FROM connections WHERE repo_id=?').all(repoId) as any[]).map((e) => ({
    id: e.id,
    from: e.src,
    to: e.dst,
    kind: e.kind,
    label: e.label,
    description: e.description,
    evidence: json<any[]>(e.evidence, []),
    ...json<Record<string, unknown>>(e.extra, {}),
  }));
  return { overview: repo?.overview ?? '', components, connections };
}

export function fileTree(db: DB, repoId: string): FileNode {
  const rows = db.prepare('SELECT path, lang, size, summary FROM files WHERE repo_id=? ORDER BY path').all(repoId) as any[];
  const root: FileNode = { path: '', type: 'dir', children: [] };
  const dirs = new Map<string, FileNode>([['', root]]);
  for (const r of rows) {
    const parts = r.path.split('/');
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts.slice(0, i + 1).join('/');
      let d = dirs.get(p);
      if (!d) {
        d = { path: p, type: 'dir', children: [] };
        dirs.set(p, d);
        cur.children!.push(d);
      }
      cur = d;
    }
    cur.children!.push({ path: r.path, type: 'file', lang: r.lang, size: r.size, summary: r.summary });
  }
  const sort = (n: FileNode) => {
    n.children?.sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'dir' ? -1 : 1));
    n.children?.forEach(sort);
  };
  sort(root);
  return root;
}

/** File content from the checkout, or reconstructed from indexed chunks (imported projects). */
export function fileContent(db: DB, repoId: string, rel: string): string | null {
  const known = db.prepare('SELECT 1 FROM files WHERE repo_id=? AND path=?').get(repoId, rel);
  if (!known) return null;
  const abs = safeJoin(repoDir(repoId), rel);
  if (abs && fs.existsSync(abs)) {
    const st = fs.lstatSync(abs);
    if (st.isFile()) return fs.readFileSync(abs, 'utf8');
  }
  const chunks = db.prepare('SELECT start_line, end_line, content FROM chunks WHERE repo_id=? AND path=? ORDER BY start_line').all(repoId, rel) as any[];
  if (!chunks.length) return null;
  const lines: string[] = [];
  for (const c of chunks) {
    const cl = String(c.content).split('\n');
    cl.forEach((l, i) => (lines[c.start_line - 1 + i] = l));
  }
  return Array.from(lines, (l) => l ?? '').join('\n');
}

export function snippet(db: DB, repoId: string, rel: string, start?: number, end?: number, pad = 3) {
  const content = fileContent(db, repoId, rel);
  if (content == null) return null;
  const lines = content.split('\n');
  const s = Math.max(1, (start ?? 1) - pad);
  const e = Math.min(lines.length, (end ?? start ?? 1) + pad + (start ? 0 : 20));
  return { path: rel, startLine: s, endLine: e, highlightStart: start ?? null, highlightEnd: end ?? start ?? null, code: lines.slice(s - 1, e).join('\n') };
}

// ---------- static analysis ----------

const SEV_ORDER = `CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;

export interface StaticFindingFilter {
  path?: string;
  /** A path prefix (a directory). */
  prefix?: string;
  /** A file, or a folder: matches that exact path or anything under it. */
  scope?: string;
  tool?: string;
  kind?: string;
  /** Only findings at least this severe. */
  minSeverity?: ReviewSeverity;
  /** Leave out the built-in regex patterns (tool 'patterns'). */
  toolsOnly?: boolean;
  limit?: number;
  offset?: number;
}

function staticRow(r: any): StaticFinding & { id: number } {
  return {
    id: r.id,
    tool: r.tool,
    ruleId: r.rule_id,
    severity: r.severity,
    kind: r.kind,
    path: r.path,
    startLine: r.start_line,
    endLine: r.end_line,
    message: r.message,
    ...(r.extra ? { extra: json<Record<string, unknown>>(r.extra, {}) } : {}),
  };
}

/** Static analysis findings, most severe first, with each tool's last run. */
export function staticFindings(db: DB, repoId: string, filter: StaticFindingFilter = {}): StaticFindingList {
  const where = ['repo_id = ?'];
  const args: unknown[] = [repoId];
  if (filter.path) (where.push('path = ?'), args.push(filter.path));
  // SQLite measures the prefix itself: JS lengths count UTF-16 units, SQLite counts characters.
  if (filter.prefix) (where.push(`substr(path, 1, length(?)) = ?`), args.push(filter.prefix, filter.prefix));
  if (filter.scope) {
    const s = filter.scope.replace(/\/+$/, '');
    (where.push(`(path = ? OR substr(path, 1, length(?)) = ?)`), args.push(s, `${s}/`, `${s}/`));
  }
  if (filter.tool) (where.push('tool = ?'), args.push(filter.tool));
  if (filter.kind) (where.push('kind = ?'), args.push(filter.kind));
  if (filter.toolsOnly) where.push(`tool <> 'patterns'`);
  if (filter.minSeverity) (where.push(`${SEV_ORDER} <= ?`), args.push(REVIEW_SEVERITIES.indexOf(filter.minSeverity)));
  const sql = `FROM static_findings WHERE ${where.join(' AND ')}`;
  const total = (db.prepare(`SELECT count(*) AS n ${sql}`).get(...args) as { n: number }).n;
  const rows = db
    .prepare(`SELECT * ${sql} ORDER BY ${SEV_ORDER}, path, start_line, id LIMIT ? OFFSET ?`)
    .all(...args, Math.max(1, Math.min(filter.limit ?? 2000, 5000)), Math.max(0, filter.offset ?? 0)) as any[];
  return { findings: rows.map(staticRow), runs: staticRuns(db, repoId), total };
}

export function staticRuns(db: DB, repoId: string): StaticRun[] {
  return (db.prepare('SELECT * FROM static_runs WHERE repo_id=? ORDER BY tool').all(repoId) as any[]).map((r) => ({
    tool: r.tool,
    status: r.status,
    version: r.version,
    findings: r.findings,
    note: r.note,
    durationMs: r.duration_ms,
  }));
}

/** Keep only an https help link in a finding's extra data: imported exports are untrusted and the link is rendered as an href. */
export function safeHelpUri(v: unknown): string | undefined {
  return typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/i.test(v) ? v : undefined;
}

function cleanExtra(extra: Record<string, unknown> | undefined): string | null {
  if (!extra) return null;
  const { helpUri, ...rest } = extra;
  const safe = safeHelpUri(helpUri);
  const out = safe ? { ...rest, helpUri: safe } : rest;
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

/** Replace a repository's static findings and tool runs. */
export function saveStaticFindings(db: DB, repoId: string, findings: StaticFinding[], runs: StaticRun[]) {
  db.transaction(() => {
    db.prepare('DELETE FROM static_findings WHERE repo_id=?').run(repoId);
    db.prepare('DELETE FROM static_runs WHERE repo_id=?').run(repoId);
    const insF = db.prepare(
      'INSERT INTO static_findings (repo_id, tool, rule_id, severity, kind, path, start_line, end_line, message, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const f of findings)
      insF.run(repoId, f.tool, f.ruleId, f.severity, f.kind, f.path, f.startLine ?? null, f.endLine ?? null, f.message, cleanExtra(f.extra));
    const insR = db.prepare('INSERT OR REPLACE INTO static_runs (repo_id, tool, status, version, findings, note, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const r of runs) insR.run(repoId, r.tool, r.status, r.version ?? null, r.findings, r.note ?? null, r.durationMs ?? null);
  })();
}

// ---------- refactoring ----------

export function refactorReport(db: DB, repoId: string): RefactorReport | null {
  const row = db.prepare('SELECT report FROM refactor_reports WHERE repo_id=?').get(repoId) as { report: string } | undefined;
  // A report stored in an older shape reads as none, so the tab asks for a re-analysis.
  return row ? (RefactorReportSchema.safeParse(json<unknown>(row.report, null)).data ?? null) : null;
}

export function saveRefactorReport(db: DB, repoId: string, report: RefactorReport) {
  db.prepare('INSERT OR REPLACE INTO refactor_reports (repo_id, report) VALUES (?, ?)').run(repoId, JSON.stringify(report));
}
