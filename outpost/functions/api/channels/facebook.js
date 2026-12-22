/**
 * facebook.js - Facebook Marketplace channel tracking API handlers (Rec #6).
 *
 * Routes (5 total, all auth: 'session'):
 *   GET    /api/channels/facebook/summary
 *   GET    /api/items/:id/channels/facebook
 *   PUT    /api/items/:id/channels/facebook
 *   POST   /api/items/:id/channels/facebook/renew
 *   DELETE /api/items/:id/channels/facebook
 *
 * Design invariants:
 *   - Strict positional ? SQLite bindings (CRIT-001).
 *   - Atomic env.DB.batch() dual-write to channel_listings + legacy auction_item_platform_listings + sync_audit.
 *   - Compensating rollback in catch if secondary JSON mirror update fails.
 *   - Never mutates auction_items.ebay_listing_id, listing_status, or calls any eBay write API.
 *   - Zero scraping, zero Meta API calls, zero em dashes.
 */

import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, buildAuditStatement, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import {
  FACEBOOK_CHANNEL,
  FB_LEGACY_PLATFORM_NAME,
  FB_LIVE_STATUS_SET,
  FB_RENEW_STALE_DAYS,
  mapChannelStatusToLegacy,
  validateFacebookChannelInput,
  evaluateFacebookListingEconomics,
  evaluateDoubleSellFlags,
  isFacebookRenewalStale,
  isMissingChannelTableError
} from '../../utils/facebookChannel.js';

function getItemIdFromPath(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const idx = parts.indexOf('items');
  if (idx !== -1 && parts[idx + 1]) return parts[idx + 1];
  return null;
}

async function syncOtherPlatformJsonSafe(env, itemId, userId) {
  const rowsRes = await env.DB.prepare(
    'SELECT platform_name, external_listing_id, listing_url, status, synced_at FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? ORDER BY synced_at DESC'
  ).bind(itemId, userId).all();
  const rows = rowsRes?.results || [];
  await env.DB.prepare(
    `UPDATE auction_items SET other_platform_listing_ids = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`
  ).bind(JSON.stringify(rows), itemId, userId).run();
  return rows;
}

/**
 * GET /api/channels/facebook/summary
 * Pure D1 portfolio summary (0 external subrequests).
 */
export async function onRequestGetSummary(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    let rows = [];
    try {
      const res = await env.DB.prepare(`
        SELECT cl.*, i.sku, i.item_name, i.status AS item_status,
               i.listing_status AS item_listing_status,
               i.ebay_listing_id, i.current_list_price,
               i.true_total_cost, i.unit_price
        FROM channel_listings cl
        JOIN auction_items i ON i.id = cl.item_id AND i.user_id = cl.user_id
        WHERE cl.user_id = ? AND cl.channel = ?
        ORDER BY cl.updated_at DESC
      `).bind(userId, FACEBOOK_CHANNEL).all();
      rows = res?.results || [];
    } catch (dbErr) {
      if (isMissingChannelTableError(dbErr)) {
        return ok({
          table_ready: false,
          counts: {
            total: 0,
            draft: 0,
            active: 0,
            pending_pickup: 0,
            needs_delist: 0,
            sold: 0,
            ended: 0,
            cross_listed_ebay_fb: 0,
            stale_renew_14d: 0,
            double_sell_risk: 0
          },
          by_item_id: {},
          subrequest_count: 0
        });
      }
      throw dbErr;
    }

    const nowMs = Date.now();
    const counts = {
      total: rows.length,
      draft: 0,
      active: 0,
      pending_pickup: 0,
      needs_delist: 0,
      sold: 0,
      ended: 0,
      cross_listed_ebay_fb: 0,
      stale_renew_14d: 0,
      double_sell_risk: 0
    };
    const byItemId = {};

    for (const row of rows) {
      const st = String(row.channel_status || '').toLowerCase();
      if (counts[st] !== undefined) counts[st]++;
      const hasEbay = Boolean(String(row.ebay_listing_id || '').trim());
      if (hasEbay && FB_LIVE_STATUS_SET.has(st)) {
        counts.cross_listed_ebay_fb++;
      }
      const isStale = isFacebookRenewalStale(row, nowMs, FB_RENEW_STALE_DAYS);
      if (isStale) counts.stale_renew_14d++;
      const doubleSell = evaluateDoubleSellFlags(
        {
          status: row.item_status,
          listing_status: row.item_listing_status,
          ebay_listing_id: row.ebay_listing_id
        },
        row
      );
      if (doubleSell.has_double_sell_risk) counts.double_sell_risk++;

      byItemId[row.item_id] = {
        channel_status: row.channel_status,
        delivery_mode: row.delivery_mode,
        list_price: row.list_price,
        listing_url: row.listing_url,
        last_renewed_at: row.last_renewed_at,
        posted_at: row.posted_at,
        is_stale_renew: isStale,
        double_sell_risk: doubleSell.has_double_sell_risk
      };
    }

    return ok({
      table_ready: true,
      counts,
      by_item_id: byItemId,
      subrequest_count: 0
    });
  });
}

