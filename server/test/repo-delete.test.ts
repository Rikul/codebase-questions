import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

// Config is read when the app modules load, so set it before importing them.
process.env.DATA_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cq-delete-')), 'data');
process.env.AUTH_DISABLED = 'true';
const { Auth } = await import('../src/auth.js');
const { openDb } = await import('../src/db/index.js');
const { createApp } = await import('../src/index.js');
const { MockProvider } = await import('../src/llm/mock.js');
const { repoDir } = await import('../src/paths.js');

describe('DELETE /repos/:id', () => {
  const db = openDb(':memory:');
  const app = createApp(db, new MockProvider(), null, new Auth(db, crypto.randomBytes(32)));
  const repo = (id: string, status: string) => {
    db.prepare(`INSERT INTO repos (id, name, url, status) VALUES (?, ?, 'https://github.com/a/b', ?)`).run(id, id, status);
    fs.mkdirSync(repoDir(id), { recursive: true });
  };

  it.each(['running', 'enriching'])('refuses while the repo is %s, keeping the row and checkout', async (status) => {
    repo(`busy-${status}`, status);
    await request(app).delete(`/api/repos/busy-${status}`).expect(409);
    expect(db.prepare('SELECT id FROM repos WHERE id=?').get(`busy-${status}`)).toBeTruthy();
    expect(fs.existsSync(repoDir(`busy-${status}`))).toBe(true);
  });

  it.each(['ready', 'failed', 'queued'])('removes a repo that is %s, with its checkout', async (status) => {
    repo(`idle-${status}`, status);
    await request(app).delete(`/api/repos/idle-${status}`).expect(200);
    expect(db.prepare('SELECT id FROM repos WHERE id=?').get(`idle-${status}`)).toBeUndefined();
    expect(fs.existsSync(repoDir(`idle-${status}`))).toBe(false);
  });
});
