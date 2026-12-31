/**
 * plainEnglishCopy.js - Single source of plain-English labels and inline
 * tooltip definitions for Outpost Dashboard and Inventory (T1).
 * Pure ESM (zero React/DOM imports).
 */

export const PLAIN_ENGLISH_LABELS = Object.freeze({
  blendedRoi: 'Return on Sold Cost',
  pipeline: 'Auto-Sync',
  pipelineStatus: 'Sync Status',
  breakEvenFloor: 'Break-Even Price',
  belowBreakEven: 'Below break-even',
  atBreakEven: 'At break-even',
  targetMarginFloor: 'Target Margin Price',
  feeDrift: 'Fee Mismatch',
  parityDrift: 'Photo Mismatch',
  subrequests: 'API calls',
  checksUsed: 'checks used',
  liquidation: 'Clearance (90d+)',
  qualityPrefix: 'Quality',
  floorMargin: 'Break-Even & Profit',
  cogs: 'Item Cost',
  photoLinkChecks: 'Broken / Mismatched Photos',
  photoCountGaps: 'Low / Missing Photos',
  fvf: 'eBay fee',
  etv: 'Estimated Tax Value',
  pillarProfit: 'Profit Breakdown',
  pillarCost: 'Item Cost & Sourcing',
  pillarFloors: 'Break-Even & Target Margin'
});

export const PLAIN_ENGLISH_TOOLTIPS = Object.freeze({
  blendedRoi: 'Total net profit divided by total item cost of sold items.',
  pipeline: 'Automated background updates for listings, orders, checks, and alerts.',
  breakEvenFloor: 'Lowest sale price that covers your item cost, shipping, and selling fees with $0 profit (or your manual floor override if set).',
  targetMarginFloor: 'Lowest sale price that hits your target profit margin after fees and shipping.',
  feeDrift: 'Recorded sale fees differ from actual eBay final value or ad fees.',
  parityDrift: 'Outpost photo count, cover image, or set differs from the live eBay listing.',
  subrequests: 'External network checks used during this sync run (budget-limited).',
  liquidation: 'Listed items older than 90 days flagged for deeper markdown review.',
  qualityScore: 'Listing completeness score out of 100 for Listed and Available items.',
  floorMargin: 'Shows your break-even price alongside estimated net profit after fees and shipping.',
  cogs: 'Total landed cost including purchase price, tax, shipping, and add-ons.',
  photoLinkChecks: 'Checks whether saved photo URLs load and match your live eBay listing.',
  photoCountGaps: 'Active items with 0 photos or fewer than 4 photos attached.',
  fvf: 'Final Value Fee charged by eBay as a percentage of total buyer payment (item + buyer shipping), plus the flat per-order fee.',
  etv: 'Amazon Vine reportable value (ETV) used to estimate your tax cost basis on Vine items.',
  pillarProfit: 'Step-by-step math from listing price to take-home profit after eBay fee, shipping, and item cost.',
  pillarCost: 'Total landed item cost including purchase price, prorated tax/shipping/discounts, and add-ons.',
  pillarFloors: 'Compares Break-Even Price ($0 profit, matching computePricingFloors) with Target Margin Price (meets your margin goal).'
});

export const ATTENTION_SEVERITY_COPY = Object.freeze({
  critical: Object.freeze({
    badge: 'Critical - Action needed now',
    explanation: 'Affects live listing accuracy, orders, or sync safety until resolved.'
  }),
  warning: Object.freeze({
    badge: 'Warning - Review soon',
    explanation: 'Needs a quick decision so your records and margins stay accurate.'
  }),
  actionable: Object.freeze({
    badge: 'Actionable - Improve listing',
    explanation: 'Owner action improves sell-through, pricing, photos, or listing quality.'
  }),
  info: Object.freeze({
    badge: 'Info - Store report',
    explanation: 'Standing store report for routine review.'
  })
});

export const LISTING_SYNC_STATUS_LABELS = Object.freeze({
  not_compared: 'Not compared',
  in_sync: 'In sync',
  differs: 'Differs',
  outpost_newer: 'Outpost newer',
  ebay_newer: 'eBay newer',
  draft: 'Outpost draft',
  omitted_by_ebay_api: 'Not returned by eBay API',
  previewCostNote: '$0.00 to check - nothing changes on eBay until you confirm.'
});

export const EBAY_DESCRIPTION_OMITTED_LABEL = 'Not returned by eBay API';

