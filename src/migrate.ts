import type { Pool } from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Keeps a store machine's database up to date as the software is updated.
//  - New, empty database: loads db/schema.sql, then any newer migration files.
//  - Database already tracked: applies only the migration files not yet applied, in order, one transaction each.
//  - Existing database that was set up by hand (not tracked): refuses to guess. Run once with baseline=true after checking
//    every file in db/migrations has been applied to it.
// db/schema.sql ends with a line "-- includes-migrations-through: <file>" saying which migrations it already contains.

export type MigrateOptions = { migrationsDir?: string; schemaFile?: string; baseline?: boolean; log?: (m: string) => void };
const DEFAULT_DIR = new URL('../db/migrations', import.meta.url).pathname;
const DEFAULT_SCHEMA = new URL('../db/schema.sql', import.meta.url).pathname;

export async function migrate(pool: Pool, o: MigrateOptions = {}) {
  const dir = o.migrationsDir ?? DEFAULT_DIR, schemaFile = o.schemaFile ?? DEFAULT_SCHEMA, log = o.log ?? (() => {});
  const files = (await readdir(dir)).filter((f) => /^\d+.*\.sql$/.test(f)).sort();
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext('pos-migrate'))`);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query(`SELECT name FROM schema_migrations`)).rows.map((r) => r.name as string));
    const mark = (name: string) => client.query(`INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, [name]);

    if (done.size === 0) {
      const hasStore = (await client.query(`SELECT to_regclass('public.tenants') AS t`)).rows[0].t !== null;
      if (!hasStore) {
        const sql = await readFile(schemaFile, 'utf8');
        const through = [...sql.matchAll(/^-- includes-migrations-through:\s*(\S+)\s*$/gm)].pop()?.[1];
        if (!through) throw new Error('db/schema.sql has no "-- includes-migrations-through:" line');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          for (const f of files.filter((f) => f <= through)) { await mark(f); done.add(f); }
          await client.query('COMMIT');
        } catch (e) { await client.query('ROLLBACK'); throw e; }
        log(`New database created from db/schema.sql (includes migrations through ${through}).`);
        applied.push('schema.sql');
      } else if (o.baseline) {
        for (const f of files) { await mark(f); done.add(f); }
        log(`Baseline recorded: ${files.length} migration(s) marked as already applied. Nothing was changed in your data.`);
        return { applied, baselined: files.length };
      } else {
        throw new Error('This database already has stores in it but is not tracked for updates yet. '
          + 'Check that every file in db/migrations has been applied to it, then run: npm run migrate -- --baseline');
      }
    }
    for (const f of files.filter((f) => !done.has(f))) {
      const sql = await readFile(join(dir, f), 'utf8');
      await client.query('BEGIN');
      try { await client.query(sql); await mark(f); await client.query('COMMIT'); }
      catch (e) { await client.query('ROLLBACK'); throw new Error(`Migration ${f} failed and was undone: ${(e as Error).message}`); }
      log(`Applied ${f}`); applied.push(f);
    }
    if (!applied.length) log('Database is up to date.');
    return { applied, baselined: 0 };
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtext('pos-migrate'))`).catch(() => {});
    client.release();
  }
}
