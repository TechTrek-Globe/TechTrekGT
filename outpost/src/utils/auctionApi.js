import { getApiUrl } from './api.js';
export { getApiUrl };
import { FALLBACK_GATEWAY_ORIGIN, LOCAL_DEV_ORIGIN } from '../../functions/utils/constants.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const OPTS = { credentials: 'include' };

/**
 * Resolves the landing API gateway base URL.
 *
 * T-10 item 9: no hardcoded production hostname. VITE_GATEWAY_BASE_URL (set per
 * environment) wins, so a staging build no longer calls production. Local dev
 * falls back to the wrangler dev port; otherwise the current origin is used.
 */
function getGatewayBase() {
  const configured = import.meta.env?.VITE_GATEWAY_BASE_URL;
  if (configured) return configured.replace(/\/$/, '');
  if (typeof window !== 'undefined' && window.location.hostname === 'localhost') {
    return LOCAL_DEV_ORIGIN;
  }
  if (typeof window !== 'undefined' && window.location.origin) {
    return window.location.origin;
  }
  return FALLBACK_GATEWAY_ORIGIN;
}
export { getGatewayBase };

function getAuthErrorMessage(status, dataError, path = '') {
  if (status === 401) {
    const isEbay = (typeof path === 'string' && path.includes('/ebay/')) || (typeof dataError === 'string' && /ebay/i.test(dataError));
    if (isEbay) {
      return dataError || 'eBay authentication required. Please connect your eBay account.';
    }
    if (!dataError || /unauthorized|expired|invalid token|missing token/i.test(dataError)) {
      return 'Your session has expired or authentication is required. Please refresh the page or sign in again.';
    }
  }
  return dataError || `HTTP ${status}`;
}

function getTimeoutSignal(optionsSignal, timeoutMs = 15000) {
  if (optionsSignal) return optionsSignal;
  if (typeof globalThis !== 'undefined' && globalThis.AbortSignal && typeof globalThis.AbortSignal.timeout === 'function') {
    return globalThis.AbortSignal.timeout(timeoutMs);
  }
  if (typeof AbortController !== 'undefined') {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    return controller.signal;
  }
  return undefined;
}

/** Attaches structured server error fields onto a thrown Error (code, details, missing ids). */
function attachApiError(error, data, status) {
  if (!error) return error;
  if (data && typeof data === 'object') {
    error.data = data;
    if (data.code) error.code = data.code;
    if (data.mismatch_component) error.mismatch_component = data.mismatch_component;
    if (Array.isArray(data.applied_fields)) error.applied_fields = data.applied_fields;
    if (Array.isArray(data.failed_fields)) error.failed_fields = data.failed_fields;
    if (Array.isArray(data.unpersisted_fields)) error.unpersisted_fields = data.unpersisted_fields;
    if (Array.isArray(data.retry_guidance)) error.retry_guidance = data.retry_guidance;
    if (data.details) error.details = data.details;
    if (data.operation_id) error.operation_id = data.operation_id;
    if (data.preview_token) error.preview_token = data.preview_token;
    if (data.retry_preview_token) error.retryPreviewToken = data.retry_preview_token;
    if (data.fresh_preview) error.fresh_preview = data.fresh_preview;
    if (data.diff) error.diff = data.diff;
    if (Array.isArray(data.conflicts)) error.conflicts = data.conflicts;
    if (Array.isArray(data.ebay_errors)) error.ebay_errors = data.ebay_errors;
    if (data.ebay_error) error.ebayError = data.ebay_error;
    if (data.field) error.field = data.field;
    if (data.unchanged_note) error.unchangedNote = data.unchanged_note;
    if (data.next_step) error.nextStep = data.next_step;
    if (data.relist_alternative) error.relistAlternative = data.relist_alternative;
    if (data.ebay_http_status) error.ebay_http_status = data.ebay_http_status;
    if (Array.isArray(data.missing)) error.missing = data.missing;
    if (Array.isArray(data.missing_descriptor_ids)) error.missing_descriptor_ids = data.missing_descriptor_ids;
  }
  error.status = status;
  return error;
}

