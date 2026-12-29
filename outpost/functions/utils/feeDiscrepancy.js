/**
 * feeDiscrepancy.js - Single source of truth for eBay sale fee/label discrepancy
 * detection, shared by Attention Engine (sale_fee_discrepancy), Operations Summary
 * (fee_drift_sales), and Fees & Payouts (fee_variances).
 *
 * Pure ESM (zero Worker/Node-only imports, zero em dashes, positional ? bindings only).
 */

import { parseUtcDate } from '../../src/utils/dateFormat.js';

export const FEE_DIFF_THRESHOLD = 1.00;
export const SHIP_DIFF_THRESHOLD = 0.50;
export const MISSING_DATA_AGE_DAYS = 7;
export const AUTO_RECON_WINDOW_DAYS = 30;

function round2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round((v + (v >= 0 ? 1e-9 : -1e-9)) * 100) / 100;
}

function safeJsonParse(raw, fallback = null) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

export function saleDaysSince(rawDate, nowMs = Date.now()) {
  if (!rawDate) return 0;
  const parsed = parseUtcDate(rawDate);
  if (!parsed) return 0;
  return Math.max(0, Math.floor((nowMs - parsed.getTime()) / (24 * 60 * 60 * 1000)));
}

/**
 * Sanitizes an error or internal status string into a short plain-English reason
 * safe for owner UI cards (zero HTTP status codes, raw scope URIs, tokens, or PII).
 */
export function sanitizeAutoCheckReason(rawReason) {
  const raw = String(rawReason || '').trim();
  if (!raw) return '';
  const low = raw.toLowerCase();

  if (low.includes('timeout') || low.includes('abort') || low.includes('timed out')) {
    return 'eBay took too long to respond';
  }
  if (low.includes('no_ebay_token') || low.includes('oauth') || low.includes('not connected') || low.includes('reconnect') || low.includes('expired')) {
    return 'your eBay connection needs to be refreshed in Settings';
  }
  if (low.includes('scope') || low.includes('permission') || low.includes('forbidden') || low.includes('unauthorized')) {
    return 'your eBay permissions do not currently include Finances read access';
  }
  if (low.includes('rate limit') || low.includes('too many requests') || /\b429\b/.test(low)) {
    return 'eBay asked Outpost to slow down and try again later';
  }
  if (low.includes('shipping label') || low.includes('no label')) {
    return 'eBay Finances has not posted a shipping label cost yet';
  }
  if (low.includes('no_order_id') || low.includes('missing order')) {
    return 'this sale does not have a linked eBay order ID yet';
  }
  if (low.includes('no_finances_transactions') || low.includes('no transactions') || low.includes('empty')) {
    return 'eBay Finances returned no transactions for this order yet';
  }
  if (low.includes('older than') || low.includes('30-day')) {
    return 'this sale is older than the 30-day automatic check window';
  }
  if (low.includes('subrequest') || low.includes('budget')) {
    return 'this check reached the per-run limit and will retry next cycle';
  }

  // Strip raw HTTP codes, URLs, scope paths, bearer tokens, and em dashes.
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\bHTTP\s*\d{3}\b/gi, '')
    .replace(/\(\s*\d{3}\s*\)/g, '')
    .replace(/\bsell\.[a-z0-9._-]+\b/gi, 'eBay permission')
    .replace(/\bcommerce\.[a-z0-9._-]+\b/gi, 'eBay permission')
    .replace(/bearer\s+\S+/gi, '')
    .replace(/\u2014/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[.]+$/, '')
    .trim();

  if (!cleaned || cleaned.length < 4) {
    return 'eBay Finances did not return complete fee data for this order yet';
  }
  return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
}

/**
 * Returns true when an ebay_fee_reconciliations row carries zero transactions
 * or all-zero staged amounts alongside already-recorded/reconciled sale figures.
 */
export function isZeroTransactionOrEmptyRecon(row) {
  if (!row) return false;
  const raw = safeJsonParse(row.finances_api_raw, null);
  if (raw && raw.transaction_count !== undefined && Number(raw.transaction_count) === 0) {
    return true;
  }
  const stagedFvf = round2(Number(row.final_value_fee || 0));
  const stagedReg = round2(Number(row.regulatory_fee || 0));
  const stagedAd = round2(Number(row.fr_promoted_listing_fee ?? row.promoted_listing_fee ?? 0));
  const stagedProc = round2(Number(row.fr_payment_processing_fee ?? row.payment_processing_fee ?? 0));
  const stagedLabel = round2(Number(row.shipping_label_cost || 0));
  const stagedTotal = round2(Number(row.total_ebay_fees || 0));
  const allStagedZero =
    stagedFvf === 0 &&
    stagedReg === 0 &&
    stagedAd === 0 &&
    stagedProc === 0 &&
    stagedLabel === 0 &&
    stagedTotal === 0;
  if (allStagedZero) {
    const hasReconciledOrRecorded =
      Boolean(row.fee_reconciled_at) ||
      round2(Number(row.platform_fees_amt || 0)) > 0 ||
      round2(Number(row.actual_shipping_cost || 0)) > 0 ||
      round2(Number(row.payment_processing_amt || 0)) > 0;
    if (hasReconciledOrRecorded) return true;
  }
  return false;
}

