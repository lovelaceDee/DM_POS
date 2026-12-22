// Runs the real backup and restore scripts (deploy/*.sh) against a scratch Postgres database.
// Needs bash, pg_dump, pg_restore and psql on this machine; skipped (with a note) if they are missing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from './migrate';
import { createStore } from './onboard';
import { createSale } from './sales';
import { createProduct, NewProduct } from './products';

const have = (c: string) => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0;
const tools = ['bash', 'pg_dump', 'pg_restore', 'psql'].every(have);
if (!tools) console.warn('deploy.test.ts skipped: bash, pg_dump, pg_restore and psql are needed on PATH');

const base = process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test';
const swapDb = (db: string) => base.replace(/\/[^/?]*(\?|$)/, `/${db}$1`);
const admin = new pg.Pool({ connectionString: swapDb('postgres') });
const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const SRC = `pos_dep_src_${uid}`;
let pool: pg.Pool, dir: string; const extraDbs: string[] = [];

const run = (script: string, args: string[] = [], env: Record<string, string> = {}) => {
  const r = spawnSync('bash', [join(process.cwd(), 'deploy', script), ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? '', POS_DB_MODE: 'local', POS_DB_URL: swapDb(SRC), POS_ADMIN_URL: swapDb('postgres'), BACKUP_DIR: dir, ...env } });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
};
const backups = async () => (await readdir(dir)).filter((f) => /^pos-.*\.dump$/.test(f)).sort();
const fingerprint = async (db: string) => {
  const p = new pg.Pool({ connectionString: swapDb(db) });
  try {
    const out: Record<string, string> = {};
    for (const t of ['tenants', 'users', 'products', 'terminals', 'sales', 'sale_items', 'payments', 'stock_movements', 'audit_log'])
      out[t] = (await p.query(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x.id)), '-') AS f FROM ${t} x`)).rows[0].f;
    return out;
  } finally { await p.end(); }
};

describe.skipIf(!tools)('backup and restore scripts', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pos-backups-'));
    await admin.query(`CREATE DATABASE ${SRC}`);
    pool = new pg.Pool({ connectionString: swapDb(SRC), max: 4 });
    await migrate(pool);
    const s = await createStore(pool, { registeredName: `Dep ${uid}`, address: 'x', mode: 'basic', ownerName: 'Nena', ownerPin: '4821' });
    const bread = await createProduct(pool, s.tenantId, s.ownerId, NewProduct.parse({ name: 'Bread', priceCentavos: 11200, initialStock: 100 }));
    for (let i = 0; i < 6; i++)
      await createSale(pool, { tenantId: s.tenantId, terminalId: s.terminalId, cashierId: s.ownerId, items: [{ productId: bread.id, qty: i + 1 }], payments: [{ method: 'cash', amountCentavos: 11200 * (i + 1) }] });
  }, 60000);
  afterAll(async () => {
    await pool?.end();
    for (const d of [SRC, 'pos_restore_check', ...extraDbs]) await admin.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`).catch(() => {});
    await admin.end(); await rm(dir, { recursive: true, force: true });
  });

  it('backup saves a readable file with a checksum and a LAST_OK stamp', async () => {
    const r = run('backup.sh');
    expect(r.code, r.out).toBe(0);
    const files = await backups(); expect(files.length).toBe(1);
    expect((await stat(join(dir, files[0]))).size).toBeGreaterThan(1000);
    expect(await readFile(join(dir, files[0] + '.sha256'), 'utf8')).toMatch(/^[0-9a-f]{64}  pos-/);
    expect(await readFile(join(dir, 'LAST_OK'), 'utf8')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/m);
    expect((await readdir(dir)).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });
  it('restore-check restores into a scratch database, passes, reports counts, and removes the scratch database', async () => {
    const r = run('restore-check.sh');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/PASS/); expect(r.out).toMatch(/sales: 6/); expect(r.out).toMatch(/stores: 1/);
    expect((await admin.query(`SELECT 1 FROM pg_database WHERE datname='pos_restore_check'`)).rowCount).toBe(0);
    expect((await readdir(dir))).toContain('LAST_RESTORE_CHECK_OK');
  });
  it('a full restore gives back exactly the same data (row by row)', async () => {
    const file = join(dir, (await backups())[0]); const target = `pos_dep_tgt_${uid}`; extraDbs.push(target);
    const r = run('restore.sh', [file], { POS_RESTORE_TARGET: target, RESTORE_YES: '1' });
    expect(r.code, r.out).toBe(0);
    expect(await fingerprint(target)).toEqual(await fingerprint(SRC));
  });
  it('detects a damaged backup (checksum) and an unreadable one, and restore refuses both without touching anything', async () => {
    const good = join(dir, (await backups())[0]); const bytes = await readFile(good);
    const flipped = Buffer.from(bytes); flipped[Math.floor(flipped.length / 2)] ^= 0xff;
    const bad = join(dir, 'pos-19990101-000000-1.dump'); await writeFile(bad, flipped); await writeFile(bad + '.sha256', await readFile(good + '.sha256', 'utf8'));
    const c = run('restore-check.sh', [bad]); expect(c.code).not.toBe(0); expect(c.out).toMatch(/checksum/);
    const t = `pos_dep_never_${uid}`; extraDbs.push(t);
    const rr = run('restore.sh', [bad], { POS_RESTORE_TARGET: t, RESTORE_YES: '1' }); expect(rr.code).not.toBe(0);
    expect((await admin.query(`SELECT 1 FROM pg_database WHERE datname=$1`, [t])).rowCount).toBe(0);
    const trunc = join(dir, 'pos-19990101-000001-2.dump'); await writeFile(trunc, bytes.subarray(0, 200));
    expect(run('restore-check.sh', [trunc]).code).not.toBe(0);
    await rm(bad); await rm(bad + '.sha256'); await rm(trunc);
  });
  it('a failed backup keeps the old good ones, leaves no partial file, and does not move LAST_OK', async () => {
    const before = await readFile(join(dir, 'LAST_OK'), 'utf8'); const files = await backups();
    const r = run('backup.sh', [], { POS_DB_URL: swapDb('pos_does_not_exist') });
    expect(r.code).toBe(1); expect(r.out).toMatch(/ERROR/);
    expect(await backups()).toEqual(files); expect(await readFile(join(dir, 'LAST_OK'), 'utf8')).toBe(before);
    expect((await readdir(dir)).filter((f) => f.includes('partial'))).toEqual([]);
  });
  it('keeps only the newest N backups', async () => {
    for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 1100)); expect(run('backup.sh', [], { BACKUP_KEEP: '2' }).code).toBe(0); }
    const files = await backups(); expect(files.length).toBe(2);
    for (const f of files) expect((await readdir(dir))).toContain(f + '.sha256');
  }, 30000);
  it('restore-check catches a database whose invoice numbers do not add up', async () => {
    await pool.query(`UPDATE terminals SET last_invoice_no = last_invoice_no + 5`);
    const dir2 = await mkdtemp(join(tmpdir(), 'pos-backups2-'));
    try {
      expect(run('backup.sh', [], { BACKUP_DIR: dir2 }).code).toBe(0);
      const r = run('restore-check.sh', [], { BACKUP_DIR: dir2 });
      expect(r.code).not.toBe(0); expect(r.out).toMatch(/invoice numbers do not add up/);
    } finally { await rm(dir2, { recursive: true, force: true }); await pool.query(`UPDATE terminals SET last_invoice_no = last_invoice_no - 5`); }
  });
  // A stand-in "rclone" that records what it was asked to do and succeeds or fails on cue.
  // (The PATH is never cut down: that would also hide pg_dump on machines where it lives in a Homebrew folder.)
  const fakeRclone = async (exitCode: number) => {
    const bin = await mkdtemp(join(tmpdir(), 'pos-fakebin-')); const calls = join(bin, 'calls.log');
    await writeFile(join(bin, 'rclone'), `#!/bin/sh\necho "$@" >> "${calls}"\nexit ${exitCode}\n`, { mode: 0o755 });
    return { bin, calls };
  };
  it('offsite upload failing is reported (exit 3) without losing the local backup', async () => {
    const f = await fakeRclone(1); const before = await backups();
    try {
      const r = run('backup.sh', [], { RCLONE_REMOTE: 'nowhere:bucket', PATH: `${f.bin}:${process.env.PATH}` });
      expect(r.code, r.out).toBe(3); expect(r.out).toMatch(/offsite copy failed/i);
      expect((await backups()).length).toBeGreaterThanOrEqual(before.length); // the new local backup exists
      expect(await readFile(join(dir, 'LAST_OK'), 'utf8')).toMatch(/^\d{4}-/);
    } finally { await rm(f.bin, { recursive: true, force: true }); }
  });
  it('a working offsite upload sends the backup and its checksum, and stamps LAST_OFFSITE_OK', async () => {
    const f = await fakeRclone(0);
    try {
      const r = run('backup.sh', [], { RCLONE_REMOTE: 'r2crypt:pos-backups', PATH: `${f.bin}:${process.env.PATH}` });
      expect(r.code, r.out).toBe(0);
      const calls = (await readFile(f.calls, 'utf8')).trim().split('\n');
      expect(calls.length).toBe(2);
      expect(calls[0]).toMatch(/^copy .*pos-.*\.dump r2crypt:pos-backups$/); expect(calls[1]).toMatch(/^copy .*pos-.*\.dump\.sha256 r2crypt:pos-backups$/);
      expect(await readFile(join(dir, 'LAST_OFFSITE_OK'), 'utf8')).toMatch(/^\d{4}-/);
    } finally { await rm(f.bin, { recursive: true, force: true }); }
  });
});