function hydrateErrorFromResults(data) {
  if (!data || typeof data !== 'object') return data;
  if (data.error || !Array.isArray(data.results)) return data;
  const failedItem = data.results.find(r => r && r.success === false);
  if (!failedItem) return data;
  const ebayErr = failedItem.ebay_error || null;
  const errorId = ebayErr?.error_id || ebayErr?.errorId || null;
  const field = failedItem.field || ebayErr?.field || (Array.isArray(ebayErr?.parameters) ? ebayErr.parameters[0]?.value : null) || null;
  const baseMessage = failedItem.error || ebayErr?.message || (errorId ? `eBay Error ${errorId}` : 'Operation failed');
  const enrichedMsg = errorId && !String(baseMessage).includes(String(errorId))
    ? `eBay Error ${errorId}: ${baseMessage}${field ? ` (field: ${field})` : ''}`
    : `${baseMessage}${field && !String(baseMessage).toLowerCase().includes(String(field).toLowerCase()) ? ` (field: ${field})` : ''}`;
  return {
    ...data,
    error: enrichedMsg,
    code: data.code || failedItem.code || (errorId ? `EBAY_${errorId}` : 'OPERATION_FAILED'),
    ebay_error: data.ebay_error || ebayErr || null,
    field: data.field || field || null,
    unchanged_note: data.unchanged_note || failedItem.unchanged_note || null,
    next_step: data.next_step || failedItem.next_step || null,
    retry_preview_token: data.retry_preview_token || failedItem.retry_preview_token || null,
    relist_alternative: data.relist_alternative || failedItem.relist_alternative || null
  };
}

export async function apiFetch(path, options = {}) {
  const signal = getTimeoutSignal(options.signal, options.timeoutMs || 15000);
  const res = await fetch(getApiUrl(path), { ...OPTS, cache: 'no-store', signal, ...options });
  const rawData = await res.json().catch(() => ({}));
  const data = hydrateErrorFromResults(rawData);
  if (!res.ok) {
    const isEbay = (typeof path === 'string' && path.includes('/ebay/')) || (typeof data.error === 'string' && /ebay/i.test(data.error));
    if ((res.status === 401 || res.status === 403) && !isEbay && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      const evt = typeof CustomEvent !== 'undefined'
        ? new CustomEvent('outpost:unauthorized', { detail: { path, status: res.status, error: data.error } })
        : { type: 'outpost:unauthorized', detail: { path, status: res.status, error: data.error } };
      window.dispatchEvent(evt);
    }
    throw attachApiError(new Error(getAuthErrorMessage(res.status, data.error, path)), data, res.status);
  }
  if (data && data.success === false) {
    throw attachApiError(new Error(data.error || 'Request failed'), data, res.status);
  }
  return data;
}

// --- Invoices ---
export const getInvoices = () =>
  apiFetch('/api/invoices');

export const getInvoice = (idOrRef) =>
  apiFetch(`/api/invoices/${encodeURIComponent(idOrRef)}`);

export const createInvoice = (body) =>
  apiFetch('/api/invoices', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const updateInvoice = (id, body) =>
  apiFetch(`/api/invoices/${id}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const deleteInvoice = (id) =>
  apiFetch(`/api/invoices/${id}`, { method: 'DELETE' });

// --- Items ---
export const getItem = (id) =>
  apiFetch(`/api/items/${encodeURIComponent(id)}`);

export const getItems = (params = {}) => {
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))
  ).toString();
  return apiFetch(`/api/items${qs ? `?${qs}` : ''}`);
};

export const getEnrichedItems = (params = {}, options = {}) => {
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))
  ).toString();
  return apiFetch(`/api/items/enriched${qs ? `?${qs}` : ''}`, options);
};

export const createItem = (body) =>
  apiFetch('/api/v1/items', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const updateItem = (id, body) =>
  apiFetch(`/api/items/${id}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const deleteItem = (id) =>
  apiFetch(`/api/items/${id}?confirm=true`, { method: 'DELETE' });


// --- Sales ---
export const getSales = (params = {}) => {
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))
  ).toString();
  return apiFetch(`/api/sales${qs ? `?${qs}` : ''}`);
};

export const getSale = (id) =>
  apiFetch(`/api/sales/${id}`);

export const createSale = (body) =>
  apiFetch('/api/sales', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const updateSale = (id, body) =>
  apiFetch(`/api/sales/${id}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const deleteSale = (id, options = {}) => {
  const params = new URLSearchParams();
  params.set('confirm', 'true');
  if (options.mode) params.set('mode', options.mode);
  if (options.target_status) params.set('target_status', options.target_status);
  if (options.shipping_loss != null) params.set('shipping_loss', String(options.shipping_loss));
  const qs = params.toString();
  return apiFetch(`/api/sales/${id}${qs ? `?${qs}` : ''}`, { method: 'DELETE' });
};

let platformsCache = null;
let platformsCacheTime = 0;
const PLATFORMS_CACHE_TTL_MS = 60000;

export const invalidatePlatformsCache = () => {
  platformsCache = null;
  platformsCacheTime = 0;
};

// --- Platforms ---
export const getPlatforms = async (forceFresh = false) => {
  const now = Date.now();
  if (!forceFresh && platformsCache && (now - platformsCacheTime < PLATFORMS_CACHE_TTL_MS)) {
    return platformsCache;
  }
  const data = await apiFetch('/api/platforms');
  platformsCache = data;
  platformsCacheTime = now;
  return data;
};

export const createPlatform = async (body) => {
  invalidatePlatformsCache();
  return apiFetch('/api/platforms', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });
};

export const updatePlatform = async (id, body) => {
  invalidatePlatformsCache();
  return apiFetch(`/api/platforms/${id}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });
};

