/**
 * pricing.js - Recommendation #4 native pricing comps & listing completeness endpoints.
 *
 * Routes:
 *   GET  /api/comps/capabilities
 *   POST /api/comps/refresh
 *   POST /api/comps/refresh-batch
 *   GET  /api/comps/snapshots?item_id=&limit=5
 *   GET  /api/items/completeness?status=Listed
 *
 * Strict invariants:
 *   - Pure REST JSON via eBay Browse API (zero Trading XML, zero HTML scraping).
 *   - Positional ? SQLite bindings only, env.DB.batch() with compensating rollback.
 *   - Bounded subrequest budgets with explicit counters returned in every response.
 *   - Zero auto-repricing (recommendations and preview-first deep links only).
 */

import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  getEbayApplicationToken,
  searchEbayActiveComps,
  probeMarketplaceInsightsCapability,
  isEbaySandbox
} from '../ebay/tokenHelper.js';
import { evaluateSandboxInsightsGate } from '../../utils/ebayInsightsGuard.js';
import {
  buildStructuredCompQuery
} from '../../../src/utils/ebaySearch.js';
import {
  parseBrowseSummaryItems,
  evaluatePricingGuidance,
  adaptSnapshotToLegacyCompsResponse,
  buildEbaySoldSearchUrl,
  buildTerapeakSoldUrl
} from '../../utils/pricingComps.js';
import {
  computeListingCompleteness,
  resolveItemPhotoInfo,
  isListedPhotoUnder4
} from '../../utils/listingCompleteness.js';
import { computeDescriptionSyncStatus, computeAspectsSyncStatus, computeConditionDescriptionSyncStatus } from '../../utils/syncSnapshot.js';
import { SYNC_OPERATIONS, resolveItemEffectiveFloor } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, buildAuditStatement, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import {
  COMP_SNAPSHOT_RETENTION,
  COMP_REFRESH_ITEM_COOLDOWN_MS,
  COMP_REFRESH_BATCH_COOLDOWN_MS,
  COMP_BATCH_MAX_ITEMS,
  COMP_SINGLE_SUBREQUEST_CEILING,
  COMP_BATCH_SUBREQUEST_CEILING,
  COMP_CAPABILITIES_SUBREQUEST_CEILING,
  COMP_STALE_RULE_MIN_PRICE
} from '../../utils/constants.js';

const CAPABILITIES_KV_TTL_SEC = 24 * 60 * 60;
const lastBatchRefreshByUser = new Map();

