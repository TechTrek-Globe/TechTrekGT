/**
 * orderFormatting.js - Pure order state and eBay enum formatting helpers.
 * Zero React/DOM/Worker imports so both Cloudflare Workers and React UI share
 * one canonical implementation for Shipping Queue and Returns & Cancels.
 */

const CANCELLED_STATES = new Set(['CANCELED', 'CANCELLED']);
const CANCEL_PENDING_STATES = new Set(['IN_PROGRESS', 'CANCEL_REQUESTED', 'CANCEL_PENDING']);

const SHIPPING_SERVICE_LABELS = Object.freeze({
  ShippingMethodStandard: 'Standard Shipping',
  ShippingMethodExpress: 'Express Shipping',
  ShippingMethodOvernight: 'Overnight Shipping',
  StandardShippingFromOutsideUS: 'Standard International Shipping',
  EconomyShippingFromOutsideUS: 'Economy International Shipping',
  ExpeditedShippingFromOutsideUS: 'Expedited International Shipping',
  USPSParcel: 'USPS Ground / Parcel',
  USPSGroundAdvantage: 'USPS Ground Advantage',
  USPSFirstClass: 'USPS First Class',
  USPSPriority: 'USPS Priority Mail',
  USPSPriorityFlatRateEnvelope: 'USPS Priority Flat Rate Envelope',
  USPSPriorityFlatRateBox: 'USPS Priority Flat Rate Box',
  USPSPriorityMailSmallFlatRateBox: 'USPS Priority Small Flat Rate Box',
  USPSPriorityMailMediumFlatRateBox: 'USPS Priority Medium Flat Rate Box',
  USPSPriorityMailLargeFlatRateBox: 'USPS Priority Large Flat Rate Box',
  USPSMedia: 'USPS Media Mail',
  USPSExpressMail: 'USPS Priority Mail Express',
  USPSPriorityMailExpress: 'USPS Priority Mail Express',
  UPSGround: 'UPS Ground',
  UPS2ndDay: 'UPS 2nd Day Air',
  UPS2ndDayAir: 'UPS 2nd Day Air',
  UPSNextDay: 'UPS Next Day Air',
  UPSNextDayAir: 'UPS Next Day Air',
  UPS3rdDay: 'UPS 3 Day Select',
  UPSStandardToCanada: 'UPS Standard to Canada',
  FedExHomeDelivery: 'FedEx Home Delivery',
  FedExGround: 'FedEx Ground',
  FedEx2Day: 'FedEx 2Day',
  FedExExpressSaver: 'FedEx Express Saver',
  FedExStandardOvernight: 'FedEx Standard Overnight',
  FedExPriorityOvernight: 'FedEx Priority Overnight',
  PickupDropOff: 'Local Pickup',
  LocalPickup: 'Local Pickup',
  eBayStandardEnvelope: 'eBay Standard Envelope',
  EBAY_STANDARD_ENVELOPE: 'eBay Standard Envelope'
});

const FULFILLMENT_STATUS_LABELS = Object.freeze({
  NOT_STARTED: 'Awaiting Shipment',
  IN_PROGRESS: 'Shipping In Progress',
  FULFILLED: 'Shipped'
});

const CARRIER_LABELS = Object.freeze({
  USPS: 'USPS',
  UPS: 'UPS',
  FEDEX: 'FedEx',
  DHL: 'DHL',
  EBAY: 'eBay Shipping',
  EBAY_SHIPPING: 'eBay Shipping'
});

const CASE_TYPE_LABELS = Object.freeze({
  RETURN: 'Return',
  REFUND: 'Refund',
  CANCELLATION: 'Cancellation',
  CANCEL: 'Cancellation',
  DISPUTE: 'Payment Dispute',
  INQUIRY: 'Missing Item',
  INR: 'Item Not Received',
  SNAD: 'Significantly Not As Described'
});