export const deletePlatform = async (id) => {
  invalidatePlatformsCache();
  return apiFetch(`/api/platforms/${id}`, { method: 'DELETE' });
};

export const resetPlatforms = async () => {
  invalidatePlatformsCache();
  return apiFetch('/api/platforms', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ action: 'reset_defaults' })
  });
};

// --- Comps / Pricing Intelligence ---
export const getComps = (params = {}) => {
  if (typeof params === 'string') {
    const qs = params.startsWith('?') ? params.slice(1) : params;
    return apiFetch(`/api/comps?${qs}`);
  }
  const q = new URLSearchParams();
  if (params.item_id) q.set('item_id', params.item_id);
  if (params.status) q.set('status', params.status);
  const qs = q.toString();
  return apiFetch(`/api/comps${qs ? `?${qs}` : ''}`);
};

export const saveComp = (body) =>
  apiFetch('/api/comps', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const updateComp = (id, body) =>
  apiFetch(`/api/comps/${id}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const deleteComp = (id) =>
  apiFetch(`/api/comps/${id}`, { method: 'DELETE' });

// --- Dashboard ---
export const getDashboard = () =>
  apiFetch('/api/dashboard');

// --- Live eBay Comps (Decision D1 Option A: native Browse API, zero scraping) ---
// Repointed from legacy landing gateway to native POST /outpost/api/comps/refresh.
// Supports ephemeral item-less mode when itemId is null/undefined (zero D1 writes).
export const fetchLiveComps = (query, itemId = null, options = {}) =>
  apiFetch('/api/comps/refresh', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    signal: options.signal,
    body: JSON.stringify({
      query,
      ...(itemId ? { item_id: itemId } : {}),
      ...(options.force ? { force: true } : {})
    })
  });

// --- eBay Catalog Search (via Central API Gateway) ---
export const fetchEbayCatalog = (query, options = {}) =>
  fetch(`${getGatewayBase()}/api/ebay/catalog?q=${encodeURIComponent(query)}`, {
    credentials: 'include',
    headers: JSON_HEADERS,
    signal: getTimeoutSignal(options.signal)
  }).then(async r => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(getAuthErrorMessage(r.status, data.error, '/api/ebay/catalog'));
    return data;
  });

// --- eBay Item Details (via Central API Gateway) ---
export const fetchEbayItemDetail = (idOrUrl, options = {}) => {
  const clean = String(idOrUrl || '').trim();
  const m = clean.match(/(?:itm\/|item=|\b)(\d{12})\b/);
  const targetId = m ? m[1] : clean;
  return fetch(`${getGatewayBase()}/api/ebay/item/${encodeURIComponent(targetId)}`, {
    credentials: 'include',
    headers: JSON_HEADERS,
    signal: getTimeoutSignal(options.signal)
  }).then(async r => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(getAuthErrorMessage(r.status, data.error, '/api/ebay/item'));
    return data;
  });
};

// --- Amazon Product Fetch (via Central API Gateway) ---
// Gateway endpoint: POST https://techtrekgt.com/api/amazon/fetch
// Scrapes/parses Amazon product metadata from a URL or ASIN.
export const fetchAmazonProduct = (input, options = {}) =>
  fetch(`${getGatewayBase()}/api/amazon/fetch`, {
    method: 'POST',
    credentials: 'include',
    headers: JSON_HEADERS,
    body: JSON.stringify({ input }),
    signal: getTimeoutSignal(options.signal)
  }).then(async r => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  });

// --- TechTrek Finance Cross-Portal Sync ---
export const getFinanceSyncMetrics = () =>
  apiFetch('/api/sync/finance');

export const syncToFinance = (options = {}) =>
  apiFetch('/api/sync/finance', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(options)
  });

// --- Year-End Tax & Schedule C Reports ---
export const getTaxReport = (year = '') =>
  apiFetch(`/api/reports/tax${year ? `?year=${encodeURIComponent(year)}` : ''}`);

// ============================================================
// PHASE 3 - eBay Real-Time Sync Engine API Utilities
// ============================================================

// --- 1-Click Create / Publish Listing to eBay ---
export const createEbayListingApi = (payload) =>
  apiFetch('/api/ebay/create-listing', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

// --- eBay OAuth Status ---
export const getEbayOAuthStatus = () =>
  apiFetch('/api/ebay/oauth-status');

// --- eBay Listing ID (PATCH item) ---
export const saveEbayListingId = (itemId, ebayListingId, certVerificationUrl = null, ebayPromotedRate = null) =>
  apiFetch(`/api/items/${itemId}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      ebay_listing_id: ebayListingId || null,
      cert_verification_url: certVerificationUrl || null,
      ebay_promoted_rate: ebayPromotedRate != null ? parseFloat(ebayPromotedRate) : null,
      platform: 'eBay',
      status: 'Listed',
      date_listed: new Date().toISOString().split('T')[0]
    })
  });