/**
 * Extracts owner-attested label resolutions and latest automatic sold-reconcile
 * failure/skip reasons from sync_audit rows (zero migrations required).
 */
export function extractLabelResolutionsFromAudit(auditRows = []) {
  const noLabelSaleIds = new Map();
  const manualLabelSaleIds = new Map();
  const autoCheckReasons = new Map();

  for (const row of (Array.isArray(auditRows) ? auditRows : [])) {
    if (!row) continue;
    const op = String(row.operation || '').trim();
    const changes = safeJsonParse(row.changes_json, null);
    if (!Array.isArray(changes)) continue;

    if (op === 'sale_update') {
      for (const ch of changes) {
        if (!ch || typeof ch !== 'object') continue;
        const after = ch.after && typeof ch.after === 'object' ? ch.after : null;
        if (ch.field === 'no_label_bought' && after?.sale_id && after?.no_label_bought === true) {
          if (!noLabelSaleIds.has(after.sale_id)) {
            noLabelSaleIds.set(after.sale_id, {
              reason: String(after.reason || '').trim(),
              actor: row.actor || 'jon_ui',
              at: row.created_at || null
            });
          }
        } else if (ch.field === 'manual_label_cost' && after?.sale_id) {
          if (!manualLabelSaleIds.has(after.sale_id)) {
            manualLabelSaleIds.set(after.sale_id, {
              cost: round2(Number(after.actual_shipping_cost || 0)),
              reason: String(after.reason || '').trim(),
              actor: row.actor || 'jon_ui',
              at: row.created_at || null
            });
          }
        }
      }
    } else if (op === 'sold_reconcile') {
      for (const ch of changes) {
        if (ch?.field !== 'sold_reconciliation') continue;
        const reasonsMap = ch?.after?.reasons;
        if (!reasonsMap || typeof reasonsMap !== 'object' || Array.isArray(reasonsMap)) continue;
        for (const [saleId, rawReason] of Object.entries(reasonsMap)) {
          if (!saleId || autoCheckReasons.has(saleId)) continue;
          const clean = sanitizeAutoCheckReason(rawReason);
          if (clean) autoCheckReasons.set(saleId, clean);
        }
      }
    }
  }

  return { noLabelSaleIds, manualLabelSaleIds, autoCheckReasons };
}

/**
 * Loads owner label resolutions and latest automatic sold-reconcile reasons from sync_audit.
 * Positional ? bindings only; gracefully returns empty maps if sync_audit does not exist.
 */
export async function loadSaleAuditDiscrepancyContext(db, userId) {
  if (!db || !userId) {
    return {
      noLabelSaleIds: new Map(),
      manualLabelSaleIds: new Map(),
      autoCheckReasons: new Map()
    };
  }
  try {
    const res = await db.prepare(`
      SELECT operation, actor, changes_json, created_at
      FROM sync_audit
      WHERE user_id = ?
        AND operation IN ('sale_update', 'sold_reconcile')
      ORDER BY created_at DESC, rowid DESC
      LIMIT 250
    `).bind(userId).all();
    return extractLabelResolutionsFromAudit(res?.results || []);
  } catch (err) {
    const msg = String(err?.message || '');
    if (msg.includes('no such table')) {
      return {
        noLabelSaleIds: new Map(),
        manualLabelSaleIds: new Map(),
        autoCheckReasons: new Map()
      };
    }
    throw err;
  }
}

/**
 * Single source of truth classifier for an eBay sale's fee/label discrepancy status.
 * Returns null when the sale is clean / reconciled / pending within 7 days / attested no-label.
 *
 * @param {object} sale - auction_sales row
 * @param {object|null} recon - ebay_fee_reconciliations row (or null)
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {Map<string, object>} [options.noLabelSaleIds]
 * @param {Map<string, string>} [options.autoCheckReasons]
 * @returns {object|null}
 */
