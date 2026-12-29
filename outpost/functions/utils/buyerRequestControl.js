/**
 * functions/utils/buyerRequestControl.js - Phase 2.6 Tranche 2.6A Buyer Requests Inbox
 * independent 4-family capability gating, refund/loss financial waterfall, HMAC preview tokens,
 * KV idempotency, PII/SKU-blocking message validator, and redacted structured logging.
 *
 * Mirrors functions/utils/offerControl.js and functions/utils/webhookControl.js
 * (pure ESM, zero Node-only imports, zero Trading XML, zero Marketplace Insights imports/URLs,
 * zero secrets or buyer PII logged). Uses sell.payment.dispute strictly (never a shortened alias).
 */

import { computeFeeBreakdown } from '../../src/utils/feeEngine.js';
import { parseUtcDate } from '../../src/utils/dateFormat.js';
import { round2 } from './auction.js';
import {
  hasSellReturnScope,
  hasSellCancellationScope,
  hasSellInquiryScope,
  hasSellPaymentDisputeScope
} from './ebayScopes.js';

export const BUYER_REQUEST_IDEMPOTENCY_KV_PREFIX = 'outpost_buyer_req_idem:v1:';
export const BUYER_REQUEST_PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;
export const BUYER_REQUEST_IDEMPOTENCY_TTL_SEC = 600;
export const BUYER_REQUEST_PERMISSION_REQUIRED_MSG = 'Available after updating eBay permissions';
export const BUYER_REQUEST_ACTIONS_DISABLED_MSG = 'Responding to buyer requests from Outpost is temporarily turned off. Nothing was sent to eBay.';
export const BUYER_REQUEST_ADAPTER_PENDING_MSG = 'Live eBay buyer request actions are not enabled yet. Nothing was sent to eBay.';
export const BUYER_REQUEST_MESSAGE_MAX_CHARS = 500;

export const REQUEST_FAMILIES = Object.freeze([
  'returns',
  'cancellations',
  'inquiries',
  'payment_disputes'
]);

export const REQUEST_FAMILY_LABELS = Object.freeze({
  returns: 'Returns',
  cancellations: 'Cancellations',
  inquiries: 'Missing items',
  payment_disputes: 'Payment disputes'
});

export const ALLOWED_ACTIONS_BY_FAMILY = Object.freeze({
  returns: Object.freeze([
    'approve_return',
    'decline_return',
    'issue_full_refund',
    'issue_partial_refund',
    'send_return_message'
  ]),
  cancellations: Object.freeze([
    'approve_cancellation',
    'reject_cancellation'
  ]),
  inquiries: Object.freeze([
    'respond_inquiry_tracking',
    'issue_inquiry_refund',
    'send_inquiry_message'
  ]),
  payment_disputes: Object.freeze([
    'accept_dispute',
    'contest_dispute'
  ])
});

export const NON_REFUND_ACTIONS = new Set([
  'approve_return',
  'decline_return',
  'send_return_message',
  'reject_cancellation',
  'respond_inquiry_tracking',
  'send_inquiry_message',
  'contest_dispute'
]);

export const FULL_REFUND_ACTIONS = new Set([
  'issue_full_refund',
  'approve_cancellation',
  'accept_dispute'
]);

export const PARTIAL_REFUND_ACTIONS = new Set([
  'issue_partial_refund',
  'issue_inquiry_refund'
]);

export const CLOSED_CASE_STATUSES = new Set([
  'CLOSED',
  'COMPLETED',
  'CANCELED',
  'CANCELLED',
  'REFUNDED',
  'DECLINED',
  'SELLER_WON',
  'BUYER_WON',
  'EXPIRED'
]);

const SAFE_LOG_KEYS = new Set([
  'event',
  'scope',
  'correlation_id',
  'request_family',
  'action',
  'outcome',
  'ebay_http_status',
  'duration_ms',
  'case_count',
  'deadline_urgent',
  'estimate_complete'
]);

