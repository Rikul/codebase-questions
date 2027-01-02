import fs from 'node:fs';
import express from 'express';
import type { Request, Response } from 'express';
import multer from 'multer';
import type { AskEvent, AskRequest, Category, CommitType, JobEvent, ReviewSeverity, SizeBucket } from '@cq/shared';
import {
  CategorySchema,
  MAX_CITED,
  MAX_CITED_PATHS,
  MAX_REPO_NAME,
  REVIEW_SEVERITIES,
  SYMBOL_GROUPS,
  defaultExpanded,
  descendants,
  findConnection,
  focusView,
} from '@cq/shared';
import { z } from 'zod';
import type { Auth } from '../auth.js';
import { COOKIE_NAME, mintCode } from '../auth.js';
import { config } from '../config.js';
import type { DB } from '../db/index.js';
import { compactDb, json } from '../db/index.js';
import { errorDetails, log } from '../logging/index.js';
import { exportProject, importProject } from '../export/export.js';
import { createRepo, createUploadRepo, deleteRepo, enqueue, jobEvents, jobState, rowToRepo } from '../ingest/pipeline.js';
import { refreshRefactorReport } from '../ingest/refactor.js';
import { extractZip, writeEntries } from '../ingest/upload.js';
import { repoDir } from '../paths.js';
import type { EmbeddingProvider, LLMProvider } from '../llm/index.js';
import { answerQuestion } from '../qa/answer.js';
import { invalidateVectors } from '../qa/retrieve.js';
import { invalidateSymbols, listSymbols, symbolDetail } from '../search/symbols.js';
import { quickSearch, searchText } from '../search/text.js';
import { citedSymbols } from './citedSymbols.js';
import { fileContent, fileTree, getArchitecture, refactorReport, snippet, staticFindings } from './queries.js';
import { clickableIdentifiers, explain } from '../agent/explain.js';
import { listCommits, repoStats } from '../history/commits.js';
import { getReview, listReviews, reviewRunning, runningFileReviews, staticForReview, streamReview } from '../agent/review.js';
import { answerOnDiagram } from '../agent/diagram.js';
import { RepoIndex } from '../agent/tools.js';
import { fileHistory, repoHistorySummary } from '../history/index.js';
import { blame, commitDetails, symbolHistory } from '../history/symbol.js';

const AskSchema = z.object({
  question: z.string().min(1).max(4000),
  category: CategorySchema.optional(),
  conversationId: z.number().int().optional(),
  focus: z
    .object({
      componentId: z.string().optional(),
      connectionId: z.string().optional(),
      path: z.string().optional(),
      symbol: z.object({ name: z.string().optional(), line: z.number().int().optional() }).optional(),
      snippet: z.object({ text: z.string().max(20_000), startLine: z.number().int().optional(), endLine: z.number().int().optional() }).optional(),
    })
    .optional(),
});

const ExplainSchema = z.object({
  path: z.string().min(1),
  symbol: z.object({ name: z.string().max(200).optional(), line: z.number().int().optional() }).optional(),
  snippet: z.object({ text: z.string().min(1).max(20_000), startLine: z.number().int().optional(), endLine: z.number().int().optional() }).optional(),
  refresh: z.boolean().optional(),
});
const CitedPathSchema = z.string().min(1).max(1000);
const CitedSchema = z.object({
  cited: z
    .array(
      z.union([
        z.object({ path: CitedPathSchema, startLine: z.number().int().positive(), endLine: z.number().int().positive() }),
        z.object({ name: z.string().min(1).max(200), paths: z.array(CitedPathSchema).max(MAX_CITED_PATHS) }),
      ]),
    )
    .max(MAX_CITED),
});
/** A display name: any text, on one line (it is also used in prompts). */
const DisplayNameSchema = z
  .string()
  .transform((s) => s.replace(/[\s\p{Cc}]+/gu, ' ').trim())
  .pipe(z.string().min(1).max(MAX_REPO_NAME));
const BAD_NAME = `Enter a name of 1 to ${MAX_REPO_NAME} characters.`;