export function classifySaleFeeDiscrepancy(sale, recon = null, options = {}) {
  if (!sale) return null;
  if (!String(sale.platform || '').toLowerCase().includes('ebay')) return null;

  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const saleId = sale.id || sale.sale_id;
  const noLabelAttested = Boolean(
    saleId && (options.noLabelSaleIds?.has(saleId) || options.manualLabelSaleIds?.has(saleId))
  );
  const saleAgeDays = sale.sale_date ? saleDaysSince(sale.sale_date, nowMs) : 0;
  const savedAutoReason = (saleId && options.autoCheckReasons?.get(saleId)) || '';

  const hasValidRecon = Boolean(
    recon &&
    (recon.recon_id || recon.id || recon.final_value_fee != null || recon.regulatory_fee != null || recon.shipping_label_cost != null) &&
    !isZeroTransactionOrEmptyRecon({
      ...recon,
      fee_reconciled_at: sale.fee_reconciled_at ?? recon.fee_reconciled_at,
      platform_fees_amt: sale.platform_fees_amt ?? recon.platform_fees_amt,
      actual_shipping_cost: sale.actual_shipping_cost ?? recon.actual_shipping_cost,
      payment_processing_amt: sale.payment_processing_amt ?? recon.payment_processing_amt
    })
  );

  if (hasValidRecon) {
    const fvfPlusReg = round2(Number(recon.final_value_fee || 0) + Number(recon.regulatory_fee || 0));
    const platAmt = round2(Number(sale.platform_fees_amt || 0));
    const shipLabel = round2(Number(recon.shipping_label_cost || 0));
    const shipRec = round2(Number(sale.actual_shipping_cost || 0));
    const rawFin = safeJsonParse(recon.finances_api_raw, null);
    const hasLabelTxns = Array.isArray(rawFin?.transactions)
      ? rawFin.transactions.some(t => String(t?.transactionType || '').toUpperCase() === 'SHIPPING_LABEL')
      : false;
    const feeDiff = Math.abs(fvfPlusReg - platAmt);
    const shipDiff = (shipLabel > 0 || hasLabelTxns) ? Math.abs(shipLabel - shipRec) : 0;
    const labelMissingOver7d =
      shipLabel <= 0 &&
      shipRec <= 0 &&
      !hasLabelTxns &&
      Boolean(sale.sale_date) &&
      saleAgeDays >= MISSING_DATA_AGE_DAYS &&
      !noLabelAttested;

    if (feeDiff >= FEE_DIFF_THRESHOLD || shipDiff >= SHIP_DIFF_THRESHOLD) {
      return {
        issue_type: 'fee_drift',
        reason: 'drift',
        feeDiff: round2(feeDiff),
        shipDiff: round2(shipDiff),
        fvfPlusReg,
        platAmt,
        shipLabel,
        shipRec,
        saleAgeDays,
        auto_check_reason: savedAutoReason || 'staged eBay fee amounts differ from the saved sale record'
      };
    }

    if (labelMissingOver7d) {
      return {
        issue_type: 'missing_shipping_label',
        reason: 'missing_label_7d',
        feeDiff: round2(feeDiff),
        shipDiff: 0,
        fvfPlusReg,
        platAmt,
        shipLabel,
        shipRec,
        saleAgeDays,
        auto_check_reason: savedAutoReason || 'eBay Finances has not posted a shipping label cost yet'
      };
    }

    return null;
  }

  // No valid reconciliation row yet.
  if (!sale.fee_reconciled_at && sale.sale_date && saleAgeDays >= MISSING_DATA_AGE_DAYS) {
    const hasLinkedOrder = Boolean(String(sale.ebay_order_id || '').trim());
    const hasRecordedFees = Number(sale.platform_fees_amt || 0) > 0;
    if (hasLinkedOrder && hasRecordedFees) {
      return null;
    }
    const fallbackReason = hasLinkedOrder
      ? (saleAgeDays > AUTO_RECON_WINDOW_DAYS
        ? 'this sale is older than the 30-day automatic check window'
        : 'eBay Finances has not returned final fee data for this order yet')
      : 'this sale does not have a linked eBay order ID yet';
    return {
      issue_type: 'missing_finances_data',
      reason: 'missing_fee_7d',
      feeDiff: 0,
      shipDiff: 0,
      fvfPlusReg: null,
      platAmt: round2(Number(sale.platform_fees_amt || 0)),
      shipLabel: null,
      shipRec: round2(Number(sale.actual_shipping_cost || 0)),
      saleAgeDays,
      auto_check_reason: savedAutoReason || fallbackReason
    };
  }

  return null;
}

/**
 * Formats the plain-English automatic-check explanation required on Attention cards.
 */
export function formatAutoCheckExplanation(reason) {
  const clean = sanitizeAutoCheckReason(reason);
  if (!clean) return null;
  return `Automatic check could not finish this one because ${clean}.`;
}
