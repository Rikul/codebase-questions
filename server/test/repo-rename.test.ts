import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_REPO_NAME } from '@cq/shared';

// Config is read when the app modules load, so set it before importing them.
process.env.DATA_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cq-rename-')), 'data');
process.env.AUTH_DISABLED = 'true';
const { Auth } = await import('../src/auth.js');
const { openDb } = await import('../src/db/index.js');
const { createApp } = await import('../src/index.js');
const { MockProvider } = await import('../src/llm/mock.js');

describe('PATCH /repos/:id', () => {
  const db = openDb(':memory:');
  const app = createApp(db, new MockProvider(), null, new Auth(db, crypto.randomBytes(32)));
  const rename = (name: unknown, id = 'r1') => request(app).patch(`/api/repos/${id}`).send({ name });
  beforeEach(() => {
    db.prepare('DELETE FROM repos').run();
    db.prepare(
      `INSERT INTO repos (id, name, url, status, updated_at) VALUES ('r1', '0999328', 'upload:0999328.zip', 'ready', '2026-01-01 00:00:00'), ('r2', 'other', 'https://github.com/a/b', 'ready', '2026-01-01 00:00:00')`,
    ).run();
  });

  it('changes only the name, and only of that repo', async () => {
    const before = (await request(app).get('/api/repos/r1').expect(200)).body;
    const res = await rename('Billing service (café)').expect(200);
    expect(res.body).toEqual({ ...before, name: 'Billing service (café)' });
    expect((await request(app).get('/api/repos/r1')).body).toEqual(res.body);
    expect((await request(app).get('/api/repos/r2')).body.name).toBe('other');
  });

  it('keeps the name on one line', async () => {
    expect((await rename('  Billing\n\tservice\u0000 ').expect(200)).body.name).toBe('Billing service');
  });

  it.each([
    ['empty', ''],
    ['blank', ' \n '],
    ['too long', 'x'.repeat(MAX_REPO_NAME + 1)],
    ['not a string', 5],
    ['missing', undefined],
  ])('refuses a name that is %s', async (_why, name) => {
    expect((await rename(name).expect(400)).body.error).toMatch(/name/i);
    expect((await request(app).get('/api/repos/r1')).body.name).toBe('0999328');
  });

  it('is a 404 for an unknown repo', async () => {
    await rename('x', 'nope').expect(404);
  });

  it('still exports under a name that is not plain ASCII', async () => {
    await rename('請求 "service"').expect(200);
    const res = await request(app).get('/api/repos/r1/export').expect(200);
    expect(res.body.repo.name).toBe('請求 "service"');
  });
});
