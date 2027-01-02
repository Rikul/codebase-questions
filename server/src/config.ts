import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export type ProviderName = 'anthropic' | 'openai' | 'mock';

function pickProvider(): ProviderName {
  const explicit = process.env.LLM_PROVIDER?.toLowerCase();
  if (explicit === 'anthropic' || explicit === 'openai' || explicit === 'mock') return explicit;
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return 'mock';
}

/** The semgrep rules shipped with the app: server/rules/semgrep, found from src/ (dev) or dist/ (build). */
export const BUNDLED_SEMGREP_RULES = (() => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '../rules/semgrep'), path.resolve(here, '../../rules/semgrep')];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
})();

/**
 * SEMGREP_RULES: comma-separated rule sources for semgrep/opengrep, by default the bundled rules
 * plus semgrep's maintained p/default ruleset (downloaded from semgrep.dev at run time).
 * 'bundled' names the bundled rules; 'none' turns semgrep off. 'auto' is never used: it uploads
 * project details to choose rules.
 */
export function parseSemgrepRules(value: string | undefined): string[] {
  const raw = (value ?? 'bundled,p/default').trim();
  if (!raw || /^(none|off|false)$/i.test(raw)) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== 'auto')
    .map((s) => (s.toLowerCase() === 'bundled' ? BUNDLED_SEMGREP_RULES : s));
}

const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));

export const config = {
  port: num('PORT', 3000),
  host: process.env.HOST ?? '0.0.0.0',
  dataDir,
  dbPath: path.join(dataDir, 'codebase.db'),
  reposDir: path.join(dataDir, 'repos'),
  llm: {
    provider: pickProvider(),
    model: process.env.LLM_MODEL || undefined,
    /** Cheaper model for bulk per-file summaries. Defaults to the main model. */
    fastModel: process.env.LLM_FAST_MODEL || undefined,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || undefined,
    openaiApiKey: process.env.OPENAI_API_KEY,
    openaiBaseUrl: process.env.OPENAI_BASE_URL || undefined,
    concurrency: num('LLM_CONCURRENCY', 4),
    /**
     * Cap on every call's output token limit (the limits themselves are in llm/limits.ts). A model
     * whose own maximum is lower is found out from the API's error and used from then on.
     */
    maxOutputTokens: num('LLM_MAX_OUTPUT_TOKENS', 64_000),
  },
  embeddings: {
    /** 'openai' | 'none'. Defaults to openai when an OpenAI key is present. */
    provider: (process.env.EMBEDDING_PROVIDER ?? (process.env.OPENAI_API_KEY ? 'openai' : 'none')).toLowerCase(),
    model: process.env.EMBEDDING_MODEL ?? 'text-embedding-3-small',
  },
  code: {
    /** Most JS/TS files whose references the TypeScript type checker resolves; larger projects resolve by imports and names. */
    tsMaxFiles: num('TS_CHECKER_MAX_FILES', 6000),
    /** Time budget for type-checked resolution, in ms. */
    tsBudgetMs: num('TS_CHECKER_BUDGET_MS', 180_000),
  },
  ingest: {
    githubToken: process.env.GITHUB_TOKEN || process.env.GIT_TOKEN || undefined,
    maxLlmFiles: num('MAX_LLM_FILES', 150),
    maxFileBytes: num('MAX_FILE_BYTES', 400_000),
    maxRepoFiles: num('MAX_REPO_FILES', 20_000),
    maxRepoMb: num('MAX_REPO_MB', 500),
    /** Max size of an uploaded ZIP or folder (the request body). */
    maxUploadMb: num('MAX_UPLOAD_MB', 200),
    /** Max size of the retained .git history; larger histories are dropped (analysis continues without history). */
    maxHistoryMb: num('MAX_HISTORY_MB', 500),
    cloneTimeoutMs: num('CLONE_TIMEOUT_MS', 5 * 60_000),
    /** Commits of git history to keep: 0 = full history, -1 = none (shallow snapshot only). */
    historyDepth: num('HISTORY_DEPTH', 1000),
    /** Max commits indexed for file timelines. */
    historyIndexCommits: num('HISTORY_INDEX_COMMITS', 5000),
    /**
     * "Pull latest" with at most this many changed files (added, modified or deleted) keeps the
     * diagram labels, insights and code review of the previous analysis instead of redoing them.
     */
    incrementalMaxChangedFiles: num('INCREMENTAL_MAX_CHANGED_FILES', 20),
  },
  staticAnalysis: {
    /**
     * Which external tools to run: 'auto' (every supported tool found on PATH), 'none', or a comma
     * list (semgrep, opengrep, gitleaks, osv-scanner, snarl). The built-in pattern scan always runs.
     */
    tools: (process.env.STATIC_TOOLS ?? 'auto').trim().toLowerCase(),
    timeoutMs: num('STATIC_TOOL_TIMEOUT_MS', 3 * 60_000),
    /** SNARL=off turns off the code health scores (the Refactoring tab). */
    snarl: (process.env.SNARL ?? '').trim().toLowerCase() !== 'off',
    /** snarl's parser grammars, downloaded on first use (the Docker image ships them). */
    snarlCacheDir: process.env.SNARL_CACHE_DIR || path.join(dataDir, 'tool-cache', 'snarl'),
    /** Rule sources for semgrep/opengrep (see parseSemgrepRules). The repo's own config is never used. */
    semgrepRules: parseSemgrepRules(process.env.SEMGREP_RULES),
    /** Rules for gitleaks (a .toml file). Defaults to gitleaks' built-in rules, never the repo's .gitleaks.toml. */
    gitleaksConfig: process.env.GITLEAKS_CONFIG || undefined,
    /**
     * osv-scanner: 'online' (default; sends package names and versions to osv.dev), 'offline'
     * (downloads the vulnerability databases, sends nothing), or 'off'.
     */
    osvMode: (['off', 'offline', 'online'].includes((process.env.OSV_MODE ?? '').toLowerCase()) ? process.env.OSV_MODE!.toLowerCase() : 'online') as
      'off' | 'offline' | 'online',
    /** Max findings kept per tool. */
    maxFindings: num('STATIC_MAX_FINDINGS', 500),
    /** Caches kept between runs (osv-scanner's offline vulnerability databases). */
    cacheDir: path.join(dataDir, 'tool-cache'),
  },
  auth: {
    /** Set AUTH_DISABLED=true only for local development behind a trusted network. */
    disabled: process.env.AUTH_DISABLED === 'true',
    sessionDays: num('SESSION_DAYS', 30),
    secureCookie: process.env.COOKIE_SECURE === 'true',
  },
};