export const BEST_OFFER_AUTO_ACCEPT_COPY = Object.freeze({
  label: 'Best Offer Auto Accept',
  sectionTitle: 'Best Offer thresholds',
  autoAcceptLabel: 'Auto-accept',
  autoDeclineLabel: 'Auto-decline',
  disabledLabel: 'Disabled on live listing',
  notSetLabel: 'Not set',
  unchangedLabel: 'unchanged',
  adjustmentTitle: 'Best Offer Auto Accept adjustment',
  adjustmentPrefix: 'Best Offer Auto Accept will be lowered from',
  belowBin: 'to stay below the new Buy It Now price.',
  requiresAdoption: 'Adopt this listing in place first so Outpost can lower the Best Offer Auto Accept price in the same update.',
  unavailableDefault: 'Live Best Offer thresholds could not be verified from eBay for this preview.',
  nextStep25002: 'Best Offer Auto Accept is set at or above the new Buy It Now price. Lower the Best Offer Auto Accept price below the Buy It Now price in the same update, then retry with a fresh preview.'
});

/**
 * Builds the human-readable Best Offer Auto Accept adjustment notice for a
 * read-only reprice preview. Returns an empty string when no adjustment is planned.
 */
export function formatBestOfferAutoAcceptNotice(plan, formatMoney = (v) => `$${Number(v).toFixed(2)}`) {
  if (!plan || plan.will_adjust_auto_accept !== true) return '';
  if (plan.auto_accept_price == null || plan.proposed_auto_accept_price == null) return '';
  const base = `${BEST_OFFER_AUTO_ACCEPT_COPY.adjustmentPrefix} ${formatMoney(plan.auto_accept_price)} to ${formatMoney(plan.proposed_auto_accept_price)} ${BEST_OFFER_AUTO_ACCEPT_COPY.belowBin}`;
  if (plan.coordination_supported === false) {
    return `${base} ${BEST_OFFER_AUTO_ACCEPT_COPY.requiresAdoption}`;
  }
  return base;
}

/**
 * Formats Best Offer auto-accept and auto-decline old/new preview rows plus any
 * explicit block or unavailable reason for ReviewPriceChangeModal.
 */
export function formatBestOfferThresholdRows(plan, { isLinkedToEbay = false, formatMoney = (v) => `$${Number(v).toFixed(2)}` } = {}) {
  const formatThreshold = (before, after, willChange) => {
    if (before == null && after == null) {
      return {
        oldText: BEST_OFFER_AUTO_ACCEPT_COPY.notSetLabel,
        newText: BEST_OFFER_AUTO_ACCEPT_COPY.notSetLabel,
        changed: false,
        hasValue: false
      };
    }
    const oldVal = before != null ? formatMoney(before) : BEST_OFFER_AUTO_ACCEPT_COPY.notSetLabel;
    const newVal = after != null ? formatMoney(after) : oldVal;
    return {
      oldText: oldVal,
      newText: newVal,
      changed: Boolean(willChange && before !== after),
      hasValue: true
    };
  };

  if (!plan || typeof plan !== 'object') {
    if (!isLinkedToEbay) {
      return { visible: false, status: 'not_applicable', autoAccept: null, autoDecline: null, blockedReason: null };
    }
    return {
      visible: true,
      status: 'unavailable',
      autoAccept: null,
      autoDecline: null,
      blockedReason: BEST_OFFER_AUTO_ACCEPT_COPY.unavailableDefault
    };
  }

  const explicitStatus = String(plan.status || '').toLowerCase();
  if (explicitStatus === 'unavailable' || plan.best_offer_enabled === null) {
    return {
      visible: true,
      status: 'unavailable',
      autoAccept: null,
      autoDecline: null,
      blockedReason: plan.blocked_reason || plan.unavailable_reason || BEST_OFFER_AUTO_ACCEPT_COPY.unavailableDefault
    };
  }

  if (plan.best_offer_enabled === false || explicitStatus === 'disabled') {
    return {
      visible: true,
      status: 'disabled',
      autoAccept: null,
      autoDecline: null,
      blockedReason: null
    };
  }

  const autoAcceptChanged = Boolean(plan.will_adjust_auto_accept && plan.auto_accept_price != null && plan.proposed_auto_accept_price != null);
  const autoDeclineChanged = Boolean(plan.will_adjust_auto_decline && plan.auto_decline_price != null && plan.proposed_auto_decline_price != null);
  const blockedReason = plan.blocked_reason || (
    autoAcceptChanged && plan.coordination_supported === false
      ? `Automatic adjustment blocked: ${BEST_OFFER_AUTO_ACCEPT_COPY.requiresAdoption}`
      : null
  );

  return {
    visible: true,
    status: 'enabled',
    autoAccept: {
      label: BEST_OFFER_AUTO_ACCEPT_COPY.autoAcceptLabel,
      ...formatThreshold(plan.auto_accept_price, plan.proposed_auto_accept_price, autoAcceptChanged)
    },
    autoDecline: {
      label: BEST_OFFER_AUTO_ACCEPT_COPY.autoDeclineLabel,
      ...formatThreshold(plan.auto_decline_price, plan.proposed_auto_decline_price, autoDeclineChanged)
    },
    blockedReason
  };
}

