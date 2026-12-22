// Brings the database up to date. Safe to run any time; it only applies what is missing.
//   npm run migrate
//   npm run migrate -- --baseline     (once, for a database that was set up by hand and already has every migration)
import { pool } from '../src/db.js';
import { migrate } from '../src/migrate.js';

try {
  await migrate(pool, { baseline: process.argv.includes('--baseline'), log: (m) => console.log(m) });
} catch (e) {
  console.error('Migration stopped: ' + (e as Error).message);
  process.exitCode = 1;
} finally { await pool.end(); }
