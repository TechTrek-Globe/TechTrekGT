import { onRequestPost as registerHandler }      from '../functions/api/auth/register.js';
import { onRequestPost as loginHandler }         from '../functions/api/auth/login.js';
import { onRequestGet  as meHandler }            from '../functions/api/auth/me.js';
import { onRequestPost as logoutHandler }        from '../functions/api/auth/logout.js';
import { onRequestPost as forgotPasswordHandler } from '../functions/api/auth/forgot-password.js';
import { onRequestPost as resetPasswordHandler }  from '../functions/api/auth/reset-password.js';
import { onRequestPost as securityQuestionHandler } from '../functions/api/auth/security-question.js';
import { onRequestPost as updateProfileHandler }  from '../functions/api/auth/update-profile.js';
import { onRequestGet as verifyEmailGetHandler, onRequestPost as verifyEmailPostHandler } from '../functions/api/auth/verify-email.js';
import { requireAuth, setMuseAuthPayload }        from '../functions/utils/guard.js';
import { getAllTokensFromRequest }               from '../functions/utils/auth.js';
import { resolveIntegrationUserId }              from '../functions/utils/apiIntegrations.js';
import { onRequestGet as invoicesListHandler, onRequestPost as invoicesCreateHandler } from '../functions/api/invoices/index.js';
import { onRequestGet as invoiceGetHandler, onRequestPut as invoicePutHandler, onRequestDelete as invoiceDeleteHandler } from '../functions/api/invoices/[id].js';
import { onRequestGet as itemsListHandler, onRequestPost as itemsCreateHandler } from '../functions/api/items/index.js';
import { onRequestGet as itemsEnrichedHandler } from '../functions/api/items/enriched.js';
import { onRequestPost as itemsAutoSkuHandler } from '../functions/api/items/auto-sku.js';
import { onRequestGet as itemImagePreviewHandler, onRequestPost as itemImagePreviewPostHandler } from '../functions/api/items/image-preview.js';
import { onRequestGet as itemGetHandler, onRequestPut as itemPutHandler, onRequestDelete as itemDeleteHandler, onRequestDuplicate as itemDuplicateHandler } from '../functions/api/items/[id].js';
import { onRequestGet as itemHistoryHandler } from '../functions/api/items/[id]/history.js';
import {
  onRequestSummaryGet as photosSummaryHandler,
  onRequestVerifyItemPost as itemPhotoVerifyHandler,
  onRequestReviewItemPut as itemPhotoReviewHandler,
  onRequestVerifyBatchPost as photosVerifyBatchHandler
} from '../functions/api/photos/verification.js';
import { onRequestGet as itemPlatformListingsGetHandler, onRequestPost as itemPlatformListingsPostHandler, onRequestPut as itemPlatformListingsPutHandler, onRequestDelete as itemPlatformListingsDeleteHandler } from '../functions/api/items/[id]/platform-listings.js';
import { onRequestGet as repriceCandidatesHandler } from '../functions/api/items/reprice-candidates.js';
import { onRequestPost as repriceApplyHandler } from '../functions/api/items/reprice-apply.js';
import { onRequestPost as itemsBulkUpdateHandler } from '../functions/api/items/bulk-update.js';
import { onRequestPost as itemsMergeDuplicateHandler } from '../functions/api/items/merge-duplicate.js';
import { onRequestGet as salesListHandler, onRequestPost as salesCreateHandler } from '../functions/api/sales/index.js';
import { onRequestGet as saleGetHandler, onRequestPut as salePutHandler, onRequestDelete as saleDeleteHandler } from '../functions/api/sales/[id].js';
import { onRequestGet as platformsListHandler, onRequestPost as platformsCreateHandler } from '../functions/api/platforms/index.js';
import { onRequestPut as platformPutHandler, onRequestDelete as platformDeleteHandler } from '../functions/api/platforms/[id].js';
import { onRequestGet as compsListHandler, onRequestPost as compsCreateHandler } from '../functions/api/comps/index.js';
import { onRequestGet as compGetHandler, onRequestPut as compPutHandler, onRequestDelete as compDeleteHandler } from '../functions/api/comps/[id].js';
import { onRequestGet as marketCompsGetHandler, onRequestPost as marketCompsPostHandler, onRequestPut as marketCompsPutHandler, onRequestDelete as marketCompsDeleteHandler } from '../functions/api/comps/market.js';
import {
  onRequestCapabilitiesGet as compsCapabilitiesHandler,
  onRequestRefreshPost as compsRefreshHandler,
  onRequestRefreshBatchPost as compsRefreshBatchHandler,
  onRequestSnapshotsGet as compsSnapshotsHandler,
  onRequestCompletenessGet as itemsCompletenessHandler
} from '../functions/api/comps/pricing.js';
import { onRequestGet as dashboardHandler } from '../functions/api/dashboard.js';
import { onRequestPost as batchImportHandler } from '../functions/api/import/batch.js';
import { onRequestGet as importBatchesListHandler } from '../functions/api/import/batches.js';
import { onRequestGet as importBatchDetailHandler } from '../functions/api/import/batches/[id].js';
import { onRequestGet as importBatchFileHandler } from '../functions/api/import/batches/[id]/file.js';
import { onRequestPost as amazonImportHandler } from '../functions/api/import/amazon.js';
import { onRequestPost as amazonUrlImportHandler } from '../functions/api/import/amazon-url.js';
import { onRequestGet as amazonTokenGetHandler, onRequestPost as amazonTokenPostHandler } from '../functions/api/import/amazon-token.js';
import { onRequestGet as syncFinanceGetHandler, onRequestPost as syncFinancePostHandler } from '../functions/api/sync/finance.js';
import { onRequestGet as taxReportGetHandler } from '../functions/api/reports/tax.js';
import { onRequestGet as nonVinePnlGetHandler } from '../functions/api/reports/non-vine-pnl.js';
import { onRequestGet as suppliesListHandler, onRequestPost as suppliesCreateHandler } from '../functions/api/supplies/index.js';
import { onRequestPut as supplyPutHandler, onRequestDelete as supplyDeleteHandler } from '../functions/api/supplies/[id].js';
import { onRequestGet as marketAlertsGetHandler, onRequestPut as marketAlertsPutHandler, onRequestPost as marketAlertsPostHandler } from '../functions/api/market-alerts.js';
import { onRequestGet as adminStatsGetHandler } from '../functions/api/admin/stats.js';
import { onRequestGet as ebayOAuthStatusHandler } from '../functions/api/ebay/oauth-status.js';
import { onRequestGet as ebayFindListingsHandler } from '../functions/api/ebay/find-listings.js';
import { onRequestGet as ebayActiveListingsHandler } from '../functions/api/ebay/active-listings.js';
import { onRequestGet as ebayItemSnapshotHandler } from '../functions/api/ebay/item-snapshot.js';
import { onRequestGet as ebayTaxonomySuggestHandler } from '../functions/api/ebay/taxonomy/suggest.js';
import { onRequestGet as ebayTaxonomyAspectsHandler } from '../functions/api/ebay/taxonomy/aspects.js';
import { onRequestGet as ebayCategoryConditionsHandler } from '../functions/api/ebay/category-conditions.js';
import { onRequestGet as ebayAccountPoliciesHandler } from '../functions/api/ebay/account-policies.js';
import { onRequestPost as ebayCreateListingHandler } from '../functions/api/ebay/create-listing.js';
import { onRequestPost as ebayMigrateListingsHandler } from '../functions/api/ebay/migrate-listings.js';
import { onRequestPost as ebayMigrateItemHandler } from '../functions/api/ebay/migrate-item.js';
import { onRequestPost as ebayRelistItemHandler } from '../functions/api/ebay/relist-item.js';
import { onRequestPost as reviseItemHandler } from '../functions/api/ebay/revise-item.js';
import { onRequestPost as ebayReconcileHandler } from '../functions/api/ebay/reconcile.js';
import {
  onRequestSummary as ebayOpsSummaryHandler,
  onRequestPull as ebayOpsPullHandler,
  onRequestOrders as ebayOpsOrdersHandler,
  onRequestCases as ebayOpsCasesHandler,
  onRequestPayouts as ebayOpsPayoutsHandler,
  onRequestFeeReconcilePreview as ebayOpsFeePreviewHandler,
  onRequestFeeReconcileApply as ebayOpsFeeApplyHandler,
  onRequestVineCostReconcilePreview as ebayOpsVineCostPreviewHandler,
  onRequestVineCostReconcileApply as ebayOpsVineCostApplyHandler,
  onRequestReturnReconcilePreview as ebayOpsReturnPreviewHandler,
  onRequestReturnReconcileApply as ebayOpsReturnApplyHandler,
  onRequestOffersList as ebayOpsOffersListHandler,
  onRequestOffersCreate as ebayOpsOffersCreateHandler,
  onRequestOffersUpdate as ebayOpsOffersUpdateHandler,
  onRequestOffersSync as ebayOpsOffersSyncHandler,
  onRequestOffersPreview as ebayOpsOffersPreviewHandler,
  onRequestOffersApply as ebayOpsOffersApplyHandler,
  onRequestBuyerRequestsSync as ebayOpsBuyerRequestsSyncHandler,
  onRequestBuyerRequestsPreview as ebayOpsBuyerRequestsPreviewHandler,
  onRequestBuyerRequestsApply as ebayOpsBuyerRequestsApplyHandler,
  onRequestShippingSync as ebayOpsShippingSyncHandler,
  onRequestShippingPreview as ebayOpsShippingPreviewHandler,
  onRequestShippingApply as ebayOpsShippingApplyHandler,
  onRequestPromotionsSync as ebayOpsPromotionsSyncHandler,
  onRequestPromotionsPreview as ebayOpsPromotionsPreviewHandler,
  onRequestPromotionsApply as ebayOpsPromotionsApplyHandler
} from '../functions/api/ebay/operations.js';
import {
  onRequestPost as ebayReconcileInventoryHandler,
  onRequestGetLatest as ebayReconcileLatestHandler,
  onRequestUpdateItemStatus as ebayReconcileItemStatusHandler,
  onRequestEstablishBaseline as ebayReconcileBaselineHandler,
  onRequestDismissFields as ebayReconcileDismissHandler
} from '../functions/api/ebay/reconcile-inventory.js';
import { onRequestPost as ebaySyncPreviewHandler } from '../functions/api/ebay/sync-preview.js';
import { onRequestPost as ebaySyncApplyHandler } from '../functions/api/ebay/sync-apply.js';
import { onRequestPost as ebaySyncUndoHandler } from '../functions/api/ebay/sync-undo.js';
import { onRequestGet as syncAuditGetHandler } from '../functions/api/sync/audit.js';
import {
  onRequestGetSummary as fbChannelSummaryHandler,
  onRequestGetItem as fbChannelGetItemHandler,
  onRequestPutItem as fbChannelPutItemHandler,
  onRequestRenewItem as fbChannelRenewItemHandler,
  onRequestDeleteItem as fbChannelDeleteItemHandler
} from '../functions/api/channels/facebook.js';
import {
  onRequestGet as attentionGetHandler,
  onRequestRun as attentionRunHandler,
  onRequestDismiss as attentionDismissHandler,
  onRequestSnooze as attentionSnoozeHandler,
  onRequestReopen as attentionReopenHandler
} from '../functions/api/attention.js';
import { runAttentionDetection } from '../functions/utils/attentionEngine.js';
import { onRequestPost as ebaySyncItemHandler } from '../functions/api/ebay/sync-item.js';
import { onRequestPost as ebaySyncAllHandler, executeEbayPull } from '../functions/api/ebay/sync-all.js';
import { onRequestGet as matchSoldVinescoutGetHandler, onRequestPost as matchSoldVinescoutPostHandler } from '../functions/api/ebay/match-sold-vinescout.js';
import { onRequestPost as ebayPushSkuHandler } from '../functions/api/ebay/push-sku.js';
import { onRequestGet as ebayAnalyticsHandler, onRequestPost as ebayAnalyticsIngestHandler } from '../functions/api/ebay/analytics.js';
import { onRequestGet as ebayWebhookGetHandler, onRequestPost as ebayWebhookPostHandler, timingSafeEqualString } from '../functions/api/ebay/webhook.js';
import { onRequestGet as webhookStatusGetHandler } from '../functions/api/ebay/webhook-status.js';
import {
  onRequestPutPause as webhookPausePutHandler,
  onRequestGetSubscriptions as webhookSubscriptionsGetHandler,
  onRequestPostPreview as webhookSubscriptionsPreviewHandler,
  onRequestPostApply as webhookSubscriptionsApplyHandler
} from '../functions/api/ebay/webhook-subscriptions.js';
import { onRequestGet as versionGetHandler } from '../functions/api/version.js';
import { onRequestGet as vinescoutSalesExportHandler } from '../functions/api/export/vinescout-sales.js';
import { onRequestGet as vinescoutInventoryExportHandler } from '../functions/api/export/vinescout-inventory.js';
import { onRequestGet as vinescoutCatalogHandler } from '../functions/api/sync/vinescout-catalog.js';
import { onRequestPost as vinescoutCatalogPostHandler } from '../functions/api/sync/vinescout-catalog.js';
import { onRequestGet as syncSettingsGetHandler, onRequestPut as syncSettingsPutHandler } from '../functions/api/sync/settings.js';
import { onRequestPost as syncAllHandler, executeSyncAllPipeline } from '../functions/api/sync/all.js';
import { pruneDatabaseRetention } from '../functions/utils/dbRetention.js';
import { onRequestGet as integrationsListHandler, onRequestPost as integrationsCreateHandler } from '../functions/api/integrations/index.js';
import { onRequestPost as integrationRevokeHandler, onRequestDelete as integrationDeleteHandler } from '../functions/api/integrations/[id].js';
import { onRequestPost as generateEbayDetailsHandler } from '../functions/api/ai/generate-ebay-details.js';
import {
  PLATFORM_RULES_REGISTRY,
  getPlatformRules,
  buildPlatformPayload,
  validatePlatformPayload
} from './utils/platformListingRules.js';

