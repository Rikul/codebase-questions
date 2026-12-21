import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

// Point DATA_DIR at a temp dir before the app modules read their config.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-refactor-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.AUTH_DISABLED = 'true';
const { Auth } = await import('../src/auth.js');
const { openDb } = await import('../src/db/index.js');
const { createApp } = await import('../src/index.js');
const { config } = await import('../src/config.js');
const { MockProvider } = await import('../src/llm/mock.js');
const { repoDir } = await import('../src/paths.js');

const savedPath = process.env.PATH;
const savedConfig = { ...config.staticAnalysis };
afterAll(() => {
  process.env.PATH = savedPath;
  Object.assign(config.staticAnalysis, savedConfig);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('re-running the refactoring scores', () => {
  it.skipIf(process.platform === 'win32')('holds off re-analysis until it is done', async () => {
    // A fake snarl that waits to be released, so the re-run is still going when re-analysis is asked for.
    const bin = path.join(tmp, 'bin');
    const started = path.join(tmp, 'started');
    const release = path.join(tmp, 'release');
    fs.mkdirSync(bin);
    const script = `#!${process.execPath}
const fs = require('fs');
if (process.argv.includes('--version')) process.exit(0);
fs.writeFileSync(${JSON.stringify(started)}, '');
const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.exit(1); } }, 20);
`;
    fs.writeFileSync(path.join(bin, 'snarl'), script, { mode: 0o755 });
    process.env.PATH = bin;
    Object.assign(config.staticAnalysis, { tools: 'snarl', snarl: true });

    const db = openDb(':memory:');
    db.prepare("INSERT INTO repos (id, name, url, status) VALUES ('r', 'r', 'upload:r', 'ready')").run();
    fs.mkdirSync(repoDir('r'), { recursive: true });
    const app = createApp(db, new MockProvider(), null, new Auth(db, crypto.randomBytes(32)));

    const rerun = request(app)
      .post('/api/repos/r/refactor')
      .then((res) => res);
    while (!fs.existsSync(started)) await new Promise((r) => setTimeout(r, 20));
    const blocked = await request(app).post('/api/repos/r/reanalyze');
    fs.writeFileSync(release, '');
    expect(blocked.status).toBe(409);
    expect((await rerun).body).toMatchObject({ status: 'failed' });
  });
});
