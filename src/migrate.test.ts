// Integration test: needs a Postgres where the test user may CREATE DATABASE (a normal local setup does).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { mkdtemp, writeFile, rm, cp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from './migrate';

const base = process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test';
const adminUrl = base.replace(/\/[^/?]*(\?|$)/, '/postgres$1');
const admin = new pg.Pool({ connectionString: adminUrl });
const made: string[] = []; const pools: pg.Pool[] = []; const dirs: string[] = [];
async function freshDb() {
  const name = `pos_migtest_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  await admin.query(`CREATE DATABASE ${name}`); made.push(name);
  const pool = new pg.Pool({ connectionString: base.replace(/\/[^/?]*(\?|$)/, `/${name}$1`), max: 8 }); pools.push(pool);
  return pool;
}
const exists = async (p: pg.Pool, t: string) => (await p.query(`SELECT to_regclass($1) AS t`, [t])).rows[0].t !== null;
async function migrationsCopy(extra: Record<string, string> = {}) {
  const d = await mkdtemp(join(tmpdir(), 'pos-mig-')); dirs.push(d);
  await cp(new URL('../db/migrations', import.meta.url).pathname, d, { recursive: true });
  for (const [n, sql] of Object.entries(extra)) await writeFile(join(d, n), sql);
  return d;
}
afterAll(async () => {
  for (const p of pools) await p.end();
  for (const n of made) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`);
  await admin.end();
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe('migrate', () => {
  it('builds a new empty database from schema.sql and records the migrations it already contains', async () => {
    const p = await freshDb(); const log: string[] = [];
    const r = await migrate(p, { log: (m) => log.push(m) });
    expect(r.applied).toEqual(['schema.sql']);
    for (const t of ['tenants', 'sales', 'refunds', 'day_closes']) expect(await exists(p, t)).toBe(true);
    expect((await p.query(`SELECT 1 FROM information_schema.columns WHERE table_name='products' AND column_name='reorder_level'`)).rowCount).toBe(1);
    const files = (await readdir(new URL('../db/migrations', import.meta.url).pathname)).filter((f) => f.endsWith('.sql')).sort();
    expect((await p.query(`SELECT name FROM schema_migrations ORDER BY name`)).rows.map((x) => x.name)).toEqual(files);
    expect((await migrate(p)).applied).toEqual([]); // second run does nothing
  });
  it('applies only newer migrations, once each, in order', async () => {
    const p = await freshDb(); await migrate(p);
    const dir = await migrationsCopy({ '900_a.sql': 'CREATE TABLE zz_a (id int);', '901_b.sql': 'CREATE TABLE zz_b (id int); INSERT INTO zz_a SELECT 1;' });
    const r = await migrate(p, { migrationsDir: dir });
    expect(r.applied).toEqual(['900_a.sql', '901_b.sql']);
    expect((await p.query(`SELECT count(*)::int c FROM zz_a`)).rows[0].c).toBe(1);
    expect((await migrate(p, { migrationsDir: dir })).applied).toEqual([]);
  });
  it('a failing migration is undone completely, recorded as not applied, and stops the ones after it', async () => {
    const p = await freshDb(); await migrate(p);
    const dir = await migrationsCopy({ '910_bad.sql': 'CREATE TABLE zz_half (id int); SELECT 1/0;', '911_after.sql': 'CREATE TABLE zz_after (id int);' });
    await expect(migrate(p, { migrationsDir: dir })).rejects.toThrow(/910_bad\.sql failed and was undone/);
    expect(await exists(p, 'zz_half')).toBe(false); expect(await exists(p, 'zz_after')).toBe(false);
    expect((await p.query(`SELECT count(*)::int c FROM schema_migrations WHERE name >= '910'`)).rows[0].c).toBe(0);
  });
  it('refuses an existing hand-made database unless told to baseline it, and baselining changes no data', async () => {
    const p = await freshDb();
    await p.query(await (await import('node:fs/promises')).readFile(new URL('../db/schema.sql', import.meta.url), 'utf8')); // as if set up by hand
    await p.query(`INSERT INTO tenants (registered_name,tin,address) VALUES ('Hand made','1','x')`);
    await expect(migrate(p)).rejects.toThrow(/--baseline/);
    expect((await p.query(`SELECT count(*)::int c FROM schema_migrations`)).rows[0].c).toBe(0);
    const r = await migrate(p, { baseline: true });
    expect(r.baselined).toBeGreaterThan(0);
    expect((await p.query(`SELECT count(*)::int c FROM tenants`)).rows[0].c).toBe(1);
    expect((await migrate(p)).applied).toEqual([]);
  });
  it('four machines migrating the same new database at the same moment: no error, applied once', async () => {
    const p = await freshDb();
    const dir = await migrationsCopy({ '920_once.sql': 'CREATE TABLE zz_once (id int);' });
    const res = await Promise.all(Array.from({ length: 4 }, () => migrate(p, { migrationsDir: dir })));
    expect(res.flatMap((r) => r.applied).filter((x) => x === 'schema.sql').length).toBe(1);
    expect(res.flatMap((r) => r.applied).filter((x) => x === '920_once.sql').length).toBe(1);
    expect(await exists(p, 'zz_once')).toBe(true);
  });
});
