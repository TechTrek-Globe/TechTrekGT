import { getAllTokensFromRequest } from './auth.js';
import { resolveIntegrationUserId } from './apiIntegrations.js';
import { getMuseAuthPayload } from './guard.js';
import { timingSafeEqualString } from '../api/ebay/webhook.js';

/**
 * Resolves the export user for the sanctioned credential paths, with zero cookie dependence.
 *
 * Evaluation order:
 * 1. MUSE_API_KEY already validated upstream by the Worker (WeakMap bridge, no cookie needed).
 * 2. MUSE_API_KEY presented directly as X-Muse-Api-Key or Authorization: Bearer so a standalone
 *    handler call matches the Worker auth policy.
 * 3. Vine integration secret (op_sec_...) via X-VineScout-Auth or Authorization: Bearer.
 * 4. Session JWT fallback for the Outpost UI (existing behavior, unchanged).
 *
 * Returns { userId, basis, credential }:
 * - userId is null when nothing authenticated.
 * - credential carries the rejected secret only so the caller can log a truncated hash.
 *   It is null for missing credentials and never contains a MUSE_API_KEY match.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<{ userId: string|null, basis: string|null, credential: string|null }>}
 */
export async function resolveExportAuth(request, env) {
  const musePayload = getMuseAuthPayload(request);
  if (musePayload && musePayload.userId) {
    return { userId: musePayload.userId, basis: 'muse_api_key', credential: null };
  }

  const museHeader = (request.headers.get('X-Muse-Api-Key') || '').trim();
  const authorization = (request.headers.get('Authorization') || '').trim();
  const bearer = authorization.replace(/^Bearer\s+/i, '').trim();
  const vineScoutAuth = (request.headers.get('X-VineScout-Auth') || '').trim();
  const museApiKey = (env?.MUSE_API_KEY || '').trim();
  const museOwnerUserId = (env?.MUSE_OWNER_USER_ID || '').trim();

  const museCandidate = museHeader || bearer;
  if (museApiKey && museOwnerUserId && museCandidate && timingSafeEqualString(museCandidate, museApiKey)) {
    const owner = env?.DB
      ? await env.DB.prepare('SELECT id, status FROM users WHERE id = ?').bind(museOwnerUserId).first()
      : null;
    if (!owner || String(owner.status || '').toLowerCase() === 'suspended') {
      return { userId: null, basis: null, credential: museCandidate };
    }
    return { userId: owner.id, basis: 'muse_api_key', credential: null };
  }

  let rawAuth = vineScoutAuth || bearer;
  if (!rawAuth) {
    const tokens = getAllTokensFromRequest(request);
    if (tokens.length > 0) rawAuth = tokens[0];
  }
  if (!rawAuth) {
    return { userId: null, basis: null, credential: null };
  }

  const userId = await resolveIntegrationUserId(rawAuth, env);
  if (!userId) {
    return { userId: null, basis: null, credential: rawAuth };
  }
  return { userId, basis: 'vine_integration_key', credential: null };
}