const CASE_SOURCE_LABELS = Object.freeze({
  FULFILLMENT_CANCEL: 'Order update',
  FULFILLMENT_API: 'Order update',
  FULFILLMENT_PAYMENT_DISPUTE: 'Payment dispute',
  FINANCES_REFUND: 'Payout update',
  FINANCES_DISPUTE: 'Payout update',
  FINANCES_API: 'Payout update',
  POST_ORDER_RETURN: 'Buyer request',
  POST_ORDER_CANCEL: 'Buyer request',
  POST_ORDER_INQUIRY: 'Buyer request',
  POST_ORDER_API: 'Buyer request',
  MANUAL: 'Saved manually'
});

const CASE_STATUS_LABELS = Object.freeze({
  CANCELED: 'Cancelled',
  CANCELLED: 'Cancelled',
  CANCEL_PENDING: 'Cancel Pending',
  CANCEL_REQUESTED: 'Cancel Requested',
  OPEN: 'Open',
  CLOSED: 'Closed',
  COMPLETED: 'Completed',
  IN_PROGRESS: 'In Progress',
  PENDING: 'Pending',
  REFUNDED: 'Refunded',
  RETURN_REQUESTED: 'Return Requested',
  READY_FOR_SHIPPING: 'Ready for Shipping',
  WAITING_FOR_RETURN_LABEL: 'Waiting for Return Label',
  ITEM_DELIVERED: 'Item Delivered',
  ITEM_SHIPPED: 'Item Shipped',
  ESCALATED: 'Escalated',
  SELLER_WON: 'Seller Won',
  BUYER_WON: 'Buyer Won',
  LESS_THAN_A_DAY: 'Less Than a Day',
  EXPIRED: 'Expired'
});

const CASE_REASON_LABELS = Object.freeze({
  BUYER_ASKED_CANCEL: 'Buyer Asked to Cancel',
  ORDER_PLACED_BY_MISTAKE: 'Order Placed by Mistake',
  OUT_OF_STOCK_OR_CANNOT_FULFILL: 'Out of Stock or Cannot Fulfill',
  ADDRESS_ISSUES: 'Address Issues',
  BUYER_CANCEL_OR_ADDRESS_ISSUE: 'Buyer Cancel or Address Issue',
  ITEM_NOT_AS_DESCRIBED: 'Item Not as Described',
  NOT_AS_DESCRIBED: 'Not as Described',
  ITEM_DEFECTIVE: 'Item Defective',
  DEFECTIVE_ITEM: 'Defective Item',
  FOUND_BETTER_PRICE: 'Found Better Price',
  CHANGED_MIND: 'Changed Mind',
  ORDERED_WRONG_ITEM: 'Ordered Wrong Item',
  ARRIVED_DAMAGED: 'Arrived Damaged',
  DOES_NOT_FIT: 'Does Not Fit',
  MISSING_PARTS: 'Missing Parts',
  NO_LONGER_NEEDED: 'No Longer Needed',
  WRONG_SIZE: 'Wrong Size',
  ITEM_NOT_RECEIVED: 'Item Not Received',
  BUYER_NOT_PAID: 'Buyer Has Not Paid',
  DUPLICATE_ORDER: 'Duplicate Order',
  UNPAID_ITEM: 'Unpaid Item',
  SELLER_CANCEL: 'Seller Cancelled'
});

const CAPABILITY_STATUS_LABELS = Object.freeze({
  available: 'Available',
  ok: 'Available',
  unavailable_scope_or_app_approval: 'Available after updating eBay permissions',
  error: 'Temporarily unavailable',
  timeout: 'Timed out'
});

const MINOR_TITLE_WORDS = new Set(['for', 'by', 'of', 'to', 'in', 'on', 'at', 'or', 'and', 'a', 'an', 'the']);