// --- eBay Delist Pending: mark item Sold from the delist alert ---
export const resolveDelistPending = (itemId) =>
  apiFetch(`/api/items/${itemId}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ status: 'Sold' })
  });

// --- eBay Active Listing Discovery ---
export const findEbayListings = () =>
  apiFetch('/api/ebay/find-listings');

// --- eBay Active Listings (On-Demand Picker) ---
export const getActiveEbayListings = (params = {}) => {
  const qs = new URLSearchParams(params).toString();
  return apiFetch(`/api/ebay/active-listings${qs ? `?${qs}` : ''}`);
};

// --- eBay Fee Reconciliation ---
export const reconcileSaleFees = (saleId, ebayOrderId) =>
  apiFetch('/api/ebay/reconcile', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sale_id: saleId, ebay_order_id: ebayOrderId })
  });

// --- eBay Auto-Sync Single Item ---
export const syncEbayItem = (itemId, ebayListingId = null, ebayPromotedRate = null) =>
  apiFetch('/api/ebay/sync-item', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      item_id: itemId,
      ebay_listing_id: ebayListingId,
      ebay_promoted_rate: ebayPromotedRate != null ? parseFloat(ebayPromotedRate) : null
    })
  });

// --- eBay Batch Sync All Linked Items ---
export const syncAllEbayItems = (options = {}) =>
  apiFetch('/api/ebay/sync-all', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(options)
  });

// --- eBay Sell Analytics (Traffic & Performance Report) ---
export const fetchEbayItemAnalytics = (itemId, range = 30, force = false) =>
  apiFetch(`/api/ebay/analytics?item_id=${encodeURIComponent(itemId)}&range=${range}${force ? '&force=true' : ''}`);

export const fetchEbayAnalyticsQuota = () =>
  apiFetch('/api/ebay/analytics?quota_only=1');

// --- SKU Auto-Assignment & eBay Push Engine ---
export const autoAssignSkus = () =>
  apiFetch('/api/items/auto-sku', {
    method: 'POST',
    headers: JSON_HEADERS
  });

export const pushSkuToEbay = (itemId, sku = null) =>
  apiFetch('/api/ebay/push-sku', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ item_id: itemId, sku })
  });

export const pushAllSkusToEbay = () =>
  apiFetch('/api/ebay/push-sku', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ all: true })
  });

// --- VineScout Sync Catalog ---
export const getVineScoutCatalog = () =>
  apiFetch('/api/sync/vinescout-catalog');

// --- Sync Engine Settings ---
export const getSyncSettings = () =>
  apiFetch('/api/sync/settings');

export const updateSyncSettings = (body) =>
  apiFetch('/api/sync/settings', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

// --- VScout Sale Write-Back ---
export const writeBackVScoutSale = (itemId, saleData) =>
  apiFetch('/api/sync/vinescout-catalog', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ item_id: itemId, ...saleData })
  });

// --- Image Preview Resolver ---
export const getItemImagePreview = ({ id, ebay_listing_id, asin }) => {
  const params = new URLSearchParams();
  if (id) params.set('id', id);
  if (ebay_listing_id) params.set('ebay_listing_id', ebay_listing_id);
  if (asin) params.set('asin', asin);
  return apiFetch(`/api/items/image-preview?${params.toString()}`);
};

// --- Match Sold eBay to Vine Scout ---
export const getSoldEbayVineMatches = () =>
  apiFetch('/api/ebay/match-sold-vinescout');

export const confirmSoldEbayVineMatch = (payload) =>
  apiFetch('/api/ebay/match-sold-vinescout', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ confirm: true, ...payload })
  });

// --- API Integrations (HIGH-2) ---
export const getIntegrations = () =>
  apiFetch('/api/integrations');

export const createIntegration = (body) =>
  apiFetch('/api/integrations', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });

export const revokeIntegration = (id) =>
  apiFetch(`/api/integrations/${encodeURIComponent(id)}/revoke`, {
    method: 'POST',
    headers: JSON_HEADERS
  });

// --- AI Listing Generator ---
export const generateAiEbayDetails = (payload) =>
  apiFetch('/api/ai/generate-ebay-details', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify(payload)
  });

export const generateAiPlatformListingApi = (payload) =>
  apiFetch('/api/ai/generate-ebay-details', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify({ ...payload, mode: 'platform_listing' })
  });

export const generateScopedAiListingApi = (payload) =>
  apiFetch('/api/ai/generate-ebay-details', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify({ ...payload, mode: 'scoped_regenerate' })
  });

export const syncAllPipelines = (options = {}) =>
  apiFetch('/api/v1/sync/all', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 60000,
    body: JSON.stringify(options)
  });

export const interpretListingPhotosApi = (images, context = {}, options = {}) =>
  apiFetch('/api/ai/generate-ebay-details', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    signal: options.signal,
    body: JSON.stringify({
      mode: 'extract_from_photos',
      images: (Array.isArray(images) ? images : []).map(img => ({
        mimeType: img.mimeType,
        data: img.data
      })),
      ...(Array.isArray(context.imageUrls) && context.imageUrls.length > 0 ? { imageUrls: context.imageUrls } : {}),
      ...context
    })
  });

export const fetchPristineMetadataApi = (url, options = {}) =>
  apiFetch('/api/ai/generate-ebay-details', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 18000,
    signal: options.signal,
    body: JSON.stringify({
      mode: 'fetch_pristine_meta',
      url
    })
  });

// --- Import History & Source File Archive ---
export const getImportBatches = (page = 1, limit = 25) =>
  apiFetch(`/api/import/batches?page=${encodeURIComponent(page)}&limit=${encodeURIComponent(limit)}`);

export const getImportBatch = (id) =>
  apiFetch(`/api/import/batches/${encodeURIComponent(id)}`);

export const getImportBatchFileUrl = (id, download = false) =>
  getApiUrl(`/api/import/batches/${encodeURIComponent(id)}/file${download ? '?download=1' : ''}`);

// --- Non-Vine Invoice Spend vs. Sold Net Standing ---
export const getNonVinePnl = (range = 'all') =>
  apiFetch(`/api/reports/non-vine-pnl?range=${encodeURIComponent(range)}`);

export const getSupplies = (year = 'all') =>
  apiFetch(`/api/supplies?year=${encodeURIComponent(year)}`);

export const createSupply = (data) =>
  apiFetch('/api/supplies', {
    method: 'POST',
    body: JSON.stringify(data)
  });

export const updateSupply = (id, data) =>
  apiFetch(`/api/supplies/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(data)
  });

