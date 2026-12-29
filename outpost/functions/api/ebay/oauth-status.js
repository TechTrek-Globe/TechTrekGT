import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  hasSellInventoryReadScope,
  hasSellInventoryWriteScope,
  hasSellFinancesScope,
  hasSellFulfillmentReadScope,
  hasSellFulfillmentWriteScope,
  hasSellMarketingReadScope,
  hasSellMarketingWriteScope,
  hasSellAnalyticsReadScope,
  hasSellNegotiationReadScope,
  hasSellPaymentDisputeScope,
  hasSellOfferScope,
  hasCommerceShippingScope,
  hasCommerceNotificationSubscriptionScope,
  hasSellListingScope,
  hasSellReturnScope,
  hasSellCancellationScope,
  hasSellInquiryScope,
  hasSellDisputeScope,
  hasCommerceCatalogReadScope,
  hasSellInventoryMappingScope,
  evaluateEbayConnectionCapabilities
} from '../../utils/ebayScopes.js';

/**
 * GET /api/ebay/oauth-status
 *
 * Returns the eBay OAuth connection status for the authenticated user
 * directly from D1 (outpost-db).
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const row = await env.DB.prepare(
      'SELECT ebay_user_id, ebay_username, scopes, access_token_exp, refresh_token_exp, connected_at, last_refreshed_at FROM ebay_oauth_tokens WHERE user_id = ?'
    ).bind(auth.userId).first();

    if (!row) return ok({ connected: false });

    const now = Date.now();
    const refreshExpMs = row.refresh_token_exp ? new Date(row.refresh_token_exp).getTime() : 0;
    if (refreshExpMs > 0 && refreshExpMs < now) {
      await env.DB.prepare('DELETE FROM ebay_oauth_tokens WHERE user_id = ?').bind(auth.userId).run();
      return ok({ connected: false });
    }
    const daysUntilExpiry = refreshExpMs ? Math.floor((refreshExpMs - now) / (1000 * 60 * 60 * 24)) : 0;
    const capabilities = evaluateEbayConnectionCapabilities(row.scopes);
    const reconsentReady = String(env.EBAY_RECONSENT_READY || '').trim().toLowerCase() === 'true';

    return ok({
      connected: true,
      ebay_user_id: row.ebay_user_id,
      ebay_username: row.ebay_username || null,
      scopes: row.scopes,
      access_token_exp: row.access_token_exp,
      refresh_token_exp: row.refresh_token_exp,
      connected_at: row.connected_at,
      last_refreshed_at: row.last_refreshed_at,
      days_until_expiry: daysUntilExpiry,
      expiry_warning: daysUntilExpiry < 30,
      reconsent_ready: reconsentReady,
      capability_flags: capabilities.capability_flags,
      reconsent_needed: capabilities.reconsent_needed,
      missing_feature_labels: capabilities.missing_feature_labels,
      scope_flags: {
        has_sell_inventory: hasSellInventoryReadScope(row.scopes),
        has_sell_inventory_write: hasSellInventoryWriteScope(row.scopes),
        has_sell_finances: hasSellFinancesScope(row.scopes),
        has_sell_fulfillment: hasSellFulfillmentReadScope(row.scopes),
        has_sell_fulfillment_read: hasSellFulfillmentReadScope(row.scopes),
        has_sell_fulfillment_write: hasSellFulfillmentWriteScope(row.scopes),
        has_sell_marketing: hasSellMarketingReadScope(row.scopes),
        has_sell_marketing_write: hasSellMarketingWriteScope(row.scopes),
        has_sell_analytics: hasSellAnalyticsReadScope(row.scopes),
        has_sell_negotiation_read: hasSellNegotiationReadScope(row.scopes),
        has_sell_payment_dispute: hasSellPaymentDisputeScope(row.scopes),
        has_sell_offer: hasSellOfferScope(row.scopes),
        has_commerce_shipping: hasCommerceShippingScope(row.scopes),
        has_commerce_notification_subscription: hasCommerceNotificationSubscriptionScope(row.scopes),
        has_sell_listing: hasSellListingScope(row.scopes),
        has_sell_return: hasSellReturnScope(row.scopes),
        has_sell_cancellation: hasSellCancellationScope(row.scopes),
        has_sell_inquiry: hasSellInquiryScope(row.scopes),
        has_sell_dispute: hasSellDisputeScope(row.scopes),
        has_commerce_catalog_readonly: hasCommerceCatalogReadScope(row.scopes),
        has_sell_inventory_mapping: hasSellInventoryMappingScope(row.scopes)
      }
    });
  });
}
