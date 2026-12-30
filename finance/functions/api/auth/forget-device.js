import {
  json, fail, withCookies, emitMetric, ERROR_CODES, clearTrustedDeviceCookies
} from '../../utils/auth.js';
import { enforceRateLimit } from '../../utils/rateLimit.js';

export async function onRequestPost(context) {
  const { request, requestId } = context;

  if (request?.headers?.get('X-Muse-Api-Key')) {
    return fail(ERROR_CODES.FORBIDDEN, 403, 'This endpoint is cookie-only and does not accept API keys.', requestId);
  }

  const limited = await enforceRateLimit(context, 'forget-device', 20, 60);
  if (limited) return limited;

  emitMetric('auth.login.trusted_device_cleared', requestId);
  return withCookies(json({ success: true }), clearTrustedDeviceCookies());
}