export const FLOOR_BASIS_COPY = Object.freeze({
  title: 'Floor basis breakdown',
  enforcedLabel: 'Enforced gross/target-margin floor (no buyer shipping offset)',
  netBuyerShipLabel: 'Net-of-buyer-shipping estimate'
});

export function formatFloorBasisSummary(floorBasis, formatMoney = (v) => `$${Number(v).toFixed(2)}`) {
  if (!floorBasis || typeof floorBasis !== 'object' || !floorBasis.has_basis_shift) return null;
  const enforced = floorBasis.enforced_floor != null ? formatMoney(floorBasis.enforced_floor) : null;
  const netFloor = floorBasis.net_floor_with_buyer_shipping != null ? formatMoney(floorBasis.net_floor_with_buyer_shipping) : null;
  const buyerShip = floorBasis.buyer_shipping_cost != null ? formatMoney(floorBasis.buyer_shipping_cost) : null;
  const diff = floorBasis.difference != null ? formatMoney(Math.abs(floorBasis.difference)) : null;
  return {
    enforcedLabel: floorBasis.enforced_label || FLOOR_BASIS_COPY.enforcedLabel,
    netBuyerShipLabel: floorBasis.net_estimate_label || FLOOR_BASIS_COPY.netBuyerShipLabel,
    enforcedText: enforced,
    netFloorText: netFloor,
    buyerShipText: buyerShip,
    diffText: diff,
    explanation: floorBasis.explanation || `Server enforces ${enforced} as the gross/target-margin floor (no buyer shipping offset). Separately, the net-of-buyer-shipping estimate (${buyerShip} buyer-paid shipping) is ${netFloor} (${diff} difference).`
  };
}

export const ADOPT_LISTING_COPY = Object.freeze({
  ctaLabel: 'Fix now',
  modalTitle: 'Adopt listing preview',
  confirmLabel: 'Adopt listing in place',
  relistAlternativeTitle: 'In-place adoption unavailable: relist alternative',
  alreadyLinkedTitle: 'Already linked: no migration needed',
  alreadyLinkedBody: 'This listing is already linked to an active eBay Sell Inventory offer. eBay omitted listingDescription from the Sell Inventory API response, so Outpost leaves your live description unchanged and no migration write is required.',
  dismissNoticeLabel: 'Dismiss notice',
  defaultDismissReason: 'Already linked to eBay Sell Inventory offer; no migration required.'
});

/**
 * Returns honest source copy for an eBay listing description.
 * Never claims "eBay blank" when the Sell Inventory API omits listingDescription.
 */
export function getDescriptionSourceCopy({ omittedByEbayApi = false, descriptionSource = null, managedStatus = null } = {}) {
  const src = String(descriptionSource || '').trim().toLowerCase();
  const managed = String(managedStatus || '').trim().toLowerCase();
  if (src === 'browse_live') {
    return {
      label: 'Live buyer description (eBay Browse)',
      badge: 'Live buyer description (omitted by Sell Inventory API)',
      helperText: 'eBay Sell Inventory API did not return listingDescription. Showing the live buyer-facing description from eBay Browse.'
    };
  }
  if (omittedByEbayApi || src === 'omitted_by_ebay_api') {
    return {
      label: EBAY_DESCRIPTION_OMITTED_LABEL,
      badge: EBAY_DESCRIPTION_OMITTED_LABEL,
      helperText: 'eBay Sell Inventory API did not return listingDescription. Outpost keeps your saved description untouched unless you confirm a replacement preview.'
    };
  }
  if (managed === 'unmanaged') {
    return {
      label: 'Unmanaged Seller Hub listing',
      badge: 'Unmanaged listing',
      helperText: 'Adopt this listing into Sell Inventory before pushing description updates.'
    };
  }
  return {
    label: 'Managed in eBay Sell Inventory',
    badge: 'Sell Inventory',
    helperText: 'Synced directly from the live eBay Sell Inventory offer.'
  };
}

/**
 * Maps an actionable Attention rule key to its primary CTA label.
 */
export function getActionableRuleCtaCopy(rule) {
  if (String(rule || '') === 'listed_without_ebay_id') {
    return 'Fix now';
  }
  return 'Open item';
}

/**
 * Formats any modal/API error into a consistent 4-part structure:
 * code, reason, unchanged note, and next step (never generic "Request failed").
 */
