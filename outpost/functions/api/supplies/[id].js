import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { round2, validateNonNegativeMoney } from '../../utils/auction.js';

function getSupplyId(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  return parts[parts.length - 1] || null;
}

/**
 * PUT /api/supplies/:id
 * Updates an existing supply entry scoped to the authenticated user.
 */
export async function onRequestPut(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const id = getSupplyId(new URL(request.url));
    if (!id) return err('Supply ID required', 400);

    const existing = await env.DB.prepare(
      'SELECT * FROM auction_supplies WHERE id = ? AND user_id = ?'
    ).bind(id, userId).first();
    if (!existing) return err('Supply entry not found', 404);

    const body = await request.json().catch(() => ({}));
    const name = body.name !== undefined ? String(body.name || '').trim() : existing.name;
    if (!name) return err('Supply name cannot be empty', 400);

    const category = body.category !== undefined
      ? String(body.category || 'Packaging').trim().slice(0, 60)
      : existing.category;

    const purchaseDate = body.purchase_date !== undefined
      ? String(body.purchase_date || '').trim()
      : existing.purchase_date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(purchaseDate)) {
      return err('purchase_date must be YYYY-MM-DD', 400);
    }

    let cost = Number(existing.cost) || 0;
    if (body.cost !== undefined) {
      try {
        const parsed = validateNonNegativeMoney(body.cost, 'cost');
        if (parsed === null) return err('cost cannot be empty', 400);
        cost = round2(parsed);
      } catch (e) {
        return err(e.message, 400);
      }
    }

    const quantity = body.quantity !== undefined
      ? Math.max(1, parseInt(body.quantity, 10) || 1)
      : Math.max(1, parseInt(existing.quantity, 10) || 1);
    const unitCost = round2(cost / quantity);
    const notes = body.notes !== undefined
      ? (body.notes ? String(body.notes).trim().slice(0, 500) : null)
      : existing.notes;

    await env.DB.prepare(`
      UPDATE auction_supplies
      SET name = ?, category = ?, purchase_date = ?, cost = ?, quantity = ?, unit_cost = ?, notes = ?
      WHERE id = ? AND user_id = ?
    `).bind(name.slice(0, 200), category, purchaseDate, cost, quantity, unitCost, notes, id, userId).run();

    const supply = await env.DB.prepare(
      'SELECT * FROM auction_supplies WHERE id = ? AND user_id = ?'
    ).bind(id, userId).first();

    return ok({ supply });
  });
}

/**
 * DELETE /api/supplies/:id
 * Deletes a supply entry scoped to the authenticated user.
 */
export async function onRequestDelete(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const id = getSupplyId(new URL(request.url));
    if (!id) return err('Supply ID required', 400);

    const existing = await env.DB.prepare(
      'SELECT id FROM auction_supplies WHERE id = ? AND user_id = ?'
    ).bind(id, userId).first();
    if (!existing) return err('Supply entry not found', 404);

    await env.DB.prepare(
      'DELETE FROM auction_supplies WHERE id = ? AND user_id = ?'
    ).bind(id, userId).run();

    return ok({ deleted: true, id });
  });
}
