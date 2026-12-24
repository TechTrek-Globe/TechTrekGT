import { formatSafeLabel } from './formatters.js';
import { logSync } from './logger.js';
import { ERROR_CODES } from './errorCodes.js';
import { getCurrentUserId } from './indexedDB.js';
import { CURRENT_BUDGET_SCHEMA_VERSION } from '../migrations/budgetMigrations.js';

/**
 * Resolves an API endpoint path relative to the current subpath context.
 * If running on /finance or /finance/*, routes to /finance/api/...
 * Otherwise routes to /api/...
 * 
 * @param {string} endpoint - e.g. '/api/auth/login' or '/api/budget'
 * @returns {string}
 */
export function getApiUrl(endpoint) {
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  if (typeof window !== 'undefined') {
    const pathname = window.location.pathname.toLowerCase();
    if (pathname === '/finance' || pathname.startsWith('/finance/')) {
      if (!cleanEndpoint.startsWith('/finance')) {
        return `/finance${cleanEndpoint}`;
      }
    }
  }
  return cleanEndpoint;
}

let currentCsrfToken = null;

export function setCsrfToken(token) {
  currentCsrfToken = token;
}

export function getCsrfToken() {
  if (currentCsrfToken) return currentCsrfToken;
  if (typeof document !== 'undefined') {
    const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
    if (match && match[1]) {
      currentCsrfToken = decodeURIComponent(match[1]);
      return currentCsrfToken;
    }
  }
  return null;
}

export function getAuthHeaders(customHeaders = {}) {
  const headers = { ...customHeaders };
  const csrf = getCsrfToken();
  if (csrf) {
    headers['X-CSRF-Token'] = csrf;
  }
  return headers;
}

const apiEtagCache = new Map();

export function clearApiEtagCache() {
  apiEtagCache.clear();
}

/**
 * Centralized API client wrapper that handles:
 * - URL path resolution via getApiUrl
 * - Automatic X-CSRF-Token attachment for state-changing requests
 * - Uniform credentials: 'include'
 * - Session expiry broadcast (401 with "Session expired")
 * - ETag caching and transparent 304 handling for sync restore/versions
 */
export async function apiFetch(endpoint, options = {}) {
  const url = getApiUrl(endpoint);
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };

  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const csrf = getCsrfToken();
    if (csrf && !headers['X-CSRF-Token']) {
      headers['X-CSRF-Token'] = csrf;
    }
    if (endpoint.includes('/api/sync/')) {
      apiEtagCache.clear();
    }
  }

  const isEtagEligible = method === 'GET' && (endpoint.includes('/api/sync/restore') || endpoint.includes('/api/sync/versions'));
  if (isEtagEligible && !headers['If-None-Match']) {
    const cached = apiEtagCache.get(url);
    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }
  }

  const opts = {
    ...options,
    method,
    headers,
    credentials: options.credentials || 'include'
  };

  const res = await fetch(url, opts);

  if (res.status === 304 && isEtagEligible) {
    const cached = apiEtagCache.get(url);
    if (cached?.body) {
      return new Response(cached.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'ETag': res.headers.get('ETag') || cached.etag,
          'X-Cache-Status': '304-HIT'
        }
      });
    }
  }

  if (res.ok && isEtagEligible) {
    const etag = res.headers.get('ETag');
    if (etag) {
      const clone = res.clone();
      clone.text().then(text => {
        apiEtagCache.set(url, { etag, body: text, time: Date.now() });
      }).catch(() => {});
    }
  }

  if ((res.status === 401 || res.status === 403) && typeof window !== 'undefined') {
    const clone = res.clone();
    clone.json().then(data => {
      if (data?.code && (
        data.code === ERROR_CODES.SESSION_EXPIRED ||
        data.code === ERROR_CODES.UNAUTHORIZED ||
        data.code === ERROR_CODES.ACCOUNT_SUSPENDED
      )) {
        window.dispatchEvent(new CustomEvent('techtrek:session-expired', { detail: data }));
      }
    }).catch(() => {});
  }

  return res;
}

const PENDING_SYNC_KEY = 'cf_pending_sync';

