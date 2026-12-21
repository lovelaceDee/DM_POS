import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { MANAGER_UP } from './auth.js';
import { SaleError } from './sales.js';

const MAX_ROWS = 5000;

// ---------- CSV reader (quotes, commas inside quotes, "" escapes, CRLF, BOM, ; delimiter) ----------
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; rows.push(row); row = []; }
    else f += c;
  }
  if (q) throw new SaleError('The file has a quote (") that is never closed');
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}

// "1,200.50", "₱112", "PHP 56" -> centavos, without floating point
export function parsePrice(raw: string): number | null {
  const s = raw.replace(/₱|php|,|\s/gi, '');
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}
function parseVat(raw: string): 'vatable' | 'vat_exempt' | 'zero_rated' | null {
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === '' || ['vatable', 'vat', 'v', '12%'].includes(s)) return 'vatable';
  if (['exempt', 'vat_exempt', 'e', 'nonvat', 'non_vat'].includes(s)) return 'vat_exempt';
  if (['zero', 'zero_rated', 'z', '0%'].includes(s)) return 'zero_rated';
  return null;
}
const yes = (raw: string) => ['yes', 'y', 'true', '1'].includes(raw.trim().toLowerCase());

const ALIASES: Record<string, string[]> = {
  name: ['name', 'product', 'product name', 'item'],
  price: ['price', 'selling price', 'srp'],
  barcode: ['barcode', 'upc', 'ean'],
  sku: ['sku', 'code'],
  unit: ['unit', 'uom'],
  vat: ['vat', 'vat type', 'vattype'],
  stock: ['stock', 'qty', 'quantity', 'starting stock'],
  weighed: ['weighed', 'by weight', 'sold by weight'],
  reorder: ['reorder', 'reorder level', 'reorder at', 'min stock', 'minimum stock'],
};

interface Parsed {
  row: number; name: string; priceCentavos: number; barcode: string | null; sku: string | null;
  unit: string; vatType: 'vatable' | 'vat_exempt' | 'zero_rated'; isWeighed: boolean; stock: number;
  reorder: number | null; reorderGiven: boolean;
  vatGiven: boolean; unitGiven: boolean; weighedGiven: boolean; // blank/missing columns never overwrite an existing product
}

