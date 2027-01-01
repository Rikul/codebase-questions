import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { commitTypeOf } from '../history/types.js';
import { errorDetails, log } from '../logging/index.js';

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS repos (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  commit_sha TEXT,
  status TEXT NOT NULL,
  error TEXT,
  has_source INTEGER NOT NULL DEFAULT 1,
  overview TEXT,
  current_job_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  progress REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS files (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  lang TEXT,
  size INTEGER NOT NULL,
  hash TEXT NOT NULL,
  lines INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  summary_hash TEXT,
  meta TEXT,
  PRIMARY KEY (repo_id, path)
);

CREATE TABLE IF NOT EXISTS file_edges (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  src TEXT NOT NULL,
  dst TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER,
  PRIMARY KEY (repo_id, src, dst, kind)
);

CREATE TABLE IF NOT EXISTS symbols (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL,
  exported INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS symbols_repo_name ON symbols(repo_id, name);

CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding BLOB,
  embedding_model TEXT,
  -- 0: stored so the file can be read (imports, grep) but kept out of search (see ingest/indexing.ts)
  searchable INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS chunks_repo_path ON chunks(repo_id, path);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  content, path, repo_id UNINDEXED, content='chunks', content_rowid='id', tokenize='porter unicode61'
);

CREATE TABLE IF NOT EXISTS components (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  description TEXT NOT NULL,
  responsibilities TEXT NOT NULL DEFAULT '[]',
  paths TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (repo_id, id)
);

CREATE TABLE IF NOT EXISTS connections (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  src TEXT NOT NULL,
  dst TEXT NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  description TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (repo_id, id)
);

CREATE TABLE IF NOT EXISTS insights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  severity TEXT,
  refs TEXT NOT NULL DEFAULT '[]',
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS insights_repo_cat ON insights(repo_id, category);

CREATE TABLE IF NOT EXISTS suggested_questions (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  question TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  category TEXT,
  citations TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS refs (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  kind TEXT NOT NULL,
  from_symbol TEXT,
  target_path TEXT,
  target_line INTEGER,
  confidence TEXT NOT NULL,
  from_line INTEGER,
  target_symbol TEXT
);
CREATE INDEX IF NOT EXISTS refs_target ON refs(repo_id, target_path, name);
CREATE INDEX IF NOT EXISTS refs_name ON refs(repo_id, name);
CREATE INDEX IF NOT EXISTS refs_path ON refs(repo_id, path, line);

CREATE TABLE IF NOT EXISTS explanations (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, key)
);

-- Code reviews: key is 'full' for the whole codebase or 'file:<path>'. version is the commit
-- (full) or file hash (file) it was written against.
CREATE TABLE IF NOT EXISTS reviews (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  version TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, key)
);

-- Findings from static analysis tools (built-in patterns, semgrep, gitleaks, osv-scanner, ...).
CREATE TABLE IF NOT EXISTS static_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  severity TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  start_line INTEGER,
  end_line INTEGER,
  message TEXT NOT NULL,
  extra TEXT
);
CREATE INDEX IF NOT EXISTS static_findings_repo_path ON static_findings(repo_id, path);

-- One row per tool for the last analysis: whether it ran, and why not.
CREATE TABLE IF NOT EXISTS static_runs (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  status TEXT NOT NULL,
  version TEXT,
  findings INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  duration_ms INTEGER,
  PRIMARY KEY (repo_id, tool)
);

-- Code health report for the Refactoring tab (RefactorReport JSON).
CREATE TABLE IF NOT EXISTS refactor_reports (
  repo_id TEXT PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  report TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS diagram_answers (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, question)
);

CREATE TABLE IF NOT EXISTS commits (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  sha TEXT NOT NULL,
  seq INTEGER NOT NULL,
  author TEXT NOT NULL,
  email_hash TEXT,
  date TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT,
  added INTEGER,
  deleted INTEGER,
  files INTEGER,
  type TEXT,
  type_source TEXT,
  PRIMARY KEY (repo_id, sha)
);
CREATE INDEX IF NOT EXISTS commits_seq ON commits(repo_id, seq);

