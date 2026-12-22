import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export type Role = 'owner' | 'manager' | 'cashier';
export interface Session { userId: string; tenantId: string; role: Role; name: string; exp: number }
declare module 'fastify' { interface FastifyRequest { session?: Session } }

// Set POS_SECRET in production. Without it a random secret is used and everyone is logged out on restart.
if (process.env.NODE_ENV === 'production' && (process.env.POS_SECRET ?? '').length < 16)
  throw new Error('POS_SECRET must be set (at least 16 characters) when NODE_ENV=production. Generate one with: openssl rand -hex 32');
const SECRET = process.env.POS_SECRET ?? randomBytes(32).toString('hex');
const TTL_SECONDS = 12 * 3600;
// The Secure cookie flag needs HTTPS. A store machine on plain HTTP over its own network sets POS_COOKIE_SECURE=false.
const cookieSecure = () => (process.env.POS_COOKIE_SECURE ? process.env.POS_COOKIE_SECURE === 'true' : process.env.NODE_ENV === 'production');

// ---------- PIN hashing (scrypt, random salt) ----------
export function hashPin(pin: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(pin, salt, 32).toString('hex')}`;
}
export function verifyPin(pin: string, stored: string): boolean {
  const [alg, saltHex, hashHex] = stored.split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  return timingSafeEqual(scryptSync(pin, Buffer.from(saltHex, 'hex'), expected.length), expected);
}

// ---------- Signed session tokens ----------
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const mac = (data: string, secret: string) => createHmac('sha256', secret).update(data).digest();
export function signToken(s: Omit<Session, 'exp'>, now = Date.now(), secret = SECRET): string {
  const body = b64(JSON.stringify({ ...s, exp: Math.floor(now / 1000) + TTL_SECONDS }));
  return `${body}.${b64(mac(body, secret))}`;
}
export function verifyToken(token: string | undefined, now = Date.now(), secret = SECRET): Session | null {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const good = mac(body, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== good.length || !timingSafeEqual(given, good)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString()) as Session;
    return s.exp > now / 1000 ? s : null;
  } catch { return null; }
}

// ---------- Failed-PIN lockout (in memory: resets when the server restarts) ----------
const MAX_FAILS = 5, LOCK_MS = 5 * 60_000;
const fails = new Map<string, { count: number; until: number }>();
export const throttle = {
  lockedMs(key: string, now = Date.now()) { const f = fails.get(key); return f && f.until > now ? f.until - now : 0; },
  fail(key: string, now = Date.now()) {
    const f = fails.get(key) ?? { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= MAX_FAILS) { f.count = 0; f.until = now + LOCK_MS; }
    fails.set(key, f);
  },
  clear(key: string) { fails.delete(key); },
};

// ---------- Who may call what. Anything not listed is denied. ----------
export const PUBLIC = new Set(['GET /', 'GET /health', 'GET /login', 'GET /login/users', 'POST /login', 'POST /logout']);
export const ANY_ROLE = new Set(['GET /me', 'GET /products', 'POST /quote', 'POST /sales', 'GET /receipt/:id']);
export const MANAGER_UP = new Set(['POST /sales/:id/void', 'GET /reports/daily']);

function cookieToken(req: FastifyRequest): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === 'pos_session') return v.join('=');
  }
}
const setCookie = (value: string, maxAge: number) =>
  `pos_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${cookieSecure() ? '; Secure' : ''}`;

export function registerAuth(app: FastifyInstance, pool: Pool) {
  app.addHook('preHandler', async (req, reply) => {
    const route = req.routeOptions.url;
    if (!route) return; // unknown URL -> normal 404
    const key = `${req.method} ${route}`;
    if (PUBLIC.has(key)) return;

    const s = verifyToken(cookieToken(req));
    if (!s) return reply.code(401).send({ error: 'Please log in' });
    // Check the database on every request: a deactivated person is logged out at once and a changed role applies at once.
    const live = (await pool.query(`SELECT name, role FROM users WHERE id = $1 AND tenant_id = $2 AND active`, [s.userId, s.tenantId])).rows[0];
    if (!live) return reply.code(401).send({ error: 'Please log in' });
    s.role = live.role; s.name = live.name;
    if (MANAGER_UP.has(key) && s.role === 'cashier') return reply.code(403).send({ error: 'Manager access required' });
    if (!ANY_ROLE.has(key) && !MANAGER_UP.has(key)) return reply.code(403).send({ error: 'Not allowed' });
    req.session = s;

    // Identity always comes from the session. Anything the client sent for these fields is overwritten.
    const q = (req.query ?? {}) as Record<string, unknown>;
    const b = (typeof req.body === 'object' && req.body ? req.body : {}) as Record<string, unknown>;
    if (key === 'GET /products' || key === 'GET /reports/daily') { q.tenantId = s.tenantId; req.query = q; }
    if (key === 'POST /quote') { b.tenantId = s.tenantId; req.body = b; }
    if (key === 'POST /sales') { b.tenantId = s.tenantId; b.cashierId = s.userId; req.body = b; }
    if (key === 'POST /sales/:id/void') { b.tenantId = s.tenantId; b.approvedBy = s.userId; req.body = b; }
    if (key === 'GET /receipt/:id') {
      const { id } = req.params as { id: string };
      const ok = /^[0-9a-f-]{36}$/i.test(id) &&
        (await pool.query(`SELECT 1 FROM sales WHERE id = $1 AND tenant_id = $2`, [id, s.tenantId])).rowCount;
      if (!ok) return reply.code(404).type('text/plain').send('Not found');
    }
  });

  app.get('/login', async (_req, reply) =>
    reply.type('text/html').send(await readFile(new URL('../public/login.html', import.meta.url), 'utf8')));

  // Staff names for the login screen. Needs the store ID, which is not secret-grade: treat as dev-only.
  app.get('/login/users', async (req) => {
    const { tenantId } = z.object({ tenantId: z.string().uuid() }).parse(req.query);
    return (await pool.query(
      `SELECT id, name, role FROM users WHERE tenant_id = $1 AND active ORDER BY name`, [tenantId])).rows;
  });

  app.post('/login', async (req, reply) => {
    const { tenantId, userId, pin } = z.object({
      tenantId: z.string().uuid(), userId: z.string().uuid(), pin: z.string().regex(/^\d{4,8}$/),
    }).parse(req.body);
    const lockKey = `${tenantId}:${userId}`;
    const wait = throttle.lockedMs(lockKey);
    if (wait) return reply.code(429).send({ error: `Too many wrong PINs. Try again in ${Math.ceil(wait / 60000)} minute(s).` });

    const u = (await pool.query(
      `SELECT id, name, role, pin_hash FROM users WHERE id = $1 AND tenant_id = $2 AND active`, [userId, tenantId])).rows[0];
    if (!u || !verifyPin(pin, u.pin_hash)) {
      throttle.fail(lockKey);
      await pool.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,'auth.login_failed','{}')`, [tenantId, u ? userId : null]);
      return reply.code(401).send({ error: 'Wrong PIN' });
    }
    throttle.clear(lockKey);
    await pool.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,'auth.login','{}')`, [tenantId, userId]);
    reply.header('set-cookie', setCookie(signToken({ userId, tenantId, role: u.role, name: u.name }), TTL_SECONDS));
    return { name: u.name, role: u.role };
  });

  app.post('/logout', async (_req, reply) => {
    reply.header('set-cookie', setCookie('', 0));
    return { ok: true };
  });

  // The cashier screen asks who is logged in and which terminal to use (first one for now).
  app.get('/me', async (req, reply) => {
    const s = req.session!;
    const t = (await pool.query(
      `SELECT id FROM terminals WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [s.tenantId])).rows[0];
    if (!t) return reply.code(409).send({ error: 'No terminal is set up for this store' });
    return { userId: s.userId, name: s.name, role: s.role, tenantId: s.tenantId, terminalId: t.id };
  });
}