/** The optional name of a new project; blank means none was given. */
function optionalName(raw: unknown): string | undefined {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return undefined;
  const parsed = DisplayNameSchema.safeParse(raw);
  if (!parsed.success) throw new Error(BAD_NAME);
  return parsed.data;
}
const ReviewRequestSchema = z.object({ path: z.string().min(1).max(1000).optional(), refresh: z.boolean().optional() });
const QuestionSchema = z.object({ question: z.string().min(1).max(1000), refresh: z.boolean().optional() });

/** Run an agent task over SSE, forwarding its events until it finishes or the client leaves. */
async function streamTask(res: Response, task: (emit: (e: unknown) => void, isClosed: () => boolean) => Promise<void>) {
  const send = sse(res);
  let closed = false;
  res.on('close', () => (closed = true));
  try {
    await task(
      (e) => {
        if (!closed) send(e);
      },
      () => closed,
    );
  } catch (err) {
    if (!closed) send({ type: 'error', message: (err as Error).message });
  }
  res.end();
}

function sse(res: Response) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  return (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
}

export function apiRouter(db: DB, llm: LLMProvider, embeddings: EmbeddingProvider | null, auth: Auth) {
  const r = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

  // ---------- public ----------
  r.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  r.get('/auth/status', (req, res) => {
    res.json({ authenticated: config.auth.disabled || auth.verify(req.cookies?.[COOKIE_NAME]), authDisabled: config.auth.disabled });
  });
  r.post('/auth/redeem', (req, res) => {
    const code = String(req.body?.code ?? '');
    const out = auth.redeem(code, req.ip ?? 'unknown');
    if ('error' in out) return void res.status(out.status).json({ error: out.error });
    res.cookie(COOKIE_NAME, out.token, auth.cookieOptions());
    res.json({ ok: true });
  });
  r.post('/auth/logout', (req, res) => {
    auth.revoke(req.cookies?.[COOKIE_NAME]);
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });

  // ---------- everything below requires a session ----------
  r.use(auth.middleware());

  r.post('/auth/rotate', (_req, res) => {
    // Lets a signed-in user mint a code for another device/browser.
    res.json({ code: mintCode(db) });
  });

  r.get('/config', (_req, res) => {
    res.json({ provider: llm.name, model: llm.model, embeddings: embeddings?.name ?? null, maxUploadMb: config.ingest.maxUploadMb });
  });

  const repoSelect = `SELECT r.*, (SELECT count(*) FROM files f WHERE f.repo_id = r.id) AS file_count FROM repos r`;
  r.get('/repos', (_req, res) => {
    res.json((db.prepare(`${repoSelect} ORDER BY r.created_at DESC`).all() as any[]).map(rowToRepo));
  });

  r.post('/repos', (req, res) => {
    try {
      const { repoId, jobId } = createRepo(db, String(req.body?.url ?? ''), optionalName(req.body?.name));
      res.status(201).json({ repoId, jobId });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  r.post('/repos/import', express.json({ limit: '200mb' }), upload.single('file'), (req, res) => {
    try {
      const raw = req.file ? req.file.buffer.toString('utf8') : JSON.stringify(req.body);
      const repoId = importProject(db, JSON.parse(raw));
      res.status(201).json({ repoId });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Upload a project as a ZIP (`file`) or as a folder (`files`, with their relative paths as a JSON
  // array in `paths`, in the same order). The size is checked before the body is read.
  const maxUploadBytes = config.ingest.maxUploadMb * 1024 * 1024;
  const sourceUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxUploadBytes, files: Math.max(config.ingest.maxRepoFiles * 2, 1000), fields: 10, fieldSize: 32 * 1024 * 1024 },
  }).fields([{ name: 'file', maxCount: 1 }, { name: 'files' }]);
  r.post(
    '/repos/upload',
    (req, res, next) => {
      const len = Number(req.headers['content-length']);
      if (!len) return void res.status(411).json({ error: 'Upload size is missing (Content-Length).' });
      if (len > maxUploadBytes)
        return void res
          .status(413)
          .json({ error: `The upload is ${(len / 1024 / 1024).toFixed(0)} MB, over the limit of ${config.ingest.maxUploadMb} MB (MAX_UPLOAD_MB).` });
      sourceUpload(req, res, (err?: unknown) => {
        if (!err) return next();
        const code = (err as { code?: string }).code;
        res
          .status(code === 'LIMIT_FILE_SIZE' ? 413 : 400)
          .json({ error: code === 'LIMIT_FILE_COUNT' ? 'The folder has too many files.' : (err as Error).message });
      });
    },
    async (req, res) => {
      const limits = {
        maxBytes: config.ingest.maxRepoMb * 1024 * 1024,
        maxFiles: config.ingest.maxRepoFiles,
        maxFileBytes: config.ingest.maxFileBytes,
        // HISTORY_DEPTH=-1 turns history off for uploads too.
        maxHistoryBytes: config.ingest.historyDepth < 0 ? 0 : config.ingest.maxHistoryMb * 1024 * 1024,
      };
      const parts = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
      try {
        const named = optionalName(req.body?.name);
        const zip = parts.file?.[0];
        const folder = parts.files ?? [];
        let created;
        if (zip) {
          if (!/\.zip$/i.test(zip.originalname) && (zip.buffer.length < 4 || zip.buffer.readUInt32LE(0) !== 0x04034b50)) throw new Error('Upload a .zip file.');
          created = await createUploadRepo(db, zip.originalname.replace(/\.zip$/i, ''), zip.originalname, (dir) => extractZip(zip.buffer, dir, limits), named);
        } else if (folder.length) {
          let paths: unknown;
          try {
            paths = JSON.parse(String(req.body?.paths ?? ''));
          } catch {
            paths = null;
          }
          if (!Array.isArray(paths) || paths.length !== folder.length || !paths.every((p) => typeof p === 'string'))
            throw new Error('Each uploaded file needs its relative path (send `paths` as a JSON array).');
          const top = String(paths[0]).replace(/\\/g, '/').split('/').filter(Boolean)[0] ?? 'upload';
          const entries = folder.map((f, i) => ({ path: paths[i] as string, size: f.size, read: async () => f.buffer }));
          created = await createUploadRepo(db, top, `${top}/`, (dir) => writeEntries(entries, dir, limits), named);
        } else {
          throw new Error('Choose a .zip file or a folder to upload.');
        }
        res.status(201).json(created);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    },
  );

  /** Repos whose refactoring scores are being re-run: re-analysis waits for them. */
  const refreshing = new Set<string>();

  const getRepo = (req: Request, res: Response) => {
    const row = db.prepare(`${repoSelect} WHERE r.id=?`).get(req.params.id);
    if (!row) res.status(404).json({ error: 'Repository not found' });
    return row as any;
  };

  r.get('/repos/:id', (req, res) => {
    const row = getRepo(req, res);
    if (row) res.json(rowToRepo(row));
  });

  // Only the display name changes: the id (links, checkout folder) and url (where it came from) stay,
  // and re-analysis never writes the name, so this is safe in any status.
  r.patch('/repos/:id', (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    const parsed = DisplayNameSchema.safeParse(req.body?.name);
    if (!parsed.success) return void res.status(400).json({ error: BAD_NAME });
    db.prepare('UPDATE repos SET name=? WHERE id=?').run(parsed.data, row.id);
    res.json(rowToRepo({ ...row, name: parsed.data }));
  });

  r.delete('/repos/:id', (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    // A running job would go on writing the checkout (a failed fetch even clones it again), and nothing
    // would remove it once the repo row is gone. A queued job finds the row gone and does nothing.
    if (row.status === 'running' || row.status === 'enriching')
      return void res.status(409).json({ error: 'Analysis is in progress; delete this repository when it finishes.' });
    deleteRepo(db, req.params.id);
    invalidateVectors(req.params.id);
    invalidateSymbols(req.params.id);
    res.json({ ok: true });
    // Reclaim the space after responding, in small steps so other requests are not held up.
    const started = Date.now();
    compactDb(db).then(
      ({ beforeMb, afterMb }) =>
        log('info', 'db.compacted', { durationMs: Date.now() - started, beforeMb: Math.round(beforeMb), afterMb: Math.round(afterMb) }),
      (err) => log('warn', 'db.compact.failed', errorDetails(err)),
    );
  });

  r.post('/repos/:id/reanalyze', (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    if (row.status === 'running' || row.status === 'queued' || row.status === 'enriching')
      return void res.status(409).json({ error: 'Analysis already in progress' });
    // A review in flight reads the index that re-analysis rebuilds. Starting a review checks the
    // status and registers the run in the same synchronous step, so this check and that one cannot interleave.
    if (reviewRunning(row.id, null) || runningFileReviews(row.id).length)
      return void res.status(409).json({ error: 'A code review is running; re-analyze when it finishes.' });
    // A re-run reads the checkout that re-analysis rewrites, and would save its older report over the new one.
    if (refreshing.has(row.id)) return void res.status(409).json({ error: 'The refactoring scores are being re-run; try again in a moment.' });
    // 'update' (the default, Pull latest) redoes only what changed files need; 'full' redoes everything.
    const mode = req.body?.mode === 'full' ? 'full' : 'update';
    res.json({ jobId: enqueue(db, row.id, mode) });
  });

  r.get('/jobs/:id/events', (req, res) => {
    const job = jobState(db, req.params.id);
    if (!job) return void res.status(404).json({ error: 'Job not found' });
    const send = sse(res);
    send(job);
    if (job.done) return void res.end();
    const on = (ev: JobEvent) => {
      send(ev);
      if (ev.done) cleanup();
    };
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    const cleanup = () => {
      clearInterval(ping);
      jobEvents.off(job.jobId, on);
      res.end();
    };
    jobEvents.on(job.jobId, on);
    req.on('close', cleanup);
  });

  r.get('/repos/:id/architecture', (req, res) => {
    if (getRepo(req, res)) res.json(getArchitecture(db, req.params.id));
  });

  r.get('/repos/:id/components/:cid', (req, res) => {
    if (!getRepo(req, res)) return;
    const arch = getArchitecture(db, req.params.id);
    const c = arch.components.find((x) => x.id === req.params.cid);
    if (!c) return void res.status(404).json({ error: 'Component not found' });
    // A component's files include those of the components inside it.
    const ids = [...descendants(arch, c.id)];
    const files = (
      db
        .prepare(
          `SELECT path, lang, lines, summary, json_extract(meta, '$.history') AS history FROM files WHERE repo_id=? AND json_extract(meta, '$.component') IN (${ids.map(() => '?').join(',')}) ORDER BY path`,
        )
        .all(req.params.id, ...ids) as any[]
    ).slice(0, 300);
    for (const f of files) f.history = f.history ? JSON.parse(f.history) : null;
    const inside = new Set(ids);
    const incoming = arch.connections.filter((e) => inside.has(e.to) && !inside.has(e.from));
    const outgoing = arch.connections.filter((e) => inside.has(e.from) && !inside.has(e.to));
    res.json({ component: c, files, incoming, outgoing });
  });

  r.get('/repos/:id/connections/:eid', (req, res) => {
    if (!getRepo(req, res)) return;
    const arch = getArchitecture(db, req.params.id);
    // A diagram edge id names the pair of *visible* components; what it stands for depends on which
    // components the viewer has expanded (a collapsed one merges its descendants' links). The client
    // sends its expanded set (and the component it is drilled into) so the edge resolves exactly as
    // drawn; without them, use the default view.
    const ids = new Set(arch.components.map((c) => c.id));
    const expanded = typeof req.query.expanded === 'string' ? new Set(req.query.expanded.split(',').filter((id) => ids.has(id))) : defaultExpanded(arch);
    const focus = typeof req.query.focus === 'string' && ids.has(req.query.focus) ? req.query.focus : null;
    const e = focusView(arch, focus, expanded).connections.find((x) => x.id === req.params.eid) ?? findConnection(arch, req.params.eid);
    if (!e) return void res.status(404).json({ error: 'Connection not found' });
    const snippets = e.evidence
      .slice(0, 6)
      .map((ev) => ({ ...snippet(db, req.params.id, ev.path, ev.startLine, ev.endLine), note: ev.note ?? null }))
      .filter((s) => s.code != null);
    res.json({ connection: e, from: arch.components.find((c) => c.id === e.from), to: arch.components.find((c) => c.id === e.to), snippets });
  });

  /** File-level import graph, optionally scoped to one component. */
  r.get('/repos/:id/graph', (req, res) => {
    if (!getRepo(req, res)) return;
    const scope = typeof req.query.scope === 'string' ? req.query.scope : null;
    const files = db
      .prepare(`SELECT path, lang, lines, summary, json_extract(meta, '$.component') AS component FROM files WHERE repo_id=?`)
      .all(req.params.id) as any[];
    // A component's scope includes the components nested inside it.
    const scopeIds = scope ? descendants(getArchitecture(db, req.params.id), scope) : null;
    const inScope = new Set(files.filter((f) => !scopeIds || scopeIds.has(f.component)).map((f) => f.path));
    const edges = (db.prepare(`SELECT src, dst, kind, line FROM file_edges WHERE repo_id=? AND kind='import'`).all(req.params.id) as any[]).filter(
      (e) => inScope.has(e.src) || inScope.has(e.dst),
    );
    const touched = new Set([...inScope, ...edges.flatMap((e) => [e.src, e.dst])]);
    const nodes = files.filter((f) => touched.has(f.path)).slice(0, 400);
    const ids = new Set(nodes.map((n) => n.path));
    res.json({
      nodes: nodes.map((n) => ({ path: n.path, lang: n.lang, lines: n.lines, summary: n.summary, component: n.component, external: !inScope.has(n.path) })),
      edges: edges.filter((e) => ids.has(e.src) && ids.has(e.dst)).map((e) => ({ from: e.src, to: e.dst, line: e.line })),
    });
  });

  r.get('/repos/:id/insights', (req, res) => {
    if (!getRepo(req, res)) return;
    const cat = CategorySchema.safeParse(req.query.category);
    const rows = (
      cat.success
        ? db.prepare('SELECT * FROM insights WHERE repo_id=? AND category=? ORDER BY position').all(req.params.id, cat.data)
        : db.prepare('SELECT * FROM insights WHERE repo_id=? ORDER BY position').all(req.params.id)
    ) as any[];
    const questions = (
      cat.success
        ? db.prepare('SELECT category, question FROM suggested_questions WHERE repo_id=? AND category=?').all(req.params.id, cat.data)
        : db.prepare('SELECT category, question FROM suggested_questions WHERE repo_id=?').all(req.params.id)
    ) as any[];
    res.json({
      insights: rows.map((i) => ({
        id: i.id,
        category: i.category,
        kind: i.kind,
        title: i.title,
        bodyMd: i.body_md,
        severity: i.severity ?? undefined,
        refs: json(i.refs, []),
      })),
      questions,
    });
  });

  // Every analyzed file path, for telling file citations apart from other bracketed text.
  r.get('/repos/:id/paths', (req, res) => {
    if (!getRepo(req, res)) return;
    res.json((db.prepare('SELECT path FROM files WHERE repo_id=? ORDER BY path').all(req.params.id) as { path: string }[]).map((r) => r.path));
  });

  r.get('/repos/:id/files', (req, res) => {
    if (!getRepo(req, res)) return;
    const p = typeof req.query.path === 'string' ? req.query.path : '';
    if (!p) return void res.json(fileTree(db, req.params.id));
    const content = fileContent(db, req.params.id, p);
    if (content == null) return void res.status(404).json({ error: 'File not found' });
    const meta = db.prepare('SELECT lang, summary, meta FROM files WHERE repo_id=? AND path=?').get(req.params.id, p) as any;
    const symbols = db
      .prepare('SELECT name, kind, line, end_line AS endLine, exported, parent, signature FROM symbols WHERE repo_id=? AND path=? ORDER BY line')
      .all(req.params.id, p);
    const importsOut = db.prepare(`SELECT dst AS path, line FROM file_edges WHERE repo_id=? AND src=?`).all(req.params.id, p);
    const importedBy = db.prepare(`SELECT src AS path, line FROM file_edges WHERE repo_id=? AND dst=?`).all(req.params.id, p);
    res.json({ path: p, lang: meta.lang, summary: meta.summary, meta: json(meta.meta, {}), content, symbols, imports: importsOut, importedBy });
  });

  // ---------- code browsing: symbols and search ----------
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const flag = (v: unknown) => v === 'true' || v === '1';
  const int = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);

  r.get('/repos/:id/symbols', (req, res) => {
    if (!getRepo(req, res)) return;
    const group = SYMBOL_GROUPS.find((g) => g.id === req.query.group)?.id;
    const sort = (['used', 'name', 'file'] as const).find((s) => s === req.query.sort);
    res.json(
      listSymbols(db, req.params.id, {
        group,
        dir: str(req.query.dir),
        exportedOnly: flag(req.query.exported),
        includeTests: flag(req.query.tests),
        unusedOnly: flag(req.query.unused),
        q: str(req.query.q).slice(0, 200),
        sort,
        limit: int(req.query.limit),
        offset: int(req.query.offset),
      }),
    );
  });

  r.get('/repos/:id/symbols/detail', (req, res) => {
    if (!getRepo(req, res)) return;
    const line = int(req.query.line);
    const d = line ? symbolDetail(db, req.params.id, str(req.query.path), line, str(req.query.name)) : null;
    if (!d) return void res.status(404).json({ error: 'Symbol not found' });
    res.json(d);
  });

  r.get('/repos/:id/search', async (req, res) => {
    if (!getRepo(req, res)) return;
    const mode = (['exact', 'keywords', 'meaning'] as const).find((m) => m === req.query.mode) ?? 'exact';
    res.json(
      await searchText(
        db,
        req.params.id,
        {
          q: str(req.query.q),
          mode,
          matchCase: flag(req.query.case),
          wholeWord: flag(req.query.word),
          regex: flag(req.query.regex),
          dir: str(req.query.dir),
          includeTests: flag(req.query.tests),
          includeGenerated: flag(req.query.generated),
        },
        embeddings,
      ),
    );
  });

  r.get('/repos/:id/search/quick', (req, res) => {
    if (!getRepo(req, res)) return;
    const only = (['symbols', 'files', 'text'] as const).find((o) => o === req.query.only);
    res.json(quickSearch(db, req.params.id, str(req.query.q), only));
  });

  r.get('/repos/:id/conversations', (req, res) => {
    if (!getRepo(req, res)) return;
    res.json(db.prepare('SELECT id, title, created_at AS createdAt FROM conversations WHERE repo_id=? ORDER BY id DESC').all(req.params.id));
  });
  r.get('/repos/:id/conversations/:cid', (req, res) => {
    if (!getRepo(req, res)) return;
    const conv = db.prepare('SELECT 1 FROM conversations WHERE id=? AND repo_id=?').get(req.params.cid, req.params.id);
    if (!conv) return void res.status(404).json({ error: 'Conversation not found' });
    const msgs = (db.prepare('SELECT * FROM messages WHERE conversation_id=? ORDER BY id').all(req.params.cid) as any[]).map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      category: m.category,
      citations: json(m.citations, []),
      createdAt: m.created_at,
    }));
    res.json(msgs);
  });
  r.delete('/repos/:id/conversations/:cid', (req, res) => {
    if (!getRepo(req, res)) return;
    db.prepare('DELETE FROM conversations WHERE id=? AND repo_id=?').run(req.params.cid, req.params.id);
    res.json({ ok: true });
  });

  r.post('/repos/:id/ask', async (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    const parsed = AskSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0].message });
    const send = sse(res);
    let closed = false;
    res.on('close', () => (closed = true));
    try {
      for await (const ev of answerQuestion(db, llm, embeddings, row.id, parsed.data as AskRequest)) {
        if (closed) break;
        send(ev satisfies AskEvent);
      }
    } catch (err) {
      send({ type: 'error', message: (err as Error).message } satisfies AskEvent);
    }
    res.end();
  });

  r.post('/repos/:id/explain', async (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    const parsed = ExplainSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0].message });
    await streamTask(res, (emit) => explain(db, llm, embeddings, row.id, parsed.data, emit));
  });

  // Where a name clicked in the code viewer is defined, so the viewer can jump there.
  r.get('/repos/:id/definition', (req, res) => {
    if (!getRepo(req, res)) return;
    const { path: p, line, name } = req.query;
    if (typeof p !== 'string' || typeof name !== 'string' || !Number(line)) return void res.status(400).json({ error: 'path, line and name are required' });
    try {
      res.json(new RepoIndex(db, req.params.id).definitionOf(p, Number(line), name));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Which functions the line ranges of citations, findings and scores, and the names in prose, are about, so links can open them.
  r.post('/repos/:id/cited-symbols', (req, res) => {
    if (!getRepo(req, res)) return;
    const parsed = CitedSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0].message });
    res.json(citedSymbols(new RepoIndex(db, req.params.id), parsed.data.cited));
  });

  r.get('/repos/:id/identifiers', (req, res) => {
    if (!getRepo(req, res)) return;
    const p = typeof req.query.path === 'string' ? req.query.path : '';
    res.json(clickableIdentifiers(db, req.params.id, p));
  });

  r.get('/repos/:id/explanations', (req, res) => {
    if (!getRepo(req, res)) return;
    const p = typeof req.query.path === 'string' ? req.query.path : '';
    const rows = db
      .prepare(`SELECT key, created_at FROM explanations WHERE repo_id=? AND (key = ? OR key LIKE ?)`)
      .all(req.params.id, `file:${p}`, `sym:${p}#%`) as any[];
    res.json(rows.map((r) => ({ key: r.key, createdAt: r.created_at })));
  });

  // ---------- static analysis ----------
  r.get('/repos/:id/static-findings', (req, res) => {
    if (!getRepo(req, res)) return;
    const q = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const sev = q(req.query.minSeverity);
    res.json(
      staticFindings(db, req.params.id, {
        path: q(req.query.path),
        tool: q(req.query.tool),
        kind: q(req.query.kind),
        minSeverity: sev && (REVIEW_SEVERITIES as readonly string[]).includes(sev) ? (sev as ReviewSeverity) : undefined,
        toolsOnly: req.query.toolsOnly === 'true',
        limit: typeof req.query.limit === 'string' && /^\d+$/.test(req.query.limit) ? Number(req.query.limit) : undefined,
        offset: typeof req.query.offset === 'string' && /^\d+$/.test(req.query.offset) ? Number(req.query.offset) : undefined,
        prefix: q(req.query.prefix),
        scope: q(req.query.scope),
      }),
    );
  });

  // ---------- refactoring ----------
  r.get('/repos/:id/refactor', (req, res) => {
    if (!getRepo(req, res)) return;
    res.json(refactorReport(db, req.params.id));
  });

  // snarl alone takes seconds, so the tab can re-run it without a full re-analysis.
  r.post('/repos/:id/refactor', async (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    if (row.status === 'running' || row.status === 'queued') return void res.status(409).json({ error: 'Analysis is in progress' });
    const dir = repoDir(row.id);
    if (!fs.existsSync(dir)) return void res.status(409).json({ error: 'The source code is not on the server; re-analyze the repository first.' });
    if (refreshing.has(row.id)) return void res.status(409).json({ error: 'Already running' });
    refreshing.add(row.id);
    try {
      const { report, kept } = await refreshRefactorReport(db, row.id, dir);
      // The tab keeps showing the scores it has, with this message above them.
      if (kept) return void res.status(502).json({ error: `No new scores (${report.note ?? report.status}); the previous ones are kept.` });
      res.json(report);
    } catch (err) {
      log('error', 'refactor.refresh', { repoId: row.id, ...errorDetails(err) });
      if (!res.headersSent) res.status(500).json({ error: 'The refactoring analysis failed' });
    } finally {
      refreshing.delete(row.id);
    }
  });

  // ---------- code review ----------
  r.get('/repos/:id/reviews', (req, res) => {
    if (!getRepo(req, res)) return;
    res.json({ reviews: listReviews(db, req.params.id), running: { full: reviewRunning(req.params.id, null), files: runningFileReviews(req.params.id) } });
  });

  // Static findings the stored review does not cover; the Review tab asks for them with a button.
  r.get('/repos/:id/review/static', (req, res) => {
    if (!getRepo(req, res)) return;
    const p = typeof req.query.path === 'string' && req.query.path ? req.query.path : null;
    res.json(staticForReview(db, req.params.id, p));
  });

  r.get('/repos/:id/review', (req, res) => {
    if (!getRepo(req, res)) return;
    const p = typeof req.query.path === 'string' && req.query.path ? req.query.path : null;
    res.json(getReview(db, req.params.id, p));
  });

  r.post('/repos/:id/review', async (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    const parsed = ReviewRequestSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0].message });
    // While analysis runs the index is being rebuilt, so a review would see partial data (and a full
    // review started now would later be adopted by the pipeline as the review of the new analysis).
    if (row.status === 'running' || row.status === 'queued')
      return void res.status(409).json({ error: 'Analysis is in progress; review the code once it finishes.' });
    await streamTask(res, (emit) => streamReview(db, llm, embeddings, row.id, parsed.data, emit));
  });

  r.post('/repos/:id/diagram/answer', async (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    const parsed = QuestionSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0].message });
    await streamTask(res, (emit) => answerOnDiagram(db, llm, embeddings, row.id, parsed.data.question, Boolean(parsed.data.refresh), emit));
  });

  // ---------- git history ----------
  const qs = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const qn = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
  const guard = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) => async (req: Request, res: Response) => {
    if (!getRepo(req, res)) return;
    try {
      res.json(await fn(req, res));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  };
  r.get(
    '/repos/:id/history/file',
    guard((req) => fileHistory(db, req.params.id as string, new RepoIndex(db, req.params.id as string).requireFile(String(req.query.path ?? '')))),
  );
  r.get(
    '/repos/:id/history/symbol',
    guard((req) =>
      symbolHistory(db, req.params.id as string, {
        path: String(req.query.path ?? ''),
        name: qs(req.query.name),
        line: qn(req.query.line),
        start: qn(req.query.start),
        end: qn(req.query.end),
      }),
    ),
  );
  r.get(
    '/repos/:id/history/summary',
    guard((req) => repoHistorySummary(db, req.params.id as string) ?? { available: false, reason: 'No git history' }),
  );
  r.get(
    '/repos/:id/blame',
    guard((req) => blame(db, req.params.id as string, String(req.query.path ?? ''), qn(req.query.start), qn(req.query.end))),
  );
  // Repository tab: size/language/history statistics and the filterable commit list.
  r.get(
    '/repos/:id/repository/stats',
    guard((req) => repoStats(db, req.params.id as string)),
  );
  const list = (v: unknown) =>
    typeof v === 'string' && v
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
  r.get(
    '/repos/:id/commits',
    guard((req) =>
      listCommits(db, req.params.id as string, {
        types: list(req.query.type) as CommitType[] | undefined,
        sizes: list(req.query.size) as SizeBucket[] | undefined,
        minLines: qn(req.query.min),
        maxLines: qn(req.query.max),
        q: qs(req.query.q)?.slice(0, 200),
        author: qs(req.query.author),
        path: qs(req.query.path),
        since: qs(req.query.since),
        until: qs(req.query.until),
        sort: req.query.sort === 'largest' || req.query.sort === 'oldest' ? req.query.sort : 'newest',
        limit: qn(req.query.limit),
        offset: qn(req.query.offset),
      }),
    ),
  );
  r.get(
    '/repos/:id/commits/:sha',
    guard((req) => commitDetails(db, req.params.id as string, req.params.sha as string, qs(req.query.path))),
  );

  r.get('/repos/:id/export', (req, res) => {
    const row = getRepo(req, res);
    if (!row) return;
    const data = exportProject(db, row.id, req.query.includeSource === 'true');
    const date = new Date().toISOString().slice(0, 10);
    const name = `${row.name.replace(/[^\w.-]+/g, '-')}-${date}.codebase.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(JSON.stringify(data, null, 2));
  });

  return r;
}

export type { Category };
