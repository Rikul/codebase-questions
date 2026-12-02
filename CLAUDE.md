# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A web app that clones a Git repo, analyzes it (static analysis + LLM), stores a knowledge base in SQLite, and lets users explore architecture, insights, file/symbol explanations, git history, and ask questions. npm workspaces: `server/` (Express 5 API + pipeline), `web/` (React + Vite), `shared/` (types + zod schemas, imported as `@cq/shared` via path aliases in both tsconfigs and the vite/vitest configs; it is not a separate package).

## Commands

Node 20+ and git required. Run from repo root:

```bash
npm install
npm run dev          # server (tsx watch) on :3000 + vite on :5173, /api proxied to :3000
npm test             # vitest run in server/ (only server has tests)
npm run typecheck    # tsc for server and web
npm run build && npm start   # esbuild-bundled server serves web/dist
npm run new-code     # mint a new login access code
```

Single test file / single test:

```bash
npm test -w server -- test/pipeline.test.ts
npm test -w server -- test/pipeline.test.ts -t "stores files"
```

Docker: `docker compose up -d --build`, then `docker compose logs app | grep "Access code"`. The image includes the static analysis tools (opengrep, gitleaks, osv-scanner), pinned by version in the `Dockerfile`: the Go tools are built from source (checksums verified by the Go module system), and the opengrep binary is checked with cosign against its release workflow's identity. semgrep is not in the image (it needs Python and makes the image much larger); opengrep runs the same rules, and is preferred when both are installed.

Config is all env vars (see `.env.example`, parsed in `server/src/config.ts`). Data lives under `DATA_DIR` (default `./data`): `codebase.db` and `repos/<id>` checkouts. `AUTH_DISABLED=true` skips the access-code login.

## Architecture

