import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { round2, validateNonNegativeMoney } from '../../utils/auction.js';

const VALID_SUPPLY_CATEGORIES = new Set([
  'Packaging',
  'Shipping Labels',
  'Poly Mailers',
  'Boxes',
  'Cases & Displays',
  'Authentication / Grading',
  'Tape & Void Fill',
  'Other Supplies'
]);

/**
 * GET /api/supplies
 * Lists all packaging & operational supplies for the authenticated user.
 * Optional query param: ?year=YYYY
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const year = (url.searchParams.get('year') || '').trim();

    let sql = 'SELECT * FROM auction_supplies WHERE user_id = ?';
    const params = [userId];
    if (year && year !== 'all') {
      sql += " AND strftime('%Y', purchase_date) = ?";
      params.push(year);
    }
    sql += ' ORDER BY purchase_date DESC, created_at DESC';

    const res = await env.DB.prepare(sql).bind(...params).all();
    const supplies = res?.results || [];
    const totalCost = round2(supplies.reduce((sum, s) => sum + (Number(s.cost) || 0), 0));
    const totalQuantity = supplies.reduce((sum, s) => sum + (Number(s.quantity) || 0), 0);

    return ok({
      supplies,
      summary: {
        count: supplies.length,
        total_cost: totalCost,
        total_quantity: totalQuantity
      }
    });
  });
}

/**
 * POST /api/supplies
 * Creates a new deductible supply entry (Schedule C Line 22).
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => ({}));
    const name = String(body.name || '').trim();
    if (!name) return err('Supply name is required', 400);

    const rawCategory = String(body.category || 'Packaging').trim();
    const category = VALID_SUPPLY_CATEGORIES.has(rawCategory) ? rawCategory : rawCategory.slice(0, 60);
    const purchaseDate = String(body.purchase_date || new Date().toISOString().split('T')[0]).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(purchaseDate)) {
      return err('purchase_date must be YYYY-MM-DD', 400);
    }

    let cost;
    try {
      cost = validateNonNegativeMoney(body.cost, 'cost');
    } catch (e) {
      return err(e.message, 400);
    }
    if (cost === null) return err('cost is required', 400);

    const quantity = Math.max(1, parseInt(body.quantity ?? '1', 10) || 1);
    const unitCost = round2(cost / quantity);
    const notes = body.notes ? String(body.notes).trim().slice(0, 500) : null;
    const id = `sup-${crypto.randomUUID()}`;

    await env.DB.prepare(`
      INSERT INTO auction_supplies (id, user_id, name, category, purchase_date, cost, quantity, unit_cost, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).bind(id, userId, name.slice(0, 200), category, purchaseDate, round2(cost), quantity, unitCost, notes).run();

    const supply = await env.DB.prepare(
      'SELECT * FROM auction_supplies WHERE id = ? AND user_id = ?'
    ).bind(id, userId).first();

    return ok({ supply }, 201);
  });
}