/**
 * Returns the user-scoped localStorage key for the pending sync queue.
 * CRIT-002: The offline queue is scoped per user so a second signed-in user
 * never inherits or pushes another user's pending payload.
 * @param {string|null} [userId]
 * @returns {string}
 */
export function pendingSyncKey(userId) {
  const id = userId ? String(userId) : 'legacy';
  return `cf_pending_sync:${id}`;
}

/**
 * Persists pending backup payload into the user-scoped localStorage fallback queue.
 * CRIT-002: Stops storing the full budget under a global key.
 * @param {Object} payload
 * @param {string} passcode
 * @param {string|null} [userId]
 */
export function savePendingSync(payload, passcode, userId = null) {
  const key = pendingSyncSyncKey(userId);
  try {
    const data = {
      payload,
      timestamp: Date.now(),
      owner_id: userId || null
    };
    localStorage.setItem(key, JSON.stringify(data));
    logSync('QUEUE_ENQUEUE', 'Enqueued sync payload to user-scoped offline queue', {
      storageKey: key,
      accountsCount: payload?.accounts?.length,
      billsCount: payload?.bills?.length,
      matrixEntries: Object.keys(payload?.dailyMatrix || {}).length,
      timestamp: data.timestamp
    });
  } catch (err) {
    console.error('Failed to save pending sync payload to localStorage:', err);
  }
}

/**
 * Retrieves the pending sync payload from the user-scoped localStorage queue.
 * @param {string|null} [userId]
 * @returns {Object|null}
 */