const SKU_PATTERN = /\bOP-\d{6}-[A-Z0-9]{4}\b/i;
const LOT_INVOICE_PATTERN = /\b(?:lot|invoice)\s*#?\s*\d{3,}\b/i;
const ITEM_NUM_PATTERN = /\bitem\s*#\s*\d{5,}\b/i;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_PATTERN = /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/;
const ADDRESS_PATTERN = /\b\d{1,5}\s+[A-Za-z0-9.'-]+\s+(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ln|Lane|Blvd|Boulevard|Ct|Court|Way|Pkwy|Parkway|Cir|Circle|Pl|Place)\b/i;

export function isBuyerRequestActionsEnabled(env) {
  return String(env?.EBAY_BUYER_REQUESTS_ACTIONS_ENABLED || '').trim().toLowerCase() !== 'false';
}

/**
 * Independent token-exact capability evaluation for all 4 buyer request families.
 * Keeps returns (sell.return), cancellations (sell.cancellation), inquiries (sell.inquiry),
 * and payment_disputes (sell.payment.dispute) completely separate so partial grants work.
 */
export function evaluateBuyerRequestCapabilities(scopes, env) {
  return {
    returns: hasSellReturnScope(scopes),
    cancellations: hasSellCancellationScope(scopes),
    inquiries: hasSellInquiryScope(scopes),
    payment_disputes: hasSellPaymentDisputeScope(scopes),
    actions_enabled: isBuyerRequestActionsEnabled(env)
  };
}

export function hasFamilyScope(scopes, family) {
  switch (family) {
    case 'returns':
      return hasSellReturnScope(scopes);
    case 'cancellations':
      return hasSellCancellationScope(scopes);
    case 'inquiries':
      return hasSellInquiryScope(scopes);
    case 'payment_disputes':
      return hasSellPaymentDisputeScope(scopes);
    default:
      return false;
  }
}

export function resolveCaseFamily(caseRow) {
  const source = String(caseRow?.case_source || '').trim().toLowerCase();
  const type = String(caseRow?.case_type || '').trim().toLowerCase();
  if (source === 'finances_dispute' || source === 'fulfillment_payment_dispute' || type === 'dispute') {
    return 'payment_disputes';
  }
  if (source === 'post_order_inquiry' || type === 'inquiry' || type === 'inr') {
    return 'inquiries';
  }
  if (source === 'fulfillment_cancel' || source === 'post_order_cancel' || type === 'cancellation' || type === 'cancel') {
    return 'cancellations';
  }
  return 'returns';
}

export function buildFamilyDegradedMessages(capabilities = {}) {
  const out = {};
  for (const family of REQUEST_FAMILIES) {
    out[family] = capabilities[family] ? null : BUYER_REQUEST_PERMISSION_REQUIRED_MSG;
  }
  return out;
}

export function isActionAllowedForFamily(family, action) {
  const allowed = ALLOWED_ACTIONS_BY_FAMILY[family];
  if (!allowed) return false;
  return allowed.includes(String(action || '').trim().toLowerCase());
}

/**
 * Validates an optional buyer message note (max 500 chars).
 * BLOCKS (never silently strips) internal SKU/lot/invoice numbers or personal contact details
 * (email, phone, street address) with a plain-English error.
 */
export function validateBuyerRequestMessage(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, message: '' };
  }
  const normalized = String(raw).replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return { ok: true, message: '' };
  }
  if (normalized.length > BUYER_REQUEST_MESSAGE_MAX_CHARS) {
    return {
      ok: false,
      code: 'MESSAGE_TOO_LONG',
      error: `Message must be ${BUYER_REQUEST_MESSAGE_MAX_CHARS} characters or fewer.`
    };
  }
  if (
    SKU_PATTERN.test(normalized) ||
    LOT_INVOICE_PATTERN.test(normalized) ||
    ITEM_NUM_PATTERN.test(normalized) ||
    EMAIL_PATTERN.test(normalized) ||
    PHONE_PATTERN.test(normalized) ||
    ADDRESS_PATTERN.test(normalized)
  ) {
    return {
      ok: false,
      code: 'MESSAGE_CONTAINS_SENSITIVE_INFO',
      error: 'Remove internal SKU/lot numbers or personal contact details (email, phone, or street address) before sending.'
    };
  }
  return { ok: true, message: normalized };
}

