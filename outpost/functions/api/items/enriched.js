import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { cleanItemName, cleanAthleteName, computeDaysOnMarket } from '../../utils/auction.js';
import {
  parseImageFromNotes,
  parseUserNote,
  cleanEbaySearchQuery,
  buildEbaySearchUrl,
  normalizeHttps
} from '../../utils/ebayUtils.js';
import { checkRateLimit } from '../../utils/rateLimit.js';
import { computePricingFloors } from '../../utils/auction.js';
import { enforceMinShippingCost } from '../../utils/constants.js';
import { resolveDefaultItemCondition } from '../../../src/utils/itemCategories.js';
import { resolveItemType, getSmartShippingDefault } from '../../utils/itemTypeSchema.js';
import { getListedCountsBreakdown } from '../ebay/reconcile-inventory.js';

// ============================================================
// GET /api/items/enriched
//   Returns items with comp data pre-joined, paginated.
//   Query params: status, invoice_id, q, page, limit
// ============================================================

const VALID_CHANNEL_FILTERS = new Set([
  'all',
  'ebay',
  'ebay_only',
  'facebook',
  'fb_only',
  'fb_active',
  'fb_needs_delist',
  'cross_listed',
  'not_listed',
  'unlisted'
]);

export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const status         = url.searchParams.get('status') || '';
    const includeSold    = url.searchParams.get('include_sold') === 'true' || url.searchParams.get('include_sold') === '1';
    const category       = url.searchParams.get('category') || '';
    const itemType       = url.searchParams.get('item_type') || '';
    const listingFormat  = url.searchParams.get('listing_format') || '';
    const listingStatus  = url.searchParams.get('listing_status') || '';
    const prepStatus     = url.searchParams.get('prep_status') || '';
    const sourceType     = (url.searchParams.get('source_type') || '').toLowerCase();
    const channelFilter  = (url.searchParams.get('channel') || '').trim().toLowerCase();
    if (channelFilter && !VALID_CHANNEL_FILTERS.has(channelFilter)) {
      return err(
        `Invalid channel filter "${channelFilter}". Valid values: all, ebay, ebay_only, facebook, fb_only, fb_active, fb_needs_delist, cross_listed, not_listed, unlisted.`,
        400
      );
    }
    const invoice_id     = url.searchParams.get('invoice_id') || '';
    const q              = url.searchParams.get('q') || '';
    const sortByParam    = url.searchParams.get('sort_by') || 'created_at';
    const sortDirParam   = (url.searchParams.get('sort_dir') || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const page           = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
    const limit          = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50')));
    const offset         = (page - 1) * limit;

    if (q) {
      const rl = await checkRateLimit(env.RATE_LIMIT_KV, `items-search:${payload.userId}`, 60, 60, true, env.RATE_LIMIT_DO);
      if (!rl.allowed) {
        return new Response(JSON.stringify({ error: 'Search rate limit exceeded. Please wait a moment before searching again.' }), {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': String(rl.retryAfter || 60)
          }
        });
      }
    }

    const LIVE_DAYS_ON_MARKET_SQL = "CASE WHEN i.status = 'Listed' THEN CAST(julianday('now') - julianday(COALESCE(NULLIF(TRIM(i.date_listed), ''), i.date_acquired, i.created_at)) AS INTEGER) ELSE COALESCE(i.days_on_market, 0) END";
    // Allowed sort columns (whitelist against SQL injection)
    const SORT_COLUMN_MAP = {
      'created_at': 'i.created_at',
      'item_name': 'i.item_name',
      'athlete_person': 'i.athlete_person',
      'status': 'i.status',
      'category': 'i.category',
      'true_total_cost': 'i.true_total_cost',
      'min_sell_price': 'i.min_sell_price',
      'suggested_list_price': 'i.suggested_list_price',
      'current_list_price': 'i.current_list_price',
      'target_margin_pct': 'i.target_margin_pct',
      'date_acquired': 'i.date_acquired',
      'date_listed': 'i.date_listed',
      'days_on_market': LIVE_DAYS_ON_MARKET_SQL,
      'sku': 'i.sku',
      'listing_format': 'i.listing_format',
      'listing_status': 'i.listing_status',
      'floor_price': 'i.floor_price',
      'buy_it_now_price': 'i.buy_it_now_price',
      'item_condition': 'i.item_condition',
      'prep_status': 'i.prep_status',
      'framing_status': 'i.framing_status',
      'storage_location': 'i.storage_location',
      'source_vendor': 'i.source_vendor',
      'net_profit': 'COALESCE(s.net_profit, (COALESCE(i.current_list_price, i.suggested_list_price, 0) - i.true_total_cost))',
      'margin': 'COALESCE(i.target_margin_pct, 0)',
      'days_in_inventory': LIVE_DAYS_ON_MARKET_SQL
    };
    const sortCol = SORT_COLUMN_MAP[sortByParam] || 'i.created_at';
    const STATUS_CASE_SQL = `CASE LOWER(TRIM(i.status))
      WHEN 'listed' THEN 1
      WHEN 'available' THEN 2
      WHEN 'kept for self' THEN 3
      WHEN 'draft' THEN 4
      WHEN 'unsold' THEN 5
      WHEN 'returned' THEN 6
      ELSE 7
    END`;
    // Live listing evidence (eBay id or status Listed) overrides a stale stored 'Draft'
    // so already-live rows match the Active filter without a data repair.
    const EFFECTIVE_LISTING_STATUS_SQL = "CASE WHEN i.listing_status IN ('Sold','Unsold') THEN i.listing_status WHEN (i.ebay_listing_id IS NOT NULL AND TRIM(i.ebay_listing_id) <> '') OR LOWER(TRIM(i.status)) = 'listed' THEN 'Active' ELSE COALESCE(NULLIF(TRIM(i.listing_status), ''), 'Draft') END";

    let orderByClause;
    if (sortByParam === 'status') {
      orderByClause = `ORDER BY ${STATUS_CASE_SQL} ${sortDirParam}, i.created_at DESC`;
    } else if (sortByParam === 'net_profit') {
      orderByClause = `ORDER BY COALESCE(s.net_profit, (COALESCE(i.current_list_price, i.suggested_list_price, 0) - i.true_total_cost)) ${sortDirParam}, i.created_at DESC`;
    } else if (sortByParam === 'margin') {
      orderByClause = `ORDER BY COALESCE(i.target_margin_pct, 0) ${sortDirParam}, i.created_at DESC`;
    } else if (sortByParam === 'days_in_inventory' || sortByParam === 'days_on_market') {
      orderByClause = `ORDER BY ${LIVE_DAYS_ON_MARKET_SQL} ${sortDirParam}, i.created_at DESC`;
    } else if (sortByParam === 'created_at' && sortDirParam === 'DESC' && (!status || status === 'All')) {
      orderByClause = `ORDER BY ${STATUS_CASE_SQL} ASC, i.created_at DESC`;
    } else {
      orderByClause = `ORDER BY ${sortCol} ${sortDirParam}`;
    }

    // Build dynamic WHERE clauses
    const conditions = ['i.user_id = ?'];
    const bindings   = [payload.userId];

    if (status && status.toLowerCase() !== 'all') {
      if (status === 'active') {
        conditions.push("i.status IN ('Available', 'Listed')");
      } else {
        conditions.push('i.status = ?');
        bindings.push(status);
      }
    } else if (!includeSold) {
      conditions.push("i.status != 'Sold'");
    }
    if (category && category !== 'All') {
      conditions.push('i.category = ?');
      bindings.push(category);
    }
    if (itemType && itemType !== 'All') {
      conditions.push('i.item_type = ?');
      bindings.push(itemType);
    }
    if (listingFormat && listingFormat !== 'All') {
      conditions.push('i.listing_format = ?');
      bindings.push(listingFormat);
    }
    if (listingStatus && listingStatus !== 'All') {
      conditions.push(`${EFFECTIVE_LISTING_STATUS_SQL} = ?`);
      bindings.push(listingStatus);
    }
    if (prepStatus && prepStatus !== 'All') {
      conditions.push('i.prep_status = ?');
      bindings.push(prepStatus);
    }
    const VINE_SOURCE_SQL = "(i.is_vinescout = 1 OR EXISTS (SELECT 1 FROM auction_invoices inv_v WHERE inv_v.id = i.invoice_id AND inv_v.invoice_ref LIKE 'AMAZON-%') OR (i.attributes IS NOT NULL AND json_valid(i.attributes) AND (json_extract(i.attributes, '$.is_vinescout') = 1 OR json_extract(i.attributes, '$.source') = 'amazon_vinescout')))";
    if (sourceType === 'vine') {
      conditions.push(VINE_SOURCE_SQL);
    } else if (sourceType === 'paid') {
      conditions.push(`NOT ${VINE_SOURCE_SQL}`);
    }
    let channelPredicateSql = null;
    if (channelFilter === 'facebook') {
      channelPredicateSql = "EXISTS (SELECT 1 FROM channel_listings cl_f WHERE cl_f.item_id = i.id AND cl_f.user_id = i.user_id AND cl_f.channel = 'facebook_marketplace')";
    } else if (channelFilter === 'ebay') {
      channelPredicateSql = "i.ebay_listing_id IS NOT NULL AND TRIM(i.ebay_listing_id) <> ''";
    } else if (channelFilter === 'ebay_only') {
      channelPredicateSql = "i.ebay_listing_id IS NOT NULL AND TRIM(i.ebay_listing_id) <> '' AND NOT EXISTS (SELECT 1 FROM channel_listings cl_f WHERE cl_f.item_id = i.id AND cl_f.user_id = i.user_id AND cl_f.channel = 'facebook_marketplace' AND cl_f.channel_status IN ('active', 'pending_pickup', 'needs_delist'))";
    } else if (channelFilter === 'fb_only') {
      channelPredicateSql = "(i.ebay_listing_id IS NULL OR TRIM(i.ebay_listing_id) = '') AND EXISTS (SELECT 1 FROM channel_listings cl_f WHERE cl_f.item_id = i.id AND cl_f.user_id = i.user_id AND cl_f.channel = 'facebook_marketplace' AND cl_f.channel_status IN ('active', 'pending_pickup', 'needs_delist', 'draft'))";
    } else if (channelFilter === 'cross_listed') {
      channelPredicateSql = "i.ebay_listing_id IS NOT NULL AND TRIM(i.ebay_listing_id) <> '' AND EXISTS (SELECT 1 FROM channel_listings cl_f WHERE cl_f.item_id = i.id AND cl_f.user_id = i.user_id AND cl_f.channel = 'facebook_marketplace' AND cl_f.channel_status IN ('active', 'pending_pickup', 'needs_delist'))";
    } else if (channelFilter === 'fb_active') {
      channelPredicateSql = "EXISTS (SELECT 1 FROM channel_listings cl_f WHERE cl_f.item_id = i.id AND cl_f.user_id = i.user_id AND cl_f.channel = 'facebook_marketplace' AND cl_f.channel_status IN ('active', 'pending_pickup'))";
    } else if (channelFilter === 'fb_needs_delist') {
      channelPredicateSql = "EXISTS (SELECT 1 FROM channel_listings cl_f WHERE cl_f.item_id = i.id AND cl_f.user_id = i.user_id AND cl_f.channel = 'facebook_marketplace' AND cl_f.channel_status = 'needs_delist')";
    } else if (channelFilter === 'not_listed' || channelFilter === 'unlisted') {
      channelPredicateSql = "(i.ebay_listing_id IS NULL OR TRIM(i.ebay_listing_id) = '') AND NOT EXISTS (SELECT 1 FROM channel_listings cl_f WHERE cl_f.item_id = i.id AND cl_f.user_id = i.user_id AND cl_f.channel = 'facebook_marketplace' AND cl_f.channel_status IN ('active', 'pending_pickup', 'needs_delist'))";
    }
    if (channelPredicateSql) {
      conditions.push(channelPredicateSql);
    }
    if (invoice_id) { conditions.push('i.invoice_id = ?'); bindings.push(invoice_id); }
    if (q) {
      conditions.push("(i.item_name LIKE ? OR i.athlete_person LIKE ? OR i.category LIKE ? OR i.item_type LIKE ? OR i.item_subtype LIKE ? OR i.cert_number LIKE ? OR i.authenticator LIKE ? OR i.sku LIKE ? OR i.storage_location LIKE ? OR i.source_vendor LIKE ? OR (i.attributes IS NOT NULL AND json_valid(i.attributes) AND (json_extract(i.attributes, '$.brand') LIKE ? OR json_extract(i.attributes, '$.model') LIKE ?)))");
      const like = `%${q}%`;
      bindings.push(like, like, like, like, like, like, like, like, like, like, like, like);
    }

    const whereClause = conditions.join(' AND ');

    // Dynamic status counts breakdown across active inventory (matching non-status filters)
    const statusConditions = ['i.user_id = ?', "i.status != 'Sold'"];
    const statusBindings = [payload.userId];
    if (category && category !== 'All') {
      statusConditions.push('i.category = ?');
      statusBindings.push(category);
    }
    if (itemType && itemType !== 'All') {
      statusConditions.push('i.item_type = ?');
      statusBindings.push(itemType);
    }
    if (listingFormat && listingFormat !== 'All') {
      statusConditions.push('i.listing_format = ?');
      statusBindings.push(listingFormat);
    }
    if (listingStatus && listingStatus !== 'All') {
      statusConditions.push(`${EFFECTIVE_LISTING_STATUS_SQL} = ?`);
      statusBindings.push(listingStatus);
    }
    if (prepStatus && prepStatus !== 'All') {
      statusConditions.push('i.prep_status = ?');
      statusBindings.push(prepStatus);
    }
    if (sourceType === 'vine') {
      statusConditions.push(VINE_SOURCE_SQL);
    } else if (sourceType === 'paid') {
      statusConditions.push(`NOT ${VINE_SOURCE_SQL}`);
    }
    if (channelPredicateSql) {
      statusConditions.push(channelPredicateSql);
    }
    if (invoice_id) {
      statusConditions.push('i.invoice_id = ?');
      statusBindings.push(invoice_id);
    }
    if (q) {
      statusConditions.push("(i.item_name LIKE ? OR i.athlete_person LIKE ? OR i.category LIKE ? OR i.item_type LIKE ? OR i.item_subtype LIKE ? OR i.cert_number LIKE ? OR i.authenticator LIKE ? OR i.sku LIKE ? OR i.storage_location LIKE ? OR i.source_vendor LIKE ? OR (i.attributes IS NOT NULL AND json_valid(i.attributes) AND (json_extract(i.attributes, '$.brand') LIKE ? OR json_extract(i.attributes, '$.model') LIKE ?)))");
      const like = `%${q}%`;
      statusBindings.push(like, like, like, like, like, like, like, like, like, like, like, like);
    }

    const statusCountsSql = 'SELECT i.status, COUNT(*) AS count FROM auction_items i WHERE ' + statusConditions.join(' AND ') + ' GROUP BY i.status';

    const rowsSql = 'SELECT '
      + 'i.*, '
      + EFFECTIVE_LISTING_STATUS_SQL + ' AS effective_listing_status, '
      + 'inv.invoice_ref, '
      + "json_object('inv_discount', inv.discount, 'inv_shipping', inv.shipping, 'inv_tax', inv.tax, 'inv_buyers_premium', inv.buyers_premium) AS _inv_json, "
      + "json_object('comp_id', c.id, 'comp_1', c.comp_1, 'comp_2', c.comp_2, 'comp_3', c.comp_3, 'manual_avg', c.manual_avg, 'live_avg', c.live_avg, 'active_comp_1', c.active_comp_1, 'active_comp_2', c.active_comp_2, 'active_comp_3', c.active_comp_3, 'active_avg', c.active_avg, 'sold_count', c.sold_count, 'comp_ebay_search_url', c.ebay_search_url, 'recommended_list_price', c.recommended_list_price, 'comp_updated_at', c.updated_at) AS _comp_json, "
      + "json_object('sale_id', s.id, 'gross_sale_price', s.gross_sale_price, 'listing_price_at_sale', s.listing_price_at_sale, 'sale_price_source', s.sale_price_source, 'buyer_shipping_paid', s.buyer_shipping_paid, 'actual_shipping_cost', s.actual_shipping_cost, 'platform_fees_amt', s.platform_fees_amt, 'promoted_listing_fee', s.promoted_listing_fee, 'net_proceeds', s.net_proceeds, 'net_profit', s.net_profit, 'buyer_handle', s.buyer_handle, 'ebay_order_id', s.ebay_order_id, 'fee_reconciled_at', s.fee_reconciled_at) AS _sale_json, "
      + "json_object('recon_final_value_fee', r.final_value_fee, 'recon_promoted_listing_fee', r.promoted_listing_fee, 'recon_shipping_label_cost', r.shipping_label_cost) AS _recon_json "
      + 'FROM auction_items i '
      + 'LEFT JOIN auction_invoices inv ON inv.id = i.invoice_id '
      + 'LEFT JOIN auction_comps c ON i.id = c.item_id AND c.user_id = i.user_id '
      + 'LEFT JOIN auction_sales s ON i.id = s.item_id AND s.user_id = i.user_id '
      + 'LEFT JOIN ebay_fee_reconciliations r ON s.id = r.sale_id AND r.user_id = i.user_id '
      + 'WHERE ' + whereClause + ' '
      + orderByClause + ' '
      + 'LIMIT ? OFFSET ?';

    // OPT-A: Batch D1 queries into a single round trip.
    // If includeSold or explicit 'Sold' filter is requested, query count explicitly.
    // Otherwise, derive total directly from status_counts, eliminating countSql completely.
    const needsExplicitCount = includeSold || status === 'Sold';
    const countSql = 'SELECT COUNT(*) AS total FROM auction_items i WHERE ' + whereClause;

    let total = 0;
    const statusCounts = {};
    let rows = { results: [] };

    if (typeof env.DB.batch === 'function') {
      const batchStmts = [
        env.DB.prepare(statusCountsSql).bind(...statusBindings),
        env.DB.prepare(rowsSql).bind(...bindings, limit, offset)
      ];
      if (needsExplicitCount) {
        batchStmts.unshift(env.DB.prepare(countSql).bind(...bindings));
      }

      const batchResults = await env.DB.batch(batchStmts);

      if (batchResults && batchResults[0] && Array.isArray(batchResults[0].results)) {
        if (needsExplicitCount) {
          total = Number(batchResults[0].results[0]?.total || 0);
          (batchResults[1].results || []).forEach(r => {
            if (r.status) statusCounts[r.status] = r.count;
          });
          rows = batchResults[2] || { results: [] };
        } else {
          (batchResults[0].results || []).forEach(r => {
            if (r.status) statusCounts[r.status] = r.count;
          });
          rows = batchResults[1] || { results: [] };
          if (status === 'active') {
            total = (statusCounts['Available'] || 0) + (statusCounts['Listed'] || 0);
          } else if (status) {
            total = statusCounts[status] || 0;
          } else {
            total = Object.values(statusCounts).reduce((a, b) => a + b, 0);
          }
        }
      } else {
        // Fallback when batch execution does not return row sets (e.g. test harness mockDb)
        if (needsExplicitCount) {
          const countRow = await env.DB.prepare(countSql).bind(...bindings).first();
          total = Number(countRow?.total || 0);
        }
        const statusCountsRows = await env.DB.prepare(statusCountsSql).bind(...statusBindings).all();
        (statusCountsRows.results || []).forEach(r => {
          if (r.status) statusCounts[r.status] = r.count;
        });
        if (!needsExplicitCount) {
          if (status === 'active') {
            total = (statusCounts['Available'] || 0) + (statusCounts['Listed'] || 0);
          } else if (status) {
            total = statusCounts[status] || 0;
          } else {
            total = Object.values(statusCounts).reduce((a, b) => a + b, 0);
          }
        }
        rows = await env.DB.prepare(rowsSql).bind(...bindings, limit, offset).all();
      }
    } else {
      if (needsExplicitCount) {
        const countRow = await env.DB.prepare(countSql).bind(...bindings).first();
        total = Number(countRow?.total || 0);
      }
      const statusCountsRows = await env.DB.prepare(statusCountsSql).bind(...statusBindings).all();
      (statusCountsRows.results || []).forEach(r => {
        if (r.status) statusCounts[r.status] = r.count;
      });
      if (!needsExplicitCount) {
        if (status === 'active') {
          total = (statusCounts['Available'] || 0) + (statusCounts['Listed'] || 0);
        } else if (status) {
          total = statusCounts[status] || 0;
        } else {
          total = Object.values(statusCounts).reduce((a, b) => a + b, 0);
        }
      }
      rows = await env.DB.prepare(rowsSql).bind(...bindings, limit, offset).all();
    }

    let bundleChildrenMap = new Map();
    let bundleParentsMap = new Map();
    try {
      const [childRows, parentRows] = await Promise.all([
        env.DB.prepare(
          'SELECT id, bundle_parent_id, item_name, sku, category, status, true_total_cost, authenticator, cert_number, image_url FROM auction_items WHERE user_id = ? AND bundle_parent_id IS NOT NULL ORDER BY created_at ASC'
        ).bind(payload.userId).all(),
        env.DB.prepare(
          'SELECT DISTINCT p.id, p.item_name, p.sku, p.status, p.ebay_listing_id FROM auction_items p JOIN auction_items c ON c.bundle_parent_id = p.id WHERE c.user_id = ? AND p.user_id = ?'
        ).bind(payload.userId, payload.userId).all()
      ]);
      for (const ch of (childRows?.results || [])) {
        if (!bundleChildrenMap.has(ch.bundle_parent_id)) bundleChildrenMap.set(ch.bundle_parent_id, []);
        bundleChildrenMap.get(ch.bundle_parent_id).push(ch);
      }
      for (const pr of (parentRows?.results || [])) {
        bundleParentsMap.set(pr.id, pr);
      }
    } catch (_) {}

    const parseJoinedJson = (raw) => {
      if (!raw) return {};
      if (typeof raw === 'object') return raw;
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (_) {
        return {};
      }
    };

    const enrichedItems = (rows.results || []).map(rawRow => {
      const { _inv_json, _comp_json, _sale_json, _recon_json, ...baseRow } = rawRow;
      const row = {
        ...baseRow,
        ...parseJoinedJson(_inv_json),
        ...parseJoinedJson(_comp_json),
        ...parseJoinedJson(_sale_json),
        ...parseJoinedJson(_recon_json)
      };
      const isAmazon = typeof row.invoice_ref === 'string' && row.invoice_ref.startsWith('AMAZON-');
      const userNote = parseUserNote(row.notes);
      const searchUrl = buildEbaySearchUrl(row.item_name, row.athlete_person, row.authenticator);

      // Prefer normalized relational columns first
      let asin = row.asin ? String(row.asin).trim().toUpperCase() : null;
      let orderId = row.order_id ? String(row.order_id).trim() : null;
      let isVineScout = Boolean(row.is_vinescout);
      let etv = row.etv != null ? Number(row.etv) : null;
      let taxCost = row.tax_cost != null ? Number(row.tax_cost) : null;
      let certVerified = Boolean(row.cert_verified);
      let certVerifiedAt = row.cert_verified_at || null;
      let imageUrl = row.image_url ? normalizeHttps(row.image_url) : parseImageFromNotes(row.notes);

      let parsedAttrs = {};
      if (row.attributes) {
        try {
          parsedAttrs = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : (row.attributes || {});
        } catch (_) {}
      }

      // Fallback: parse attributes JSON if explicit columns were empty
      if (parsedAttrs && typeof parsedAttrs === 'object') {
        if (!asin && parsedAttrs.asin) asin = String(parsedAttrs.asin).trim().toUpperCase();
        if (!orderId && parsedAttrs.order_id) orderId = String(parsedAttrs.order_id).trim();
        if (!isVineScout && (parsedAttrs.source === 'amazon_vinescout' || parsedAttrs.is_vinescout)) isVineScout = true;
        if (etv == null && parsedAttrs.etv != null) etv = Number(parsedAttrs.etv);
        if (taxCost == null && parsedAttrs.tax_cost != null) taxCost = Number(parsedAttrs.tax_cost);
        if (!certVerified && parsedAttrs.cert_verified) certVerified = true;
        if (!certVerifiedAt && parsedAttrs.cert_verified_at) certVerifiedAt = parsedAttrs.cert_verified_at;

        if (!imageUrl) {
          if (parsedAttrs.ebay_image_url) {
            imageUrl = normalizeHttps(parsedAttrs.ebay_image_url);
          } else if (parsedAttrs.image_url) {
            imageUrl = normalizeHttps(parsedAttrs.image_url);
          } else if (parsedAttrs.image_urls) {
            const imgs = Array.isArray(parsedAttrs.image_urls)
              ? parsedAttrs.image_urls
              : (() => { try { return JSON.parse(parsedAttrs.image_urls); } catch (_) { return []; } })();
            if (Array.isArray(imgs) && imgs[0]) imageUrl = normalizeHttps(imgs[0]);
          }
        }
      }

      if (!asin && row.notes && /(?:amazon|vscout|vinescout|asin\s*[:#])/i.test(row.notes)) {
        const mAsin = row.notes.match(/\b(B0(?=[A-Z0-9]*\d)[A-Z0-9]{8})\b/i);
        if (mAsin) asin = mAsin[1].toUpperCase();
      }
      if (!orderId && row.notes && /(?:order\s*id\s*[:#]?|amazon)/i.test(row.notes)) {
        const mOrder = row.notes.match(/\b(\d{3}-\d{7}-\d{7})\b/);
        if (mOrder) orderId = mOrder[1];
      }
      if (!asin && row.invoice_ref) {
        const mInv = row.invoice_ref.match(/AMAZON-(B0[A-Z0-9]{8})/i);
        if (mInv) asin = mInv[1].toUpperCase();
      }

      if (isAmazon || ((asin || orderId) && parsedAttrs?.is_vinescout !== false)) {
        isVineScout = true;
      }

      const effectiveItemType = row.item_type || resolveItemType(row.category, row.item_name, isVineScout);
      const effectiveEstShip = enforceMinShippingCost(
        row.est_shipping_cost,
        getSmartShippingDefault(effectiveItemType, row.category, row.framing_status).est_shipping_cost
      );

      return {
        ...parsedAttrs,
        ...row,
        item_name: cleanItemName(row.item_name),
        athlete_person: cleanAthleteName(row.athlete_person || parsedAttrs.athlete_person),
        sport_genre: row.sport_genre || parsedAttrs.sport_genre || null,
        authenticator: row.authenticator || parsedAttrs.authenticator || null,
        cert_number: row.cert_number || parsedAttrs.cert_number || null,
        brand: row.brand || parsedAttrs.brand || null,
        team_or_band: row.team_or_band || parsedAttrs.team_or_band || null,
        inscription: row.inscription || parsedAttrs.inscription || null,
        size: row.size || parsedAttrs.size || null,
        is_wearable: Boolean(row.is_wearable ?? parsedAttrs.is_wearable),
        is_custom_jersey: Boolean(row.is_custom_jersey ?? parsedAttrs.is_custom_jersey),
        is_pickguard_guitar: Boolean(row.is_pickguard_guitar ?? parsedAttrs.is_pickguard_guitar),
        target_net: row.target_net ?? parsedAttrs.target_net ?? null,
        condition_header: row.condition_header || parsedAttrs.condition_header || null,
        condition_subheader: row.condition_subheader || parsedAttrs.condition_subheader || null,
        features: row.features || parsedAttrs.features || null,
        specs: row.specs || parsedAttrs.specs || null,
        included_in_sale: row.included_in_sale || parsedAttrs.included_in_sale || null,
        item_subtype: row.item_subtype || null,
        color: parsedAttrs.color || parsedAttrs.colorway || null,
        item_condition: row.item_condition || parsedAttrs.condition || resolveDefaultItemCondition({ ...row, invoice_ref: row.invoice_ref }) || null,
        condition: row.item_condition || parsedAttrs.condition || resolveDefaultItemCondition({ ...row, invoice_ref: row.invoice_ref }) || null,
        condition_notes: row.condition_notes || null,
        auth_type: row.auth_type || parsedAttrs.auth_type || null,
        prep_status: row.prep_status || 'Ready',
        framing_status: row.framing_status || null,
        source_vendor: row.source_vendor || null,
        storage_location: row.storage_location || null,
        item_type: effectiveItemType,
        est_shipping_cost: effectiveEstShip,
        days_on_market: computeDaysOnMarket(row),
        addon_cost: Number(row.addon_cost) || 0,
        bundle_parent_id: row.bundle_parent_id || null,
        bundle_parent: row.bundle_parent_id ? (bundleParentsMap.get(row.bundle_parent_id) || null) : null,
        bundle_children: bundleChildrenMap.get(row.id) || [],
        bundle_landed_cost: (() => {
          const kids = bundleChildrenMap.get(row.id) || [];
          const kidCost = kids.reduce((s, c) => s + (Number(c.true_total_cost) || 0), 0);
          return Math.round(((Number(row.true_total_cost) || 0) + kidCost) * 100) / 100;
        })(),
        bundle_floor_price: (() => {
          const kids = bundleChildrenMap.get(row.id) || [];
          if (kids.length === 0) return row.floor_price || row.min_sell_price || null;
          const kidCost = kids.reduce((s, c) => s + (Number(c.true_total_cost) || 0), 0);
          const totalCost = Math.round(((Number(row.true_total_cost) || 0) + kidCost) * 100) / 100;
          const p = computePricingFloors({
            true_total_cost: totalCost,
            est_shipping_cost: effectiveEstShip,
            buyer_shipping_cost: row.buyer_shipping_cost || 0,
            platform_flat_fee: row.platform_flat_fee ?? 0,
            platform_fee_pct: row.platform_fee_pct ?? 0,
            boost_pct: row.boost_pct || 0,
            target_margin_pct: row.target_margin_pct ?? 0
          });
          return p.pricing_error ? (row.floor_price || row.min_sell_price || null) : p.min_sell_price;
        })(),
        ebay_search_url: searchUrl,
        image_url: normalizeHttps(imageUrl),
        user_note: userNote,
        is_amazon: isAmazon,
        is_vinescout: isVineScout,
        asin: asin,
        order_id: orderId,
        etv: etv,
        tax_cost: taxCost,
        cert_verified: certVerified,
        cert_verified_at: certVerifiedAt
      };
    });

    // Dynamic portfolio KPIs aggregation
    const kpisSql = 'SELECT '
      + 'COUNT(*) AS active_count, '
      + 'COALESCE(SUM(i.true_total_cost), 0) AS total_landed_cost, '
      + 'COALESCE(SUM(COALESCE(i.current_list_price, i.suggested_list_price, 0)), 0) AS total_list_value '
      + 'FROM auction_items i '
      + 'WHERE i.user_id = ? AND i.status IN (\'Available\', \'Listed\', \'Draft\')';

    let kpisData = { active_count: 0, total_landed_cost: 0, total_list_value: 0 };
    try {
      const kpisRow = await env.DB.prepare(kpisSql).bind(payload.userId).first();
      if (kpisRow) {
        kpisData = {
          active_count: Number(kpisRow.active_count || 0),
          total_landed_cost: Math.round(((Number(kpisRow.total_landed_cost) || 0) + 1e-9) * 100) / 100,
          total_list_value: Math.round(((Number(kpisRow.total_list_value) || 0) + 1e-9) * 100) / 100
        };
      }
    } catch (_) {}

    const listedCounts = await getListedCountsBreakdown(env.DB, payload.userId).catch(() => null);

    // Attach Facebook Marketplace channel metadata safely (0 fan-out, safe if table missing)
    let fbByItem = {};
    try {
      const fbRes = await env.DB.prepare(
        'SELECT item_id, channel_status, delivery_mode, list_price, listing_url, posted_at, last_renewed_at FROM channel_listings WHERE user_id = ? AND channel = ?'
      ).bind(payload.userId, 'facebook_marketplace').all();
      for (const cl of (fbRes?.results || [])) {
        fbByItem[cl.item_id] = cl;
      }
    } catch (_) {}

    const itemsWithChannels = enrichedItems.map(it => {
      const fb = fbByItem[it.id] || null;
      return fb
        ? {
            ...it,
            fb_channel_status: fb.channel_status,
            fb_delivery_mode: fb.delivery_mode,
            fb_list_price: fb.list_price,
            fb_listing_url: fb.listing_url,
            fb_posted_at: fb.posted_at,
            fb_last_renewed_at: fb.last_renewed_at
          }
        : it;
    });

    return ok({
      items: itemsWithChannels,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit)
      },
      status_counts: statusCounts,
      listed_counts: listedCounts,
      kpis: kpisData
    });
  });
}