function safeJsonParse(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function relaxCompQuery(q) {
  const cleaned = String(q || '')
    .replace(/\b(authenticated|authentic|signed|autograph|autographed|jsa|psa|dna|beckett|bas|coa|cert|certified|framed|unframed|gem\s+mint|mint|rookie|rc)\b/gi, ' ')
    .replace(/[#"'()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length > 4) return words.slice(0, 4).join(' ');
  return cleaned !== String(q || '').trim() && words.length >= 2 ? cleaned : '';
}

function parseUtcMs(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  const norm = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const ms = Date.parse(norm);
  return Number.isFinite(ms) ? ms : 0;
}

function buildDefaultItemQuery(item) {
  const attrs = safeJsonParse(item?.attributes);
  return buildStructuredCompQuery({
    ...item,
    card_year: item?.card_year || attrs.card_year,
    card_set: item?.card_set || attrs.card_set,
    card_grade: item?.card_grade || attrs.card_grade,
    inscription: item?.inscription || attrs.inscription,
    dimensions: item?.dimensions || attrs.dimensions
  });
}

async function loadOwnEbayUsername(db, userId) {
  try {
    const row = await db.prepare(
      'SELECT ebay_username FROM ebay_oauth_tokens WHERE user_id = ? LIMIT 1'
    ).bind(userId).first();
    return row?.ebay_username ? String(row.ebay_username).trim() : null;
  } catch (_) {
    return null;
  }
}

async function loadValidSoldComps(db, userId, itemId) {
  try {
    const res = await db.prepare(`
      SELECT id, item_id, source, comp_title, list_price, shipping_fee, landed_cost,
             condition_id, condition_label, ebay_item_id, comp_url, observed_at,
             is_valid, notes, snapshot_id, created_at
      FROM market_comps
      WHERE user_id = ? AND item_id = ? AND source = 'ebay_sold'
      ORDER BY observed_at DESC
      LIMIT 50
    `).bind(userId, itemId).all();
    return res?.results || [];
  } catch (_) {
    return [];
  }
}

async function loadSnapshotEntries(db, userId, snapshotId) {
  if (!snapshotId) return [];
  try {
    const res = await db.prepare(`
      SELECT id, item_id, source, comp_title, list_price, shipping_fee, landed_cost,
             condition_id, condition_label, ebay_item_id, comp_url, observed_at,
             is_valid, notes, snapshot_id, created_at
      FROM market_comps
      WHERE user_id = ? AND snapshot_id = ?
      ORDER BY is_valid DESC, landed_cost ASC
    `).bind(userId, snapshotId).all();
    return res?.results || [];
  } catch (_) {
    return [];
  }
}

async function loadBaselineSnapshotRow(db, userId, itemId) {
  try {
    const row = await db.prepare(
      'SELECT ebay_snapshot_json, baseline_established_at, last_advanced_at FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ? LIMIT 1'
    ).bind(userId, itemId).first();
    if (!row) return null;
    return {
      ebay_snapshot: row.ebay_snapshot_json ? safeJsonParse(row.ebay_snapshot_json) : null,
      baseline_established_at: row.baseline_established_at || null,
      last_advanced_at: row.last_advanced_at || null
    };
  } catch (_) {
    return null;
  }
}

/**
 * GET /api/comps/capabilities?force=1
 *
 * Production never calls or caches Marketplace Insights. Returns 0-subrequest
 * honest status describing active asking prices plus own Outpost sold history.
 */
export async function onRequestCapabilitiesGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    await requireAuth(request, env);
    const url = new URL(request.url);
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
    const gate = evaluateSandboxInsightsGate(env);

    // Hard block: Production and flag-off Sandbox perform ZERO outbound requests
    // and never cache available Insights status.
    if (!gate.allowed) {
      const isProdBlock = gate.reason === 'prod_env_blocked';
      const payload = {
        browse: 'available',
        active_asking_prices: 'available',
        marketplace_insights: isProdBlock ? 'blocked_unapproved_prod' : 'disabled_by_flag',
        external_sold_comps: 'unavailable',
        own_outpost_history: 'available',
        mi_http_status: null,
        mi_error_code: isProdBlock ? 'PROD_INSIGHTS_BLOCKED' : 'SANDBOX_FLAG_OFF',
        mi_error: isProdBlock
          ? 'External sold-listing data is not enabled for this store.'
          : 'Sandbox sold-listing proof is turned off.',
        sold_source: 'own_outpost_history',
        status_note: 'Showing current asking prices from active listings (not sold prices), plus any sales recorded in Outpost.',
        probed_at: new Date().toISOString().replace(/\.000Z$/, 'Z')
      };
      return ok({
        ...payload,
        cached: false,
        subrequest_count: 0,
        subrequest_ceiling: COMP_CAPABILITIES_SUBREQUEST_CEILING
      });
    }

    const kvKey = 'comps_capabilities:v1:sbx_insights';
    if (!force && env?.RATE_LIMIT_KV) {
      try {
        const cached = await env.RATE_LIMIT_KV.get(kvKey, { type: 'json' });
        if (cached && cached.probed_at) {
          return ok({
            ...cached,
            cached: true,
            subrequest_count: 0,
            subrequest_ceiling: COMP_CAPABILITIES_SUBREQUEST_CEILING
          });
        }
      } catch (_) {
        // fail-open
      }
    }

    const miProbe = await probeMarketplaceInsightsCapability(env);
    const payload = {
      browse: 'available',
      active_asking_prices: 'available',
      marketplace_insights: miProbe.capability,
      external_sold_comps: miProbe.capability === 'available' ? 'sandbox_available' : 'unavailable',
      own_outpost_history: 'available',
      environment: 'sandbox',
      correlation_id: miProbe.correlation_id || null,
      mi_http_status: miProbe.http_status,
      mi_error_code: miProbe.error_code,
      mi_error: miProbe.error_message,
      sold_source: miProbe.capability === 'available' ? 'sandbox_marketplace_insights' : 'own_outpost_history',
      probed_at: new Date().toISOString().replace(/\.000Z$/, 'Z')
    };

    if (env?.RATE_LIMIT_KV) {
      try {
        await env.RATE_LIMIT_KV.put(kvKey, JSON.stringify(payload), { expirationTtl: CAPABILITIES_KV_TTL_SEC });
      } catch (_) {
        // fail-open
      }
    }

    return ok({
      ...payload,
      cached: false,
      subrequest_count: Math.min(COMP_CAPABILITIES_SUBREQUEST_CEILING, Number(miProbe.subrequests || 0)),
      subrequest_ceiling: COMP_CAPABILITIES_SUBREQUEST_CEILING
    });
  });
}

/**
 * Core single-item comp refresh helper reused by POST /api/comps/refresh,
 * POST /api/comps/refresh-batch, and market-alerts.js.
 */
