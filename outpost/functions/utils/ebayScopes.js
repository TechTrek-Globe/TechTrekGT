/**
 * eBay OAuth scope parsing helpers (eBay Phase 2B).
 *
 * scopes is stored as a whitespace-delimited string of eBay scope URIs, for example
 * https://api.ebay.com/oauth/api_scope/sell.inventory. Matching is token-exact only:
 * a substring check for sell.inventory would also match sell.inventory.readonly and
 * falsely grant write access. Both the full URI token and the bare scope name
 * (sell.inventory) are accepted as exact tokens.
 */

export const EBAY_SCOPE_SELL_INVENTORY = 'https://api.ebay.com/oauth/api_scope/sell.inventory';
export const EBAY_SCOPE_SELL_INVENTORY_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly';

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
