import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Find an executable on PATH (no shell, no `which`). */
export function findBinary(name: string, envPath = process.env.PATH ?? ''): string | null {
  // On Windows the binaries carry an extension (gitleaks.exe), listed in PATHEXT.
  const exts =
    process.platform === 'win32'
      ? [
          '',
          ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT')
            .split(';')
            .filter(Boolean)
            .map((e) => e.toLowerCase()),
        ]
      : [''];
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      try {
        if (fs.statSync(full).isFile()) {
          if (process.platform !== 'win32') fs.accessSync(full, fs.constants.X_OK);
          return full;
        }
      } catch {
        /* not here */
      }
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
export function runTool(
  bin: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; maxBuffer?: number },
): Promise<ToolResult> {
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    // Its own process group, so a timeout can stop everything the tool started (semgrep workers, git).
    const detached = process.platform !== 'win32';
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached, shell: false });
    } catch {
      return reject(new Error('could not be started'));
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let why: string | null = null;
    const killTree = () => {
      try {
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBuffer) {
        why ??= 'output too large';
        killTree();
        return;
      }
      into.push(chunk);
    };
    child.stdout!.on('data', collect(out));
    child.stderr!.on('data', collect(err));
    // Our own timer, so a timeout can be told apart from a crash or an outside kill.
    const timer = setTimeout(() => {
      why ??= `timed out after ${Math.round(opts.timeoutMs / 1000)}s`;
      killTree();
    }, opts.timeoutMs);
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? 'not installed' : 'could not be started'));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // Anything the tool left behind in its group goes too.
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* group already gone */
        }
      }
      if (why) return reject(new Error(why));
      if (signal) return reject(new Error(`killed by signal ${signal}`));
      resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/** A scratch directory for one tool run (HOME, report files), removed by `dispose`. */
export function scratchDir(): { dir: string; dispose: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-static-'));
  // toolEnv points XDG_CONFIG_HOME/XDG_CACHE_HOME here; opengrep exits at startup if they are missing.
  for (const sub of ['.config', '.cache']) fs.mkdirSync(path.join(dir, sub));
  return { dir, dispose: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** The first version-like token in a tool's `--version` output. */
export function parseVersion(text: string): string | null {
  return /\bv?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?)\b/.exec(text)?.[1] ?? null;
}
