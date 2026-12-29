/**
 * eBay OAuth scope parsing helpers (eBay Phase 2B + Rec #3 token-exact hygiene).
 *
 * scopes is stored as a whitespace-delimited string of eBay scope URIs, for example
 * https://api.ebay.com/oauth/api_scope/sell.inventory. Matching is token-exact only:
 * a substring check for sell.inventory would also match sell.inventory.readonly and
 * falsely grant write access. Both the full URI token and the bare scope name
 * (sell.inventory) are accepted as exact tokens.
 */

export const EBAY_SCOPE_SELL_INVENTORY = 'https://api.ebay.com/oauth/api_scope/sell.inventory';
export const EBAY_SCOPE_SELL_INVENTORY_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly';
export const EBAY_SCOPE_SELL_FULFILLMENT = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment';
export const EBAY_SCOPE_SELL_FULFILLMENT_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly';
export const EBAY_SCOPE_SELL_FINANCES = 'https://api.ebay.com/oauth/api_scope/sell.finances';
export const EBAY_SCOPE_SELL_MARKETING = 'https://api.ebay.com/oauth/api_scope/sell.marketing';
export const EBAY_SCOPE_SELL_MARKETING_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.marketing.readonly';
export const EBAY_SCOPE_SELL_ANALYTICS_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.analytics.readonly';
export const EBAY_SCOPE_SELL_ACCOUNT = 'https://api.ebay.com/oauth/api_scope/sell.account';
export const EBAY_SCOPE_SELL_ACCOUNT_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.account.readonly';
export const EBAY_SCOPE_SELL_NEGOTIATION = 'https://api.ebay.com/oauth/api_scope/sell.negotiation';
export const EBAY_SCOPE_SELL_NEGOTIATION_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.negotiation.readonly';
export const EBAY_SCOPE_SELL_PAYMENT_DISPUTE = 'https://api.ebay.com/oauth/api_scope/sell.payment.dispute';

// Phase 2 verified Production scope names (2026-12-28).
// VERIFY exact URIs in eBay Developer Portal OAuth Scopes tab before landing enables them
// (in particular confirm sell.dispute vs existing sell.payment.dispute).
export const EBAY_SCOPE_SELL_OFFER = 'https://api.ebay.com/oauth/api_scope/sell.offer';
export const EBAY_SCOPE_COMMERCE_SHIPPING = 'https://api.ebay.com/oauth/api_scope/commerce.shipping';
export const EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION = 'https://api.ebay.com/oauth/api_scope/commerce.notification.subscription';
export const EBAY_SCOPE_SELL_LISTING = 'https://api.ebay.com/oauth/api_scope/sell.listing';
export const EBAY_SCOPE_SELL_RETURN = 'https://api.ebay.com/oauth/api_scope/sell.return';
export const EBAY_SCOPE_SELL_CANCELLATION = 'https://api.ebay.com/oauth/api_scope/sell.cancellation';
export const EBAY_SCOPE_SELL_INQUIRY = 'https://api.ebay.com/oauth/api_scope/sell.inquiry';
export const EBAY_SCOPE_SELL_DISPUTE = 'https://api.ebay.com/oauth/api_scope/sell.dispute';
export const EBAY_SCOPE_COMMERCE_CATALOG_READONLY = 'https://api.ebay.com/oauth/api_scope/commerce.catalog.readonly';
export const EBAY_SCOPE_SELL_INVENTORY_MAPPING = 'https://api.ebay.com/oauth/api_scope/sell.inventory.mapping';

export const EBAY_PHASE2_SCOPE_URI_VERIFY_REQUIRED = Object.freeze([
  EBAY_SCOPE_SELL_OFFER,
  EBAY_SCOPE_COMMERCE_SHIPPING,
  EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION,
  EBAY_SCOPE_SELL_LISTING,
  EBAY_SCOPE_SELL_RETURN,
  EBAY_SCOPE_SELL_CANCELLATION,
  EBAY_SCOPE_SELL_INQUIRY,
  EBAY_SCOPE_SELL_DISPUTE,
  EBAY_SCOPE_COMMERCE_CATALOG_READONLY,
  EBAY_SCOPE_SELL_INVENTORY_MAPPING
]);

export function parseEbayScopes(scopes) {
  return String(scopes || '').trim().split(/\s+/).filter(Boolean);
}

function scopeTokenName(token) {
  const value = String(token || '').trim();
  const slash = value.lastIndexOf('/');
  return slash >= 0 ? value.slice(slash + 1) : value;
}

export function hasEbayScope(scopes, scope) {
  const target = scopeTokenName(scope);
  if (!target) return false;
  return parseEbayScopes(scopes).some(token => scopeTokenName(token) === target);
}