export const deleteSupply = (id) =>
  apiFetch(`/api/supplies/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  });

export const getItemPlatformListings = (itemId) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/platform-listings`);

export const upsertItemPlatformListing = (itemId, data) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/platform-listings`, {
    method: 'POST',
    body: JSON.stringify(data)
  });

export const deleteItemPlatformListing = (itemId, platformName) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/platform-listings?platform_name=${encodeURIComponent(platformName)}`, {
    method: 'DELETE'
  });

// --- Recommendation #6: Facebook Marketplace Channel Tracking ---
export const getFacebookChannelSummary = () =>
  apiFetch('/api/channels/facebook/summary');

export const getFacebookChannelListing = (itemId) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/channels/facebook`);

export const saveFacebookChannelListing = (itemId, data) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/channels/facebook`, {
    method: 'PUT',
    body: JSON.stringify(data)
  });

export const renewFacebookChannelListing = (itemId) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/channels/facebook/renew`, {
    method: 'POST'
  });

export const deleteFacebookChannelListing = (itemId) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/channels/facebook`, {
    method: 'DELETE'
  });

export const bulkUpdateItems = (itemIds, patch) =>
  apiFetch('/api/items/bulk-update', {
    method: 'POST',
    body: JSON.stringify({ item_ids: itemIds, patch })
  });

// --- Phase 3: eBay Live Snapshot, Taxonomy & Business Policies (Worker Subpath) ---
export const fetchEbayItemSnapshot = (idOrUrl, options = {}) => {
  const clean = String(idOrUrl || '').trim();
  const m = clean.match(/(?:itm\/|item=|v1\||[/?&=]|^)(\d{12})(?:\||$|\b)/);
  const targetId = m ? m[1] : clean;
  return apiFetch(`/api/ebay/item-snapshot?listing_id=${encodeURIComponent(targetId)}`, options);
};

