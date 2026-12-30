import {
  json, fail, withCookies, ERROR_CODES, emitMetric,
  isTrustedDeviceEnabled, readTrustedDeviceToken, verifyTrustedDeviceToken,
  clearTrustedDeviceCookies, maskEmail
} from '../../utils/auth.js';
import { enforceRateLimit } from '../../utils/rateLimit.js';

export async function onRequestGet(context) {
  const { request, env, requestId } = context;

  if (request?.headers?.get('X-Muse-Api-Key')) {
    return fail(ERROR_CODES.FORBIDDEN, 403, 'This endpoint is cookie-only and does not accept API keys.', requestId);
  }

  const limited = await enforceRateLimit(context, 'remembered-user', 30, 60);
  if (limited) return limited;

  try {
    if (!isTrustedDeviceEnabled(env)) {
      return json({ remembered: false });
    }

    const rawToken = readTrustedDeviceToken(request);
    if (!rawToken) {
      return json({ remembered: false });
    }

    if (!env?.DB || !env?.JWT_SECRET) {
      console.error('[remembered-user] missing DB or JWT_SECRET binding', requestId ? { requestId } : '');
      return fail(ERROR_CODES.SERVICE_UNAVAILABLE, 503, 'Service unavailable. Please try again later.', requestId);
    }

    const payload = await verifyTrustedDeviceToken(rawToken, env.JWT_SECRET);
    if (!payload) {
      emitMetric('auth.login.trusted_device_cleared', requestId);
      return withCookies(json({ remembered: false }), clearTrustedDeviceCookies());
    }

    let user;
    try {
      user = await env.DB.prepare(
        'SELECT id, email, name, status, force_password_reset FROM users WHERE id = ?'
      ).bind(payload.sub).first();
    } catch {
      user = await env.DB.prepare(
        'SELECT id, email, name, status FROM users WHERE id = ?'
      ).bind(payload.sub).first();
    }

    const isActive = Boolean(user) && String(user.status || 'Active').toLowerCase() === 'active';
    const isForcedReset = Boolean(user) && Number(user.force_password_reset) === 1;
    const emailMatches = Boolean(user) && String(user.email || '').trim().toLowerCase() === payload.email;

    if (!user || !isActive || isForcedReset || !emailMatches) {
      emitMetric('auth.login.trusted_device_cleared', requestId);
      return withCookies(json({ remembered: false }), clearTrustedDeviceCookies());
    }

    return json({
      remembered: true,
      displayName: user.name || '',
      maskedEmail: maskEmail(user.email)
    });
  } catch (err) {
    console.error('[remembered-user] handler error:', requestId ? { requestId } : '', err && err.message);
    return fail(ERROR_CODES.INTERNAL_ERROR, 500, 'An internal error occurred. Please try again.', requestId);
  }
}
