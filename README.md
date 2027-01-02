# Codebase Questions

[![Test](https://github.com/Rikul/codebase-questions/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/Rikul/codebase-questions/actions/workflows/test.yml?query=branch%3Amain)
[![Lint](https://github.com/Rikul/codebase-questions/actions/workflows/lint.yml/badge.svg?branch=main)](https://github.com/Rikul/codebase-questions/actions/workflows/lint.yml?query=branch%3Amain)
[![CodeQL](https://github.com/Rikul/codebase-questions/actions/workflows/github-code-scanning/codeql/badge.svg?branch=main)](https://github.com/Rikul/codebase-questions/actions/workflows/github-code-scanning/codeql)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Node 20+](https://img.shields.io/badge/node-20%2B-339933.svg?logo=nodedotjs&logoColor=white)](package.json)

Point the app at any Git repository, or upload a project as a ZIP or folder. It maps the code with static analysis plus an LLM and builds a searchable knowledge base that you can explore and ask questions. Without an API key it still works, using static analysis only.

- [Quick start](#quick-start-docker)
- [Configuration](#configuration)
- [Features](#features)
- [Logging in](#logging-in)
- [Local development](#local-development)
- [How it works](#how-it-works)
- [Safety](#safety)

## Quick start (Docker)

```bash
cp .env.example .env        # add ANTHROPIC_API_KEY or OPENAI_API_KEY (optional)
docker compose up -d --build
docker compose logs app | grep "Access code"
```

Open <http://localhost:3456> and enter the 16-character code.

## Configuration

All settings are environment variables, and all are optional. [`docker-compose.yml`](docker-compose.yml) lists every one with its default and a comment: uncomment a line to change it, or set it in `.env`. A value in `docker-compose.yml` wins over `.env`. Keep API keys and tokens in `.env`, which git ignores.

These are the ones you are most likely to change:

| Variable | Default | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | none | The provider is picked from whichever key is set. With neither, the app runs offline: static analysis only, and answers are assembled from search results. |
| `LLM_MODEL` | `claude-sonnet-5-5` or `gpt-5.1` | The main model; the default depends on the provider. |
| `LLM_FAST_MODEL` | same as `LLM_MODEL` | A cheaper model for the bulk per-file summaries. |
| `OPENAI_BASE_URL` | none | Any OpenAI-compatible server, such as Ollama or vLLM. If it needs no key, also set `LLM_PROVIDER=openai`. |
| `APP_PORT` | `3456` | The port on your machine (Docker Compose only). |
| `GITHUB_TOKEN` | none | Read access to private GitHub repositories. Kept out of logs, and removed from the checkout once cloning finishes. |
| `MAX_LLM_FILES` | `150` | How many of the most central files the model summarizes. The rest get static summaries. |
| `HISTORY_DEPTH` | `1000` | Commits of git history to clone (`0` = all, `-1` = none). |
| `OSV_MODE` | `online` | The dependency check sends package names and versions to osv.dev. Use `offline` to download the databases instead, or `off`. |
| `COOKIE_SECURE`, `TRUST_PROXY` | `false` | Set both to `true` behind an HTTPS reverse proxy. |

## Features

| Tab | What it shows |
|---|---|
| **Onboarding**, **API & Libraries** | Write-ups of the codebase, with links to the code and suggested questions |
| **Security** | The security write-up, and under **Tools** the findings from the built-in patterns, opengrep or semgrep, gitleaks and osv-scanner |
| **Repository** | Activity, contributors and a commit explorer |
| **Ask** | Free-form questions, answered with citations |
| **Review** | A code review of the whole codebase or of one file |
| **Refactoring** | Code health scores from snarl, and hotspots (churn × health) |
| **Code** | File explorer with explanations, a symbol list, and search |

### Explain any file, symbol or selection

In the **Code** tab, open a file to see its source with a details panel beside it. The panel answers five questions about whatever you point at:

1. **What is it?** Also when it runs and why it exists (the why needs a model).
2. **How does it fit in** with the rest of the project?
3. **How is it reached?** The Flow tab lists the call paths from HTTP routes and entry points (up to 25), following imports when nothing calls it directly.
4. **What does it contain?** Its functions, classes and variables. Click one to explain it.
5. **Who calls it, and what does it call?** Callers and callees come from a static call graph (the TypeScript type checker for JS/TS, tree-sitter for Python, Go, Java, Kotlin, Rust, Ruby, PHP, C#, C and C++), not from the model, and link to the exact lines. Clicking a caller opens the calling line and moves the panel to that caller; the browser's Back button returns to the previous file, tab and position.

Click any underlined name in the code to explain that symbol, or select a few lines and choose **Explain selection**. Links to code in the other tabs are named after the function, class or route they are about, and open it with its explanation. Explanations are cached per file version and included in exports.

### Ask

The **Ask** tab answers free-form questions. It detects the category automatically (or you pick one), streams the answer, and cites the code it is about.

The model investigates instead of guessing: it reads files, searches, follows references and call paths, and looks through the git history with read-only tools confined to the repository. A live trace shows each step, such as "Reading src/app.ts:1-120". How code connects is computed statically, not by the model, and every edge in the call graph says how it was resolved (`typed`, `import`, `member`, `local`, `external`, or `name-only` when it is only a guess by name). Without an API key, a scripted investigation calls the same tools.

### History: when was this created or changed?

The app keeps a bounded git history (`HISTORY_DEPTH`, 1000 commits by default) and can answer history questions for any file, function, class, variable or selection:

- **Files** show when and by whom they were last changed in the header. The details panel's History tab has the creation date, commit count and a timeline (follows renames, with +/− counts and authors).
- **Functions and classes** are tracked through their current line range with `git log -L`, so you see the commit that **introduced** them and every later change with a diff excerpt. **Variables** are found with git's pickaxe (`-S`), which gives the commit where the name first appeared. **Selections** use blame plus line history.
- **Blame** puts a gutter next to the code (author initials and age, tinted by recency). Click it to open the commit.
- **Commit viewer** shows the message, changed files and a colored diff, with **Explain this change**.
- **The model uses history tools too:** `file_history`, `symbol_history`, `blame`, `commit_details` and `search_history`. It explains *why* something changed by reading the key commits. Ask "when was login added?" or "who changed the auth flow?"; offline, these are answered straight from git.
- Onboarding gets a **Project history & hotspots** section (most-changed files, top contributors, recent changes).

If history is truncated (shallow clone), creation dates are shown as "on or before". Exports include file timelines; symbol history, blame and diffs need re-analysis after import, because `.git` isn't exported. The kept `.git` has its credentials and reflogs removed, and only read-only git commands are run on it.

### Repository tab

- **At a glance.** Files, lines, languages, commits, contributors and a commits-per-month chart (click a month to list its commits).
- **Overview.** A pre-written "Repository & history" write-up: activity over time, contributors, how the codebase evolved, hotspots and recent changes, with suggested questions.
- **Commit explorer.** Filter commits by type (feat, fix, refactor, chore, docs, test, other), by size (XS–XL buckets or a min/max of lines changed), by author or by text, and open any commit's diff. Types come from conventional-commit prefixes and keyword rules; with a model configured, commits the rules can't place are classified in cheap batches during analysis.
- **Ask about the repository.** A *Repository* category in Ask answers history questions with a `list_commits` tool plus the file and commit history tools.

### Upload a ZIP or folder

No Git URL? On the home page, **ZIP file** takes a `.zip` (a GitHub *Download ZIP* works), and **Folder** picks a folder from your computer. Nothing is sent until you press **Analyze**.

- **What is left out.** Folder uploads skip `node_modules`, build output, binaries and whatever the folder's root `.gitignore` excludes, before anything is sent.
- **Git history.** Include the project's `.git` folder to get its history; a GitHub *Download ZIP* has none. Only `HEAD`, refs and objects are kept. The uploaded config, hooks and the rest are dropped, because they can make git run commands. History that is incomplete or over `MAX_HISTORY_MB` is dropped with a warning, and nested `.git` folders (submodules) are always dropped.
- **Limits.** `MAX_UPLOAD_MB` for the upload, `MAX_REPO_MB` for the extracted source, and only the first `MAX_REPO_FILES` files are analyzed.

### Export and import

**Export knowledge base**, in a project's menu, downloads `<repo>-<date>.codebase.json`. The file is versioned (`codebase-questions/v1`) and contains the insights, file summaries, the import graph, suggested questions and chat history. **Export with source code** also includes the indexed code, so the code viewer and search keep working after import.

**Import JSON** on the home page loads such a file into any instance.

## Logging in

- On every start, the server prints a **one-time code** like `7GPV-B2AF-ZK5R-PWGG`. Using it signs that browser in for 30 days (`SESSION_DAYS`), and the code cannot be used again.
- To sign in on another device, use **Add device** in the top bar to get a new code. If you are locked out, run:

  ```bash
  docker compose exec app node server/dist/cli/new-code.js   # without Docker: npm run new-code
  ```

- A new code replaces any unused one. Existing sessions stay valid.
- Only a SHA-256 hash of each code is stored, and five wrong attempts lock that IP address out for 15 minutes.

## Local development

Requires Node 20+ and git.

```bash
npm install
npm run dev        # API on :3000, web on :5173 (proxied)
npm test           # server tests
npm run typecheck
npm run lint       # ESLint; npm run lint:fix applies fixes
npm run format     # Prettier; npm run format:check verifies
npm run build && npm start
```

Only Docker Compose reads `.env`. To use it here, load it into your shell first (quote any value that has spaces or characters such as `&` or `$`):

```bash
set -a; . ./.env; set +a
```

The static analysis tools are in the Docker image. Outside Docker, each one is used if it is on your `PATH` and skipped otherwise.

## How it works

```
clone, or fetch into the existing checkout on re-analysis (https only, bounded history), or extract an uploaded ZIP/folder → scan (.gitignore, skip binaries/vendored)
  → parse: definitions and imports with real parsers (TypeScript compiler, tree-sitter; regex for other languages),
    routes, env vars, security + infra signals, manifests
  → import graph (relative imports, tsconfig paths, workspace packages) → references and calls resolved
    (type checker for JS/TS; import bindings, receivers and class hierarchy elsewhere) → module grouping → chunk + FTS5 index (+ embeddings)
  → git history index (commits, per-file changes, renames)
  → LLM: per-file summaries (batched, cached by content hash)
  → LLM: per-category insights + suggested questions (results open here)
  → static architecture: package/module/directory tree, imports, HTTP calls matched to routes, infrastructure use
  → LLM, in the background: a full codebase review
  → SQLite knowledge base (+ symbol ranges and the call graph for the agent's tools)
```

- `server/` contains the Express 5 API, the ingestion pipeline (`src/ingest`), the analysis steps (`src/analyze`), retrieval and answering (`src/qa`), auth, and export/import. It uses SQLite via better-sqlite3 in a single file under `DATA_DIR`.
- `server/src/agent/` holds the inspection tools (`tools.ts`), the file/symbol explainer (`explain.ts`) and code review (`review.ts`). `server/src/ingest/code/` parses code (TypeScript compiler API, tree-sitter), `server/src/ingest/refs.ts` resolves every use to its definition (call sites, enclosing symbol, resolved target, confidence), and `server/src/agent/callgraph.ts` answers call graph, path and flow queries over it.
- `server/src/llm/` holds the provider interface plus Anthropic (structured output via forced tool use), OpenAI (JSON-schema output) and an offline mock. Each provider also has a `runAgent` tool-use loop (`server/src/llm/agent.ts` handles budgets and submission validation). Every LLM step has a static-analysis fallback, so one failed call never fails the whole analysis.
- `web/` is a React + Vite app: Shiki for code highlighting, and react-markdown for insights and answers.
- `shared/` holds the types and zod schemas used by both sides, including the export format.

### Analysis logs

Analysis writes timestamped JSON logs to stdout/stderr. In Docker, use
`docker compose logs -f app`; with `npm run dev` or `npm start`, watch the terminal.
Filter by `jobId` or `repoId` to follow an analysis. Stage transitions include elapsed
milliseconds; model calls report their operation (such as `insights_security`),
request ID, provider, configured main model, fast-model selection, duration, and
success or fallback. Application-level retries report attempt counts and delays;
SDK-internal retries are not individually logged. Validation failures report every
rejected field path, issue code, and expected type or allowed enum values. Prompts,
model responses, source contents, credential objects, and SDK error bodies are
excluded. Existing historical warnings are not retroactively written to logs.

## Safety

The app never executes code from analyzed repositories: it does not install dependencies or run scripts or hooks.

- **Clones** run `git` with a fixed argument list and no shell, accept only `https://` URLs, and do not follow symlinks. The kept `.git` has its credentials and reflogs removed.
- **Uploads** are extracted without symlinks, absolute or `..` paths, or executable bits, within size and file-count limits checked before anything is written.
- **File reads** are confined to the checkout.
- **Analysis tools** never get API keys or `GITHUB_TOKEN`, and never take configuration from the analyzed repository.

With an API key set, parts of the analyzed code are sent to that model provider.

## License

Apache License 2.0. See [LICENSE](LICENSE).