async function branchOf(db: { query: (...a: any[]) => Promise<any> }, tenantId: string) {
  const r = await db.query(`SELECT branch_id FROM terminals WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [tenantId]);
  return (r.rows[0]?.branch_id as string | undefined) ?? null;
}

// dry run (commit = false) checks everything and writes nothing.
// commit = true writes ONLY if there are no errors, and all-or-nothing in one transaction.
export async function importProducts(pool: Pool, tenantId: string, userId: string, csv: string, commit: boolean) {
  const table = parseCsv(csv);
  if (table.length < 2) throw new SaleError('The file needs a header row and at least one product');
  if (table.length - 1 > MAX_ROWS) throw new SaleError(`Too many rows (max ${MAX_ROWS}). Split the file.`);

  const header = table[0].map((h) => h.trim().toLowerCase());
  const col: Record<string, number> = {};
  for (const [key, names] of Object.entries(ALIASES)) col[key] = header.findIndex((h) => names.includes(h));
  if (col.name < 0 || col.price < 0) throw new SaleError('The first row must have "name" and "price" columns');
  const get = (r: string[], k: string) => (col[k] >= 0 ? (r[col[k]] ?? '').trim() : '');

  const errors: { row: number; message: string }[] = [];
  const parsed: Parsed[] = [];
  const seenBarcode = new Map<string, number>(), seenSku = new Map<string, number>();

  table.slice(1).forEach((r, idx) => {
    const row = idx + 2; // spreadsheet row number (header is row 1)
    const bad = (m: string) => errors.push({ row, message: m });
    const name = get(r, 'name');
    const price = parsePrice(get(r, 'price'));
    const vat = parseVat(get(r, 'vat'));
    const stockRaw = get(r, 'stock');
    const stock = stockRaw === '' ? 0 : Number(stockRaw);
    const barcode = get(r, 'barcode') || null, sku = get(r, 'sku') || null;
    const unit = get(r, 'unit') || 'pc';
    let ok = true;
    if (!name || name.length > 120) { bad('name is required (max 120 characters)'); ok = false; }
    if (price === null) { bad(`price "${get(r, 'price')}" is not a valid amount like 112 or 112.50`); ok = false; }
    if (vat === null) { bad(`vat "${get(r, 'vat')}" must be vatable, exempt or zero`); ok = false; }
    if (!Number.isFinite(stock) || stock < 0) { bad(`stock "${stockRaw}" must be 0 or more`); ok = false; }
    const reorderRaw = get(r, 'reorder');
    const reorder = reorderRaw === '' ? null : Number(reorderRaw);
    if (reorder !== null && (!Number.isFinite(reorder) || reorder < 0 || reorder > 1_000_000)) { bad(`reorder level "${reorderRaw}" must be 0 or more`); ok = false; }
    if ((barcode && barcode.length > 60) || (sku && sku.length > 60)) { bad('barcode/SKU too long (max 60)'); ok = false; }
    if (unit.length > 12) { bad('unit too long (max 12)'); ok = false; }
    for (const [label, v] of [['barcode', barcode], ['SKU', sku]] as const) {
      if (v && /^\d+(\.\d+)?e\+\d+$/i.test(v)) { bad(`${label} "${v}" looks like Excel scientific notation. Format that column as Text and save the CSV again`); ok = false; }
    }
    if (barcode) { const p = seenBarcode.get(barcode); if (p) { bad(`barcode ${barcode} is repeated (also on row ${p})`); ok = false; } else seenBarcode.set(barcode, row); }
    if (sku) { const p = seenSku.get(sku); if (p) { bad(`SKU ${sku} is repeated (also on row ${p})`); ok = false; } else seenSku.set(sku, row); }
    if (ok) parsed.push({ row, name, priceCentavos: price!, barcode, sku, unit, vatType: vat!, isWeighed: yes(get(r, 'weighed')), stock,
      reorder: reorder === null ? null : Math.round(reorder * 1000) / 1000, reorderGiven: reorderRaw !== '',
      vatGiven: get(r, 'vat') !== '', unitGiven: get(r, 'unit') !== '', weighedGiven: get(r, 'weighed') !== '' });
  });

  // match against existing products: barcode first, then SKU
  const ex = (await pool.query(
    `SELECT id, name, barcode, sku, price_centavos, vat_type, unit, is_weighed, reorder_level FROM products WHERE tenant_id = $1`, [tenantId])).rows;
  const byBarcode = new Map(ex.filter((p) => p.barcode).map((p) => [p.barcode as string, p]));
  const bySku = new Map(ex.filter((p) => p.sku).map((p) => [p.sku as string, p]));

  const creates: Parsed[] = [];
  const updates: { p: Parsed; id: string; next: { vat: string; unit: string; weighed: boolean; reorder: number | null }; changes: Record<string, { from: unknown; to: unknown }> }[] = [];
  let unchanged = 0;
  for (const p of parsed) {
    const a = p.barcode ? byBarcode.get(p.barcode) : undefined;
    const b = p.sku ? bySku.get(p.sku) : undefined;
    if (a && b && a.id !== b.id) { errors.push({ row: p.row, message: 'barcode and SKU belong to two different existing products' }); continue; }
    const cur = a ?? b;
    if (!cur) { creates.push(p); continue; }
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (cur.name !== p.name) changes.name = { from: cur.name, to: p.name };
    if (Number(cur.price_centavos) !== p.priceCentavos) changes.priceCentavos = { from: Number(cur.price_centavos), to: p.priceCentavos };
    const nextReorder = p.reorderGiven ? p.reorder : (cur.reorder_level == null ? null : Number(cur.reorder_level));
    const curReorder = cur.reorder_level == null ? null : Number(cur.reorder_level);
    const next = { vat: p.vatGiven ? p.vatType : cur.vat_type, unit: p.unitGiven ? p.unit : cur.unit, weighed: p.weighedGiven ? p.isWeighed : cur.is_weighed, reorder: nextReorder };
    if (cur.vat_type !== next.vat) changes.vatType = { from: cur.vat_type, to: next.vat };
    if (cur.unit !== next.unit) changes.unit = { from: cur.unit, to: next.unit };
    if (cur.is_weighed !== next.weighed) changes.isWeighed = { from: cur.is_weighed, to: next.weighed };
    if (curReorder !== nextReorder) changes.reorderLevel = { from: curReorder, to: nextReorder };
    if (Object.keys(changes).length) updates.push({ p, id: cur.id, next, changes }); else unchanged++;
  }

  const summary = { rows: table.length - 1, create: creates.length, update: updates.length, unchanged, errorCount: errors.length,
    errors: errors.sort((x, y) => x.row - y.row).slice(0, 50), committed: false };
  if (errors.length || !commit) return summary;

  const branchId = creates.some((c) => c.stock > 0) ? await branchOf(pool, tenantId) : null;
  if (creates.some((c) => c.stock > 0) && !branchId) throw new SaleError('No branch is set up for this store, so starting stock cannot be added');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const c of creates) {
      const r = await client.query(
        `INSERT INTO products (tenant_id, name, price_centavos, vat_type, barcode, sku, unit, is_weighed, reorder_level)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [tenantId, c.name, c.priceCentavos, c.vatType, c.barcode, c.sku, c.unit, c.isWeighed, c.reorder]);
      if (c.stock > 0) await client.query(
        `INSERT INTO stock_movements (tenant_id, branch_id, product_id, qty_change, reason, created_by) VALUES ($1,$2,$3,$4,'receive',$5)`,
        [tenantId, branchId, r.rows[0].id, c.stock, userId]);
    }
    for (const u of updates) {
      await client.query(
        `UPDATE products SET name=$1, price_centavos=$2, vat_type=$3, unit=$4, is_weighed=$5, reorder_level=$6 WHERE id=$7 AND tenant_id=$8`,
        [u.p.name, u.p.priceCentavos, u.next.vat, u.next.unit, u.next.weighed, u.next.reorder, u.id, tenantId]);
    }
    await client.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,'product.import',$3)`,
      [tenantId, userId, JSON.stringify({ rows: summary.rows, created: creates.length, updated: updates.length, unchanged,
        priceChanges: updates.filter((u) => u.changes.priceCentavos).map((u) => ({ id: u.id, ...u.changes.priceCentavos })) })]);
    await client.query('COMMIT');
    return { ...summary, committed: true };
  } catch (e: any) {
    await client.query('ROLLBACK');
    if (e?.code === '23505') throw new SaleError('A barcode or SKU in the file clashes with an existing product');
    throw e;
  } finally { client.release(); }
}

export function registerImport(app: FastifyInstance, pool: Pool) {
  MANAGER_UP.add('POST /products/import');
  app.post('/products/import', { bodyLimit: 3_000_000 }, async (req) => {
    const { csv, commit } = z.object({ csv: z.string().max(3_000_000), commit: z.boolean().default(false) }).parse(req.body);
    return importProducts(pool, req.session!.tenantId, req.session!.userId, csv, commit);
  });
}
