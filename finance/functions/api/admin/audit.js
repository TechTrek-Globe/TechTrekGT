import { authenticate, json, fail, ERROR_CODES } from '../../utils/auth.js';
import { enforceRateLimit } from '../../utils/rateLimit.js';

/**
 * GET /api/admin/audit
 * Cookie-only, admin-only read-only endpoint returning the latest 50 rows
 * from finance_admin_audit. No raw secrets or tokens are returned.
 */
export async function onRequestGet(context) {
  const { request, env, requestId } = context;

  const limited = await enforceRateLimit(context, 'admin-audit', 30, 60);
  if (limited) return limited;

  // Reject MUSE API key credentials on /api/admin/* explicitly
  const apiKeyHeader = (request?.headers?.get('X-Muse-Api-Key') || '').trim();
  const cookieHeader = request?.headers?.get('Cookie') || '';
  const hasAuthCookie = /(?:^|;\s*)auth_token=/.test(cookieHeader);
  if (apiKeyHeader && hasAuthCookie) {
    return fail(ERROR_CODES.BAD_REQUEST, 400, 'Multiple credentials provided. Provide either a session cookie or a Muse API key, not both.', requestId);
  }
  if (apiKeyHeader) {
    return fail(ERROR_CODES.FORBIDDEN, 403, 'Admin endpoints are cookie-only.', requestId);
  }

  try {
    const auth = await authenticate(context, { requireCsrf: false });
    if (auth.error) return auth.error;
    const { user } = auth;

    if (String(user.role || 'user') !== 'admin') {
      return fail(ERROR_CODES.FORBIDDEN, 403, 'Forbidden', requestId);
    }

    if (!env?.DB) {
      return fail(ERROR_CODES.SERVICE_UNAVAILABLE, 503, 'Database binding not available', requestId);
    }

    const result = await env.DB.prepare(
      'SELECT id, actor_user_id, target_user_id, action, reason, request_id, created_at FROM finance_admin_audit ORDER BY created_at DESC LIMIT ?'
    ).bind(50).all();

    return json({
      entries: Array.isArray(result?.results) ? result.results : []
    });
  } catch (err) {
    console.error('[admin/audit] D1 error:', err && err.message);
    return fail(ERROR_CODES.INTERNAL_ERROR, 500, 'Failed to load admin audit log.', requestId);
  }
}