export function getPendingSync(userId = null) {
  const key = pendingSyncSyncKey(userId);
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Clears the pending sync payload from the user-scoped localStorage queue.
 * @param {string|null} [userId]
 */
export function clearPendingSync(userId = null) {
  const key = pendingSyncSyncKey(userId);
  try {
    localStorage.removeItem(key);
    logSync('QUEUE_CLEAR', 'Cleared pending sync payload from user-scoped localStorage queue', { storageKey: key });
  } catch {}
}

/**
 * Internal helper that resolves the effective pending-sync storage key.
 * @param {string|null} [userId]
 * @returns {string}
 */
function pendingSyncSyncKey(userId) {
  return pendingSyncKey(userId);
}

/**
 * Performs background fetch to Cloudflare API with graceful degradation.
 * Saves payload to pending queue on network error or 5xx failures.
 * CRIT-002: Before any auto push, verify the local record's owner id equals the signed-in user id; if not, block the push and show a conflict message.
 * 
 * @param {string} passcode 
 * @param {Object} budgetData 
 * @param {string|null} userId - The signed-in user id for ownership verification
 * @returns {Promise<{success: boolean, status: string, error?: string, ownershipConflict?: boolean, data?: Object}>}
 */
export async function pushCloudBackupOptimistic(passcode, budgetData, options = {}, userId = null) {
  // CRIT-002: Ownership verification - check if budgetData has an owner_id that matches the signed-in user
  // When options.ledgerId is passed (shared ledger collaboration), allow pushing to the target shared ledger
  const isSharedLedger = Boolean(options?.ledgerId && options.ledgerId !== userId);
  if (!isSharedLedger && budgetData && budgetData.owner_id && userId && budgetData.owner_id !== userId) {
    logSync('PUSH_BLOCKED_OWNERSHIP', 'Blocked push: local budget owner does not match signed-in user', { 
      budgetOwnerId: budgetData.owner_id, 
      signedInUserId: userId 
    }, 'warn');
    return { 
      success: false, 
      status: 'ownership_conflict', 
      error: 'Local budget data belongs to a different user. Cannot push to cloud.',
      ownershipConflict: true
    };
  }

  // Set owner_id on the budget data for future verification
  if (budgetData && userId && !isSharedLedger) {
    budgetData.owner_id = userId;
  }

  const targetLid = options?.ledgerId || userId;
  savePendingSync(budgetData, passcode || '', targetLid);

  const baseVersion = options?.baseVersion;
  const force = Boolean(options?.force);

  // Project only server-allowed keys and sanitize client-side state
  const ALLOWED_KEYS = [
    'accounts', 'people', 'bills', 'transactions', 'lineItems',
    'fundingGoals', 'loans', 'loan', 'dailyMatrix', 'dashboardWidgets',
    'theme', 'hideDashboardHeader', 'categories', 'schemaVersion'
  ];
  const uploadPayload = {};
  for (const key of ALLOWED_KEYS) {
    if (budgetData && budgetData[key] !== undefined) {
      uploadPayload[key] = budgetData[key];
    }
  }
  if (!uploadPayload.schemaVersion) {
    uploadPayload.schemaVersion = budgetData?.schemaVersion || CURRENT_BUDGET_SCHEMA_VERSION;
  }

  // FIX-05: Preserve _desc string annotations; strip null, undefined, NaN, non-finite numbers,
  // and empty string values. Convert numeric strings to finite numbers.
  if (uploadPayload.dailyMatrix && typeof uploadPayload.dailyMatrix === 'object') {
    const cleanMatrix = {};
    for (const [k, v] of Object.entries(uploadPayload.dailyMatrix)) {
      if (k.endsWith('_desc')) {
        // Keep non-empty strings for desc keys; drop null/undefined/empty
        if (typeof v === 'string' && v.length > 0) {
          cleanMatrix[k] = v;
        }
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        cleanMatrix[k] = v;
      } else if (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))) {
        cleanMatrix[k] = Number(v);
      }
      // Drop: null, undefined, NaN, Infinity, empty string, objects, arrays
    }
    uploadPayload.dailyMatrix = cleanMatrix;
  }

  const requestBody = { budget: uploadPayload };
  if (options?.ledgerId) {
    requestBody.ledgerId = options.ledgerId;
  }
  if (typeof baseVersion === 'number' && !isNaN(baseVersion)) {
    requestBody.baseVersion = baseVersion;
  }
  if (force) {
    requestBody.force = true;
  }
  if (options?.manual) {
    requestBody.manual = true;
  }
  if (options?.auto) {
    requestBody.auto = true;
  }

  const serializedBody = JSON.stringify(requestBody);

  logSync('PUSH_REQUEST', 'Initiating optimistic cloud backup to Worker API', {
    endpoint: getApiUrl('/api/sync/backup'),
    byteLength: serializedBody.length,
    accountsCount: budgetData?.accounts?.length || 0,
    billsCount: budgetData?.bills?.length || 0,
    matrixEntriesCount: Object.keys(budgetData?.dailyMatrix || {}).length,
    hasPasscode: Boolean(passcode),
    baseVersion,
    force
  });

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    logSync('OFFLINE_QUEUE', 'Network is offline; payload safely preserved in fallback queue', null, 'warn');
    return { success: false, status: 'queued', error: 'Network offline. Payload queued.' };
  }

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (passcode) {
      headers['X-Sync-Passcode'] = passcode;
    }

    const res = await apiFetch('/api/sync/backup', {
      method: 'POST',
      headers,
      body: serializedBody
    });

    const data = await res.json().catch(() => ({}));

    if (res.ok && data.success) {
      clearPendingSync(targetLid);
      if (targetLid !== userId) clearPendingSync(userId);
      logSync('PUSH_SUCCESS', 'Cloud backup successfully stored in Cloudflare D1 database', {
        status: res.status,
        timestamp: data.timestamp,
        version: data.version
      });
      return /** @type {any} */ ({ success: true, status: 'synced', data, version: data.version });
    }

    if (res.status === 409) {
      clearPendingSync(targetLid);
      if (targetLid !== userId) clearPendingSync(userId);
      if (data?.conflict || data?.code === ERROR_CODES.SYNC_CONFLICT) {
        logSync('PUSH_CONFLICT', 'Cloud sync conflict detected', { serverVersion: data.serverVersion }, 'warn');
        return /** @type {any} */ ({
          success: false,
          status: 'conflict',
          conflict: true,
          code: ERROR_CODES.SYNC_CONFLICT,
          serverData: data.serverData,
          serverVersion: data.serverVersion,
          error: data.error || 'Conflict detected: cloud data changed elsewhere.'
        });
      }
      if (data?.suspicious || data?.code === ERROR_CODES.SYNC_SUSPICIOUS) {
        logSync('PUSH_SUSPICIOUS', 'Backup payload suspiciously smaller than stored version', null, 'warn');
        return /** @type {any} */ ({
          success: false,
          status: 'suspicious',
          suspicious: true,
          code: ERROR_CODES.SYNC_SUSPICIOUS,
          error: data.error || 'Incoming backup is suspiciously smaller than stored backup.'
        });
      }
    }

    if (res.status >= 500 || res.status === 503 || res.status === 429) {
      logSync('PUSH_RETRY_QUEUED', `Server returned status ${res.status}; payload queued for auto-retry`, {
        status: res.status,
        response: data
      }, 'warn');
      return { success: false, status: 'queued', error: `Server response status ${res.status}. Retrying later.` };
    }

    clearPendingSync(targetLid);
    if (targetLid !== userId) clearPendingSync(userId);
    const errText = formatSafeLabel(data?.error, `HTTP ${res.status}: Failed to backup data.`);
    const detailsText = data?.details ? formatSafeLabel(data.details, '') : '';
    const failureMsg = detailsText ? `${errText} (${detailsText})` : errText;
    logSync('PUSH_FAILED', `Cloud backup rejected: ${failureMsg}`, { status: res.status, data }, 'error');
    return { success: false, status: 'failed', error: failureMsg };
  } catch (err) {
    logSync('PUSH_ERROR', `Cloud backup push error: ${err.message}`, { error: err.message }, 'error');
    return { success: false, status: 'queued', error: err.message };
  }
}

