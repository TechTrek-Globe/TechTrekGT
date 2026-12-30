/**
 * Finance OS MUSE API key authentication.
 * Mirrors Outpost's validateMuseApiKey / resolveMuseUser conventions exactly:
 *   - X-Muse-Api-Key header OR Authorization: Bearer <MUSE_API_KEY>
 *   - owner-scoping via MUSE_OWNER_USER_ID (D1 users lookup)
 *   - constant-time compare (constantTimeStringEqual from ../utils/auth.js)
 *   - single-credential invariant: cookie + key -> HTTP 400
 *   - no Set-Cookie purge on key-auth errors
 */
import {
  constantTimeStringEqual,
  setMuseAuthPayload,
  isMuseAuthRequest,
  getMuseAuthPayload
} from '../../utils/auth.js';
import { enforceMuseInvalidKeyRateLimit } from '../../utils/rateLimit.js';

// Re-export the canonical WeakMap bridge from functions/utils/auth.js so auth + audit share one map.
export { setMuseAuthPayload, isMuseAuthRequest, getMuseAuthPayload };

/** Stable, truncated SHA-256 fingerprint of a key for audit only (never the raw key). */
export async function apiKeyFingerprint(key) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(key)));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
  } catch {
    return null;
  }
}

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export async function resolveMuseUser(env) {
  if (!env.DB) {
    return { response: jsonError('Server misconfiguration: missing DB binding', 500) };
  }
  const ownerId = (env.MUSE_OWNER_USER_ID || '').trim();
  let user = null;
  try {
    user = await env.DB.prepare('SELECT id, email, status FROM users WHERE id = ?').bind(ownerId).first();
  } catch (dbErr) {
    console.error('[muse/auth] D1 read error:', dbErr && dbErr.message);
    return { response: jsonError('Database service unavailable', 503) };
  }
  if (!user) {
    return { response: jsonError('Forbidden: Muse owner user not found', 403) };
  }
  const normalizedStatus = String(user.status || 'active').toLowerCase();
  if (normalizedStatus === 'suspended' || normalizedStatus !== 'active') {
    return { response: jsonError('Forbidden: Muse owner account is suspended', 403) };
  }
  return { userId: user.id, email: user.email, name: null };
}

/**
 * Validates MUSE credentials and resolves the owner context.
 * @returns {Promise<{ status: 'ok', user: object, fingerprint: string } |
 *                    { status: 'none' } | { status: 'error', response: Response }>}
 */
export async function validateMuseApiKey(request, env) {
  const apiKeyHeader = (request.headers.get('X-Muse-Api-Key') || '').trim();
  const authHeader = (request.headers.get('Authorization') || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const hasMuseKeyHeader = apiKeyHeader.length > 0;
  const hasBearerToken = bearerToken.length > 0;

  if (!hasMuseKeyHeader && !hasBearerToken) return { status: 'none' };

  const cookieHeader = request.headers.get('Cookie') || '';
  const hasAuthTokenCookie = /(?:^|;\s*)auth_token=/.test(cookieHeader);
  if (hasAuthTokenCookie) {
    return { status: 'error', response: jsonError('Multiple credentials provided. Provide either a session cookie or a Muse API key, not both.', 400) };
  }

  const museApiKey = (env.MUSE_API_KEY || '').trim();
  const museConfigured = Boolean(museApiKey && (env.MUSE_OWNER_USER_ID || '').trim());
  const presentedKey = hasMuseKeyHeader ? apiKeyHeader : bearerToken;

  if (!museConfigured) {
    return { status: 'error', response: jsonError('Server misconfiguration: missing MUSE_API_KEY or MUSE_OWNER_USER_ID', 500) };
  }

  if (!(await constantTimeStringEqual(presentedKey, museApiKey))) {
    const limited = await enforceMuseInvalidKeyRateLimit({ request, env }, 10, 60);
    if (limited && limited.status === 429) return { status: 'error', response: limited };
    return { status: 'error', response: jsonError('Unauthorized: invalid Muse API key', 401) };
  }

  const resolved = await resolveMuseUser(env);
  if (resolved.response) return { status: 'error', response: resolved.response };

  const fingerprint = env.MUSE_API_KEY_ID ? String(env.MUSE_API_KEY_ID).trim().slice(0, 64) : (await apiKeyFingerprint(presentedKey));
  return { status: 'ok', user: resolved, fingerprint };
}