CREATE TABLE IF NOT EXISTS file_commits (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha TEXT NOT NULL,
  status TEXT NOT NULL,
  old_path TEXT,
  added INTEGER,
  deleted INTEGER
);
CREATE INDEX IF NOT EXISTS file_commits_path ON file_commits(repo_id, path);
CREATE INDEX IF NOT EXISTS file_commits_sha ON file_commits(repo_id, sha);

CREATE TABLE IF NOT EXISTS symbol_history (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (repo_id, key)
);

CREATE TABLE IF NOT EXISTS auth_codes (
  hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
`;

export function openDb(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('busy_timeout = 5000');
  // Incremental auto-vacuum lets compactDb() return freed space in small steps instead of one
  // blocking VACUUM, and secure_delete zeroes deleted content so it does not linger in free space.
  // It must be set before the first table is created; older databases are converted once, here at
  // startup. A failed conversion (locked, or not enough disk for the copy) does not stop the app:
  // it is retried at the next start, and compactDb() stops when it can free nothing.
  db.pragma('auto_vacuum = INCREMENTAL');
  if (db.pragma('auto_vacuum', { simple: true }) !== 2) {
    try {
      db.exec('VACUUM');
    } catch (err) {
      log('warn', 'db.autovacuum.convert.failed', errorDetails(err));
    }
  }
  db.pragma('secure_delete = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Additive column migrations for databases created by earlier versions. */
function migrate(db: DB) {
  const add = (table: string, col: string, decl: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
  };
  // Problems of the analysis whose results are stored. `error` is what is shown, and is cleared or replaced by every run.
  if (!(db.prepare('PRAGMA table_info(repos)').all() as { name: string }[]).some((c) => c.name === 'warnings')) {
    add('repos', 'warnings', 'TEXT');
    db.exec(`UPDATE repos SET warnings=error WHERE status='ready'`);
  }
  add('jobs', 'mode', "TEXT NOT NULL DEFAULT 'full'");
  add('jobs', 'steps', "TEXT NOT NULL DEFAULT '[]'");
  add('repos', 'history_depth', 'INTEGER');
  add('repos', 'history_shallow', 'INTEGER');
  add('repos', 'history_root', 'TEXT');
  add('repos', 'history_boundaries', 'TEXT');
  add('repos', 'history_total', 'INTEGER');
  add('repos', 'history_capped', 'INTEGER');
  add('symbols', 'end_line', 'INTEGER');
  add('symbols', 'parent', 'TEXT');
  add('symbols', 'signature', 'TEXT');
  // Call graph: the caller's definition line and the target's qualified name.
  add('refs', 'from_line', 'INTEGER');
  add('refs', 'target_symbol', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS refs_target_def ON refs(repo_id, target_path, target_line)');
  // Extra architecture fields (layer, group, protocol, confidence, ...) are stored as JSON.
  add('components', 'extra', "TEXT NOT NULL DEFAULT '{}'");
  add('connections', 'extra', "TEXT NOT NULL DEFAULT '{}'");
  // Commit stats and type (Repository tab).
  add('commits', 'added', 'INTEGER');
  add('commits', 'deleted', 'INTEGER');
  add('commits', 'files', 'INTEGER');
  add('commits', 'type', 'TEXT');
  add('commits', 'type_source', 'TEXT');
  add('chunks', 'embedding_model', 'TEXT');
  add('chunks', 'searchable', 'INTEGER NOT NULL DEFAULT 1');
  // Keyword search holds searchable chunks only. The triggers keep chunks_fts in step; they are
  // (re)created here so databases from before the searchable column get the conditions too.
  // One transaction, so a stop between dropping and creating never leaves chunks_fts unmaintained.
  db.transaction(() =>
    db.exec(`
    DROP TRIGGER IF EXISTS chunks_ai;
    DROP TRIGGER IF EXISTS chunks_ad;
    CREATE TRIGGER IF NOT EXISTS chunks_fts_ai AFTER INSERT ON chunks WHEN new.searchable = 1 BEGIN
      INSERT INTO chunks_fts(rowid, content, path, repo_id) VALUES (new.id, new.content, new.path, new.repo_id);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_fts_ad AFTER DELETE ON chunks WHEN old.searchable = 1 BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, content, path, repo_id) VALUES ('delete', old.id, old.content, old.path, old.repo_id);
    END;
  `),
  )();
  // Flows (sequence diagrams) were removed.
  db.exec('DROP TABLE IF EXISTS flows');
  backfillCommitStats(db);
}

/**
 * Fill stats and types for commits indexed by versions that did not record them. The indexer
 * writes them now, so this runs once when the database is opened (idempotent).
 */
export function backfillCommitStats(db: DB, repoId?: string) {
  const missing = db
    .prepare(`SELECT repo_id, sha, subject FROM commits WHERE (type IS NULL OR added IS NULL)${repoId ? ' AND repo_id=?' : ''}`)
    .all(...(repoId ? [repoId] : [])) as { repo_id: string; sha: string; subject: string }[];
  if (!missing.length) return;
  const sums = db.prepare('SELECT coalesce(sum(added),0) AS a, coalesce(sum(deleted),0) AS d, count(*) AS n FROM file_commits WHERE repo_id=? AND sha=?');
  const upd = db.prepare(
    `UPDATE commits SET added=?, deleted=?, files=?, type=coalesce(type, ?), type_source=coalesce(type_source, 'rule') WHERE repo_id=? AND sha=?`,
  );
  db.transaction(() => {
    for (const c of missing) {
      const s = sums.get(c.repo_id, c.sha) as { a: number; d: number; n: number };
      upd.run(s.a, s.d, s.n, commitTypeOf(c.subject), c.repo_id, c.sha);
    }
  })();
}

export function json<T>(v: string | null | undefined, fallback: T): T {
  if (!v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

/** Remove all derived analysis for a repo (keeps the repo row, jobs and conversations). */
export function clearAnalysis(db: DB, repoId: string) {
  const tx = db.transaction(() => {
    for (const t of [
      'file_edges',
      'symbols',
      'refs',
      'chunks',
      'components',
      'connections',
      'insights',
      'suggested_questions',
      'diagram_answers',
      'commits',
      'file_commits',
      'symbol_history',
      'static_findings',
      'static_runs',
      'refactor_reports',
    ]) {
      db.prepare(`DELETE FROM ${t} WHERE repo_id = ?`).run(repoId);
    }
  });
  tx();
}

/**
 * Shrink the database files after a large delete. Freed pages are returned to the filesystem a few
 * at a time (incremental vacuum), yielding between steps so requests keep being served, then the
 * WAL is checkpointed and truncated. secure_delete has already zeroed the deleted content.
 */
export async function compactDb(db: DB, pagesPerStep = 1000): Promise<{ beforeMb: number; afterMb: number }> {
  const size = () => ((db.pragma('page_count', { simple: true }) as number) * (db.pragma('page_size', { simple: true }) as number)) / 1024 / 1024;
  const beforeMb = size();
  const free = () => db.pragma('freelist_count', { simple: true }) as number;
  for (let left = free(); left > 0;) {
    db.pragma(`incremental_vacuum(${Math.max(1, Math.floor(pagesPerStep))})`);
    const now = free();
    // No progress (e.g. a database not in incremental mode): stop rather than spin.
    if (now >= left) break;
    left = now;
    await new Promise((r) => setImmediate(r));
  }
  db.pragma('wal_checkpoint(TRUNCATE)');
  return { beforeMb, afterMb: size() };
}
