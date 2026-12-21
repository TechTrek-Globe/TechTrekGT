import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  resolveEbayPublicReadToken,
  fetchEbayItemConditionPolicies
} from './tokenHelper.js';
import { emptyConditionPolicy } from '../../utils/ebayConditionPolicy.js';

const CONDITIONS_CACHE_TTL_SECONDS = 604800; // 7 days
const CONDITIONS_FALLBACK_TTL_SECONDS = 300; // 5 minutes for empty fallback policies
const EDGE_CACHE_ORIGIN = 'https://outpost.internal';
const KV_KEY_PREFIX = 'ebay_cat_conditions:v2:';
const CACHE_SCHEMA_VERSION = 2;

function getEdgeCache() {
  return (typeof caches !== 'undefined' && caches && caches.default) ? caches.default : null;
}

function buildEdgeCacheKey(categoryId) {
  return `${EDGE_CACHE_ORIGIN}/api/ebay/category-conditions?category_id=${categoryId}&schema=v2`;
}

/**
 * GET /api/ebay/category-conditions?category_id=...
 *
 * Queries eBay Sell Metadata API get_item_condition_policies for EBAY_US using the
 * api_scope application token. Dual-layer cache: caches.default synthetic GET key
 * (7 days, 300s for fallback) plus a fail-open RATE_LIMIT_KV mirror under
 * ebay_cat_conditions:v2:<categoryId>. force=1 clears both layers before refetching.
 * Schema v2 carries per-option condition_descriptors definitions and stamps schema_version 2
 * so pre-Phase-3b cached bodies without descriptor definitions are never served.
 */
export async function onRequestGet(context) {
  const { request, env } = context;

  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    const url = new URL(request.url);
    const rawCategoryId = String(url.searchParams.get('category_id') || '').trim();
    const cleanCategoryId = /^\d{1,14}$/.test(rawCategoryId) ? rawCategoryId : '';
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';

    if (!cleanCategoryId) {
      return err('Valid numeric category_id query parameter is required.', 400);
    }

    const edgeCache = getEdgeCache();
    const edgeKeyRequest = new Request(buildEdgeCacheKey(cleanCategoryId), { method: 'GET' });
    const kvKey = `${KV_KEY_PREFIX}${cleanCategoryId}`;

    if (force) {
      try {
        if (edgeCache) await edgeCache.delete(edgeKeyRequest);
      } catch (_) {
        // Fail-open on edge cache delete failure
      }
      try {
        if (env?.RATE_LIMIT_KV && typeof env.RATE_LIMIT_KV.delete === 'function') {
          await env.RATE_LIMIT_KV.delete(kvKey);
        }
      } catch (_) {
        // Fail-open on KV delete failure
      }
    } else {
      if (edgeCache) {
        try {
          const cachedRes = await edgeCache.match(edgeKeyRequest);
          if (cachedRes) {
            const cachedBody = await cachedRes.json().catch(() => null);
            if (cachedBody && Number(cachedBody.schema_version) === CACHE_SCHEMA_VERSION && Array.isArray(cachedBody.condition_options)) {
              return ok({ ...cachedBody, cached: true, cache_layer: 'cache_api' });
            }
          }
        } catch (_) {
          // Fail-open on edge cache read failure
        }
      }

      if (env?.RATE_LIMIT_KV) {
        try {
          const cached = await env.RATE_LIMIT_KV.get(kvKey, { type: 'json' });
          if (cached && Number(cached.schema_version) === CACHE_SCHEMA_VERSION && Array.isArray(cached.condition_options)) {
            return ok({ ...cached, cached: true, cache_layer: 'kv' });
          }
        } catch (_) {
          // Fail-open on KV read failure
        }
      }
    }

    try {
      const { token, tokenType } = await resolveEbayPublicReadToken(env, auth.userId);
      let policy;
      try {
        policy = await fetchEbayItemConditionPolicies(env, token, cleanCategoryId, 15000);
      } catch (policyErr) {
        if (policyErr?.statusCode === 429 || policyErr?.isTimeout || policyErr?.statusCode === 504) {
          throw policyErr;
        }
        console.warn('[ebay/category-conditions] Metadata lookup failed:', policyErr?.message || policyErr);
        policy = emptyConditionPolicy(cleanCategoryId);
      }

      const safePolicy = (policy && typeof policy === 'object') ? policy : emptyConditionPolicy(cleanCategoryId);
      const conditionOptions = Array.isArray(safePolicy.condition_options) ? safePolicy.condition_options : [];
      const isFallback = safePolicy.fallback === true || conditionOptions.length === 0;
      const isPolicyNotRequired = safePolicy.policy_not_required === true;

      const responseBody = {
        success: true,
        schema_version: CACHE_SCHEMA_VERSION,
        category_id: cleanCategoryId,
        marketplace_id: 'EBAY_US',
        token_type: tokenType,
        item_condition_required: Boolean(safePolicy.item_condition_required),
        condition_options: conditionOptions,
        allowed_inventory_conditions: Array.isArray(safePolicy.allowed_inventory_conditions)
          ? safePolicy.allowed_inventory_conditions
          : [],
        requires_descriptors: Boolean(safePolicy.requires_descriptors),
        policy_not_required: isPolicyNotRequired,
        fallback: isFallback,
        cached: false,
        cache_layer: 'upstream'
      };

      // Categories with no condition restriction (204 or explicit empty policy) are stable and
      // cache for the full 7-day TTL. Only unexpected transient fallbacks use the 300s TTL.
      const ttl = (isFallback && !isPolicyNotRequired) ? CONDITIONS_FALLBACK_TTL_SECONDS : CONDITIONS_CACHE_TTL_SECONDS;

      if (edgeCache) {
        try {
          const stored = new Response(JSON.stringify(responseBody), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': `public, max-age=${ttl}`
            }
          });
          await edgeCache.put(edgeKeyRequest, stored.clone());
        } catch (_) {
          // Fail-open on edge cache write failure
        }
      }

      if (env?.RATE_LIMIT_KV) {
        try {
          await env.RATE_LIMIT_KV.put(kvKey, JSON.stringify(responseBody), { expirationTtl: ttl });
        } catch (_) {
          // Fail-open on KV write failure
        }
      }

      return ok(responseBody);
    } catch (e) {
      if (e?.isTimeout || e?.statusCode === 504) {
        return err(e?.message || 'eBay condition policy lookup timed out.', 504);
      }
      if (e?.statusCode === 429) {
        return err('eBay Metadata API rate limit exceeded. Please try again shortly.', 429);
      }
      const status = Number(e?.statusCode);
      return err(
        e?.message || 'Failed to fetch eBay category condition policies.',
        (status >= 400 && status < 500) ? status : 502
      );
    }
  });
}