export function hasSellInventoryWriteScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_INVENTORY);
}

export function hasSellInventoryReadScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_INVENTORY) ||
    hasEbayScope(scopes, EBAY_SCOPE_SELL_INVENTORY_READONLY);
}

export function hasSellFulfillmentWriteScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_FULFILLMENT);
}

export function hasSellFulfillmentReadScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_FULFILLMENT) ||
    hasEbayScope(scopes, EBAY_SCOPE_SELL_FULFILLMENT_READONLY);
}

export function hasSellFinancesScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_FINANCES);
}

export function hasSellMarketingReadScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_MARKETING) ||
    hasEbayScope(scopes, EBAY_SCOPE_SELL_MARKETING_READONLY);
}

export function hasSellMarketingWriteScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_MARKETING);
}

export function hasSellAnalyticsReadScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_ANALYTICS_READONLY);
}

export function hasSellAccountReadScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_ACCOUNT) ||
    hasEbayScope(scopes, EBAY_SCOPE_SELL_ACCOUNT_READONLY);
}

export function hasSellNegotiationReadScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_NEGOTIATION) ||
    hasEbayScope(scopes, EBAY_SCOPE_SELL_NEGOTIATION_READONLY);
}

export function hasSellPaymentDisputeScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_PAYMENT_DISPUTE);
}

export function hasSellOfferScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_OFFER);
}

export function hasCommerceShippingScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_COMMERCE_SHIPPING);
}

export function hasCommerceNotificationSubscriptionScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION);
}

export function hasSellListingScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_LISTING);
}

export function hasSellReturnScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_RETURN);
}

export function hasSellCancellationScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_CANCELLATION);
}

export function hasSellInquiryScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_INQUIRY);
}

export function hasSellDisputeScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_DISPUTE);
}

export function hasCommerceCatalogReadScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_COMMERCE_CATALOG_READONLY);
}

export function hasSellInventoryMappingScope(scopes) {
  return hasEbayScope(scopes, EBAY_SCOPE_SELL_INVENTORY_MAPPING);
}

/**
 * Evaluates Phase 2 owner-facing store capabilities using token-exact checks.
 * Returns ONLY plain-English feature labels (zero raw scope names or API names).
 */
export function evaluateEbayConnectionCapabilities(scopes) {
  const capabilityFlags = {
    offers: hasSellOfferScope(scopes),
    shipping: hasCommerceShippingScope(scopes),
    traffic: hasSellAnalyticsReadScope(scopes),
    promotions: hasSellMarketingWriteScope(scopes),
    webhooks: hasCommerceNotificationSubscriptionScope(scopes),
    inbox: hasSellReturnScope(scopes) &&
      hasSellCancellationScope(scopes) &&
      hasSellInquiryScope(scopes) &&
      hasSellDisputeScope(scopes),
    catalog_mapping: hasCommerceCatalogReadScope(scopes) && hasSellInventoryMappingScope(scopes),
    listing_extras: hasSellListingScope(scopes)
  };

  const missingFeatureLabels = [];
  if (!capabilityFlags.offers) missingFeatureLabels.push('Buyer offers: view and respond to offers');
  if (!capabilityFlags.shipping) missingFeatureLabels.push('Shipping prep: quotes, labels, and tracking');
  if (!capabilityFlags.traffic) missingFeatureLabels.push('Listing traffic: views and click activity');
  if (!capabilityFlags.promotions) missingFeatureLabels.push('Promotions: review and adjust ad rates');
  if (!capabilityFlags.webhooks) missingFeatureLabels.push('Instant updates: receive store changes automatically');
  if (!capabilityFlags.inbox) missingFeatureLabels.push('Buyer requests: returns, cancellations, questions, and disputes');
  if (!capabilityFlags.catalog_mapping) missingFeatureLabels.push('Listing checks: product catalog and SKU matching');
  if (!capabilityFlags.listing_extras) missingFeatureLabels.push('Listing tools: extra listing checks before publishing');

  return {
    capability_flags: capabilityFlags,
    reconsent_needed: missingFeatureLabels.length > 0,
    missing_feature_labels: missingFeatureLabels
  };
}

export async function getStoredEbayScopes(env, userId) {
  if (!env?.DB) return null;
  try {
    const row = await env.DB.prepare(
      'SELECT scopes FROM ebay_oauth_tokens WHERE user_id = ?'
    ).bind(userId).first();
    if (!row) return null;
    return row.scopes || '';
  } catch (_) {
    return null;
  }
}

export async function hasStoredEbayWriteScope(env, userId) {
  const scopes = await getStoredEbayScopes(env, userId);
  if (scopes == null) return false;
  return hasSellInventoryWriteScope(scopes);
}