/**
 * GET /api/items/:id/channels/facebook
 */
export async function onRequestGetItem(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const itemId = params?.id || getItemIdFromPath(new URL(request.url));
    if (!itemId) return err('Item ID required', 400);

    const item = await env.DB.prepare(
      'SELECT id, sku, item_name, status, listing_status, ebay_listing_id, current_list_price, true_total_cost, unit_price, est_shipping_cost, buyer_shipping_cost FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    let channelListing = null;
    try {
      channelListing = await env.DB.prepare(
        'SELECT * FROM channel_listings WHERE user_id = ? AND item_id = ? AND channel = ?'
      ).bind(userId, itemId, FACEBOOK_CHANNEL).first();
    } catch (dbErr) {
      if (!isMissingChannelTableError(dbErr)) throw dbErr;
    }

    const doubleSell = evaluateDoubleSellFlags(item, channelListing);
    const economics = evaluateFacebookListingEconomics(item, channelListing || {});
    const staleRenew = isFacebookRenewalStale(channelListing, Date.now(), FB_RENEW_STALE_DAYS);

    return ok({
      channel_listing: channelListing || null,
      double_sell: doubleSell,
      economics,
      stale_renew_14d: staleRenew,
      subrequest_count: 0
    });
  });
}

/**
 * PUT /api/items/:id/channels/facebook
 * Atomic env.DB.batch() dual-write: channel_listings + auction_item_platform_listings + sync_audit.
 */