/**
 * Computes a SHA-256 hex digest of the validated message so preview tokens bind
 * to the exact message without storing raw text in tokens, audit rows, or logs.
 */
export async function hashBuyerRequestMessage(message) {
  const bytes = new TextEncoder().encode(String(message || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function hashBuyerRequestState(caseRow) {
  const stateObj = {
    case_id: String(caseRow?.id || ''),
    case_status: String(caseRow?.case_status || '').toUpperCase(),
    requires_action: Number(caseRow?.requires_action || 0),
    local_reconciled_at: caseRow?.local_reconciled_at || null
  };
  const bytes = new TextEncoder().encode(JSON.stringify(stateObj));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export function buildBuyerRequestDeadlineWarning(responseDueAt, nowMs = Date.now()) {
  if (!responseDueAt) {
    return { urgent: false, overdue: false, hours_remaining: null, label: null };
  }
  const dueDate = parseUtcDate(responseDueAt);
  if (!dueDate) {
    return { urgent: false, overdue: false, hours_remaining: null, label: null };
  }
  const hoursRemaining = Math.round(((dueDate.getTime() - nowMs) / 3600000) * 10) / 10;
  if (hoursRemaining < 0) {
    return {
      urgent: true,
      overdue: true,
      hours_remaining: hoursRemaining,
      label: 'Response deadline has passed'
    };
  }
  if (hoursRemaining <= 24) {
    const roundedHours = Math.max(1, Math.ceil(hoursRemaining));
    return {
      urgent: true,
      overdue: false,
      hours_remaining: hoursRemaining,
      label: `Respond within ${roundedHours} hour${roundedHours === 1 ? '' : 's'} to protect your seller rating`
    };
  }
  return {
    urgent: false,
    overdue: false,
    hours_remaining: hoursRemaining,
    label: null
  };
}

/**
 * Computes financial impact preview waterfall anchored strictly to existing
 * auction_sales, ebay_fee_reconciliations, auction_items, and computeFeeBreakdown.
 * Returns estimate_complete: false when no local sale is linked (never fabricates $0 profit).
 */
export function buildBuyerRequestPreviewFinancials({
  action,
  caseRow,
  sale,
  item,
  recon,
  refundAmount,
  shippingLoss = 0
} = {}) {
  const act = String(action || '').trim().toLowerCase();
  const safeShipLoss = round2(Math.max(0, Number(shippingLoss || 0) || 0));
  const claimAmt = round2(Math.max(0, Number(caseRow?.claim_amount || caseRow?.refund_amount || 0)));

  let effectiveRefund = 0;
  if (NON_REFUND_ACTIONS.has(act)) {
    effectiveRefund = 0;
  } else if (FULL_REFUND_ACTIONS.has(act)) {
    const saleGross = sale
      ? round2(Number(sale.gross_sale_price || 0) + Number(sale.buyer_shipping_paid || 0))
      : 0;
    effectiveRefund = saleGross > 0 ? saleGross : claimAmt;
  } else if (PARTIAL_REFUND_ACTIONS.has(act)) {
    const requested = round2(Number(refundAmount || 0));
    effectiveRefund = requested > 0 ? requested : 0;
  }

  if (!sale) {
    return {
      sale_linked: false,
      estimate_complete: false,
      gross_sale_price: null,
      buyer_shipping_paid: null,
      refund_amount: effectiveRefund,
      estimated_fee_credit: null,
      unrecovered_shipping_loss: safeShipLoss,
      cogs_landed_cost: null,
      original_net_profit: null,
      projected_net_profit: null,
      net_profit_impact: null,
      warning_badge: 'Cost estimate incomplete'
    };
  }

  const grossSalePrice = round2(Math.max(0, Number(sale.gross_sale_price || 0)));
  const buyerShippingPaid = round2(Math.max(0, Number(sale.buyer_shipping_paid || 0)));
  const grossCollected = round2(grossSalePrice + buyerShippingPaid);
  const cogs = round2(Math.max(0, Number(sale.true_total_cost ?? item?.true_total_cost ?? item?.unit_price ?? 0)));

  let originalNetProfit;
  if (sale.net_profit !== undefined && sale.net_profit !== null && Number.isFinite(Number(sale.net_profit))) {
    originalNetProfit = round2(Number(sale.net_profit));
  } else {
    const breakdown = computeFeeBreakdown({
      sellPrice: grossSalePrice,
      cogs,
      platform_fee_pct: sale.platform_fee_pct ?? item?.platform_fee_pct,
      platform_flat_fee: sale.platform_flat_fee ?? item?.platform_flat_fee,
      ebay_promoted_rate: item?.ebay_promoted_rate ?? item?.boost_pct ?? 0,
      buyer_shipping_cost: buyerShippingPaid,
      est_shipping_cost: sale.actual_shipping_cost ?? item?.est_shipping_cost ?? 0
    });
    originalNetProfit = round2(breakdown.netProfit);
  }

  const baseFvf = round2(Math.max(0, Number(recon?.final_value_fee ?? sale.platform_fees_amt ?? 0)));
  let estimatedFeeCredit = 0;
  if (effectiveRefund > 0 && grossCollected > 0 && baseFvf > 0) {
    const ratio = Math.min(1, effectiveRefund / grossCollected);
    estimatedFeeCredit = round2(baseFvf * ratio);
  }

  const netProfitImpact = round2(-effectiveRefund + estimatedFeeCredit - safeShipLoss);
  const projectedNetProfit = round2(originalNetProfit + netProfitImpact);

  return {
    sale_linked: true,
    estimate_complete: true,
    gross_sale_price: grossSalePrice,
    buyer_shipping_paid: buyerShippingPaid,
    refund_amount: effectiveRefund,
    estimated_fee_credit: estimatedFeeCredit,
    unrecovered_shipping_loss: safeShipLoss,
    cogs_landed_cost: cogs,
    original_net_profit: originalNetProfit,
    projected_net_profit: projectedNetProfit,
    net_profit_impact: netProfitImpact
  };
}

function fmtUsd(val) {
  const num = Number(val || 0);
  const abs = Math.abs(num).toFixed(2);
  return num < 0 ? `-$${abs}` : `$${abs}`;
}

export function buildBuyerRequestPreviewSummary({ action, financials, deadlineWarning } = {}) {
  const act = String(action || '').trim().toLowerCase();
  const isComplete = Boolean(financials?.estimate_complete);
  const refundAmt = Number(financials?.refund_amount || 0);
  const profitImpact = Number(financials?.net_profit_impact || 0);

  let warningBadge = null;
  if (!isComplete) {
    warningBadge = 'Cost estimate incomplete';
  } else if (deadlineWarning?.overdue) {
    warningBadge = 'Response overdue';
  } else if (profitImpact < -0.01) {
    warningBadge = `Profit change ${fmtUsd(profitImpact)}`;
  }

  let impactSummary;
  if (NON_REFUND_ACTIONS.has(act) && Number(financials?.unrecovered_shipping_loss || 0) === 0) {
    impactSummary = 'Cost to send this reply is $0.00. Your local sales ledger will not be changed automatically.';
  } else if (!isComplete) {
    impactSummary = `Estimated refund amount is ${fmtUsd(refundAmt)}. Cost estimate incomplete because no local sale is linked to this request.`;
  } else {
    const feeCredit = Number(financials.estimated_fee_credit || 0);
    impactSummary = `This action reflects an estimated ${fmtUsd(refundAmt)} refund with an estimated ${fmtUsd(feeCredit)} fee credit, changing net profit from ${fmtUsd(financials.original_net_profit)} to ${fmtUsd(financials.projected_net_profit)}. Your local sales ledger will not change until you confirm settlement.`;
  }

  return {
    action_fee_usd: 0.00,
    warning_badge: warningBadge,
    impact_summary: impactSummary,
    requires_confirmation: true,
    local_ledger_policy: 'owner_confirmation_required'
  };
}

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const mod = padded.length % 4;
  const full = mod ? padded + '='.repeat(4 - mod) : padded;
  const binary = atob(full);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function importPreviewHmacKey(secret) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('Server misconfiguration: missing signing secret for preview token');
  }
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

/**
 * Creates a stateless 5-min HMAC-SHA256 preview token bound to user_id, case_id,
 * external_case_id, request_family, action, refund_amount, shipping_loss,
 * message_hash, and state_hash.
 */
export async function createBuyerRequestPreviewToken(env, claims, ttlMs = BUYER_REQUEST_PREVIEW_TOKEN_TTL_MS) {
  const now = Date.now();
  const payload = {
    v: 1,
    kind: 'ebay_buyer_request_preview',
    user_id: String(claims.userId || ''),
    case_id: String(claims.caseId || ''),
    external_case_id: claims.externalCaseId ? String(claims.externalCaseId).trim() : null,
    request_family: String(claims.requestFamily || ''),
    action: String(claims.action || ''),
    refund_amount: round2(Math.max(0, Number(claims.refundAmount || 0))),
    shipping_loss: round2(Math.max(0, Number(claims.shippingLoss || 0))),
    message_hash: String(claims.messageHash || ''),
    state_hash: String(claims.stateHash || ''),
    iat: now,
    exp: now + ttlMs
  };
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importPreviewHmacKey(env?.JWT_SECRET);
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return {
    token: `${payloadB64}.${toBase64Url(new Uint8Array(sigBuf))}`,
    expires_at: new Date(payload.exp).toISOString()
  };
}

/**
 * Verifies a buyer request preview token against signature, kind, expiry, and owning userId.
 */
export async function verifyBuyerRequestPreviewToken(env, token, { userId } = {}) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISSING',
      error: 'Please review the response preview before confirming.'
    };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Invalid preview token.' };
  }
  const [payloadB64, sigB64] = parts;
  let key;
  try {
    key = await importPreviewHmacKey(env?.JWT_SECRET);
  } catch (e) {
    return { ok: false, code: 'SERVER_CONFIG_ERROR', error: e.message };
  }

  const expectedSigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  const expectedSigB64 = toBase64Url(new Uint8Array(expectedSigBuf));
  if (!constantTimeEqual(sigB64, expectedSigB64)) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Invalid preview token signature.' };
  }

  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch (_) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unreadable preview token.' };
  }

  if (!claims || claims.v !== 1 || claims.kind !== 'ebay_buyer_request_preview') {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unsupported preview token.' };
  }
  if (typeof claims.exp !== 'number' || Date.now() > claims.exp) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_EXPIRED',
      error: 'This preview expired. Please preview the response again before confirming.'
    };
  }
  if (userId && claims.user_id !== String(userId)) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISMATCH',
      error: 'Preview token does not belong to this account.'
    };
  }

  return { ok: true, claims };
}

