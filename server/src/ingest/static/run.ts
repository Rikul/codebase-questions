import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Find an executable on PATH (no shell, no `which`). */
export function findBinary(name: string, envPath = process.env.PATH ?? ''): string | null {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isFile()) {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      }
    } catch {
      /* not here */
    }
  }
  return null;
}

/** Variables passed through to tools: locale, temp dir, and proxy / CA settings (for downloads). */
const PASS_ENV = /^(PATH|LANG|LC_ALL|TMPDIR|TZ|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|NODE_EXTRA_CA_CERTS)$/;

/**
 * A minimal environment for an analysis tool: nothing from the server's own configuration (API
 * keys, GITHUB_TOKEN, DATA_DIR) reaches it, and HOME points at a scratch directory so the tool
 * reads no user-level config and writes its caches there.
 */
export function toolEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && PASS_ENV.test(k)) env[k] = v;
  return { ...env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), GIT_TERMINAL_PROMPT: '0', ...extra };
}

export interface ToolResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a tool with a fixed argument list (no shell). A non-zero exit is returned, not thrown:
 * these tools exit non-zero to say they found something. Timeouts and spawn failures throw.
 */
export function runTool(bin: string, args: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number; maxBuffer?: number }): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    // Our own timer, so a timeout can be told apart from a crash or an outside kill.
    let timedOut = false;
    const child = execFile(bin, args, { cwd: opts.cwd, env: opts.env, maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      clearTimeout(timer);
      const e = err as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: unknown }) | null;
      if (!e) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
      if (timedOut) return reject(new Error(`timed out after ${Math.round(opts.timeoutMs / 1000)}s`));
      if (e.signal) return reject(new Error(`killed by signal ${String(e.signal)}`));
      if (typeof e.code === 'number') return resolve({ code: e.code, stdout: String(stdout), stderr: String(stderr) });
      reject(new Error(e.code === 'ENOENT' ? 'not installed' : e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output too large' : 'could not be started'));
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
  });
}

/** A scratch directory for one tool run (HOME, report files), removed by `dispose`. */
export function scratchDir(): { dir: string; dispose: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-static-'));
  return { dir, dispose: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** The first version-like token in a tool's `--version` output. */
export function parseVersion(text: string): string | null {
  return /\bv?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?)\b/.exec(text)?.[1] ?? null;
}
