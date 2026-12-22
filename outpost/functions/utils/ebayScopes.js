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