export const fetchEbayTaxonomySuggest = (query, options = {}) =>
  apiFetch(`/api/ebay/taxonomy/suggest?q=${encodeURIComponent(String(query || '').trim())}`, options);

export const fetchEbayTaxonomyAspects = (categoryId, options = {}) =>
  apiFetch(`/api/ebay/taxonomy/aspects?category_id=${encodeURIComponent(String(categoryId || '').trim())}`, options);

export const fetchEbayCategoryConditions = (categoryId, options = {}) =>
  apiFetch(`/api/ebay/category-conditions?category_id=${encodeURIComponent(String(categoryId || '').trim())}`, options);

export const fetchEbayAccountPolicies = (force = false, options = {}) =>
  apiFetch(`/api/ebay/account-policies${force ? '?force=1' : ''}`, options);

// --- Unified Sync Model: Preview, Apply, Undo, Audit & Reconcile Queue ---
export const previewEbaySync = ({
  item_id,
  direction,
  selected_fields,
  patch,
  title,
  subtitle,
  description,
  description_replace,
  condition,
  condition_description,
  aspects,
  current_list_price,
  quantity,
  image_urls
}) =>
  apiFetch('/api/ebay/sync-preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      item_id,
      direction,
      ...(selected_fields ? { selected_fields } : {}),
      ...(patch ? { patch } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(subtitle !== undefined ? { subtitle } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(description_replace !== undefined ? { description_replace } : {}),
      ...(condition !== undefined ? { condition } : {}),
      ...(condition_description !== undefined ? { condition_description } : {}),
      ...(aspects !== undefined ? { aspects } : {}),
      ...(current_list_price !== undefined ? { current_list_price } : {}),
      ...(quantity !== undefined ? { quantity } : {}),
      ...(image_urls !== undefined ? { image_urls } : {})
    })
  });

export const applyEbaySync = ({
  item_id,
  direction,
  preview_token,
  selected_fields,
  idempotency_key,
  patch,
  title,
  subtitle,
  description,
  description_replace,
  condition,
  condition_description,
  aspects,
  current_list_price,
  quantity,
  image_urls,
  acknowledge_description_downgrade,
  acknowledge_pending_review,
  acknowledge_corrupt_aspects
}) =>
  apiFetch('/api/ebay/sync-apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      item_id,
      direction,
      preview_token,
      selected_fields,
      ...(idempotency_key ? { idempotency_key } : {}),
      ...(patch ? { patch } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(subtitle !== undefined ? { subtitle } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(description_replace !== undefined ? { description_replace } : {}),
      ...(condition !== undefined ? { condition } : {}),
      ...(condition_description !== undefined ? { condition_description } : {}),
      ...(aspects !== undefined ? { aspects } : {}),
      ...(current_list_price !== undefined ? { current_list_price } : {}),
      ...(quantity !== undefined ? { quantity } : {}),
      ...(image_urls !== undefined ? { image_urls } : {}),
      ...(acknowledge_description_downgrade !== undefined ? { acknowledge_description_downgrade } : {}),
      ...(acknowledge_pending_review !== undefined ? { acknowledge_pending_review } : {}),
      ...(acknowledge_corrupt_aspects !== undefined ? { acknowledge_corrupt_aspects } : {})
    })
  });

export const previewSyncUndo = (operationId) =>
  apiFetch('/api/ebay/sync-undo', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ operation_id: operationId, dry_run: true })
  });

export const applySyncUndo = (operationId, previewToken, idempotencyKey = null) =>
  apiFetch('/api/ebay/sync-undo', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      operation_id: operationId,
      preview_token: previewToken,
      dry_run: false,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {})
    })
  });

export const runReconcileInventory = (options = {}) =>
  apiFetch('/api/ebay/reconcile-inventory', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 90000,
    body: JSON.stringify(options)
  });

export const establishReconcileBaseline = (payload = { all: true }) =>
  apiFetch('/api/ebay/reconcile-baseline', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 90000,
    body: JSON.stringify(payload)
  });

