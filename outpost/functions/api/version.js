/**
 * functions/api/version.js - Public API version discovery endpoint.
 * Zero D1 queries, zero external subrequests, zero secrets.
 */

import { ok } from '../utils/guard.js';

export async function onRequestGet(context) {
  return ok({
    service: 'techtrek-outpost',
    api_version: context?.apiVersion || '1',
    current_prefix: '/outpost/api/v1',
    legacy_prefix: '/outpost/api',
    supported_versions: ['v1'],
    status: 'ok'
  });
}
