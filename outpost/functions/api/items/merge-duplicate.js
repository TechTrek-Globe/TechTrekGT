import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  resolveActor,
  createOperationId,
  buildAuditStatement
} from '../../utils/syncAudit.js';
import {
  createPreviewToken,
  verifyPreviewToken,
  sha256Hex,
  PREVIEW_TOKEN_TTL_MS
} from '../../utils/syncModel.js';

/**
 * POST /api/items/merge-duplicate
 *
 * Preview-token-gated duplicate cleanup. Moves gap-fill fields from an empty duplicate row
 * into a surviving target row, then deletes the empty duplicate. Zero eBay writes.
 *
 * Modes:
 *   { mode: 'preview', duplicate_item_id, target_item_id }
 *   { mode: 'apply', duplicate_item_id, target_item_id, preview_token }
 *
 * Safety rules:
 *   - The duplicate must have ZERO auction_sales rows (auction_sales.item_id is ON DELETE RESTRICT).
 *   - The duplicate must NOT carry an eBay listing link (no orphaned eBay listing).
 *   - Target sales are never touched, so an existing sale on the surviving item is preserved.
 *   - Apply requires a preview_token bound to both rows' fingerprints and the merge plan.
 */

const MERGE_OPERATION = 'duplicate_merged';
const MERGE_DIRECTION = 'local_only';
const FILLABLE_FIELDS = [
  'asin',
  'order_id',
  'source_vendor',
  'item_condition',
  'cert_number',
  'authenticator',
  'athlete_person',
  'storage_location',
  'image_url',
  'etv',
  'tax_cost',
  'date_acquired'
];