function titleCaseWord(word, index = 0) {
  const upper = word.toUpperCase();
  if (upper === 'USPS' || upper === 'UPS' || upper === 'DHL' || upper === 'COA' || upper === 'INR' || upper === 'SNAD') {
    return upper;
  }
  if (upper === 'FEDEX') return 'FedEx';
  if (upper === 'EBAY') return 'eBay';
  if (!word) return '';
  const lower = word.toLowerCase();
  if (index > 0 && MINOR_TITLE_WORDS.has(lower)) return lower;
  return word.charAt(0).toUpperCase() + lower.slice(1);
}

function humanizeToken(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  const spaced = clean
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return spaced.split(' ').map((w, i) => titleCaseWord(w, i)).join(' ');
}

function looksLikeRawEnum(clean) {
  if (!clean) return false;
  if (clean.includes(':')) return true;
  if (/^[A-Z0-9]+(?:_[A-Z0-9]+)+$/.test(clean)) return true;
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(clean)) return true;
  if (/^[A-Z]{2,}(?:\s+[A-Z0-9]{1,})*$/.test(clean)) return true;
  return false;
}

function normalizeLookupKey(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '_');
}

function formatEnumSegment(raw, lookupMap = null) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  const directKey = clean.toUpperCase();
  const normalizedKey = normalizeLookupKey(clean);
  if (lookupMap && lookupMap[directKey]) return lookupMap[directKey];
  if (lookupMap && lookupMap[normalizedKey]) return lookupMap[normalizedKey];
  if (CASE_STATUS_LABELS[normalizedKey]) return CASE_STATUS_LABELS[normalizedKey];
  if (CASE_TYPE_LABELS[normalizedKey]) return CASE_TYPE_LABELS[normalizedKey];
  if (CASE_REASON_LABELS[normalizedKey]) return CASE_REASON_LABELS[normalizedKey];
  if (CASE_SOURCE_LABELS[normalizedKey]) return CASE_SOURCE_LABELS[normalizedKey];
  if (looksLikeRawEnum(clean)) return humanizeToken(clean);
  return clean;
}

function formatCompoundEnum(raw, lookupMap = null) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (!clean.includes(':')) {
    return formatEnumSegment(clean, lookupMap);
  }
  return clean
    .split(':')
    .map(part => part.trim())
    .filter(Boolean)
    .map((part, idx) => {
      if (idx === 0) return formatEnumSegment(part, CASE_TYPE_LABELS);
      return formatEnumSegment(part, lookupMap || CASE_STATUS_LABELS);
    })
    .join(': ');
}

export function isOrderCancelled(order) {
  return CANCELLED_STATES.has(String(order?.cancel_state || '').trim().toUpperCase());
}

export function isOrderCancelPending(order) {
  return CANCEL_PENDING_STATES.has(String(order?.cancel_state || '').trim().toUpperCase());
}

export function isOrderFulfilled(order) {
  return String(order?.order_fulfillment_status || '').trim().toUpperCase() === 'FULFILLED';
}

export function formatShippingServiceLabel(code) {
  const clean = String(code || '').trim();
  if (!clean) return '';
  if (SHIPPING_SERVICE_LABELS[clean]) return SHIPPING_SERVICE_LABELS[clean];
  return humanizeToken(clean);
}

export function formatFulfillmentStatusLabel(status) {
  const upper = String(status || '').trim().toUpperCase();
  if (!upper) return 'Unknown Status';
  if (FULFILLMENT_STATUS_LABELS[upper]) return FULFILLMENT_STATUS_LABELS[upper];
  return humanizeToken(upper);
}

export function formatCancelStateLabel(state) {
  const upper = String(state || '').trim().toUpperCase();
  if (!upper || upper === 'NONE_REQUESTED') return null;
  if (CANCELLED_STATES.has(upper)) return 'Cancelled';
  if (CANCEL_PENDING_STATES.has(upper)) return 'Cancel Pending';
  return humanizeToken(upper);
}

export function formatCarrierLabel(code) {
  const clean = String(code || '').trim();
  if (!clean) return 'Carrier';
  const upper = clean.toUpperCase();
  if (CARRIER_LABELS[upper]) return CARRIER_LABELS[upper];
  return humanizeToken(clean);
}

