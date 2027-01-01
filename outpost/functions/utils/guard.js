import { verifyToken, getTokenFromRequest, getAllTokensFromRequest } from './auth.js';

// WeakMap bridge: worker.js stores Muse API key auth payloads keyed by request so downstream requireAuth() calls resolve without a cookie.
const museAuthPayloads = new WeakMap();

export function setMuseAuthPayload(request, payload) {
  museAuthPayloads.set(request, payload);
}

/**
 * Returns true when the current request authenticated via MUSE_API_KEY.
 * Used to resolve the audit actor strictly from auth (never from request body).
 * @param {Request} request
 * @returns {boolean}
 */
export function isMuseAuthRequest(request) {
  return Boolean(request && museAuthPayloads.has(request));
}

/**
 * Returns the MUSE_API_KEY auth payload resolved upstream by worker.js, or null.
 * Lets credential-scoped routes (export handlers) reuse the Worker-validated owner
 * without requiring a session cookie.
 * @param {Request} request
 * @returns {{ userId: string, email?: string, name?: string }|null}
 */
export function getMuseAuthPayload(request) {
  return (request && museAuthPayloads.get(request)) || null;
}

/**
 * Verifies the auth_token cookie and returns the decoded payload.
 * Returns { userId, email, name } on success, or throws a 401 Response.
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<{ userId: string, email: string, name: string }>}
 */
export async function requireAuth(request, env) {
  const musePayload = museAuthPayloads.get(request);
  if (musePayload) return musePayload;
  if (!env.JWT_SECRET) {
    throw new Response(JSON.stringify({ error: 'Server misconfiguration: missing JWT_SECRET' }), {
      status: 500, headers: { 'Content-Type': 'application/json' }
    });
  }
  const tokens = getAllTokensFromRequest(request);
  if (tokens.length === 0) {
    throw new Response(JSON.stringify({ error: 'Unauthorized: missing token' }), {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': 'auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'
      }
    });
  }
  for (const token of tokens) {
    const payload = await verifyToken(token, env.JWT_SECRET);
    if (payload && payload.userId) {
      // Validate token_version (tv) claim and status against D1 user record if DB is available (T-14 / SEC-020)
      if (env.DB) {
        let user;
        try {
          user = await env.DB.prepare('SELECT id, status, token_version FROM users WHERE id = ?').bind(payload.userId).first();
        } catch (dbErr) {
          console.error('[requireAuth] D1 read error:', dbErr);
          throw new Response(JSON.stringify({ error: 'Database service unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (user) {
          if (user.status === 'Suspended') {
            throw new Response(JSON.stringify({ error: 'Account is suspended. Please contact support.' }), {
              status: 403,
              headers: {
                'Content-Type': 'application/json',
                'Set-Cookie': 'auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'
              }
            });
          }
          if (user.token_version != null) {
            const currentTv = Number(user.token_version ?? 1);
            const tokenTv = Number(payload.tv ?? payload.token_version ?? 1);
            if (tokenTv < currentTv) {
              continue; // Token invalidated by token version mismatch
            }
          }
        }
      }
      return payload;
    }
  }
  throw new Response(JSON.stringify({ error: 'Unauthorized: invalid or expired token' }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': 'auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'
    }
  });
}

/**
 * Wraps a handler that may throw a Response directly (for auth errors).
 * @param {() => Promise<Response>} fn
 * @returns {Promise<Response>}
 */
export async function withAuth(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Response) return err;
    console.error('[withAuth] unexpected error:', err && err.stack ? err.stack : err);
    return new Response(JSON.stringify({ error: 'An internal error occurred. Please try again.' }), {
      status: 500, headers: { 'Content-Type': 'application/json' }
    });
  }
}

/** Standard JSON success response. */
export function ok(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/** Whitelisted structured keys that err() may forward to clients (never raw upstream payloads). */
const ERROR_EXTRA_KEYS = [
  'code',
  'missing',
  'missing_descriptor_ids',
  'unknown_fields',
  'new_ebay_listing_id',
  'ebay_offer_id',
  'sku',
  'details',
  'operation_id',
  'preview_token',
  'diff',
  'conflicts',
  'ebay_errors',
  'ebay_http_status'
];

/**
 * Rejects any unknown or disallowed top-level keys on write payloads with HTTP 400
 * naming the offending keys (never silently ignores unknown fields).
 */
export function assertAllowedKeys(body, allowedSet, label = 'request') {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      unknownKeys: [],
      response: err(`Invalid JSON object in ${label}`, 400, { code: 'INVALID_BODY' })
    };
  }
  const unknownKeys = Object.keys(body).filter(k => !allowedSet.has(k));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      unknownKeys,
      response: err(
        `Unknown or disallowed field(s) in ${label}: ${unknownKeys.join(', ')}`,
        400,
        { code: 'UNKNOWN_FIELDS', unknown_fields: unknownKeys }
      )
    };
  }
  return { ok: true, unknownKeys: [] };
}

/** Standard JSON error response. */
export function err(message, status = 400, extra = null) {
  const body = { error: message };
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const key of ERROR_EXTRA_KEYS) {
      const value = extra[key];
      if (value === undefined || value === null) continue;
      body[key] = value;
    }
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * Validates that an ID matches an expected resource prefix (e.g. "inv-", "item-", "sale-")
 * or optionally conforms to a standard UUID format.
 * Prevents downstream database lookups on malformed or unvalidated trailing path segments.
 *
 * @param {any} id - Candidate ID string extracted from URL path segment or params
 * @param {string|string[]} prefix - Expected prefix (e.g. 'inv' or 'inv-') or array of allowed prefixes
 * @param {object} [options]
 * @param {boolean} [options.allowPureUuid=false] - Whether to also accept 36-char standard UUIDs
 * @returns {boolean}
 */
export function isValidPrefixedId(id, prefix, options = {}) {
  if (typeof id !== 'string') return false;
  const cleanId = id.trim();
  if (!cleanId) return false;

  const { allowPureUuid = false } = options;

  if (prefix) {
    const prefixes = Array.isArray(prefix) ? prefix : [prefix];
    for (const p of prefixes) {
      if (typeof p !== 'string' || !p) continue;
      const cleanPrefix = p.replace(/-+$/, '');
      const prefixedRegex = new RegExp(`^${cleanPrefix}-[a-zA-Z0-9_-]+$`, 'i');
      if (prefixedRegex.test(cleanId)) return true;
    }
  }

  if (allowPureUuid) {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidRegex.test(cleanId)) return true;
  }

  return false;
}