export function formatStructuredModalError(err, context = {}) {
  const data = err?.data && typeof err.data === 'object' ? err.data : null;
  const failedResult = Array.isArray(data?.results)
    ? data.results.find(r => r && r.success === false)
    : null;
  const ebayErr =
    data?.ebay_error ||
    err?.ebayError ||
    failedResult?.ebay_error ||
    (Array.isArray(err?.ebay_errors) ? err.ebay_errors[0] : null) ||
    (Array.isArray(data?.ebay_errors) ? data.ebay_errors[0] : null) ||
    null;

  const errorId = ebayErr?.error_id || ebayErr?.errorId || null;
  const paramField = Array.isArray(ebayErr?.parameters)
    ? (ebayErr.parameters.find(p => p && (p.value || p.name))?.value || ebayErr.parameters.find(p => p && p.name)?.name || null)
    : null;
  const field = data?.field || err?.field || failedResult?.field || ebayErr?.field || paramField || null;

  const code = errorId
    ? `eBay Error ${errorId}`
    : (data?.code || err?.code || failedResult?.code || (err?.status ? `HTTP_${err.status}` : 'SYNC_ERROR'));

  const rawMsg = String(
    ebayErr?.message ||
    failedResult?.error ||
    data?.error ||
    err?.message ||
    ''
  ).trim();
  const baseReason = (!rawMsg || /^request failed$/i.test(rawMsg))
    ? 'eBay or Outpost rejected the request without an additional message.'
    : rawMsg;
  const reason = field && !baseReason.toLowerCase().includes(String(field).toLowerCase())
    ? `${baseReason} (field: ${field})`
    : baseReason;

  const unchanged =
    data?.unchanged_note ||
    err?.unchangedNote ||
    failedResult?.unchanged_note ||
    context.defaultUnchanged ||
    'Outpost and your live eBay listing were not changed.';

  const defaultByCode = Number(errorId) === 25016
    ? 'Retry with the minimal offer price update (bulk_update_price_quantity), or open Adopt listing preview to review description sync.'
    : Number(errorId) === 25019
      ? 'This listing restricts catalog product detail changes on eBay. Use the minimal price update path instead of a full offer replacement.'
      : Number(errorId) === 25002
        ? BEST_OFFER_AUTO_ACCEPT_COPY.nextStep25002
        : 'Review the reported field and retry with a fresh preview.';

  const nextStep =
    data?.next_step ||
    err?.nextStep ||
    failedResult?.next_step ||
    context.defaultNextStep ||
    defaultByCode;

  return {
    code,
    reason,
    field,
    unchanged,
    nextStep,
    relistAlternative: data?.relist_alternative || err?.relistAlternative || failedResult?.relist_alternative || null
  };
}

export const SALES_LOG_COPY = Object.freeze({
  feesLabel: 'eBay fee',
  feesTotalLabel: 'Fees + ship',
  feesTooltip: 'Top: marketplace selling fee. Bottom: selling fee plus your shipping label cost (all deductions from gross).',
  tabs: Object.freeze({
    ledger: Object.freeze({
      title: 'Sales Ledger',
      subtitle: 'Every completed sale with fees, cost, and profit.'
    }),
    shipping: Object.freeze({
      title: 'Shipping Queue',
      subtitle: 'Orders waiting for a label or tracking number.'
    }),
    returns: Object.freeze({
      title: 'Returns & Cases',
      subtitle: 'Buyer returns, refunds, and open cases to resolve.'
    }),
    fees: Object.freeze({
      title: 'Fees & Payouts',
      subtitle: 'Match recorded fees to actual eBay charges and payouts.'
    }),
    offers: Object.freeze({
      title: 'Buyer Offers',
      subtitle: 'Reply to buyer offers with profit checked first.'
    })
  })
});

/**
 * Returns plain-English severity badge and explanation (never color alone).
 * @param {string|null|undefined} severity
 * @returns {{ badge: string, explanation: string }}
 */
export function getAttentionSeverityCopy(severity) {
  const key = String(severity || '').trim().toLowerCase();
  return ATTENTION_SEVERITY_COPY[key] || ATTENTION_SEVERITY_COPY.info;
}

/**
 * Formats a 0-100 listing completeness score in plain English.
 * @param {number|string|null|undefined} score
 * @returns {string}
 */
export function formatQualityScore(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return `${PLAIN_ENGLISH_LABELS.qualityPrefix} --`;
  return `${PLAIN_ENGLISH_LABELS.qualityPrefix} ${Math.round(n)}`;
}

/**
 * Formats a network check count without exposing worker jargon.
 * @param {number|string|null|undefined} used
 * @param {number|string|null|undefined} limit
 * @returns {string}
 */
export function formatChecksUsed(used, limit) {
  const u = Number(used ?? 0);
  if (limit == null || limit === '') {
    return `${u} ${PLAIN_ENGLISH_LABELS.checksUsed}`;
  }
  return `${u}/${Number(limit)} ${PLAIN_ENGLISH_LABELS.checksUsed}`;
}