export async function executeSingleItemCompRefresh(env, userId, {
  item = null,
  query = '',
  force = false,
  actor = 'jon_ui',
  route = 'POST /api/comps/refresh',
  maxSubrequests = COMP_SINGLE_SUBREQUEST_CEILING,
  preloadedAppToken = null,
  ownUsername = undefined
} = {}) {
  const db = env?.DB;
  const nowIso = new Date().toISOString().replace(/\.000Z$/, 'Z');
  const nowMs = Date.now();
  const isEphemeral = !item || !item.id;
  const attrs = item ? safeJsonParse(item.attributes) : {};
  const categoryId = attrs.category_id ? String(attrs.category_id).trim() : null;
  const searchQuery = String(query || (item ? buildDefaultItemQuery(item) : '')).trim();

  if (!searchQuery) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'A search query is required to refresh market comps.',
      subrequest_count: 0,
      subrequest_ceiling: maxSubrequests
    };
  }

  // Cooldown check (item-bound only, 0 subrequests)
  if (!isEphemeral && !force && db) {
    try {
      const latest = await db.prepare(`
        SELECT * FROM item_comp_snapshots
        WHERE user_id = ? AND item_id = ? AND status IN ('success', 'empty')
        ORDER BY fetched_at DESC
        LIMIT 1
      `).bind(userId, item.id).first();
      if (latest && latest.fetched_at && (nowMs - parseUtcMs(latest.fetched_at)) < COMP_REFRESH_ITEM_COOLDOWN_MS) {
        const [entries, soldComps] = await Promise.all([
          loadSnapshotEntries(db, userId, latest.id),
          loadValidSoldComps(db, userId, item.id)
        ]);
        const guidance = evaluatePricingGuidance({ item, activeSnapshot: latest, soldComps, nowMs });
        return {
          ok: true,
          httpStatus: 200,
          cached: true,
          cooldown_active: true,
          snapshot: latest,
          entries,
          sold_comps_raw: soldComps,
          guidance,
          subrequest_count: 0,
          subrequest_ceiling: maxSubrequests,
          ...adaptSnapshotToLegacyCompsResponse({
            query: latest.query_text || searchQuery,
            snapshot: latest,
            entries,
            soldComps,
            guidance,
            subrequestCount: 0,
            subrequestCeiling: maxSubrequests,
            cached: true
          })
        };
      }
    } catch (_) {
      // proceed if lookup fails
    }
  }

  let subrequestCount = 0;
  let appToken = preloadedAppToken;
  if (!appToken) {
    if (subrequestCount >= maxSubrequests) {
      return {
        ok: false,
        httpStatus: 429,
        error: 'Subrequest budget exhausted before token fetch.',
        subrequest_count: subrequestCount,
        subrequest_ceiling: maxSubrequests
      };
    }
    try {
      // Count 1 potential outbound subrequest for token acquisition unless already warm
      const tokenBefore = Date.now();
      appToken = await getEbayApplicationToken(env);
      const elapsed = Date.now() - tokenBefore;
      if (elapsed > 15) subrequestCount += 1;
    } catch (tokErr) {
      subrequestCount += 1;
      const statusCode = tokErr?.statusCode || 502;
      const errorMsg = tokErr?.message || 'Failed to authenticate eBay application credentials.';
      if (!isEphemeral && db) {
        const failedSnapId = `cs_${crypto.randomUUID()}`;
        const opId = createOperationId('comps');
        try {
          await db.batch([
            db.prepare(`
              INSERT INTO item_comp_snapshots (
                id, user_id, item_id, source, status, query_text, category_id, filters_json,
                http_status, error_code, error_message, item_price_at_fetch, item_floor_at_fetch,
                subrequest_count, actor, fetched_at, created_at
              ) VALUES (?, ?, ?, 'ebay_browse', 'failed', ?, ?, '{}', ?, 'TOKEN_ERROR', ?, ?, ?, ?, ?, ?, ?)
            `).bind(
              failedSnapId, userId, item.id, searchQuery, categoryId, statusCode, errorMsg,
              item.current_list_price != null ? Number(item.current_list_price) : null,
              resolveItemEffectiveFloor(item),
              subrequestCount, actor, nowIso, nowIso
            ),
            buildAuditStatement(db, {
              operation_id: opId,
              phase: 'single',
              user_id: userId,
              item_id: item.id,
              sku_snapshot: item.sku || null,
              title_snapshot: item.item_name || null,
              actor,
              operation: SYNC_OPERATIONS.PULL_EBAY_COMPS,
              direction: 'ebay_to_outpost',
              route,
              ebay_listing_id: item.ebay_listing_id || null,
              result: 'failed',
              error_message: errorMsg,
              reversible: false,
              irreversible_reason: 'Read-only market data cache; no item or listing fields changed.'
            })
          ]);
        } catch (_) {}
      }
      return {
        ok: false,
        httpStatus: statusCode,
        error: errorMsg,
        error_code: 'TOKEN_ERROR',
        subrequest_count: subrequestCount,
        subrequest_ceiling: maxSubrequests
      };
    }
  }

  const resolvedOwnUser = ownUsername !== undefined
    ? ownUsername
    : (db ? await loadOwnEbayUsername(db, userId) : null);

  if (subrequestCount >= maxSubrequests) {
    return {
      ok: false,
      httpStatus: 429,
      error: 'Subrequest budget exhausted before Browse API call.',
      subrequest_count: subrequestCount,
      subrequest_ceiling: maxSubrequests
    };
  }

  const filtersObj = {
    buyingOptions: 'FIXED_PRICE',
    priceCurrency: 'USD',
    itemLocationCountry: 'US',
    limit: 50
  };

  subrequestCount += 1;
  const browseRes = await searchEbayActiveComps(env, appToken, {
    query: searchQuery,
    categoryId,
    limit: 50
  });

  if (!browseRes.ok) {
    const httpOut = browseRes.status === 429 ? 429 : (browseRes.status === 504 ? 504 : 502);
    if (!isEphemeral && db) {
      const failedSnapId = `cs_${crypto.randomUUID()}`;
      const opId = createOperationId('comps');
      try {
        await db.batch([
          db.prepare(`
            INSERT INTO item_comp_snapshots (
              id, user_id, item_id, source, status, query_text, category_id, filters_json,
              http_status, error_code, error_message, item_price_at_fetch, item_floor_at_fetch,
              subrequest_count, actor, fetched_at, created_at
            ) VALUES (?, ?, ?, 'ebay_browse', 'failed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            failedSnapId, userId, item.id, searchQuery, categoryId, JSON.stringify(filtersObj),
            browseRes.status, browseRes.errorCode, browseRes.errorMessage,
            item.current_list_price != null ? Number(item.current_list_price) : null,
            resolveItemEffectiveFloor(item),
            subrequestCount, actor, nowIso, nowIso
          ),
          buildAuditStatement(db, {
            operation_id: opId,
            phase: 'single',
            user_id: userId,
            item_id: item.id,
            sku_snapshot: item.sku || null,
            title_snapshot: item.item_name || null,
            actor,
            operation: SYNC_OPERATIONS.PULL_EBAY_COMPS,
            direction: 'ebay_to_outpost',
            route,
            ebay_listing_id: item.ebay_listing_id || null,
            result: 'failed',
            error_code: browseRes.errorCode,
            error_message: browseRes.errorMessage,
            reversible: false,
            irreversible_reason: 'Read-only market data cache; no item or listing fields changed.'
          })
        ]);
      } catch (_) {}
    }
    return {
      ok: false,
      httpStatus: httpOut,
      upstream_status: browseRes.status,
      error_code: browseRes.errorCode,
      error: browseRes.errorMessage,
      subrequest_count: subrequestCount,
      subrequest_ceiling: maxSubrequests
    };
  }

  let effectiveQuery = searchQuery;
  let parsed = parseBrowseSummaryItems(browseRes.data?.itemSummaries || [], {
    query: searchQuery,
    ownUsername: resolvedOwnUser,
    ownListingId: item?.ebay_listing_id || null,
    upstreamTotal: browseRes.data?.total || 0,
    anchorPrice: item?.current_list_price
  });

  // Relaxed retry ONLY when valid < 3 and budget allows
  if (parsed.stats.valid_count < 3 && subrequestCount < maxSubrequests) {
    const relaxed = relaxCompQuery(searchQuery);
    if (relaxed) {
      subrequestCount += 1;
      const retryRes = await searchEbayActiveComps(env, appToken, {
        query: relaxed,
        categoryId: null,
        limit: 50
      });
      if (retryRes.ok) {
        const retryParsed = parseBrowseSummaryItems(retryRes.data?.itemSummaries || [], {
          query: relaxed,
          ownUsername: resolvedOwnUser,
          ownListingId: item?.ebay_listing_id || null,
          upstreamTotal: retryRes.data?.total || 0,
          anchorPrice: item?.current_list_price
        });
        if (retryParsed.stats.valid_count > parsed.stats.valid_count) {
          parsed = retryParsed;
          effectiveQuery = relaxed;
        }
      }
    }
  }

  const snapStatus = parsed.stats.entries_count === 0 ? 'empty' : 'success';
  const snapshotRecord = {
    id: isEphemeral ? null : `cs_${crypto.randomUUID()}`,
    user_id: userId,
    item_id: isEphemeral ? null : item.id,
    source: 'ebay_browse',
    status: snapStatus,
    query_text: effectiveQuery,
    category_id: categoryId,
    filters_json: JSON.stringify(filtersObj),
    http_status: browseRes.status,
    error_code: null,
    error_message: null,
    upstream_total: parsed.stats.upstream_total,
    entries_count: parsed.stats.entries_count,
    valid_count: parsed.stats.valid_count,
    excluded_own_count: parsed.stats.excluded_own_count,
    shipping_unknown_count: parsed.stats.shipping_unknown_count,
    min_landed: parsed.stats.min_landed,
    p25_landed: parsed.stats.p25_landed,
    median_landed: parsed.stats.median_landed,
    p75_landed: parsed.stats.p75_landed,
    max_landed: parsed.stats.max_landed,
    item_price_at_fetch: item?.current_list_price != null ? Number(item.current_list_price) : null,
    item_floor_at_fetch: item ? resolveItemEffectiveFloor(item) : null,
    subrequest_count: subrequestCount,
    actor,
    fetched_at: nowIso,
    created_at: nowIso
  };

  // Ephemeral mode (Edge Case #2): zero D1 writes
  if (isEphemeral || !db) {
    const guidance = item ? evaluatePricingGuidance({ item, activeSnapshot: snapshotRecord, soldComps: [], nowMs }) : null;
    return {
      ok: true,
      httpStatus: 200,
      ephemeral: true,
      cached: false,
      snapshot: snapshotRecord,
      entries: parsed.entries,
      sold_comps_raw: [],
      guidance,
      subrequest_count: subrequestCount,
      subrequest_ceiling: maxSubrequests,
      ...adaptSnapshotToLegacyCompsResponse({
        query: effectiveQuery,
        snapshot: snapshotRecord,
        entries: parsed.entries,
        soldComps: [],
        guidance,
        subrequestCount,
        subrequestCeiling: maxSubrequests,
        cached: false
      })
    };
  }

  // Persist snapshot + entries + retention prune + sync_audit atomically
  const snapshotId = snapshotRecord.id;
  const opId = createOperationId('comps');
  const statements = [
    db.prepare(`
      INSERT INTO item_comp_snapshots (
        id, user_id, item_id, source, status, query_text, category_id, filters_json,
        http_status, error_code, error_message, upstream_total, entries_count, valid_count,
        excluded_own_count, shipping_unknown_count, min_landed, p25_landed, median_landed,
        p75_landed, max_landed, item_price_at_fetch, item_floor_at_fetch,
        subrequest_count, actor, fetched_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      snapshotId, userId, item.id, snapshotRecord.source, snapshotRecord.status,
      snapshotRecord.query_text, snapshotRecord.category_id, snapshotRecord.filters_json,
      snapshotRecord.http_status, null, null,
      snapshotRecord.upstream_total, snapshotRecord.entries_count, snapshotRecord.valid_count,
      snapshotRecord.excluded_own_count, snapshotRecord.shipping_unknown_count,
      snapshotRecord.min_landed, snapshotRecord.p25_landed, snapshotRecord.median_landed,
      snapshotRecord.p75_landed, snapshotRecord.max_landed,
      snapshotRecord.item_price_at_fetch, snapshotRecord.item_floor_at_fetch,
      subrequestCount, actor, nowIso, nowIso
    )
  ];

  const savedEntries = [];
  for (const e of parsed.entries) {
    const mcId = `mc-${crypto.randomUUID()}`;
    savedEntries.push({ ...e, id: mcId, item_id: item.id, user_id: userId, snapshot_id: snapshotId, observed_at: nowIso });
    statements.push(
      db.prepare(`
        INSERT INTO market_comps (
          id, item_id, user_id, source, comp_title, list_price, shipping_fee, landed_cost,
          condition_id, condition_label, ebay_item_id, comp_url, observed_at,
          is_valid, notes, snapshot_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        mcId, item.id, userId, e.source, e.comp_title, e.list_price, e.shipping_fee, e.landed_cost,
        e.condition_id, e.condition_label, e.ebay_item_id, e.comp_url, nowIso,
        e.is_valid, e.notes, snapshotId, nowIso
      )
    );
  }

  // Retention pruning (Decision D5 & Edge Case #4):
  // Keep latest COMP_SNAPSHOT_RETENTION snapshots per (user_id, item_id).
  // NEVER delete manual/Muse market_comps where snapshot_id IS NULL.
  const oldSnapsRes = await db.prepare(`
    SELECT id FROM item_comp_snapshots
    WHERE user_id = ? AND item_id = ? AND id != ?
    ORDER BY fetched_at DESC, rowid DESC
    LIMIT -1 OFFSET ?
  `).bind(userId, item.id, snapshotId, COMP_SNAPSHOT_RETENTION - 1).all().catch(() => ({ results: [] }));

  const prunedIds = (oldSnapsRes?.results || []).map(r => r.id).filter(Boolean);
  for (const oldId of prunedIds) {
    statements.push(
      db.prepare(
        "DELETE FROM market_comps WHERE user_id = ? AND item_id = ? AND snapshot_id = ? AND source IN ('ebay_browse', 'ebay_sold')"
      ).bind(userId, item.id, oldId)
    );
    statements.push(
      db.prepare('DELETE FROM item_comp_snapshots WHERE user_id = ? AND id = ?').bind(userId, oldId)
    );
  }

  statements.push(
    buildAuditStatement(db, {
      operation_id: opId,
      phase: 'single',
      user_id: userId,
      item_id: item.id,
      sku_snapshot: item.sku || null,
      title_snapshot: item.item_name || null,
      actor,
      operation: SYNC_OPERATIONS.PULL_EBAY_COMPS,
      direction: 'ebay_to_outpost',
      route,
      ebay_listing_id: item.ebay_listing_id || null,
      changes: [
        { field: 'valid_count', before: null, after: snapshotRecord.valid_count },
        { field: 'median_landed', before: null, after: snapshotRecord.median_landed }
      ],
      result: 'no_changes',
      reversible: false,
      irreversible_reason: 'Comps fetched (preview): read-only market data cache; no item or listing fields changed.'
    })
  );

  try {
    await db.batch(statements);
  } catch (batchErr) {
    // Compensating rollback in case partial state occurred
    try {
      await db.prepare('DELETE FROM market_comps WHERE user_id = ? AND snapshot_id = ?').bind(userId, snapshotId).run();
      await db.prepare('DELETE FROM item_comp_snapshots WHERE user_id = ? AND id = ?').bind(userId, snapshotId).run();
    } catch (_) {}
    throw batchErr;
  }

  const soldComps = await loadValidSoldComps(db, userId, item.id);
  const guidance = evaluatePricingGuidance({ item, activeSnapshot: snapshotRecord, soldComps, nowMs });

  return {
    ok: true,
    httpStatus: 200,
    cached: false,
    snapshot: snapshotRecord,
    entries: savedEntries,
    sold_comps_raw: soldComps,
    pruned_snapshot_count: prunedIds.length,
    guidance,
    subrequest_count: subrequestCount,
    subrequest_ceiling: maxSubrequests,
    ...adaptSnapshotToLegacyCompsResponse({
      query: effectiveQuery,
      snapshot: snapshotRecord,
      entries: savedEntries,
      soldComps,
      guidance,
      subrequestCount,
      subrequestCeiling: maxSubrequests,
      cached: false
    })
  };
}

/**
 * POST /api/comps/refresh
 */
export async function onRequestRefreshPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);
    const body = await request.json().catch(() => ({}));
    const itemId = body.item_id ? String(body.item_id).trim() : '';
    const query = body.query ? String(body.query).trim() : '';
    const force = body.force === true;

    let item = null;
    if (itemId) {
      item = await env.DB.prepare(
        'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
      ).bind(itemId, userId).first();
      if (!item) return err('Item not found', 404);
    } else if (!query) {
      return err('Either item_id or query is required.', 400);
    }

    const result = await executeSingleItemCompRefresh(env, userId, {
      item,
      query,
      force,
      actor,
      route: 'POST /api/comps/refresh',
      maxSubrequests: COMP_SINGLE_SUBREQUEST_CEILING
    });

    if (!result.ok) {
      return ok({
        success: false,
        error: result.error,
        error_code: result.error_code || null,
        upstream_status: result.upstream_status || null,
        subrequest_count: result.subrequest_count,
        subrequest_ceiling: result.subrequest_ceiling
      }, result.httpStatus || 502);
    }

    return ok(result, 200);
  });
}

/**
 * Bounded batch comp refresh helper reused by POST /api/comps/refresh-batch
 * and market-alerts.js (Decision D2 Option A).
 */
export async function runBoundedCompRefreshBatch(env, userId, {
  itemIds = null,
  mode = 'stalest',
  force = false,
  actor = 'jon_ui',
  maxItems = COMP_BATCH_MAX_ITEMS,
  maxSubrequests = COMP_BATCH_SUBREQUEST_CEILING
} = {}) {
  const db = env?.DB;
  if (!db) throw new Error('Database not available');

  const nowMs = Date.now();
  const lastBatchMs = lastBatchRefreshByUser.get(userId) || 0;
  if (!force && lastBatchMs > 0 && (nowMs - lastBatchMs) < COMP_REFRESH_BATCH_COOLDOWN_MS) {
    return {
      ok: false,
      httpStatus: 429,
      error: 'Batch comp refresh is on a 5-minute cooldown. Please wait before running again.',
      cooldown_active: true,
      subrequest_count: 0,
      subrequest_ceiling: maxSubrequests
    };
  }

  let targetItems = [];
  if (Array.isArray(itemIds) && itemIds.length > 0) {
    const uniqueIds = Array.from(new Set(itemIds.map(id => String(id || '').trim()).filter(Boolean))).slice(0, maxItems);
    for (const id of uniqueIds) {
      const row = await db.prepare('SELECT * FROM auction_items WHERE id = ? AND user_id = ?').bind(id, userId).first();
      if (row) targetItems.push(row);
    }
  } else {
    // Stalest Listed items with current_list_price >= $25
    const res = await db.prepare(`
      SELECT i.*,
        (SELECT s.fetched_at FROM item_comp_snapshots s
         WHERE s.user_id = i.user_id AND s.item_id = i.id AND s.status IN ('success', 'empty')
         ORDER BY s.fetched_at DESC LIMIT 1) AS latest_comp_fetched_at
      FROM auction_items i
      WHERE i.user_id = ? AND i.status = 'Listed' AND COALESCE(i.current_list_price, 0) >= ?
        AND (i.bundle_parent_id IS NULL OR i.bundle_parent_id = '')
      ORDER BY latest_comp_fetched_at IS NOT NULL ASC, latest_comp_fetched_at ASC
      LIMIT ?
    `).bind(userId, COMP_STALE_RULE_MIN_PRICE, maxItems).all();
    targetItems = res?.results || [];
  }

  if (targetItems.length === 0) {
    return {
      ok: true,
      httpStatus: 200,
      mode,
      processed: 0,
      refreshed: 0,
      failed: 0,
      cached: 0,
      skipped_budget: [],
      results: [],
      subrequest_count: 0,
      subrequest_ceiling: maxSubrequests
    };
  }

  let totalSubrequests = 0;
  let sharedToken = null;
  const ownUsername = await loadOwnEbayUsername(db, userId);

  try {
    const t0 = Date.now();
    sharedToken = await getEbayApplicationToken(env);
    if (Date.now() - t0 > 15) totalSubrequests += 1;
  } catch (e) {
    totalSubrequests += 1;
    return {
      ok: false,
      httpStatus: e?.statusCode || 502,
      error: e?.message || 'Failed to acquire eBay application token.',
      subrequest_count: totalSubrequests,
      subrequest_ceiling: maxSubrequests
    };
  }

  const results = [];
  const skippedBudget = [];
  let refreshed = 0;
  let failed = 0;
  let cachedCount = 0;

  for (const item of targetItems) {
    const remaining = maxSubrequests - totalSubrequests;
    if (remaining < 1) {
      skippedBudget.push(item.id);
      continue;
    }
    const perItemCap = Math.min(2, remaining);
    const r = await executeSingleItemCompRefresh(env, userId, {
      item,
      force,
      actor,
      route: 'POST /api/comps/refresh-batch',
      maxSubrequests: perItemCap,
      preloadedAppToken: sharedToken,
      ownUsername
    });
    totalSubrequests += Number(r.subrequest_count || 0);
    if (r.ok) {
      if (r.cached) cachedCount += 1;
      else refreshed += 1;
      results.push({
        item_id: item.id,
        sku: item.sku || null,
        ok: true,
        cached: Boolean(r.cached),
        status: r.snapshot?.status || 'success',
        valid_count: r.snapshot?.valid_count ?? 0,
        median_landed: r.snapshot?.median_landed ?? null,
        position: r.guidance?.position || 'insufficient_data',
        subrequest_count: r.subrequest_count
      });
    } else {
      failed += 1;
      results.push({
        item_id: item.id,
        sku: item.sku || null,
        ok: false,
        error: r.error,
        error_code: r.error_code || null,
        subrequest_count: r.subrequest_count
      });
    }
  }

  // Only apply the 5-minute batch cooldown when at least 1 item actually refreshed,
  // so transient token errors or 100%-failed batches do not lock out retries.
  if (refreshed > 0) {
    lastBatchRefreshByUser.set(userId, nowMs);
  }

  return {
    ok: true,
    success: true,
    httpStatus: 200,
    mode,
    processed: results.length,
    refreshed,
    cached: cachedCount,
    failed,
    skipped_budget: skippedBudget,
    results,
    subrequest_count: totalSubrequests,
    subrequest_ceiling: maxSubrequests
  };
}

/**
 * POST /api/comps/refresh-batch
 */
export async function onRequestRefreshBatchPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);
    const body = await request.json().catch(() => ({}));
    const itemIds = Array.isArray(body.item_ids) ? body.item_ids : null;
    if (itemIds && itemIds.length > COMP_BATCH_MAX_ITEMS) {
      return err(`Maximum ${COMP_BATCH_MAX_ITEMS} items per batch refresh.`, 400);
    }

    const res = await runBoundedCompRefreshBatch(env, userId, {
      itemIds,
      mode: body.mode || (itemIds ? 'explicit' : 'stalest'),
      force: body.force === true,
      actor,
      maxItems: COMP_BATCH_MAX_ITEMS,
      maxSubrequests: COMP_BATCH_SUBREQUEST_CEILING
    });

    if (!res.ok) {
      return ok({
        success: false,
        error: res.error,
        cooldown_active: Boolean(res.cooldown_active),
        subrequest_count: res.subrequest_count,
        subrequest_ceiling: res.subrequest_ceiling
      }, res.httpStatus || 502);
    }

    return ok(res, 200);
  });
}

/**
 * GET /api/comps/snapshots?item_id=&limit=5
 * Pure D1 read (0 subrequests).
 */
async function loadUserItemTrackingPrefs(db, userId) {
  try {
    const row = await db.prepare(
      'SELECT track_shipping_package, track_storage_location FROM outpost_sync_settings WHERE user_id = ? LIMIT 1'
    ).bind(userId).first();
    return {
      trackShippingPackage: row ? Number(row.track_shipping_package ?? 1) !== 0 : true,
      trackStorageLocation: row ? Number(row.track_storage_location ?? 1) !== 0 : true
    };
  } catch (_) {
    return { trackShippingPackage: true, trackStorageLocation: true };
  }
}

export async function onRequestSnapshotsGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const itemId = (url.searchParams.get('item_id') || '').trim();
    const limit = Math.min(20, Math.max(1, parseInt(url.searchParams.get('limit') || '5', 10) || 5));
    if (!itemId) return err('item_id query parameter is required.', 400);

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    let snapshots = [];
    try {
      const snapRes = await env.DB.prepare(`
        SELECT * FROM item_comp_snapshots
        WHERE user_id = ? AND item_id = ?
        ORDER BY fetched_at DESC, rowid DESC
        LIMIT ?
      `).bind(userId, itemId, limit).all();
      snapshots = snapRes?.results || [];
    } catch (e) {
      if (!String(e?.message || '').includes('no such table')) throw e;
    }

    const latestSuccessful = snapshots.find(s => s.status === 'success' || s.status === 'empty') || null;
    const [entries, soldComps, baselineRow] = await Promise.all([
      latestSuccessful ? loadSnapshotEntries(env.DB, userId, latestSuccessful.id) : Promise.resolve([]),
      loadValidSoldComps(env.DB, userId, itemId),
      loadBaselineSnapshotRow(env.DB, userId, itemId)
    ]);
    const baselineSnap = baselineRow?.ebay_snapshot || null;

    let photoVerif = null;
    try {
      photoVerif = await env.DB.prepare(
        'SELECT health_status, broken_url_count, low_res_url_count, parity_status, visual_status, health_checked_at FROM item_photo_verifications WHERE user_id = ? AND item_id = ? LIMIT 1'
      ).bind(userId, itemId).first();
    } catch (_) {
      // gracefully skip if table absent
    }

    const photoInfo = resolveItemPhotoInfo(item, baselineSnap);
    const trackingPrefs = await loadUserItemTrackingPrefs(env.DB, userId);
    const completeness = computeListingCompleteness(item, { ...photoInfo, photoVerification: photoVerif, ...trackingPrefs });
    const descriptionSync = computeDescriptionSyncStatus(item, baselineSnap, baselineRow);
    const aspectsSync = computeAspectsSyncStatus(item, baselineSnap, baselineRow);
    const conditionDescriptionSync = computeConditionDescriptionSyncStatus(item, baselineSnap, baselineRow);
    const guidance = evaluatePricingGuidance({ item, activeSnapshot: latestSuccessful, soldComps });
    const defaultQuery = latestSuccessful?.query_text || buildDefaultItemQuery(item);

    return ok({
      item_id: itemId,
      snapshots,
      latest_snapshot: snapshots[0] || null,
      latest_successful_snapshot: latestSuccessful,
      entries,
      sold_comps: soldComps,
      guidance,
      completeness,
      description_sync: descriptionSync,
      aspects_sync: aspectsSync,
      condition_description_sync: conditionDescriptionSync,
      query: defaultQuery,
      ebay_search_url: buildEbaySoldSearchUrl(defaultQuery),
      terapeak_url: buildTerapeakSoldUrl(defaultQuery),
      subrequest_count: 0
    });
  });
}

/**
 * GET /api/items/completeness?status=Listed
 * Pure D1 read (0 subrequests). Correlated LIMIT 1 subqueries guarantee zero row fan-out (Edge Case #3).
 */
export async function onRequestCompletenessGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const statusParam = (url.searchParams.get('status') || '').trim();
    const rawStatuses = statusParam
      ? statusParam.split(',').map(s => s.trim()).filter(Boolean)
      : ['Listed', 'Available'];
    const allowedStatusSet = new Set(rawStatuses);
    const includeAll = rawStatuses.length === 0;

    // Static SQL with correlated LIMIT 1 subqueries (strictly 1 row per item, zero interpolation)
    let rows = [];
    try {
      const res = await env.DB.prepare(`
        SELECT i.*,
          (SELECT s.id FROM item_comp_snapshots s
           WHERE s.user_id = i.user_id AND s.item_id = i.id AND s.status IN ('success', 'empty')
           ORDER BY s.fetched_at DESC, s.rowid DESC LIMIT 1) AS comp_snap_id,
          (SELECT s.status FROM item_comp_snapshots s
           WHERE s.user_id = i.user_id AND s.item_id = i.id AND s.status IN ('success', 'empty')
           ORDER BY s.fetched_at DESC, s.rowid DESC LIMIT 1) AS comp_snap_status,
          (SELECT s.valid_count FROM item_comp_snapshots s
           WHERE s.user_id = i.user_id AND s.item_id = i.id AND s.status IN ('success', 'empty')
           ORDER BY s.fetched_at DESC, s.rowid DESC LIMIT 1) AS comp_snap_valid_count,
          (SELECT s.median_landed FROM item_comp_snapshots s
           WHERE s.user_id = i.user_id AND s.item_id = i.id AND s.status IN ('success', 'empty')
           ORDER BY s.fetched_at DESC, s.rowid DESC LIMIT 1) AS comp_snap_median_landed,
          (SELECT s.p25_landed FROM item_comp_snapshots s
           WHERE s.user_id = i.user_id AND s.item_id = i.id AND s.status IN ('success', 'empty')
           ORDER BY s.fetched_at DESC, s.rowid DESC LIMIT 1) AS comp_snap_p25_landed,
          (SELECT s.p75_landed FROM item_comp_snapshots s
           WHERE s.user_id = i.user_id AND s.item_id = i.id AND s.status IN ('success', 'empty')
           ORDER BY s.fetched_at DESC, s.rowid DESC LIMIT 1) AS comp_snap_p75_landed,
          (SELECT s.fetched_at FROM item_comp_snapshots s
           WHERE s.user_id = i.user_id AND s.item_id = i.id AND s.status IN ('success', 'empty')
           ORDER BY s.fetched_at DESC, s.rowid DESC LIMIT 1) AS comp_snap_fetched_at,
          (SELECT es.ebay_snapshot_json FROM ebay_sync_snapshots es
           WHERE es.user_id = i.user_id AND es.item_id = i.id
           LIMIT 1) AS ebay_snapshot_json
        FROM auction_items i
        WHERE i.user_id = ?
          AND (i.bundle_parent_id IS NULL OR i.bundle_parent_id = '')
        ORDER BY i.created_at DESC
      `).bind(userId).all();
      rows = (res?.results || []).filter(r => includeAll || allowedStatusSet.has(r.status));
    } catch (e) {
      // Graceful fallback when minimal mock schema lacks ebay_sync_snapshots or item_comp_snapshots
      if (!String(e?.message || '').includes('no such table')) throw e;
      const fallbackRes = await env.DB.prepare(`
        SELECT i.*
        FROM auction_items i
        WHERE i.user_id = ?
          AND (i.bundle_parent_id IS NULL OR i.bundle_parent_id = '')
        ORDER BY i.created_at DESC
      `).bind(userId).all();
      rows = (fallbackRes?.results || []).filter(r => includeAll || allowedStatusSet.has(r.status));
    }

    // Load valid sold comps and Rec #5 photo verification once (0 subrequests)
    let soldByItem = new Map();
    try {
      const soldRes = await env.DB.prepare(`
        SELECT item_id, source, landed_cost, observed_at, created_at, is_valid, snapshot_id
        FROM market_comps
        WHERE user_id = ? AND source = 'ebay_sold' AND is_valid = 1
      `).bind(userId).all();
      for (const s of soldRes?.results || []) {
        if (!soldByItem.has(s.item_id)) soldByItem.set(s.item_id, []);
        soldByItem.get(s.item_id).push(s);
      }
    } catch (_) {
      // skip if unavailable
    }

    const photoVerifByItem = new Map();
    try {
      const pvRes = await env.DB.prepare(
        'SELECT item_id, health_status, broken_url_count, low_res_url_count, parity_status, visual_status, health_checked_at FROM item_photo_verifications WHERE user_id = ?'
      ).bind(userId).all();
      for (const pv of pvRes?.results || []) {
        if (pv?.item_id) photoVerifByItem.set(pv.item_id, pv);
      }
    } catch (_) {
      // gracefully skip if table absent
    }

    const trackingPrefs = await loadUserItemTrackingPrefs(env.DB, userId);

    const byGrade = { Excellent: 0, Good: 0, 'Needs Work': 0, Poor: 0 };
    let scoreSum = 0;
    let aboveMarket = 0;
    let belowMarket = 0;
    let competitive = 0;
    let noSnapshot = 0;
    let staleCount = 0;
    let listedPhotosUnder4Count = 0;

    const nowMs = Date.now();
    const itemsOut = rows.map((row) => {
      const baselineJson = row.ebay_snapshot_json ? safeJsonParse(row.ebay_snapshot_json) : null;
      const photoInfo = resolveItemPhotoInfo(row, baselineJson);
      const comp = computeListingCompleteness(row, { ...photoInfo, photoVerification: photoVerifByItem.get(row.id) || null, ...trackingPrefs });
      const listedPhotosUnder4 = isListedPhotoUnder4(row, comp);
      if (listedPhotosUnder4) listedPhotosUnder4Count += 1;
      scoreSum += comp.score;
      byGrade[comp.grade] = (byGrade[comp.grade] || 0) + 1;

      const activeSnapshot = row.comp_snap_id ? {
        id: row.comp_snap_id,
        status: row.comp_snap_status,
        valid_count: row.comp_snap_valid_count,
        median_landed: row.comp_snap_median_landed,
        p25_landed: row.comp_snap_p25_landed,
        p75_landed: row.comp_snap_p75_landed,
        fetched_at: row.comp_snap_fetched_at
      } : null;

      const guidance = evaluatePricingGuidance({
        item: row,
        activeSnapshot,
        soldComps: soldByItem.get(row.id) || [],
        nowMs
      });

      if (!activeSnapshot) noSnapshot += 1;
      else if (guidance.freshness === 'stale') staleCount += 1;

      if (guidance.position === 'above_market') aboveMarket += 1;
      else if (guidance.position === 'below_market') belowMarket += 1;
      else if (guidance.position === 'competitive') competitive += 1;

      return {
        item_id: row.id,
        sku: row.sku || null,
        item_name: row.item_name || null,
        status: row.status,
        score: comp.score,
        score_label: comp.score_label,
        grade: comp.grade,
        excluded_fields: comp.excluded_fields,
        excluded_note: comp.excluded_note,
        photo_count: comp.photo_count,
        photo_source: comp.photo_source,
        listed_photos_under_4: listedPhotosUnder4,
        top_deductions: comp.top_deductions,
        position: guidance.position,
        benchmark: guidance.benchmark,
        benchmark_source: guidance.benchmark_source,
        freshness: guidance.freshness,
        confidence: guidance.confidence,
        suggested_price: guidance.suggested_price,
        floor_limited: guidance.floor_limited,
        fetched_at: activeSnapshot?.fetched_at || null
      };
    });

    return ok({
      items: itemsOut,
      summary: {
        total: itemsOut.length,
        avg_score: itemsOut.length > 0 ? Math.round(scoreSum / itemsOut.length) : 0,
        by_grade: byGrade,
        above_market: aboveMarket,
        below_market: belowMarket,
        competitive,
        no_snapshot: noSnapshot,
        stale: staleCount,
        listed_photos_under_4_count: listedPhotosUnder4Count
      },
      subrequest_count: 0
    });
  });
}