// Durable Object export - required for wrangler DO binding
export { RateLimitCounter } from '../functions/utils/RateLimitCounter.js';

function base64UrlEncodeBytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

class NonceInjector {
  constructor(nonce) {
    this.nonce = nonce;
  }
  element(el) {
    el.setAttribute('nonce', this.nonce);
  }
}

class HeadNonceInjector {
  constructor(nonce) {
    this.nonce = nonce;
  }
  element(el) {
    el.append(`<meta name="csp-nonce" content="${this.nonce}" />`, { html: true });
  }
}

function addSecurityHeaders(response, isLocalhostOrOptions = false, maybeRequestOrigin = '', maybeNonce = '') {
  let isLocalhost = false;
  let requestOrigin = '';
  let nonce = '';

  if (typeof isLocalhostOrOptions === 'object' && isLocalhostOrOptions !== null) {
    isLocalhost = Boolean(isLocalhostOrOptions.isLocalhost);
    requestOrigin = isLocalhostOrOptions.requestOrigin || '';
    nonce = isLocalhostOrOptions.nonce || '';
  } else {
    isLocalhost = Boolean(isLocalhostOrOptions);
    requestOrigin = maybeRequestOrigin || '';
    nonce = maybeNonce || '';
  }

  const newHeaders = new Headers(response.headers);
  if (!isLocalhost) {
    newHeaders.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    const scriptSrc = nonce
      ? `script-src 'self' 'nonce-${nonce}' https://challenges.cloudflare.com`
      : "script-src 'self' https://challenges.cloudflare.com";
    newHeaders.set('Content-Security-Policy', [
      "default-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      scriptSrc,
      "connect-src 'self' https://techtrekgt.com https://challenges.cloudflare.com",
      "img-src 'self' data: blob: https://challenges.cloudflare.com https://*.ebayimg.com https://i.ebayimg.com https://*.ebaystatic.com https://*.media-amazon.com https://m.media-amazon.com https://images-na.ssl-images-amazon.com https://*.ssl-images-amazon.com https://*.pristineauction.com https://pristineauction.com https://*.cloudfront.net https://*.amazonaws.com https://*.imgix.net",
      "font-src 'self' data: https://fonts.gstatic.com",
      "frame-src 'self' https://challenges.cloudflare.com blob:",
      "child-src 'self' https://challenges.cloudflare.com blob:",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "base-uri 'self'"
    ].join('; '));
  }
  const contentType = newHeaders.get('content-type') || '';
  const contentDisp = newHeaders.get('content-disposition') || '';
  const isInlinePdf = contentType.includes('application/pdf') && contentDisp.startsWith('inline');
  newHeaders.set('X-Content-Type-Options', 'nosniff');
  newHeaders.set('X-Frame-Options', isInlinePdf ? 'SAMEORIGIN' : 'DENY');
  newHeaders.set('X-XSS-Protection', '0');
  newHeaders.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  newHeaders.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

  const allowedOrigins = [
    'https://techtrekgt.com',
    'https://techtrek-outpost.pages.dev',
    'http://localhost:3001',
    'http://127.0.0.1:3001'
  ];
  // Read origin from the request (not the response) - LOW-3 fix
  if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
    newHeaders.set('Access-Control-Allow-Origin', requestOrigin);
    const existingVary = newHeaders.get('Vary');
    if (existingVary) {
      if (!existingVary.toLowerCase().includes('origin')) {
        newHeaders.set('Vary', `${existingVary}, Origin`);
      }
    } else {
      newHeaders.set('Vary', 'Origin');
    }
  } else {
    newHeaders.set('Access-Control-Allow-Origin', 'https://techtrekgt.com');
  }
  newHeaders.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  newHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-VineScout-Auth, X-Muse-Api-Key');
  newHeaders.set('Access-Control-Allow-Credentials', 'true');
  newHeaders.set('Access-Control-Max-Age', '86400');

  const exposeDefaults = ['X-Outpost-Api-Version', 'X-Outpost-Api-Alias', 'X-Correlation-Id'];
  const existingExpose = (newHeaders.get('Access-Control-Expose-Headers') || '')
    .split(',')
    .map(h => h.trim())
    .filter(Boolean);
  const seenExpose = new Set(existingExpose.map(h => h.toLowerCase()));
  for (const h of exposeDefaults) {
    if (!seenExpose.has(h.toLowerCase())) {
      existingExpose.push(h);
      seenExpose.add(h.toLowerCase());
    }
  }
  newHeaders.set('Access-Control-Expose-Headers', existingExpose.join(', '));

  const isHtml = contentType.includes('text/html');
  const isJson = contentType.includes('application/json');
  if (isHtml || isJson) {
    newHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    newHeaders.set('Pragma', 'no-cache');
    newHeaders.set('Expires', '0');
  }

  const rewritten = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders
  });

  if (isHtml && nonce && response.body && typeof HTMLRewriter !== 'undefined') {
    return new HTMLRewriter()
      .on('script', new NonceInjector(nonce))
      .on('head', new HeadNonceInjector(nonce))
      .transform(rewritten);
  }

  return rewritten;
}