export async function readBuyerRequestIdempotency(env, userId, idempotencyKey) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return null;
  try {
    const cached = await env.RATE_LIMIT_KV.get(
      `${BUYER_REQUEST_IDEMPOTENCY_KV_PREFIX}${String(userId).trim()}:${cleanKey}`,
      { type: 'json' }
    );
    return cached && typeof cached === 'object' ? cached : null;
  } catch (_) {
    return null;
  }
}

export async function writeBuyerRequestIdempotency(env, userId, idempotencyKey, body) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return;
  try {
    await env.RATE_LIMIT_KV.put(
      `${BUYER_REQUEST_IDEMPOTENCY_KV_PREFIX}${String(userId).trim()}:${cleanKey}`,
      JSON.stringify(body),
      { expirationTtl: BUYER_REQUEST_IDEMPOTENCY_TTL_SEC }
    );
  } catch (_) {
    // Fail-open on idempotency cache write errors
  }
}

/**
 * Emits a structured single-line JSON log containing ONLY allowlisted fields.
 * Never logs buyer_handle, buyer name, address, message body, evidence files,
 * tokens, cookies, or preview_token.
 */
export function logBuyerRequestEvent(level, payload = {}) {
  const safe = {
    event: 'ebay_buyer_request_action',
    scope: 'ebay_buyer_requests'
  };
  for (const [k, v] of Object.entries(payload || {})) {
    if (!SAFE_LOG_KEYS.has(k)) continue;
    safe[k] = v;
  }
  const line = JSON.stringify(safe);
  if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}