export function formatCaseTypeLabel(type) {
  const clean = String(type || '').trim();
  if (!clean) return 'Case';
  if (clean.includes(':')) return formatCompoundEnum(clean, CASE_STATUS_LABELS);
  const key = normalizeLookupKey(clean);
  if (CASE_TYPE_LABELS[key]) return CASE_TYPE_LABELS[key];
  return humanizeToken(clean);
}

export function formatCaseStatusLabel(status) {
  const clean = String(status || '').trim();
  if (!clean) return 'Open';
  if (clean.includes(':')) return formatCompoundEnum(clean, CASE_STATUS_LABELS);
  const key = normalizeLookupKey(clean);
  if (CASE_STATUS_LABELS[key]) return CASE_STATUS_LABELS[key];
  return humanizeToken(clean);
}

export function formatCaseSourceLabel(source) {
  const clean = String(source || '').trim();
  if (!clean) return 'eBay';
  if (clean.includes(':')) return formatCompoundEnum(clean, CASE_SOURCE_LABELS);
  const key = normalizeLookupKey(clean);
  if (CASE_SOURCE_LABELS[key]) return CASE_SOURCE_LABELS[key];
  return humanizeToken(clean);
}

export function formatCaseReasonLabel(reason) {
  const clean = String(reason || '').trim();
  if (!clean) return '';
  if (clean.includes(':')) return formatCompoundEnum(clean, CASE_REASON_LABELS);
  const key = normalizeLookupKey(clean);
  if (CASE_REASON_LABELS[key]) return CASE_REASON_LABELS[key];
  if (CASE_STATUS_LABELS[key]) return CASE_STATUS_LABELS[key];
  if (looksLikeRawEnum(clean)) return humanizeToken(clean);
  return clean;
}

export function formatCaseBadgeLabel(caseType, caseStatus) {
  const rawType = String(caseType || '').trim();
  if (rawType.includes(':')) {
    return formatCompoundEnum(rawType, CASE_STATUS_LABELS);
  }
  const typeLabel = formatCaseTypeLabel(rawType);
  const statusLabel = formatCaseStatusLabel(caseStatus);
  return `${typeLabel}: ${statusLabel}`;
}

export function formatCapabilityStatusLabel(code) {
  const clean = String(code || '').trim();
  if (!clean) return 'Unavailable';
  const lower = clean.toLowerCase();
  if (CAPABILITY_STATUS_LABELS[lower]) return CAPABILITY_STATUS_LABELS[lower];
  return humanizeToken(clean);
}

/**
 * Resolves the shipping queue status badge and whether a "Ship by" deadline should render.
 * Cancelled, cancel-pending, and fulfilled orders never show countdowns or future ship-by dates.
 */
export function getOrderStatusPresentation(order) {
  if (isOrderCancelled(order)) {
    return { label: 'Cancelled', tone: 'cancelled', showShipBy: false };
  }
  if (isOrderFulfilled(order)) {
    return { label: 'Shipped', tone: 'fulfilled', showShipBy: false };
  }
  if (isOrderCancelPending(order)) {
    return { label: 'Cancel Pending', tone: 'cancelled', showShipBy: false };
  }

  const rawHours = order?.hours_until_ship_by;
  const hasHours = rawHours !== null && rawHours !== undefined && Number.isFinite(Number(rawHours));
  const hours = hasHours ? Number(rawHours) : null;

  if (order?.is_overdue || (hours !== null && hours < 0)) {
    const label = hours !== null ? `Overdue (${Math.abs(hours)}h)` : 'Overdue';
    return { label, tone: 'overdue', showShipBy: true };
  }
  if (hours !== null && hours >= 0 && hours <= 24) {
    return { label: `Ship in ${hours}h`, tone: 'due_soon', showShipBy: true };
  }
  return {
    label: formatFulfillmentStatusLabel(order?.order_fulfillment_status),
    tone: 'default',
    showShipBy: true
  };
}