export const ROUTES = [
  // Auth (10 routes)
  { method: 'POST',   pattern: '/api/auth/register',          handler: registerHandler,           auth: 'public' },
  { method: 'POST',   pattern: '/api/auth/login',             handler: loginHandler,              auth: 'public' },
  { method: 'POST',   pattern: '/api/auth/forgot-password',   handler: forgotPasswordHandler,     auth: 'public' },
  { method: 'POST',   pattern: '/api/auth/reset-password',    handler: resetPasswordHandler,      auth: 'public' },
  { method: 'POST',   pattern: '/api/auth/security-question', handler: securityQuestionHandler,   auth: 'public' },
  { method: 'POST',   pattern: '/api/auth/update-profile',    handler: updateProfileHandler,      auth: 'session' },
  { method: 'GET',    pattern: '/api/auth/me',                handler: meHandler,                 auth: 'session' },
  { method: 'GET',    pattern: '/api/auth/verify-email',      handler: verifyEmailGetHandler,     auth: 'public' },
  { method: 'POST',   pattern: '/api/auth/verify-email',      handler: verifyEmailPostHandler,    auth: 'public' },
  { method: 'POST',   pattern: '/api/auth/logout',            handler: logoutHandler,             auth: 'public' },

  // Invoices (5 routes)
  { method: 'GET',    pattern: '/api/invoices',               handler: invoicesListHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/invoices',               handler: invoicesCreateHandler,     auth: 'session' },
  { method: 'GET',    pattern: '/api/invoices/:id',           handler: invoiceGetHandler,         auth: 'session' },
  { method: 'PUT',    pattern: '/api/invoices/:id',           handler: invoicePutHandler,         auth: 'session' },
  { method: 'DELETE', pattern: '/api/invoices/:id',           handler: invoiceDeleteHandler,      auth: 'session' },

  // Items (11 routes)
  { method: 'GET',    pattern: '/api/items/image-preview',    handler: itemImagePreviewHandler,     auth: 'session' },
  { method: 'POST',   pattern: '/api/items/image-preview',    handler: itemImagePreviewPostHandler, auth: 'session' },
  { method: 'GET',    pattern: '/api/items/enriched',         handler: itemsEnrichedHandler,        auth: 'session' },
  { method: 'GET',    pattern: '/api/items/completeness',     handler: itemsCompletenessHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/items/auto-sku',         handler: itemsAutoSkuHandler,         auth: 'session' },
  { method: 'GET',    pattern: '/api/items/reprice-candidates', handler: repriceCandidatesHandler,  auth: 'session' },
  { method: 'POST',   pattern: '/api/items/reprice-apply',      handler: repriceApplyHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/items/bulk-update',        handler: itemsBulkUpdateHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/items/merge-duplicate',    handler: itemsMergeDuplicateHandler, auth: 'session' },
  { method: 'GET',    pattern: '/api/items',                  handler: itemsListHandler,            auth: 'session' },
  { method: 'POST',   pattern: '/api/items',                  handler: itemsCreateHandler,          auth: 'session' },
  { method: 'GET',    pattern: '/api/items/:id/history',      handler: itemHistoryHandler,          auth: 'session' },
  { method: 'POST',   pattern: '/api/items/:id/duplicate',    handler: itemDuplicateHandler,        auth: 'session' },
  { method: 'POST',   pattern: '/api/items/:id/photo-verify', handler: itemPhotoVerifyHandler,      auth: 'session' },
  { method: 'PUT',    pattern: '/api/items/:id/photo-review', handler: itemPhotoReviewHandler,      auth: 'session' },
  { method: 'GET',    pattern: '/api/items/:id',              handler: itemGetHandler,              auth: 'session' },
  { method: 'PUT',    pattern: '/api/items/:id',              handler: itemPutHandler,            auth: 'session' },
  { method: 'DELETE', pattern: '/api/items/:id',              handler: itemDeleteHandler,         auth: 'session' },
  { method: 'GET',    pattern: '/api/items/:id/platform-listings',    handler: itemPlatformListingsGetHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/items/:id/platform-listings',    handler: itemPlatformListingsPostHandler,   auth: 'session' },
  { method: 'PUT',    pattern: '/api/items/:id/platform-listings',    handler: itemPlatformListingsPutHandler,    auth: 'session' },
  { method: 'DELETE', pattern: '/api/items/:id/platform-listings',    handler: itemPlatformListingsDeleteHandler, auth: 'session' },

  // Sales (5 routes)
  { method: 'GET',    pattern: '/api/sales',                  handler: salesListHandler,          auth: 'session' },
  { method: 'POST',   pattern: '/api/sales',                  handler: salesCreateHandler,        auth: 'session' },
  { method: 'GET',    pattern: '/api/sales/:id',              handler: saleGetHandler,            auth: 'session' },
  { method: 'PUT',    pattern: '/api/sales/:id',              handler: salePutHandler,            auth: 'session' },
  { method: 'DELETE', pattern: '/api/sales/:id',              handler: saleDeleteHandler,         auth: 'session' },

  // Platforms (4 routes)
  { method: 'GET',    pattern: '/api/platforms',              handler: platformsListHandler,      auth: 'session' },
  { method: 'POST',   pattern: '/api/platforms',              handler: platformsCreateHandler,    auth: 'session' },
  { method: 'PUT',    pattern: '/api/platforms/:id',          handler: platformPutHandler,        auth: 'session' },
  { method: 'DELETE', pattern: '/api/platforms/:id',          handler: platformDeleteHandler,     auth: 'session' },

  // Comps & Market Comps (13 routes, includes Rec #4 pricing snapshots & capabilities)
  { method: 'GET',    pattern: '/api/comps',                  handler: compsListHandler,          auth: 'session' },
  { method: 'POST',   pattern: '/api/comps',                  handler: compsCreateHandler,        auth: 'session' },
  { method: 'GET',    pattern: '/api/comps/capabilities',     handler: compsCapabilitiesHandler,  auth: 'session' },
  { method: 'POST',   pattern: '/api/comps/refresh',          handler: compsRefreshHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/comps/refresh-batch',    handler: compsRefreshBatchHandler,  auth: 'session' },
  { method: 'GET',    pattern: '/api/comps/snapshots',        handler: compsSnapshotsHandler,     auth: 'session' },
  { method: 'GET',    pattern: '/api/comps/market',           handler: marketCompsGetHandler,     auth: 'session' },
  { method: 'POST',   pattern: '/api/comps/market',           handler: marketCompsPostHandler,    auth: 'session' },
  { method: 'PUT',    pattern: '/api/comps/market/:id',       handler: marketCompsPutHandler,     auth: 'session' },
  { method: 'DELETE', pattern: '/api/comps/market/:id',       handler: marketCompsDeleteHandler,  auth: 'session' },
  { method: 'GET',    pattern: '/api/comps/:id',              handler: compGetHandler,            auth: 'session' },
  { method: 'PUT',    pattern: '/api/comps/:id',              handler: compPutHandler,            auth: 'session' },
  { method: 'DELETE', pattern: '/api/comps/:id',              handler: compDeleteHandler,         auth: 'session' },

  // Dashboard & Admin (2 routes)
  { method: 'GET',    pattern: '/api/dashboard',              handler: dashboardHandler,          auth: 'session' },
  { method: 'GET',    pattern: '/api/admin/stats',            handler: adminStatsGetHandler,      auth: 'session_admin' },

  // Batch & Amazon Import (8 routes)
  { method: 'POST',   pattern: '/api/import/batch',           handler: batchImportHandler,        auth: 'session' },
  { method: 'GET',    pattern: '/api/import/batches',         handler: importBatchesListHandler,  auth: 'session' },
  { method: 'GET',    pattern: '/api/import/batches/:id',     handler: importBatchDetailHandler,  auth: 'session' },
  { method: 'GET',    pattern: '/api/import/batches/:id/file', handler: importBatchFileHandler,   auth: 'session' },
  { method: 'POST',   pattern: '/api/import/amazon',          handler: amazonImportHandler,       auth: 'bearer_or_secret' },
  { method: 'POST',   pattern: '/api/import/amazon-url',      handler: amazonUrlImportHandler,    auth: 'session' },
  { method: 'GET',    pattern: '/api/import/amazon-token',    handler: amazonTokenGetHandler,     auth: 'session' },
  { method: 'POST',   pattern: '/api/import/amazon-token',    handler: amazonTokenPostHandler,    auth: 'session' },

  // Sync & Reports (7 routes)
  { method: 'GET',    pattern: '/api/sync/finance',           handler: syncFinanceGetHandler,     auth: 'session' },
  { method: 'POST',   pattern: '/api/sync/finance',           handler: syncFinancePostHandler,    auth: 'session' },
  { method: 'GET',    pattern: '/api/reports/tax',            handler: taxReportGetHandler,       auth: 'session' },
  { method: 'GET',    pattern: '/api/reports/non-vine-pnl',   handler: nonVinePnlGetHandler,      auth: 'session' },
  { method: 'GET',    pattern: '/api/supplies',               handler: suppliesListHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/supplies',               handler: suppliesCreateHandler,     auth: 'session' },
  { method: 'PUT',    pattern: '/api/supplies/:id',           handler: supplyPutHandler,          auth: 'session' },
  { method: 'DELETE', pattern: '/api/supplies/:id',           handler: supplyDeleteHandler,       auth: 'session' },
  { method: 'GET',    pattern: '/api/market-alerts',          handler: marketAlertsGetHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/market-alerts/refresh-all', handler: marketAlertsPostHandler, auth: 'session' },
  { method: 'PUT',    pattern: '/api/market-alerts/:id',      handler: marketAlertsPutHandler,    auth: 'session' },

  // eBay Operations & Analytics (23 routes)
  { method: 'GET',    pattern: '/api/ebay/oauth-status',      handler: ebayOAuthStatusHandler,    auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/find-listings',     handler: ebayFindListingsHandler,   auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/active-listings',   handler: ebayActiveListingsHandler, auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/item-snapshot',     handler: ebayItemSnapshotHandler,   auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/taxonomy/suggest',  handler: ebayTaxonomySuggestHandler, auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/taxonomy/aspects',  handler: ebayTaxonomyAspectsHandler, auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/category-conditions', handler: ebayCategoryConditionsHandler, auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/account-policies',  handler: ebayAccountPoliciesHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/create-listing',    handler: ebayCreateListingHandler,  auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/revise-item',       handler: reviseItemHandler,         auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/sync-preview',      handler: ebaySyncPreviewHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/sync-apply',        handler: ebaySyncApplyHandler,      auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/sync-undo',         handler: ebaySyncUndoHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/reconcile-inventory', handler: ebayReconcileInventoryHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/reconcile-baseline',  handler: ebayReconcileBaselineHandler,  auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/reconcile-runs/latest', handler: ebayReconcileLatestHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/reconcile-runs/item-status', handler: ebayReconcileItemStatusHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/reconcile-runs/dismiss', handler: ebayReconcileDismissHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/migrate-listings',  handler: ebayMigrateListingsHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/items/:id/ebay/migrate',  handler: ebayMigrateItemHandler,     auth: 'session' },
  { method: 'POST',   pattern: '/api/items/:id/ebay/relist',   handler: ebayRelistItemHandler,      auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/sync-item',         handler: ebaySyncItemHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/sync-all',          handler: ebaySyncAllHandler,        auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/match-sold-vinescout', handler: matchSoldVinescoutGetHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/match-sold-vinescout', handler: matchSoldVinescoutPostHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/push-sku',          handler: ebayPushSkuHandler,        auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/analytics',         handler: ebayAnalyticsHandler,      auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/analytics/ingest-traffic', handler: ebayAnalyticsIngestHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/reconcile',         handler: ebayReconcileHandler,      auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/webhook',           handler: ebayWebhookGetHandler,     auth: 'public' },
  { method: 'POST',   pattern: '/api/ebay/webhook',           handler: ebayWebhookPostHandler,    auth: 'webhook' },

  // Export & VineScout Sync (7 routes)
  { method: 'GET',    pattern: '/api/export/vinescout-sales', handler: vinescoutSalesExportHandler, auth: 'bearer_or_secret' },
  { method: 'GET',    pattern: '/api/export/vinescout-inventory', handler: vinescoutInventoryExportHandler, auth: 'bearer_or_secret' },
  { method: 'GET',    pattern: '/api/sync/vinescout-catalog', handler: vinescoutCatalogHandler,   auth: 'session' },
  { method: 'POST',   pattern: '/api/sync/vinescout-catalog', handler: vinescoutCatalogPostHandler, auth: 'session' },
  { method: 'GET',    pattern: '/api/sync/settings',          handler: syncSettingsGetHandler,    auth: 'session' },
  { method: 'PUT',    pattern: '/api/sync/settings',          handler: syncSettingsPutHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/sync/all',               handler: syncAllHandler,            auth: 'session' },
  { method: 'GET',    pattern: '/api/sync/audit',             handler: syncAuditGetHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/sync/item',              handler: amazonImportHandler,       auth: 'bearer_or_secret' },

  // API Integrations (4 routes)
  { method: 'GET',    pattern: '/api/integrations',           handler: integrationsListHandler,   auth: 'session' },
  { method: 'POST',   pattern: '/api/integrations',           handler: integrationsCreateHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/integrations/:id/revoke', handler: integrationRevokeHandler, auth: 'session' },
  { method: 'DELETE', pattern: '/api/integrations/:id',       handler: integrationDeleteHandler,  auth: 'session' },

  // AI Listing Generation (1 route)
  { method: 'POST',   pattern: '/api/ai/generate-ebay-details', handler: generateEbayDetailsHandler, auth: 'session' },

  // Photo Verification (Rec #5 - 2 collection routes; 2 item routes above)
  { method: 'GET',    pattern: '/api/photos/summary',         handler: photosSummaryHandler,      auth: 'session' },
  { method: 'POST',   pattern: '/api/photos/verify-batch',    handler: photosVerifyBatchHandler,  auth: 'session' },

  // Facebook Marketplace Channel (Rec #6 - 5 routes)
  { method: 'GET',    pattern: '/api/channels/facebook/summary',         handler: fbChannelSummaryHandler,    auth: 'session' },
  { method: 'GET',    pattern: '/api/items/:id/channels/facebook',       handler: fbChannelGetItemHandler,    auth: 'session' },
  { method: 'PUT',    pattern: '/api/items/:id/channels/facebook',       handler: fbChannelPutItemHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/items/:id/channels/facebook/renew', handler: fbChannelRenewItemHandler,  auth: 'session' },
  { method: 'DELETE', pattern: '/api/items/:id/channels/facebook',       handler: fbChannelDeleteItemHandler, auth: 'session' },

  // Attention Queue (5 routes)
  { method: 'GET',    pattern: '/api/attention',              handler: attentionGetHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/attention/run',          handler: attentionRunHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/attention/:id/dismiss',  handler: attentionDismissHandler,   auth: 'session' },
  { method: 'POST',   pattern: '/api/attention/:id/snooze',   handler: attentionSnoozeHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/attention/:id/reopen',   handler: attentionReopenHandler,    auth: 'session' },

  // eBay Operations: Offers, Shipping, Returns, Fees, Payouts & Promotions (24 routes, Rec #3 + Phase 2.1A + Phase 2.6A + Phase 2.2A + Phase 2.4A)
  { method: 'GET',    pattern: '/api/ebay/operations/summary',                  handler: ebayOpsSummaryHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/pull',                     handler: ebayOpsPullHandler,          auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/operations/orders',                   handler: ebayOpsOrdersHandler,        auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/operations/cases',                    handler: ebayOpsCasesHandler,         auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/operations/payouts',                  handler: ebayOpsPayoutsHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/fee-reconcile-preview',        handler: ebayOpsFeePreviewHandler,      auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/fee-reconcile-apply',          handler: ebayOpsFeeApplyHandler,        auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/vine-cost-reconcile-preview',  handler: ebayOpsVineCostPreviewHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/vine-cost-reconcile-apply',    handler: ebayOpsVineCostApplyHandler,   auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/return-reconcile-preview', handler: ebayOpsReturnPreviewHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/return-reconcile-apply',   handler: ebayOpsReturnApplyHandler,   auth: 'session' },
  { method: 'GET',    pattern: '/api/ebay/operations/offers',                   handler: ebayOpsOffersListHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/offers',                   handler: ebayOpsOffersCreateHandler,  auth: 'session' },
  { method: 'PUT',    pattern: '/api/ebay/operations/offers/:id',               handler: ebayOpsOffersUpdateHandler,  auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/offers/sync',              handler: ebayOpsOffersSyncHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/offers/preview',           handler: ebayOpsOffersPreviewHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/offers/apply',             handler: ebayOpsOffersApplyHandler,   auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/buyer-requests/sync',      handler: ebayOpsBuyerRequestsSyncHandler,    auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/buyer-requests/preview',   handler: ebayOpsBuyerRequestsPreviewHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/buyer-requests/apply',     handler: ebayOpsBuyerRequestsApplyHandler,   auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/shipping/sync',            handler: ebayOpsShippingSyncHandler,          auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/shipping/preview',         handler: ebayOpsShippingPreviewHandler,       auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/shipping/apply',           handler: ebayOpsShippingApplyHandler,         auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/promotions/sync',          handler: ebayOpsPromotionsSyncHandler,        auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/promotions/preview',       handler: ebayOpsPromotionsPreviewHandler,     auth: 'session' },
  { method: 'POST',   pattern: '/api/ebay/operations/promotions/apply',         handler: ebayOpsPromotionsApplyHandler,       auth: 'session' },

  // API Versioning & Webhooks Hardening (6 routes, Rec #7 + Phase 2.5)
  { method: 'GET',    pattern: '/api/version',                                  handler: versionGetHandler,                  auth: 'public' },
  { method: 'GET',    pattern: '/api/webhooks/status',                          handler: webhookStatusGetHandler,            auth: 'session' },
  { method: 'PUT',    pattern: '/api/webhooks/pause',                           handler: webhookPausePutHandler,             auth: 'session' },
  { method: 'GET',    pattern: '/api/webhooks/subscriptions',                   handler: webhookSubscriptionsGetHandler,     auth: 'session' },
  { method: 'POST',   pattern: '/api/webhooks/subscriptions/preview',           handler: webhookSubscriptionsPreviewHandler, auth: 'session' },
  { method: 'POST',   pattern: '/api/webhooks/subscriptions/apply',             handler: webhookSubscriptionsApplyHandler,   auth: 'session' }
];

export function compileRoute(entry) {
  const method = entry.method.toUpperCase();
  const pattern = entry.pattern;
  const segments = pattern.split('/').filter(Boolean);
  const paramNames = [];
  let staticCount = 0;
  let dynamicCount = 0;

  for (const seg of segments) {
    if (seg.startsWith(':')) {
      dynamicCount++;
      paramNames.push(seg.slice(1).replace(/\?$/, ''));
    } else {
      staticCount++;
    }
  }

  let regex;
  if (pattern === '/api/integrations/:id/revoke') {
    // Supports both /api/integrations/:id/revoke and /api/integrations/revoke
    regex = /^\/api\/integrations(?:\/([^/]+))?\/revoke$/;
  } else {
    const regexPattern = pattern
      .replace(/\/+/g, '/')
      .replace(/:([a-zA-Z0-9_]+)/g, '([^/]+)');
    regex = new RegExp(`^${regexPattern}$`);
  }

  return {
    method,
    pattern,
    handler: entry.handler,
    auth: entry.auth || 'session',
    paramNames,
    staticCount,
    dynamicCount,
    totalCount: segments.length,
    regex
  };
}

export function sortRoutes(routes) {
  return [...routes].sort((a, b) => {
    // 1. More static segments first
    if (b.staticCount !== a.staticCount) {
      return b.staticCount - a.staticCount;
    }
    // 2. Fewer dynamic segments first
    if (a.dynamicCount !== b.dynamicCount) {
      return a.dynamicCount - b.dynamicCount;
    }
    // 3. More total segments first
    if (b.totalCount !== a.totalCount) {
      return b.totalCount - a.totalCount;
    }
    // 4. Stable alphabetical tie-breaker
    return a.pattern.localeCompare(b.pattern);
  });
}

export function assertNoShadowedRoutes(compiledRoutes) {
  for (let i = 0; i < compiledRoutes.length; i++) {
    const target = compiledRoutes[i];
    const probePath = target.pattern.replace(/:([a-zA-Z0-9_]+)/g, '__probe_id__');

    for (let j = 0; j < i; j++) {
      const prev = compiledRoutes[j];
      if (prev.method !== target.method) continue;

      if (prev.pattern === target.pattern) {
        throw new Error(`Duplicate route registration: [${target.method} ${target.pattern}]`);
      }

      // If target is static, check if prev regex matches target's exact static pattern
      if (target.dynamicCount === 0 && prev.regex.test(target.pattern)) {
        throw new Error(`Route shadowing detected: [${prev.method} ${prev.pattern}] shadows [${target.method} ${target.pattern}]`);
      }

      // If both dynamic, check probePath collision
      if (target.dynamicCount > 0 && prev.dynamicCount > 0 && prev.regex.test(probePath)) {
        throw new Error(`Route collision detected: [${prev.method} ${prev.pattern}] conflicts with [${target.method} ${target.pattern}]`);
      }
    }
  }
}

// Compile, sort, and validate route table at module load scope
export const COMPILED_ROUTES = sortRoutes(ROUTES.map(compileRoute));
assertNoShadowedRoutes(COMPILED_ROUTES);

export const ROUTE_MANIFEST = COMPILED_ROUTES.map(r => ({
  method: r.method,
  pattern: r.pattern,
  auth: r.auth
}));

export function matchRoute(method, pathname) {
  const normMethod = (method || '').toUpperCase();
  const pathMatches = [];

  for (const route of COMPILED_ROUTES) {
    const match = route.regex.exec(pathname);
    if (match) {
      pathMatches.push({ route, match });
    }
  }

  if (pathMatches.length === 0) {
    return { handler: null, params: {}, methodNotAllowed: false, allowedMethods: [] };
  }

  const methodMatch = pathMatches.find(m => m.route.method === normMethod);
  if (methodMatch) {
    const { route, match } = methodMatch;
    const params = {};
    if (route.paramNames && route.paramNames.length > 0) {
      for (let i = 0; i < route.paramNames.length; i++) {
        params[route.paramNames[i]] = match[i + 1] !== undefined ? decodeURIComponent(match[i + 1]) : undefined;
      }
    }
    return {
      handler: route.handler,
      params,
      route,
      methodNotAllowed: false,
      allowedMethods: []
    };
  }

  const allowedMethods = [...new Set(pathMatches.map(m => m.route.method))].sort();
  return {
    handler: null,
    params: {},
    methodNotAllowed: true,
    allowedMethods
  };
}

/**
 * Validates MUSE_API_KEY credentials and resolves the owning user context.
 * Returns null when no Muse key credentials are presented (caller falls through to normal auth).
 * Returns a Response object on error (400/401/403/500) - no Set-Cookie purge headers.
 * Returns { userId, email, name } on success.
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {string} authMode - 'session' or 'bearer_or_secret'
 */
async function validateMuseApiKey(request, env, authMode) {
  const apiKeyHeader = (request.headers.get('X-Muse-Api-Key') || '').trim();
  const authHeader = (request.headers.get('Authorization') || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const hasMuseKeyHeader = apiKeyHeader.length > 0;
  const hasBearerToken = bearerToken.length > 0;

  // No credentials at all - fall through to normal auth
  if (!hasMuseKeyHeader && !hasBearerToken) return null;

  // Single-credential invariant: reject if auth_token cookie also present
  const cookieHeader = request.headers.get('Cookie') || '';
  const hasAuthTokenCookie = /(?:^|;\s*)auth_token=/.test(cookieHeader);

  if (hasAuthTokenCookie && (hasMuseKeyHeader || hasBearerToken)) {
    return new Response(JSON.stringify({ error: 'Multiple credentials provided. Provide either a session cookie or a Muse API key, not both.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const museApiKey = (env.MUSE_API_KEY || '').trim();
  const museConfigured = Boolean(museApiKey && (env.MUSE_OWNER_USER_ID || '').trim());

  // If X-Muse-Api-Key header is present: strict Muse validation
  if (hasMuseKeyHeader) {
    if (!museConfigured) {
      return new Response(JSON.stringify({ error: 'Server misconfiguration: missing MUSE_API_KEY or MUSE_OWNER_USER_ID' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (!timingSafeEqualString(apiKeyHeader, museApiKey)) {
      return new Response(JSON.stringify({ error: 'Unauthorized: invalid Muse API key' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return await resolveMuseUser(env);
  }

  // Only Authorization: Bearer present (no X-Muse-Api-Key header)
  if (hasBearerToken && !hasMuseKeyHeader) {
    if (museConfigured && timingSafeEqualString(bearerToken, museApiKey)) {
      return await resolveMuseUser(env);
    }
    // Bearer token is not the MUSE_API_KEY
    if (authMode === 'session') {
      // On session routes: if MUSE is configured, invalid Bearer = 401 without Set-Cookie purge
      if (museConfigured) {
        return new Response(JSON.stringify({ error: 'Unauthorized: invalid Muse API key' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      // If MUSE not configured, fall through to requireAuth
      return null;
    }
    // On bearer_or_secret routes: fall through to resolveIntegrationUserId (VineScout/JWT Bearer)
    return null;
  }

  return null;
}

/**
 * Resolves the Muse owner user record from D1.
 * Returns { userId, email, name } or a Response error (403/500).
 */
function resolveMuseUser(env) {
  if (!env.DB) {
    return new Response(JSON.stringify({ error: 'Server misconfiguration: missing DB binding' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  return env.DB.prepare('SELECT id, email, status FROM users WHERE id = ?').bind((env.MUSE_OWNER_USER_ID || '').trim()).first().then(user => {
    if (!user) {
      return new Response(JSON.stringify({ error: 'Forbidden: Muse owner user not found' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (String(user.status || '').toLowerCase() === 'suspended') {
      return new Response(JSON.stringify({ error: 'Forbidden: Muse owner account is suspended' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return { userId: user.id, email: user.email, name: null };
  });
}

export const SCHEDULED_PULL_CRON = '*/30 * * * *';
export const SCHEDULED_PULL_GRACE_MS = 2 * 60 * 1000;

export function parseUtcTimestampMs(raw) {
  if (!raw) return NaN;
  const s = String(raw).trim();
  if (!s) return NaN;
  const hasTz = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s);
  const iso = hasTz ? s.replace(' ', 'T') : `${s.replace(' ', 'T')}Z`;
  return new Date(iso).getTime();
}

export function isScheduledPullDue(row, nowMs = Date.now(), graceMs = SCHEDULED_PULL_GRACE_MS) {
  if (!row || !Number(row.ebay_auto_sync)) return false;
  const intervalM = Math.max(5, Number(row.ebay_sync_interval_m || 30));
  const lastSyncMs = parseUtcTimestampMs(row.last_ebay_sync_at);
  if (isNaN(lastSyncMs)) return true;
  return (nowMs - lastSyncMs) >= (intervalM * 60 * 1000 - graceMs);
}

export async function runScheduledPullCron(env, now = new Date(), pullFn = executeSyncAllPipeline) {
  if (!env?.DB) return { executed: false, reason: 'no_db' };
  const nowMs = now instanceof Date ? now.getTime() : Number(now);

  let candidates = [];
  try {
    const res = await env.DB.prepare(`
      SELECT user_id, ebay_auto_sync, ebay_sync_interval_m, last_ebay_sync_at
      FROM outpost_sync_settings
      WHERE ebay_auto_sync = 1
      ORDER BY COALESCE(last_ebay_sync_at, '1970-01-01') ASC
    `).all();
    candidates = res?.results || [];
  } catch (e) {
    console.error('[scheduled:pull] Failed to query outpost_sync_settings:', e?.message || e);
    return { executed: false, reason: 'query_error' };
  }

  // Subrequest safety cap: execute at most 1 due user per 30-minute cron invocation.
  const target = candidates.find(row => row?.user_id && isScheduledPullDue(row, nowMs));
  if (!target) {
    return { executed: false, reason: 'none_due', checked: candidates.length };
  }

  const userId = String(target.user_id).trim();
  try {
    const result = await pullFn(env, userId, {
      actor: 'system_job',
      isAutoPoll: true,
      forceAnalytics: false,
      nowMs
    });
    const status = result?.body?.status || (result?.httpStatus === 200 ? 'success' : 'failed');
    console.log(`[scheduled:pull] user=${userId} status=${status} http=${result?.httpStatus ?? 'n/a'} updated=${result?.body?.updated_count ?? 0} conflicts=${result?.body?.conflict_count ?? 0} failed=${result?.body?.failed_count ?? 0}`);
    return { executed: true, userId, status, httpStatus: result?.httpStatus ?? 200, result };
  } catch (err) {
    console.error(`[scheduled:pull] Pull failed for ${userId}:`, err?.message || err);
    return { executed: true, userId, status: 'failed', error: err?.message || String(err) };
  }
}

export function normalizeApiPath(pathname) {
  let stripped = String(pathname || '/');
  if (/^\/(outpost|auction)(\/|$)/i.test(stripped)) {
    const rest = stripped.replace(/^\/(outpost|auction)/i, '');
    if (rest === '/api' || rest.startsWith('/api/')) {
      stripped = rest;
    }
  }

  if (stripped === '/api' || stripped === '/api/') {
    return {
      isApiRequest: true,
      apiVersion: '1',
      isVersioned: false,
      unsupportedVersion: null,
      canonicalPath: '/api'
    };
  }

  if (!stripped.startsWith('/api/')) {
    return {
      isApiRequest: false,
      apiVersion: '1',
      isVersioned: false,
      unsupportedVersion: null,
      canonicalPath: stripped
    };
  }

  const vMatch = stripped.match(/^\/api\/v(\d+)(?:(\/.*))?$/i);
  if (vMatch) {
    const ver = vMatch[1];
    const rest = vMatch[2] || '';
    if (ver === '1') {
      return {
        isApiRequest: true,
        apiVersion: '1',
        isVersioned: true,
        unsupportedVersion: null,
        canonicalPath: rest ? `/api${rest}` : '/api'
      };
    }
    return {
      isApiRequest: true,
      apiVersion: ver,
      isVersioned: true,
      unsupportedVersion: ver,
      canonicalPath: stripped
    };
  }

  return {
    isApiRequest: true,
    apiVersion: '1',
    isVersioned: false,
    unsupportedVersion: null,
    canonicalPath: stripped
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const correlationId = request.headers.get('x-correlation-id') || crypto.randomUUID();
    const context = { request, env, ctx, correlationId };
    request.correlationId = correlationId;

    const hostHeader = request.headers.get('host') || request.headers.get('Host') || '';
    const isLocalhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || hostHeader.includes('localhost') || hostHeader.includes('127.0.0.1');
    const requestOrigin = request.headers.get('Origin') || '';
    const nonce = base64UrlEncodeBytes(crypto.getRandomValues(new Uint8Array(16)));
    if (!isLocalhost && (url.protocol === 'http:' || request.headers.get('x-forwarded-proto') === 'http')) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    const norm = normalizeApiPath(url.pathname);
    const apiPath = norm.canonicalPath;
    const isApiRequest = norm.isApiRequest;
    context.apiVersion = norm.apiVersion;
    context.isVersionedPath = norm.isVersioned;

    if (request.method === 'OPTIONS') {
      const optHeaders = new Headers();
      if (isApiRequest) {
        optHeaders.set('X-Outpost-Api-Version', norm.unsupportedVersion || norm.apiVersion || '1');
        if (!norm.isVersioned) optHeaders.set('X-Outpost-Api-Alias', 'legacy');
      }
      return addSecurityHeaders(new Response(null, { status: 204, headers: optHeaders }), isLocalhost, requestOrigin, nonce);
    }

    // Redirect non-canonical case (/Outpost, /OUTPOST, /auction) to lowercase /outpost for non-API routes (HTTP 308 preserves method)
    if (!isApiRequest && /^\/(outpost|auction)($|\/|\?)/i.test(url.pathname)) {
      if (!url.pathname.startsWith('/outpost')) {
        const canonicalUrl = new URL(request.url);
        canonicalUrl.pathname = canonicalUrl.pathname.replace(/^\/(outpost|auction)/i, '/outpost');
        return Response.redirect(canonicalUrl.toString(), 308);
      }
    }

    let response;
    try {
      if (isApiRequest && norm.unsupportedVersion) {
        response = new Response(JSON.stringify({
          error: `Unsupported API version: v${norm.unsupportedVersion}. Supported versions: v1.`,
          code: 'UNSUPPORTED_API_VERSION',
          supported_versions: ['v1']
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      } else if (isApiRequest) {
        const routeMatch = matchRoute(request.method, apiPath);
        if (routeMatch.handler) {
          context.params = routeMatch.params;
          const authMode = routeMatch.route?.auth || 'session';

          // Enforce routeMatch.route.auth centrally before calling route handler
          if (authMode === 'session' || authMode === 'session_admin') {
            let museAuthenticated = false;

            // MUSE_API_KEY takes precedence on session routes (session_admin stays cookie-only)
            if (authMode === 'session') {
              const museResult = await validateMuseApiKey(request, env, 'session');
              if (museResult instanceof Response) {
                response = museResult;
              } else if (museResult) {
                context.payload = museResult;
                context.userId = museResult.userId;
                setMuseAuthPayload(request, museResult);
                museAuthenticated = true;
              }
            }

            if (!response && !museAuthenticated) {
              try {
                const payload = await requireAuth(request, env);
                context.payload = payload;
                if (authMode === 'session_admin') {
                  const userRec = await env.DB?.prepare('SELECT is_admin FROM users WHERE id = ?').bind(payload.userId).first();
                  if (!userRec || Number(userRec.is_admin) !== 1) {
                    response = new Response(JSON.stringify({ error: 'Forbidden: Admin access only' }), {
                      status: 403,
                      headers: {
                        'Content-Type': 'application/json',
                        'Set-Cookie': 'auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'
                      }
                    });
                  }
                }
              } catch (authErr) {
                if (authErr instanceof Response) {
                  response = authErr;
                } else {
                  throw authErr;
                }
              }
            }
          } else if (authMode === 'bearer_or_secret') {
            let museAuthenticated = false;

            // MUSE_API_KEY check takes precedence on bearer_or_secret routes
            const museResult = await validateMuseApiKey(request, env, 'bearer_or_secret');
            if (museResult instanceof Response) {
              response = museResult;
            } else if (museResult) {
              context.userId = museResult.userId;
              context.payload = museResult;
              setMuseAuthPayload(request, museResult);
              museAuthenticated = true;
            }

            if (!response && !museAuthenticated) {
              const authHeader = (request.headers.get('Authorization') || '').trim();
              const vineScoutAuth = (request.headers.get('X-VineScout-Auth') || '').trim();
              let token = (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : vineScoutAuth).trim();
              if (!token) {
                const tokens = getAllTokensFromRequest(request);
                if (tokens.length > 0) token = tokens[0];
              }
              if (!token) {
                response = new Response(JSON.stringify({ error: 'Unauthorized: missing integration token or session credentials' }), {
                  status: 401,
                  headers: {
                    'Content-Type': 'application/json',
                    'Set-Cookie': 'auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'
                  }
                });
              } else {
                const resolvedUserId = await resolveIntegrationUserId(token, env);
                if (!resolvedUserId) {
                  response = new Response(JSON.stringify({ error: 'Unauthorized: invalid or revoked token' }), {
                    status: 401,
                    headers: {
                      'Content-Type': 'application/json',
                      'Set-Cookie': 'auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'
                    }
                  });
                } else {
                  context.userId = resolvedUserId;
                }
              }
            }
          }

          if (!response) {
            response = await routeMatch.handler(context);
          }
        } else if (routeMatch.methodNotAllowed) {
          response = new Response(JSON.stringify({
            error: `Method ${request.method} not allowed for ${apiPath}. Allowed: ${routeMatch.allowedMethods.join(', ')}`
          }), {
            status: 405,
            headers: {
              'Content-Type': 'application/json',
              'Allow': routeMatch.allowedMethods.join(', ')
            }
          });
        } else {
          response = new Response(JSON.stringify({ error: 'Endpoint not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      } else if (url.pathname.startsWith('/outpost/@') || url.pathname.startsWith('/outpost/node_modules/') || url.pathname.startsWith('/outpost/src/')) {
        response = env?.ASSETS?.fetch
          ? await env.ASSETS.fetch(request)
          : await fetch(request);
      } else if (url.pathname.startsWith('/outpost/assets/')) {
        // Rewrite asset requests: /outpost/assets/ -> /assets/
        const assetUrl = new URL(request.url);
        assetUrl.pathname = assetUrl.pathname.slice('/outpost'.length);
        response = env?.ASSETS?.fetch
          ? await env.ASSETS.fetch(new Request(assetUrl.toString(), request))
          : await fetch(new Request(assetUrl.toString(), request));
        if (!response || response.status === 404) {
          const fb = env?.ASSETS?.fetch ? await env.ASSETS.fetch(request) : await fetch(request);
          if (fb && fb.ok) response = fb;
        }
        if (response && response.headers.get('content-type')?.includes('text/html')) {
          response = new Response('Asset not found', {
            status: 404,
            statusText: 'Not Found',
            headers: {
              'Content-Type': 'text/plain',
              'Cache-Control': 'no-cache, no-store, must-revalidate'
            }
          });
        }
      } else if (url.pathname.startsWith('/outpost/') && /\.[a-zA-Z0-9]+$/.test(url.pathname)) {
        // Direct static asset requests: /outpost/favicon.svg -> /favicon.svg
        const assetUrl = new URL(request.url);
        assetUrl.pathname = assetUrl.pathname.slice('/outpost'.length);
        response = env?.ASSETS?.fetch
          ? await env.ASSETS.fetch(new Request(assetUrl.toString(), request))
          : await fetch(new Request(assetUrl.toString(), request));
        if (!response || response.status === 404) {
          const fb = env?.ASSETS?.fetch ? await env.ASSETS.fetch(request) : await fetch(request);
          if (fb && fb.ok) response = fb;
        }
        if (response && response.headers.get('content-type')?.includes('text/html')) {
          response = new Response('Asset not found', {
            status: 404,
            statusText: 'Not Found',
            headers: {
              'Content-Type': 'text/plain',
              'Cache-Control': 'no-cache, no-store, must-revalidate'
            }
          });
        }
      } else if (url.pathname === '/outpost' || url.pathname.startsWith('/outpost/')) {
        // SPA fallback - serve index.html for all /outpost/* routes
        const spaUrl = new URL(request.url);
        spaUrl.pathname = '/';
        response = env?.ASSETS?.fetch
          ? await env.ASSETS.fetch(new Request(spaUrl.toString(), request))
          : await fetch(new Request(spaUrl.toString(), request));
        if (response && response.status >= 300 && response.status < 400 && response.headers.get('location')?.includes('/outpost')) {
          const devSpaUrl = new URL(request.url);
          devSpaUrl.pathname = '/outpost/';
          response = env?.ASSETS?.fetch
            ? await env.ASSETS.fetch(new Request(devSpaUrl.toString(), request))
            : await fetch(new Request(devSpaUrl.toString(), request));
        }
      } else if (url.pathname.startsWith('/auction/assets/')) {
        // Rewrite legacy asset requests: /auction/assets/ -> /assets/
        const assetUrl = new URL(request.url);
        assetUrl.pathname = assetUrl.pathname.slice('/auction'.length);
        response = env?.ASSETS?.fetch
          ? await env.ASSETS.fetch(new Request(assetUrl.toString(), request))
          : await fetch(new Request(assetUrl.toString(), request));
        if (response && response.headers.get('content-type')?.includes('text/html')) {
          response = new Response('Asset not found', {
            status: 404,
            statusText: 'Not Found',
            headers: {
              'Content-Type': 'text/plain',
              'Cache-Control': 'no-cache, no-store, must-revalidate'
            }
          });
        }
      } else if (url.pathname === '/auction' || url.pathname.startsWith('/auction/')) {
        // SPA fallback for legacy /auction/* routes -> redirect to /outpost
        const outpostUrl = new URL(request.url);
        outpostUrl.pathname = outpostUrl.pathname.replace(/^\/auction/, '/outpost');
        return Response.redirect(outpostUrl.toString(), 308);
      } else {
        response = env?.ASSETS?.fetch
          ? await env.ASSETS.fetch(request)
          : await fetch(request);
      }
    } catch (err) {
      console.error(`[worker][${correlationId}] unhandled error:`, err && err.stack ? err.stack : err);
      response = new Response(JSON.stringify({ error: 'An internal error occurred. Please try again.', correlationId }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
          'X-Correlation-Id': correlationId
        }
      });
    }

    if (response && response.status >= 500) {
      console.error(`[worker][${correlationId}] 5xx response (${response.status}) returned for ${request.method} ${url.pathname}`);
      const headers = new Headers(response.headers);
      headers.set('X-Correlation-Id', correlationId);
      const contentType = headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        try {
          const bodyJson = await response.json();
          if (bodyJson && typeof bodyJson === 'object' && !bodyJson.correlationId) {
            bodyJson.correlationId = correlationId;
          }
          response = new Response(JSON.stringify(bodyJson), {
            status: response.status,
            statusText: response.statusText,
            headers
          });
        } catch (_) {
          response = new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers
          });
        }
      } else {
        response = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers
        });
      }
    }

    if (isApiRequest && response) {
      const apiHeaders = new Headers(response.headers);
      apiHeaders.set('X-Outpost-Api-Version', norm.unsupportedVersion || norm.apiVersion || '1');
      if (!norm.isVersioned) {
        apiHeaders.set('X-Outpost-Api-Alias', 'legacy');
      }
      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: apiHeaders
      });
    }

    return addSecurityHeaders(response, isLocalhost, requestOrigin, nonce);
  },

  async scheduled(controller, env, ctx, deps = {}) {
    const now = controller?.scheduledTime ? new Date(controller.scheduledTime) : new Date();
    if (!env?.DB) return;

    const cronExpr = String(controller?.cron || '').trim();
    const pullFn = deps.executeSyncAllPipeline || deps.executeEbayPull || executeSyncAllPipeline;
    const attentionFn = deps.runAttentionDetection || runAttentionDetection;

    let job;
    if (cronExpr === SCHEDULED_PULL_CRON) {
      // Dedicated 30-minute Scheduled Pull invocation: prune old operational rows first so D1 stays well below limits.
      job = (async () => {
        await pruneDatabaseRetention(env.DB, { maxReconcileRunsPerBatch: 10, maxRowsPerTable: 200 }).catch((e) => {
          console.error('[scheduled:retention] prune failed:', e?.message || e);
        });
        return runScheduledPullCron(env, now, pullFn);
      })();
    } else {
      // Runs at 10:00 and 11:00 UTC; executes strictly during the 6:00 AM America/New_York hour (DST-safe).
      const etHour = parseInt(
        new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(now),
        10
      );
      if (etHour !== 6) return;

      job = (async () => {
        const userIds = new Set();
        if (env.MUSE_OWNER_USER_ID) userIds.add(String(env.MUSE_OWNER_USER_ID).trim());
        try {
          const res = await env.DB.prepare('SELECT user_id FROM outpost_sync_settings').all();
          for (const row of (res?.results || [])) {
            if (row?.user_id) userIds.add(String(row.user_id).trim());
          }
        } catch (e) {
          console.error('[scheduled] Failed to list sync settings users:', e?.message || e);
        }

        for (const userId of userIds) {
          if (!userId) continue;
          try {
            await attentionFn(env, userId, {
              trigger: 'nightly',
              actor: 'system_job',
              mode: 'full',
              nowMs: now.getTime()
            });
          } catch (err) {
            console.error(`[scheduled] Attention detection failed for ${userId}:`, err?.message || err);
          }
        }

        await pruneDatabaseRetention(env.DB, { maxReconcileRunsPerBatch: 15, maxRowsPerTable: 300 }).catch((e) => {
          console.error('[scheduled:retention] nightly prune failed:', e?.message || e);
        });
      })();
    }

    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(job);
    } else {
      await job;
    }
  }
};

export {
  addSecurityHeaders,
  PLATFORM_RULES_REGISTRY,
  getPlatformRules,
  buildPlatformPayload,
  validatePlatformPayload
};

/**
 * HIGH-001 / FUNC-001: Serverless/Worker-compatible spreadsheet parsing entrypoint.
 * Offloads heavy CSV/XLSX parsing logic via dynamic import to prevent cold-start bloat.
 * @param {ArrayBuffer} buffer
 * @returns {Promise<Object>}
 */
export async function parseAuctionWorkbookWorker(buffer, onProgress) {
  const { parseAuctionWorkbook } = await import('./utils/spreadsheetParser.js');
  return parseAuctionWorkbook(buffer, onProgress);
}

export const parseSpreadsheetWorker = parseAuctionWorkbookWorker;
