import { describe, it, expect, afterEach } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { registerHealth } from './health';
import { registerAuth } from './auth';

const ok = { query: async () => ({ rows: [{}] }) } as any;
const down = { query: async () => { throw new Error('connection refused'); } } as any;
const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }); });
const tmp = async () => { const d = await mkdtemp(join(tmpdir(), 'pos-health-')); dirs.push(d); return d; };

describe('/health', () => {
  it('says ok with version and uptime, and works without logging in', async () => {
    let t = 1_000_000; const app = Fastify(); registerAuth(app, ok);
    registerHealth(app, ok, { version: '9.9.9', now: () => t });
    t += 5400;
    const r = await app.inject({ method: 'GET', url: '/health' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, db: true, version: '9.9.9', uptimeSeconds: 5, lastBackupAt: null });
  });
  it('returns 503 when the database cannot be reached, so a monitor notices', async () => {
    const app = Fastify(); registerAuth(app, ok); registerHealth(app, down, { version: '1.0.0' });
    const r = await app.inject({ method: 'GET', url: '/health' });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ ok: false, db: false, version: '1.0.0' });
    expect(r.body).not.toMatch(/refused/); // never leak error details
  });
  it('shows when the last backup finished, and ignores a missing or garbled file', async () => {
    const dir = await tmp(); const app = Fastify(); registerAuth(app, ok); registerHealth(app, ok, { version: '1', backupDir: dir });
    expect((await app.inject({ url: '/health' })).json().lastBackupAt).toBeNull();
    await writeFile(join(dir, 'LAST_OK'), '2026-12-22T02:00:05+08:00\n');
    expect((await app.inject({ url: '/health' })).json().lastBackupAt).toBe('2026-12-21T18:00:05.000Z');
    await writeFile(join(dir, 'LAST_OK'), 'not a date');
    expect((await app.inject({ url: '/health' })).json().lastBackupAt).toBeNull();
  });
});

describe('production safety', () => {
  const load = (env: Record<string, string>) => execFileSync(process.execPath, ['--import', 'tsx', '-e', "import('./src/auth.ts').then(() => console.log('LOADED'))"],
    { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  it('refuses to start in production without a proper POS_SECRET', () => {
    expect(() => load({ NODE_ENV: 'production' })).toThrow(/POS_SECRET/);
    expect(() => load({ NODE_ENV: 'production', POS_SECRET: 'short' })).toThrow(/POS_SECRET/);
    expect(load({ NODE_ENV: 'production', POS_SECRET: 'x'.repeat(32) })).toContain('LOADED');
    expect(load({ NODE_ENV: 'test' })).toContain('LOADED');
  });
  it('can switch the Secure cookie flag off for plain-HTTP store networks', async () => {
    const cookie = (env: Record<string, string>) => execFileSync(process.execPath, ['--import', 'tsx', '-e', `
      import('./src/auth.ts').then(async (a) => { const app = (await import('fastify')).default(); a.registerAuth(app, { query: async (sql) => ({ rows: sql.includes('FROM users') ? [{ id: 'u', name: 'N', role: 'owner', pin_hash: a.hashPin('4821'), active: true }] : [], rowCount: 1 }) });
      const r = await app.inject({ method: 'POST', url: '/login', payload: { tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pin: '4821' } });
      console.log('SETCOOKIE=' + r.headers['set-cookie']); });`],
      { env: { PATH: process.env.PATH!, POS_SECRET: 'x'.repeat(32), ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(cookie({ NODE_ENV: 'production' })).toMatch(/SETCOOKIE=.*; Secure/);
    expect(cookie({ NODE_ENV: 'production', POS_COOKIE_SECURE: 'false' })).not.toMatch(/; Secure/);
    expect(cookie({ NODE_ENV: 'test', POS_COOKIE_SECURE: 'true' })).toMatch(/; Secure/);
    expect(cookie({ NODE_ENV: 'test' })).not.toMatch(/; Secure/);
  });
});
