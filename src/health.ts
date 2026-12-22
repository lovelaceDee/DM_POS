import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';

// GET /health is public (no login) so a monitor or a person can check the store machine.
// It must never reveal store data: only "is it working", the software version, and when the last backup finished.
export function registerHealth(app: FastifyInstance, pool: Pick<Pool, 'query'>, opts: { version: string; backupDir?: string; now?: () => number }) {
  const now = opts.now ?? Date.now;
  const started = now();
  app.get('/health', async (_req, reply) => {
    try { await pool.query('SELECT 1'); }
    catch { return reply.code(503).send({ ok: false, db: false, version: opts.version }); }
    let lastBackupAt: string | null = null;
    if (opts.backupDir) {
      try {
        const t = new Date((await readFile(join(opts.backupDir, 'LAST_OK'), 'utf8')).trim());
        if (!Number.isNaN(t.getTime())) lastBackupAt = t.toISOString();
      } catch { /* no backup yet, or folder not mounted */ }
    }
    return { ok: true, db: true, version: opts.version, uptimeSeconds: Math.round((now() - started) / 1000), lastBackupAt };
  });
}