export async function onRequestPutItem(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const itemId = params?.id || getItemIdFromPath(new URL(request.url));
    if (!itemId) return err('Item ID required', 400);

    const item = await env.DB.prepare(
      'SELECT id, sku, item_name, status, listing_status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price, true_total_cost, unit_price, est_shipping_cost, buyer_shipping_cost, other_platform_listing_ids FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    const body = await request.json().catch(() => ({}));

    const existingRow = await env.DB.prepare(
      'SELECT * FROM channel_listings WHERE user_id = ? AND item_id = ? AND channel = ?'
    ).bind(userId, itemId, FACEBOOK_CHANNEL).first();

    const prevLegacyRow = await env.DB.prepare(
      'SELECT external_listing_id, listing_url, status, synced_at FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? AND platform_name = ?'
    ).bind(itemId, userId, FB_LEGACY_PLATFORM_NAME).first().catch(() => null);

    const validation = validateFacebookChannelInput(body, existingRow, item);
    if (!validation.valid) {
      return err(validation.error, 400);
    }

    const v = validation.value;
    const rowId = existingRow?.id || `cl_${crypto.randomUUID()}`;
    const legacyStatus = mapChannelStatusToLegacy(v.channel_status);
    const opId = createOperationId('fbch');
    const actor = resolveActor(request);

    const upsertChannelStmt = env.DB.prepare(`
      INSERT INTO channel_listings (
        id, user_id, item_id, channel, channel_status, external_id, listing_url,
        delivery_mode, list_price, est_shipping_cost, pickup_area, notes,
        posted_at, last_renewed_at, ended_at, sold_at, sold_price, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id, item_id, channel) DO UPDATE SET
        channel_status = excluded.channel_status,
        external_id = excluded.external_id,
        listing_url = excluded.listing_url,
        delivery_mode = excluded.delivery_mode,
        list_price = excluded.list_price,
        est_shipping_cost = excluded.est_shipping_cost,
        pickup_area = excluded.pickup_area,
        notes = excluded.notes,
        posted_at = excluded.posted_at,
        last_renewed_at = excluded.last_renewed_at,
        ended_at = excluded.ended_at,
        sold_at = excluded.sold_at,
        sold_price = excluded.sold_price,
        updated_at = datetime('now')
    `).bind(
      rowId, userId, itemId, v.channel, v.channel_status, v.external_id, v.listing_url,
      v.delivery_mode, v.list_price, v.est_shipping_cost, v.pickup_area, v.notes,
      v.posted_at, v.last_renewed_at, v.ended_at, v.sold_at, v.sold_price
    );

    const upsertLegacyStmt = env.DB.prepare(`
      INSERT INTO auction_item_platform_listings (
        item_id, user_id, platform_name, external_listing_id, listing_url, status, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(item_id, platform_name) DO UPDATE SET
        external_listing_id = excluded.external_listing_id,
        listing_url = excluded.listing_url,
        status = excluded.status,
        synced_at = datetime('now')
    `).bind(itemId, userId, FB_LEGACY_PLATFORM_NAME, v.external_id, v.listing_url, legacyStatus);

    const auditStmt = buildAuditStatement(env.DB, {
      operation_id: opId,
      phase: 'single',
      user_id: userId,
      item,
      actor,
      operation: SYNC_OPERATIONS.FACEBOOK_CHANNEL_UPDATED,
      direction: 'local_only',
      route: 'PUT /api/items/:id/channels/facebook',
      changes: [{
        field: 'channel.facebook_marketplace',
        before: existingRow ? {
          channel_status: existingRow.channel_status,
          delivery_mode: existingRow.delivery_mode,
          list_price: existingRow.list_price,
          listing_url: existingRow.listing_url,
          est_shipping_cost: existingRow.est_shipping_cost
        } : null,
        after: {
          channel_status: v.channel_status,
          delivery_mode: v.delivery_mode,
          list_price: v.list_price,
          listing_url: v.listing_url,
          est_shipping_cost: v.est_shipping_cost
        }
      }],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Facebook Marketplace channel state is edited directly in Outpost.'
    });

    const batchStmts = auditStmt
      ? [upsertChannelStmt, upsertLegacyStmt, auditStmt]
      : [upsertChannelStmt, upsertLegacyStmt];

    try {
      await env.DB.batch(batchStmts);
    } catch (batchErr) {
      console.error('[facebook-channel] batch upsert failed:', batchErr?.message || batchErr);
      return err('Failed to save Facebook Marketplace channel tracking', 500);
    }

    try {
      await syncOtherPlatformJsonSafe(env, itemId, userId);
    } catch (mirrorErr) {
      console.error('[facebook-channel] mirror JSON sync failed, rolling back:', mirrorErr?.message || mirrorErr);
      const rollbackStmts = [];
      if (existingRow) {
        rollbackStmts.push(env.DB.prepare(`
          UPDATE channel_listings SET
            channel_status = ?, external_id = ?, listing_url = ?, delivery_mode = ?,
            list_price = ?, est_shipping_cost = ?, pickup_area = ?, notes = ?,
            posted_at = ?, last_renewed_at = ?, ended_at = ?, sold_at = ?, sold_price = ?,
            updated_at = ?
          WHERE user_id = ? AND item_id = ? AND channel = ?
        `).bind(
          existingRow.channel_status, existingRow.external_id, existingRow.listing_url, existingRow.delivery_mode,
          existingRow.list_price, existingRow.est_shipping_cost, existingRow.pickup_area, existingRow.notes,
          existingRow.posted_at, existingRow.last_renewed_at, existingRow.ended_at, existingRow.sold_at, existingRow.sold_price,
          existingRow.updated_at, userId, itemId, FACEBOOK_CHANNEL
        ));
      } else {
        rollbackStmts.push(env.DB.prepare(
          'DELETE FROM channel_listings WHERE user_id = ? AND item_id = ? AND channel = ?'
        ).bind(userId, itemId, FACEBOOK_CHANNEL));
      }
      if (prevLegacyRow) {
        rollbackStmts.push(env.DB.prepare(`
          UPDATE auction_item_platform_listings SET
            external_listing_id = ?, listing_url = ?, status = ?, synced_at = ?
          WHERE item_id = ? AND user_id = ? AND platform_name = ?
        `).bind(
          prevLegacyRow.external_listing_id, prevLegacyRow.listing_url, prevLegacyRow.status, prevLegacyRow.synced_at,
          itemId, userId, FB_LEGACY_PLATFORM_NAME
        ));
      } else {
        rollbackStmts.push(env.DB.prepare(
          'DELETE FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? AND platform_name = ?'
        ).bind(itemId, userId, FB_LEGACY_PLATFORM_NAME));
      }
      if (rollbackStmts.length > 0) {
        await env.DB.batch(rollbackStmts).catch(() => {});
      }
      return err('Failed to synchronize cross-platform summary mirror. Changes rolled back.', 500);
    }

    const updated = await env.DB.prepare(
      'SELECT * FROM channel_listings WHERE user_id = ? AND item_id = ? AND channel = ?'
    ).bind(userId, itemId, FACEBOOK_CHANNEL).first();

    return ok({
      channel_listing: updated,
      double_sell: evaluateDoubleSellFlags(item, updated),
      economics: evaluateFacebookListingEconomics(item, updated || {}),
      stale_renew_14d: isFacebookRenewalStale(updated, Date.now(), FB_RENEW_STALE_DAYS),
      operation_id: opId
    });
  });
}