function parseJsonObject(raw) {
  if (!raw) return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function isBlankValue(value) {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return String(value).trim() === '';
}

function buildMergePlan(duplicate, target) {
  const srcAttrs = parseJsonObject(duplicate?.attributes);
  const tgtAttrs = parseJsonObject(target?.attributes);

  const attributeFills = {};
  for (const [key, value] of Object.entries(srcAttrs)) {
    if (key === '_dismissed_fields' || key === '_non_persistent_fields') continue;
    if (!isBlankValue(tgtAttrs[key])) continue;
    if (isBlankValue(value)) continue;
    attributeFills[key] = value;
  }

  const fieldFills = {};
  for (const field of FILLABLE_FIELDS) {
    if (isBlankValue(target?.[field]) && !isBlankValue(duplicate?.[field])) {
      fieldFills[field] = duplicate[field];
    }
  }

  const targetPhotos = Array.isArray(tgtAttrs.image_urls) ? tgtAttrs.image_urls : [];
  const duplicatePhotos = Array.isArray(srcAttrs.image_urls) ? srcAttrs.image_urls : [];
  const mergedPhotos = Array.from(new Set([...targetPhotos, ...duplicatePhotos].filter(p => !isBlankValue(p))));
  const mergedAttributes = {
    ...tgtAttrs,
    ...attributeFills,
    ...(mergedPhotos.length > 0 ? { image_urls: mergedPhotos } : {})
  };

  const filledAttributeKeys = Object.keys(attributeFills).sort();
  const filledFieldKeys = Object.keys(fieldFills).sort();
  const attributesChanged = JSON.stringify(mergedAttributes) !== JSON.stringify(tgtAttrs);

  return {
    srcAttrs,
    tgtAttrs,
    attributeFills,
    fieldFills,
    mergedPhotos,
    mergedAttributes,
    filledAttributeKeys,
    filledFieldKeys,
    attributesChanged,
    notes: isBlankValue(target?.notes) && !isBlankValue(duplicate?.notes) ? duplicate.notes : target?.notes ?? null
  };
}

async function loadItemRow(db, userId, itemId) {
  return db.prepare('SELECT * FROM auction_items WHERE id = ? AND user_id = ?')
    .bind(itemId, userId)
    .first();
}

async function loadSales(db, userId, itemId) {
  const res = await db.prepare(
    'SELECT id, sale_date, gross_sale_price, ebay_order_id FROM auction_sales WHERE item_id = ? AND user_id = ? ORDER BY sale_date ASC'
  ).bind(itemId, userId).all();
  return res?.results || [];
}

async function invoiceHasOtherItems(db, userId, invoiceId, excludeItemId) {
  if (!invoiceId) return false;
  const row = await db.prepare(
    'SELECT COUNT(*) AS c FROM auction_items WHERE invoice_id = ? AND user_id = ? AND id != ?'
  ).bind(invoiceId, userId, excludeItemId).first();
  return Number(row?.c || 0) > 0;
}

async function itemFingerprint(row) {
  return sha256Hex({
    id: row?.id || null,
    sku: row?.sku || null,
    status: row?.status || null,
    item_name: row?.item_name || null,
    invoice_id: row?.invoice_id || null,
    updated_at: row?.updated_at || null,
    ebay_listing_id: row?.ebay_listing_id || null,
    attributes: row?.attributes || null,
    notes: row?.notes || null
  });
}

async function computeMergeHashes(duplicate, target, plan) {
  const [outpostHash, ebayHash] = await Promise.all([
    itemFingerprint(duplicate),
    itemFingerprint(target)
  ]);
  const payloadHash = await sha256Hex({
    operation: MERGE_OPERATION,
    duplicate_item_id: duplicate?.id || null,
    target_item_id: target?.id || null,
    duplicate_hash: outpostHash,
    target_hash: ebayHash,
    filled_fields: plan.filledFieldKeys,
    filled_attributes: plan.filledAttributeKeys,
    merged_photos: plan.mergedPhotos
  });
  return { outpostHash, ebayHash, payloadHash };
}

function duplicateBlockReason(duplicate, duplicateSales) {
  if (!duplicate) return 'Duplicate item not found';
  if (duplicateSales.length > 0) {
    return `Duplicate item ${duplicate.sku || duplicate.id} has ${duplicateSales.length} sale record(s). Sales are preserved and never moved or deleted; merge is blocked.`;
  }
  if (!isBlankValue(duplicate.ebay_listing_id)) {
    return `Duplicate item ${duplicate.sku || duplicate.id} still carries eBay listing ${duplicate.ebay_listing_id}. Unlink or migrate the eBay listing before merging.`;
  }
  return null;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const userId = payload?.userId || payload?.user_id || null;
    if (!userId) return err('Unauthorized', 401);
    const actor = resolveActor(request);

    const body = await request.json().catch(() => ({}));
    const mode = String(body.mode || 'preview').toLowerCase() === 'apply' ? 'apply' : 'preview';
    const duplicateId = String(body.duplicate_item_id || body.source_item_id || '').trim();
    const targetId = String(body.target_item_id || '').trim();

    if (!duplicateId || !targetId) {
      return err('duplicate_item_id and target_item_id are required', 400);
    }
    if (duplicateId === targetId) {
      return err('duplicate_item_id and target_item_id must be different items', 400);
    }

    const [duplicate, target] = await Promise.all([
      loadItemRow(env.DB, userId, duplicateId),
      loadItemRow(env.DB, userId, targetId)
    ]);
    if (!duplicate) return err('Duplicate item not found', 404);
    if (!target) return err('Target item not found', 404);

    const [duplicateSales, targetSales] = await Promise.all([
      loadSales(env.DB, userId, duplicateId),
      loadSales(env.DB, userId, targetId)
    ]);

    const blockReason = duplicateBlockReason(duplicate, duplicateSales);
    if (blockReason) return err(blockReason, 409);

    const plan = buildMergePlan(duplicate, target);
    const { outpostHash, ebayHash, payloadHash } = await computeMergeHashes(duplicate, target, plan);
    const invoiceHasOthers = duplicate.invoice_id && duplicate.invoice_id !== target.invoice_id
      ? await invoiceHasOtherItems(env.DB, userId, duplicate.invoice_id, duplicateId)
      : true;
    const wouldDeleteInvoice = Boolean(
      duplicate.invoice_id && duplicate.invoice_id !== target.invoice_id && !invoiceHasOthers
    );

    if (mode === 'preview') {
      const previewToken = await createPreviewToken(env, {
        item_id: duplicate.id,
        user_id: userId,
        actor,
        direction: MERGE_DIRECTION,
        operation: MERGE_OPERATION,
        payload_hash: payloadHash,
        selected_fields: [...plan.filledFieldKeys, ...plan.filledAttributeKeys],
        outpost_hash: outpostHash,
        ebay_hash: ebayHash
      });
      return ok({
        success: true,
        mode: 'preview',
        operation: MERGE_OPERATION,
        preview_token: previewToken,
        expires_in_ms: PREVIEW_TOKEN_TTL_MS,
        payload_hash: payloadHash,
        outpost_hash: outpostHash,
        ebay_hash: ebayHash,
        duplicate: {
          item_id: duplicate.id,
          sku: duplicate.sku || null,
          title: duplicate.item_name || null,
          status: duplicate.status || null,
          created_at: duplicate.created_at || null,
          invoice_id: duplicate.invoice_id || null,
          sales_count: duplicateSales.length
        },
        target: {
          item_id: target.id,
          sku: target.sku || null,
          title: target.item_name || null,
          status: target.status || null,
          created_at: target.created_at || null,
          sales_count: targetSales.length
        },
        diff: {
          field_fills: plan.fieldFills,
          attribute_fills: plan.attributeFills,
          merged_photos: plan.mergedPhotos,
          notes_fill: isBlankValue(target.notes) && !isBlankValue(duplicate.notes) ? duplicate.notes : null
        },
        would_delete_duplicate: true,
        would_delete_invoice_id: wouldDeleteInvoice ? duplicate.invoice_id : null,
        preserved_sales: targetSales.map(s => ({
          id: s.id,
          sale_date: s.sale_date || null,
          gross_sale_price: s.gross_sale_price ?? null
        })),
        zero_ebay_writes: true
      });
    }

    const token = String(body.preview_token || '').trim();
    if (!token) {
      return err('A valid preview_token is required. Run mode "preview" first.', 400, { code: 'PREVIEW_TOKEN_MISSING' });
    }
    const verify = await verifyPreviewToken(env, token, {
      user_id: userId,
      item_id: duplicate.id,
      actor,
      direction: MERGE_DIRECTION,
      operation: MERGE_OPERATION,
      payload_hash: payloadHash,
      outpost_hash: outpostHash,
      ebay_hash: ebayHash
    });
    if (!verify.ok) {
      return err(verify.error || 'Preview token rejected', 409, {
        code: verify.code || 'PREVIEW_TOKEN_MISMATCH',
        details: { payload_hash: payloadHash, outpost_hash: outpostHash, ebay_hash: ebayHash }
      });
    }

    const operationId = createOperationId('merge');
    const updateTargetStmt = env.DB.prepare(`
      UPDATE auction_items
      SET attributes = ?, notes = ?, asin = ?, order_id = ?, source_vendor = ?, item_condition = ?,
          cert_number = ?, authenticator = ?, athlete_person = ?, storage_location = ?, image_url = ?,
          etv = ?, tax_cost = ?, date_acquired = ?, updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).bind(
      JSON.stringify(plan.mergedAttributes),
      plan.notes,
      plan.fieldFills.asin ?? target.asin ?? null,
      plan.fieldFills.order_id ?? target.order_id ?? null,
      plan.fieldFills.source_vendor ?? target.source_vendor ?? null,
      plan.fieldFills.item_condition ?? target.item_condition ?? null,
      plan.fieldFills.cert_number ?? target.cert_number ?? null,
      plan.fieldFills.authenticator ?? target.authenticator ?? null,
      plan.fieldFills.athlete_person ?? target.athlete_person ?? null,
      plan.fieldFills.storage_location ?? target.storage_location ?? null,
      plan.fieldFills.image_url ?? target.image_url ?? null,
      plan.fieldFills.etv ?? target.etv ?? null,
      plan.fieldFills.tax_cost ?? target.tax_cost ?? null,
      plan.fieldFills.date_acquired ?? target.date_acquired ?? null,
      target.id,
      userId
    );
    const deleteDuplicateStmt = env.DB.prepare(
      'DELETE FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(duplicate.id, userId);
    const deleteInvoiceStmt = env.DB.prepare(`
      DELETE FROM auction_invoices
      WHERE id = ? AND user_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM auction_items WHERE invoice_id = ? AND user_id = ?
        )
    `).bind(duplicate.invoice_id, userId, duplicate.invoice_id, userId);

    const auditStmt = buildAuditStatement(env.DB, {
      operation_id: operationId,
      phase: 'single',
      user_id: userId,
      item_id: target.id,
      sku_snapshot: duplicate.sku || null,
      title_snapshot: duplicate.item_name || target.item_name || null,
      actor,
      operation: MERGE_OPERATION,
      direction: MERGE_DIRECTION,
      route: 'POST /api/items/merge-duplicate',
      preview_token: token,
      payload_hash: payloadHash,
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Duplicate inventory row deleted; gap-fill fields merged into the surviving item.',
      changes: [{
        action: 'duplicate_merged',
        duplicate_item_id: duplicate.id,
        duplicate_sku: duplicate.sku || null,
        duplicate_status: duplicate.status || null,
        target_item_id: target.id,
        target_sku: target.sku || null,
        target_status: target.status || null,
        filled_fields: plan.filledFieldKeys,
        filled_attributes: plan.filledAttributeKeys,
        merged_photos: plan.mergedPhotos,
        preserved_target_sales_count: targetSales.length,
        duplicate_sales_count: 0,
        deleted_invoice_id: wouldDeleteInvoice ? duplicate.invoice_id : null,
        zero_ebay_writes: true
      }]
    });

    const batchStmts = wouldDeleteInvoice
      ? [updateTargetStmt, deleteDuplicateStmt, deleteInvoiceStmt, auditStmt]
      : [updateTargetStmt, deleteDuplicateStmt, auditStmt];
    await env.DB.batch(batchStmts);

    return ok({
      success: true,
      mode: 'apply',
      operation: MERGE_OPERATION,
      operation_id: operationId,
      merged: {
        duplicate_item_id: duplicate.id,
        duplicate_sku: duplicate.sku || null,
        duplicate_deleted: true,
        target_item_id: target.id,
        target_sku: target.sku || null,
        filled_fields: plan.filledFieldKeys,
        filled_attributes: plan.filledAttributeKeys,
        merged_photos: plan.mergedPhotos,
        preserved_target_sales: targetSales.map(s => ({
          id: s.id,
          sale_date: s.sale_date || null,
          gross_sale_price: s.gross_sale_price ?? null
        })),
        deleted_invoice_id: wouldDeleteInvoice ? duplicate.invoice_id : null
      },
      zero_ebay_writes: true
    });
  });
}