/**
 * Retries flushing any pending payload in the queue to Cloudflare.
 * @param {string} [passcode]
 * @param {string|null} [userId]
 * @returns {Promise<boolean>}
 */
export async function flushPendingCloudSync(passcode, userId = null) {
  const effectiveUserId = userId || (typeof getCurrentUserId === 'function' ? getCurrentUserId() : null);
  const pending = getPendingSync(effectiveUserId);
  if (!pending || !pending.payload) return false;

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    logSync('FLUSH_SKIPPED', 'Device offline; skipping queue flush attempt');
    return false;
  }

  logSync('FLUSH_ATTEMPT', 'Draining pending sync queue to Cloudflare API', {
    enqueuedAt: pending.timestamp,
    accountsCount: pending.payload?.accounts?.length
  });

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (passcode) {
      headers['X-Sync-Passcode'] = passcode;
    }

    const vKey = effectiveUserId ? `tt_budget_cloud_version:${effectiveUserId}` : 'tt_budget_cloud_version';
    const savedVerStr = typeof localStorage !== 'undefined' ? localStorage.getItem(vKey) : null;
    const parsedVer = savedVerStr ? parseInt(savedVerStr, 10) : 0;
    const bodyObj = { budget: pending.payload, auto: true, baseVersion: Number.isFinite(parsedVer) ? parsedVer : 0 };

    const res = await apiFetch('/api/sync/backup', {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj)
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      clearPendingSync(effectiveUserId);
      if (typeof localStorage !== 'undefined' && data.version) {
        localStorage.setItem(vKey, String(data.version));
      }
      logSync('FLUSH_SUCCESS', 'Offline sync queue successfully flushed to cloud', { timestamp: data.timestamp });
      return true;
    }
    if (res.status === 409 || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
      clearPendingSync(effectiveUserId);
    }
    logSync('FLUSH_FAILED', `Queue flush rejected: ${data.error || res.statusText}`, { status: res.status }, 'warn');
  } catch (err) {
    logSync('FLUSH_ERROR', `Background retry for pending sync failed: ${err.message}`, { error: err.message }, 'warn');
    console.warn('Background retry for pending sync failed:', err);
  }
  return false;
}

export async function fetchBackupVersions() {
  const res = await apiFetch('/api/sync/versions', {
    method: 'GET',
    headers: { 'Content-Type': 'application/json' }
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.success) {
    const list = data.versions || [];
    list.ongoingSync = data.ongoingSync || null;
    return list;
  }
  throw new Error(data.error || 'Failed to fetch backup versions');
}

export async function restoreBackupVersion(versionId) {
  const res = await apiFetch('/api/sync/restore-version', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ versionId })
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.success) {
    return data;
  }
  throw new Error(data.error || 'Failed to restore backup version');
}

export async function deleteBackupVersion(versionId) {
  const res = await apiFetch('/api/sync/delete-version', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ versionId })
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.success) {
    return data;
  }
  throw new Error(data.error || 'Failed to delete backup version');
}