import { verifyToken } from './auth.js';


/**
 * Computes a deterministic SHA-256 hex hash of a raw secret string.
 * @param {string} secret - Raw secret token
 * @returns {Promise<string|null>} - 64-character lowercase hex string
 */
export async function hashSecret(secret) {
  if (!secret || typeof secret !== 'string') return null;
  const trimmed = secret.trim();
  if (!trimmed) return null;
  const enc = new TextEncoder();
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(trimmed));
  return Array.from(new Uint8Array(buf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Generates a high-entropy cryptographically secure random API secret.
 * Prefix 'op_sec_' distinguishes Outpost integration secrets.
 * @returns {string} - e.g. "op_sec_4f9a..."
 */
export function generateIntegrationSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  return `op_sec_${hex}`;
}

/**
 * Resolves the authenticated user_id associated with a presented token or secret.
 *
 * Evaluation Order:
 * 1. Signed JWT session token (via JWT_SECRET).
 * 2. api_integrations table lookup by SHA-256 secret_hash.
 *    - If record found and revoked_at IS NOT NULL -> explicitly revoked (returns null).
 *    - If record found and revoked_at IS NULL -> returns user_id directly.
 * 3. users.amazon_api_token_hash lookup (legacy hashed per-user extension token).
 *
 * NOTE: Plaintext amazon_api_token and the legacy shared-secret fallback
 * (including its disable flag and operator alert helper) have been REMOVED.
 * Bearer/secret auth succeeds only through a valid signed JWT, an active
 * api_integrations row, or a hashed legacy amazon_api_token. Anything else
 * returns null (401).
 *
 * @param {string} rawToken - Presented token / header value
 * @param {Record<string, any>} env - Cloudflare Worker environment (DB, JWT_SECRET)
 * @returns {Promise<string|null>} - Resolved user_id or null
 */
export async function resolveIntegrationUserId(rawToken, env) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const token = rawToken.trim();
  if (!token) return null;

  // 0. Verify if token is a valid signed JWT session token
  if (env?.JWT_SECRET) {
    try {
      const payload = await verifyToken(token, env.JWT_SECRET);
      if (payload?.userId) {
        if (env?.DB) {
          try {
            const user = await env.DB.prepare(
              'SELECT id, status, token_version FROM users WHERE id = ?'
            ).bind(payload.userId).first();
            if (!user || user.status === 'Suspended') {
              return null;
            }
            if (user.token_version != null) {
              const currentTv = Number(user.token_version ?? 1);
              const tokenTv = Number(payload.tv ?? payload.token_version ?? 1);
              if (tokenTv < currentTv) {
                return null;
              }
            }
          } catch (dbErr) {
            console.error('[resolveIntegrationUserId] D1 read error during JWT check:', dbErr);
            return null;
          }
        }
        return payload.userId;
      }
    } catch (_) {}
  }

  if (env?.DB) {
    // 1. Check api_integrations by secret_hash
    const secretHash = await hashSecret(token);
    if (secretHash) {
      const integration = await env.DB.prepare(
        'SELECT id, user_id, revoked_at FROM api_integrations WHERE secret_hash = ? LIMIT 1'
      ).bind(secretHash).first();

      if (integration) {
        // If revoked, explicitly reject
        if (integration.revoked_at) {
          return null;
        }
        if (integration.user_id) {
          try {
            const user = await env.DB.prepare(
              'SELECT id, status FROM users WHERE id = ?'
            ).bind(integration.user_id).first();
            if (!user || user.status === 'Suspended') {
              if (!user) {
                // User was deleted/purged; mark integration revoked to clean up dead credentials
                await env.DB.prepare("UPDATE api_integrations SET revoked_at = datetime('now') WHERE id = ?").bind(integration.id).run();
              }
              return null;
            }
            return integration.user_id;
          } catch (dbErr) {
            console.error('[resolveIntegrationUserId] D1 read error during integration check:', dbErr);
            return null;
          }
        }
      }
    }

    // 2. Hashed lookup against users.amazon_api_token_hash (legacy migration)
    if (secretHash) {
      try {
        const user = await env.DB.prepare(
          "SELECT id, status FROM users WHERE amazon_api_token_hash = ? AND status != 'Suspended' LIMIT 1"
        ).bind(secretHash).first();

        if (user?.id) {
          return user.id;
        }
      } catch (_) {
        // Column amazon_api_token_hash might not exist in unmigrated test fixtures
      }
    }
  }

  return null;
}