**Ingestion pipeline** (`server/src/ingest/pipeline.ts`): a single in-process sequential job queue; progress is broadcast via the `jobEvents` EventEmitter (streamed to the UI). Order: clone (`clone.ts`; re-analysis fetches into the existing checkout via `syncRepo`/`updateCheckout` and falls back to a fresh clone; repos uploaded as a ZIP or folder (`POST /repos/upload`, `ingest/upload.ts`, url `upload:<name>`) skip this step; their history comes from an uploaded top-level `.git`, checked by `verifyUploadedHistory` in `history/git.ts`) → scan → parse (imports, symbols, routes, env vars, manifests) → static analysis (`ingest/static/`: the parse step's regex security signals as tool `patterns`, plus semgrep/opengrep, gitleaks and osv-scanner when installed and configured (`STATIC_TOOLS`, `SEMGREP_RULES`, default the bundled `server/rules/semgrep` pack plus `p/default`, falling back to the local rules when the registry can't be reached; `OSV_MODE`, default `online`); each tool writes SARIF parsed by `sarif.ts`; results go in `static_findings`, with one `static_runs` row per tool saying whether it ran; the tools run concurrently, and a missing or failing tool is a warning, not a failure) → import graph + module grouping + centrality (`graph.ts`) → chunk + FTS5 index (+ optional embeddings; `ingest/indexing.ts` leaves test snapshots, non-default translations and generated or data files out of search (their chunks are stored with `searchable=0`, so they can still be read, grepped and exported; the FTS triggers in `migrate()` skip them) and keeps tests keyword-only; embeddings are reused by chunk text and embedding model, so re-analysis embeds only what changed) → git history index (`server/src/history/`) → cross-reference index (`refs.ts`); commits get lines added/deleted and a type from rules in `history/types.ts`, with an LLM fallback for unmatched messages (`history/classify.ts`, run alongside file summaries; types are kept across re-indexing) → LLM steps in `server/src/analyze/` (per-file summaries, insights; then the full codebase review (`agent/review.ts`) in the background, outside the job queue so other repos are not held up, while the repo status is `enriching`; reviews cannot be started while a repo is `queued`/`running`, and re-analysis is refused while a review runs; a full review is versioned by the commit it started from, or a content digest for uploads). The architecture diagram is static only (`analyze/architecture.ts`): a component tree from `ingest/hierarchy.ts` (packages → modules → directories, nested as on disk and linked by `parentId`, each file owned by its deepest component; no node has more than `MAX_CHILDREN` children: larger sibling sets are bucketed into synthetic `group` components of directories that import each other, keeping tests and tooling/docs folders apart from code), with connections stored between owning components (imports, HTTP calls matched to routes by `ingest/http.ts`, infrastructure use). The LLM only adds a readable `label` and one-line `summary` per component (`analyze/labels.ts`, shown alongside the static `name`; skipped offline). `shared/src/archView.ts` turns that tree into what is shown (collapsing components, merging their edges, flagging hub and redundant edges; `focusView()` is the drilled-in view the UI shows on double-click: one component's children plus faded context boxes for connected outside components); prompts and tools use its `defaultView()`. `analyzeDirectory()` runs the pipeline on a local directory and is what tests use.

**LLM layer** (`server/src/llm/`): `LLMProvider` interface (`provider.ts`) with Anthropic (structured output via forced tool use), OpenAI (JSON-schema, falls back to JSON mode), and `MockProvider` (offline). Provider is chosen by `LLM_PROVIDER` or whichever API key is present; with no key, the app runs fully offline on the mock. Every LLM step must have a static fallback:
- `jsonWithFallback(llm, opts)` — structured call; on failure parses `opts.heuristic()` with the same zod schema.
- `agentWithFallback(llm, opts)` — tool-use agent run (`llm/agent.ts` handles budgets and validates the final submission against a schema, sending invalid ones back to the model); on failure replays `opts.scripted` via `MockProvider`.
When adding an LLM feature, provide the heuristic/scripted path so offline mode and failure cases keep working.

**Static analysis**: findings feed the security insights, the review prompts, and the `static_findings` agent tool. The full and per-file reviews also add uncovered tool findings to their results: high and above for the full review, medium and above for a file review. These are tagged `source: 'static'` and `tool`, which are server-set; `clean()` strips them from model output. They are shown in the Static Analysis tab (`web/src/components/StaticAnalysisView.tsx`, served by `GET /repos/:id/static-findings`), with badges on the Review and Files tabs.

**Repository tab**: `history/commits.ts` has `listCommits()` (filters by type, size bucket, lines, author, path, dates, text) and `repoStats()`, served at `/repos/:id/commits` and `/repos/:id/repository/stats`; the `repository` insight category and Ask persona cover history questions.

**Agent tools** (`server/src/agent/tools.ts`, `RepoIndex`): read-only tools confined to the checkout (read_file, grep, find_definition, find_references, importer_chain, history tools, etc.). Used by the explainer (`explain.ts`), code review (`review.ts`: full codebase and per-file, stored in `reviews`), ask-the-diagram (`diagram.ts`), and Q&A (`qa/answer.ts`, retrieval in `qa/retrieve.ts`; an answer cut short by Stop or a closed connection is still saved, marked as stopped). In the web app, Ask state and the in-flight answer live in a per-repo store (`web/src/lib/chatStore.ts`), not the `Chat` component, so they survive tab switches.

**DB** (`server/src/db/index.ts`): better-sqlite3, schema is `CREATE TABLE IF NOT EXISTS` plus an additive `migrate()` that adds missing columns. New columns on existing tables must be added there too; one-off data fixes for older rows (e.g. `backfillCommitStats`) also run there, at open, not on reads. The database uses `auto_vacuum=INCREMENTAL` and `secure_delete`; `compactDb()` (after a repo delete) frees pages in small steps so it does not block requests. Flexible architecture fields go in the JSON `extra` column on `components`/`connections`.

**Routes**: `server/src/routes/api.ts` (all under `/api`, behind cookie-session auth from `auth.ts`); read queries shared with export live in `routes/queries.ts`. `createApp()` in `server/src/index.ts` is exported for supertest tests.

**Export/import** (`server/src/export/export.ts`): versioned format `codebase-questions/v1`, schema in `shared/`. Changing stored data usually means updating the export schema and import too.

## Safety constraints (keep these)

- Never execute code from analyzed repos (no installs, scripts, or hooks). `git` is run with fixed arg lists, no shell, `https://` URLs only, no symlink following; file reads stay inside the checkout.
- Uploads (`ingest/upload.ts`) never write outside the checkout: entry paths are validated, symlinks and nested `.git` folders are skipped; of the top-level `.git` only HEAD, refs and objects are kept (`isUploadGitPath` in `shared/`; never config, hooks, info/, alternates, worktrees or modules, which can make git run commands or read outside the checkout) and the server writes its own minimal config, files are written without executable bits, and size/file limits are checked before writing.
- External analysis tools (`ingest/static/tools.ts`) run with fixed argument lists and no shell, with a timeout. Their environment is minimal: no API keys or `GITHUB_TOKEN`, and HOME is a scratch directory. They never take config from the repository:
  - semgrep/opengrep use only `SEMGREP_RULES`, never `--config auto`, and run with `--disable-nosem` and `--project-root .`, so an enclosing git repo's ignores don't apply.
  - The bundled rules (`server/rules/semgrep`) are our own and MIT-licensed. Semgrep registry rules may be downloaded at run time but never copied into the repo; their license allows internal use only.
  - gitleaks uses its default rules through `GITLEAKS_CONFIG_TOML` and an empty ignore file, with `--redact` and `--ignore-gitleaks-allow`. It scans the working tree, and also the history when there is one.
  - osv-scanner runs online by default (`OSV_MODE=offline` or `off` to change it), and gets an empty server-written `--config`. Its offline databases are cached under `DATA_DIR/tool-cache`.
  - A repo-root `.gitleaksignore` or `.semgrepignore` can't be turned off by a flag. When one is present, the tool's run note says so.

  SARIF results outside the checkout are dropped, and snippets are never stored. Linters that load repository config or plugins (ESLint, pylint, RuboCop, ...) would execute repo code, so they must not be added.
- The kept `.git` is scrubbed of credentials/reflogs (`prepareCheckout` in `clone.ts`) and only read-only git commands run on it (plus the fetch/reset that updates it on re-analysis, with hooks disabled and the token passed only on the command line); it is deleted if `HISTORY_DEPTH < 0` or over `MAX_HISTORY_MB` (an uploaded history is skipped instead, since it cannot be fetched again). `GITHUB_TOKEN` must never reach disk or logs.

## Tests

`server/test/` uses vitest with `openDb(':memory:')` and `MockProvider` against `test/fixtures/sample-app` (a small multi-language fixture, excluded from test discovery). `test/fakeApi.ts` is a local Express stand-in for the Anthropic/OpenAI APIs that replays scripted text/tool-call blocks and records request bodies, used to test real providers and the agent loop without network access.