/**
 * POST /api/items/:id/channels/facebook/renew
 * One-click "Mark Renewed" for an active Facebook Marketplace listing.
 */
export async function onRequestRenewItem(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const itemId = params?.id || getItemIdFromPath(new URL(request.url));
    if (!itemId) return err('Item ID required', 400);

    const item = await env.DB.prepare(
      'SELECT id, sku, item_name, status, listing_status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    const existingRow = await env.DB.prepare(
      'SELECT * FROM channel_listings WHERE user_id = ? AND item_id = ? AND channel = ?'
    ).bind(userId, itemId, FACEBOOK_CHANNEL).first();
    if (!existingRow) return err('Facebook Marketplace listing not tracked for this item', 404);

    if (String(existingRow.channel_status || '').toLowerCase() !== 'active') {
      return err('Only active Facebook Marketplace listings can be renewed', 400);
    }

    const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const opId = createOperationId('fbrn');
    const actor = resolveActor(request);

    const updateStmt = env.DB.prepare(`
      UPDATE channel_listings
      SET last_renewed_at = ?, updated_at = datetime('now')
      WHERE user_id = ? AND item_id = ? AND channel = ?
    `).bind(nowIso, userId, itemId, FACEBOOK_CHANNEL);

    const auditStmt = buildAuditStatement(env.DB, {
      operation_id: opId,
      phase: 'single',
      user_id: userId,
      item,
      actor,
      operation: SYNC_OPERATIONS.FACEBOOK_CHANNEL_RENEWED,
      direction: 'local_only',
      route: 'POST /api/items/:id/channels/facebook/renew',
      changes: [{
        field: 'channel.facebook_marketplace.last_renewed_at',
        before: existingRow.last_renewed_at || existingRow.posted_at || null,
        after: nowIso
      }],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Renewal timestamp logs seller action on Facebook Marketplace.'
    });

    await env.DB.batch(auditStmt ? [updateStmt, auditStmt] : [updateStmt]);

    const updated = await env.DB.prepare(
      'SELECT * FROM channel_listings WHERE user_id = ? AND item_id = ? AND channel = ?'
    ).bind(userId, itemId, FACEBOOK_CHANNEL).first();

    return ok({
      channel_listing: updated,
      stale_renew_14d: false,
      operation_id: opId
    });
  });
}

/**
 * DELETE /api/items/:id/channels/facebook
 * Atomic batch delete from channel_listings + legacy auction_item_platform_listings + sync_audit.
 */
export async function onRequestDeleteItem(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const itemId = params?.id || getItemIdFromPath(new URL(request.url));
    if (!itemId) return err('Item ID required', 400);

    const item = await env.DB.prepare(
      'SELECT id, sku, item_name, ebay_listing_id, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    const existingRow = await env.DB.prepare(
      'SELECT * FROM channel_listings WHERE user_id = ? AND item_id = ? AND channel = ?'
    ).bind(userId, itemId, FACEBOOK_CHANNEL).first();

    const prevLegacyRow = await env.DB.prepare(
      'SELECT external_listing_id, listing_url, status, synced_at FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? AND platform_name = ?'
    ).bind(itemId, userId, FB_LEGACY_PLATFORM_NAME).first().catch(() => null);

    const opId = createOperationId('fbrm');
    const actor = resolveActor(request);

    const delChannelStmt = env.DB.prepare(
      'DELETE FROM channel_listings WHERE user_id = ? AND item_id = ? AND channel = ?'
    ).bind(userId, itemId, FACEBOOK_CHANNEL);

    const delLegacyStmt = env.DB.prepare(
      'DELETE FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? AND platform_name = ?'
    ).bind(itemId, userId, FB_LEGACY_PLATFORM_NAME);

    const stmts = [delChannelStmt, delLegacyStmt];
    if (existingRow || prevLegacyRow) {
      const auditStmt = buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'single',
        user_id: userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.FACEBOOK_CHANNEL_REMOVED,
        direction: 'local_only',
        route: 'DELETE /api/items/:id/channels/facebook',
        changes: [{
          field: 'channel.facebook_marketplace',
          before: existingRow || prevLegacyRow,
          after: null
        }],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Deleted Facebook Marketplace channel tracking row.'
      });
      if (auditStmt) stmts.push(auditStmt);
    }

    await env.DB.batch(stmts);
    await syncOtherPlatformJsonSafe(env, itemId, userId).catch(() => {});

    return ok({
      deleted: Boolean(existingRow || prevLegacyRow),
      operation_id: opId
    });
  });
}