export const dismissReconcileFields = (payload) =>
  apiFetch('/api/ebay/reconcile-runs/dismiss', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const getLatestReconcileRun = (runId = null) =>
  apiFetch(runId ? `/api/ebay/reconcile-runs/latest?run_id=${encodeURIComponent(runId)}` : '/api/ebay/reconcile-runs/latest');

export const updateReconcileItemStatus = (payload) =>
  apiFetch('/api/ebay/reconcile-runs/item-status', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const getItemAuditHistory = (itemId, filters = {}) => {
  const params = new URLSearchParams();
  if (filters.actor) params.set('actor', filters.actor);
  if (filters.direction) params.set('direction', filters.direction);
  if (filters.operation) params.set('operation', filters.operation);
  if (filters.source) params.set('source', filters.source);
  if (filters.limit) params.set('limit', String(filters.limit));
  const qs = params.toString();
  return apiFetch(`/api/items/${encodeURIComponent(itemId)}/history${qs ? `?${qs}` : ''}`);
};

export const getGlobalSyncAudit = (filters = {}) => {
  const params = new URLSearchParams();
  if (filters.actor) params.set('actor', filters.actor);
  if (filters.direction) params.set('direction', filters.direction);
  if (filters.operation) params.set('operation', filters.operation);
  if (filters.item_id) params.set('item_id', filters.item_id);
  if (filters.limit) params.set('limit', String(filters.limit));
  if (filters.offset) params.set('offset', String(filters.offset));
  const qs = params.toString();
  return apiFetch(`/api/sync/audit${qs ? `?${qs}` : ''}`);
};

export const pullItemImage = ({ id, ebay_listing_id, asin }) =>
  apiFetch('/api/items/image-preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ id, ebay_listing_id, asin })
  });

// --- Unified Attention Queue ---
export const getAttention = (filters = {}) => {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.severity) params.set('severity', filters.severity);
  if (filters.rule) params.set('rule', filters.rule);
  if (filters.item_id) params.set('item_id', filters.item_id);
  const qs = params.toString();
  return apiFetch(`/api/attention${qs ? `?${qs}` : ''}`);
};

export const runAttentionDetection = (options = {}) =>
  apiFetch('/api/v1/attention/run', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 90000,
    body: JSON.stringify(options)
  });

export const dismissAttentionItem = (id, reason) =>
  apiFetch(`/api/attention/${encodeURIComponent(id)}/dismiss`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ reason })
  });

export const snoozeAttentionItem = (id, payload = { days: 7 }) =>
  apiFetch(`/api/attention/${encodeURIComponent(id)}/snooze`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const reopenAttentionItem = (id, reason = '') =>
  apiFetch(`/api/attention/${encodeURIComponent(id)}/reopen`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ reason })
  });

// --- Recommendation #3: eBay Operations (Offers, Shipping, Returns, Fees & Payouts) ---
export const getOperationsSummary = () =>
  apiFetch('/api/ebay/operations/summary');

export const pullEbayOperations = (options = {}) =>
  apiFetch('/api/ebay/operations/pull', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 90000,
    body: JSON.stringify(options)
  });

export const getOperationsOrders = (filters = {}) => {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.q) params.set('q', filters.q);
  if (filters.limit) params.set('limit', String(filters.limit));
  const qs = params.toString();
  return apiFetch(`/api/ebay/operations/orders${qs ? `?${qs}` : ''}`);
};

export const getOperationsCases = (filters = {}) => {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.type) params.set('type', filters.type);
  const qs = params.toString();
  return apiFetch(`/api/ebay/operations/cases${qs ? `?${qs}` : ''}`);
};

export const getOperationsPayouts = () =>
  apiFetch('/api/ebay/operations/payouts');

export const previewFeeReconciliation = (payload = {}) =>
  apiFetch('/api/ebay/operations/fee-reconcile-preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const applyFeeReconciliation = (payload = {}) =>
  apiFetch('/api/ebay/operations/fee-reconcile-apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const previewReturnReconciliation = (payload = {}) =>
  apiFetch('/api/ebay/operations/return-reconcile-preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const applyReturnReconciliation = (payload = {}) =>
  apiFetch('/api/ebay/operations/return-reconcile-apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const getOperationsOffers = (filters = {}) => {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  const qs = params.toString();
  return apiFetch(`/api/ebay/operations/offers${qs ? `?${qs}` : ''}`);
};

export const createOperationsOffer = (payload = {}) =>
  apiFetch('/api/ebay/operations/offers', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const updateOperationsOffer = (id, payload = {}) =>
  apiFetch(`/api/ebay/operations/offers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const syncOperationsOffers = () =>
  apiFetch('/api/ebay/operations/offers/sync', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({})
  });

export const previewOperationsOffer = (payload = {}) =>
  apiFetch('/api/ebay/operations/offers/preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const applyOperationsOffer = (payload = {}) =>
  apiFetch('/api/ebay/operations/offers/apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const syncOperationsBuyerRequests = (payload = {}) =>
  apiFetch('/api/ebay/operations/buyer-requests/sync', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const previewOperationsBuyerRequest = (payload = {}) =>
  apiFetch('/api/ebay/operations/buyer-requests/preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const applyOperationsBuyerRequest = (payload = {}) =>
  apiFetch('/api/ebay/operations/buyer-requests/apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const syncOperationsShipping = (payload = {}) =>
  apiFetch('/api/ebay/operations/shipping/sync', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const previewOperationsShipping = (payload = {}) =>
  apiFetch('/api/ebay/operations/shipping/preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const applyOperationsShipping = (payload = {}) =>
  apiFetch('/api/ebay/operations/shipping/apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const syncOperationsPromotions = (payload = {}) =>
  apiFetch('/api/ebay/operations/promotions/sync', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const previewOperationsPromotions = (payload = {}) =>
  apiFetch('/api/ebay/operations/promotions/preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const applyOperationsPromotions = (payload = {}) =>
  apiFetch('/api/ebay/operations/promotions/apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

// --- Recommendation #4: Pricing Comps & Listing Completeness ---
export const getCompsCapabilities = (force = false) =>
  apiFetch(`/api/comps/capabilities${force ? '?force=1' : ''}`);

export const refreshItemComps = ({ item_id, query, force = false } = {}) =>
  apiFetch('/api/comps/refresh', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify({
      ...(item_id ? { item_id } : {}),
      ...(query ? { query } : {}),
      force: Boolean(force)
    })
  });

export const refreshBatchComps = (payload = { mode: 'stalest' }) =>
  apiFetch('/api/v1/comps/refresh-batch', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 90000,
    body: JSON.stringify(payload)
  });

export const getItemCompSnapshots = (itemId, limit = 5) =>
  apiFetch(`/api/comps/snapshots?item_id=${encodeURIComponent(itemId)}&limit=${limit}`);

export const getItemsCompleteness = (status = 'Listed,Available') =>
  apiFetch(`/api/items/completeness?status=${encodeURIComponent(status)}`);

export const updateMarketComp = (compId, payload = {}) =>
  apiFetch(`/api/comps/market/${encodeURIComponent(compId)}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const applyRepricePreviewOrCommit = (payload = {}) =>
  apiFetch('/api/items/reprice-apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify(payload)
  });

// --- Recommendation #5: Photo Verification ---
export const getPhotoVerificationSummary = (params = {}) => {
  const qs = new URLSearchParams();
  if (params?.item_id) qs.set('item_id', params.item_id);
  const query = qs.toString();
  return apiFetch(`/api/photos/summary${query ? `?${query}` : ''}`);
};

export const verifyItemPhotos = (itemId) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/photo-verify`, {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 45000
  });

export const saveItemPhotoReview = (itemId, payload = {}) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/photo-review`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });

export const verifyPhotosBatch = (payload = { primary_only: true }) =>
  apiFetch('/api/photos/verify-batch', {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 60000,
    body: JSON.stringify(payload)
  });

// --- Single-Listing Seller Hub -> Sell Inventory API Migration (Preview-First) ---
export const previewMigrateEbayListing = (itemId) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/ebay/migrate`, {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify({ mode: 'preview', dry_run: true })
  });

export const executeMigrateEbayListing = (itemId, previewToken) =>
  apiFetch(`/api/items/${encodeURIComponent(itemId)}/ebay/migrate`, {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify({ mode: 'execute', preview_token: previewToken })
  });

// --- Single-Listing Inventory API Relist (Preview-First) ---
export const previewRelistEbayItem = (itemId, options = {}) =>
  apiFetch(`/api/v1/items/${encodeURIComponent(itemId)}/ebay/relist`, {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify({ mode: 'preview', dry_run: true, ...options })
  });

export const executeRelistEbayItem = (itemId, previewToken, idempotencyKey, options = {}) =>
  apiFetch(`/api/v1/items/${encodeURIComponent(itemId)}/ebay/relist`, {
    method: 'POST',
    headers: JSON_HEADERS,
    timeoutMs: 30000,
    body: JSON.stringify({
      mode: 'execute',
      preview_token: previewToken,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      ...options
    })
  });

// --- Webhooks Status & Controls (Rec #7 + Phase 2.5) ---
export const getWebhookStatus = () =>
  apiFetch('/api/v1/webhooks/status');

export const setWebhooksPaused = (paused, reason = '') =>
  apiFetch('/api/v1/webhooks/pause', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      paused: Boolean(paused),
      ...(reason ? { reason } : {})
    })
  });

export const getWebhookSubscriptions = () =>
  apiFetch('/api/v1/webhooks/subscriptions');

export const previewWebhookSubscription = (payload) =>
  apiFetch('/api/v1/webhooks/subscriptions/preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload || {})
  });

export const applyWebhookSubscription = (payload) =>
  apiFetch('/api/v1/webhooks/subscriptions/apply', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload || {})
  });





