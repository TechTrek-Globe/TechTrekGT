import { requireAuth, withAuth, ok, err } from '../../../utils/guard.js';
import {
  fetchWithTimeout,
  getEbayApiBase,
  resolveEbayCategoryNameAndPath,
  resolveEbayPublicReadToken
} from '../tokenHelper.js';

const ASPECTS_CACHE_TTL_SECONDS = 604800; // 7 days

function compactAspect(a) {
  const constraint = a?.aspectConstraint || {};
  const usage = String(constraint.aspectUsage || (constraint.aspectRequired ? 'RECOMMENDED' : 'OPTIONAL')).toUpperCase();
  const required = Boolean(constraint.aspectRequired);
  const rawValues = Array.isArray(a?.aspectValues) ? a.aspectValues : [];
  return {
    name: String(a?.localizedAspectName || '').trim(),
    required,
    usage,
    mode: String(constraint.aspectMode || 'FREE_TEXT'),
    dataType: String(constraint.aspectDataType || 'STRING'),
    cardinality: String(constraint.itemToAspectCardinality || 'SINGLE'),
    values: rawValues
      .slice(0, 20)
      .map(v => String(v?.localizedValue || '').trim())
      .filter(Boolean)
  };
}

/**
 * GET /api/ebay/taxonomy/aspects?category_id=...
 *
 * Queries eBay Commerce Taxonomy API get_item_aspects_for_category for EBAY_US (category_tree_id=0).
 * Separates required vs recommended Item Specifics and caches cleanly in RATE_LIMIT_KV
 * (`ebay_tax_aspects:v1:<categoryId>`) with 7-day TTL inside fail-open try/catch blocks.
 */
export async function onRequestGet(context) {
  const { request, env } = context;

  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    const url = new URL(request.url);
    const rawCatId = String(url.searchParams.get('category_id') || '').trim();
    const cleanCategoryId = /^\d+$/.test(rawCatId) ? rawCatId : '';
    const treeId = String(url.searchParams.get('category_tree_id') || '0').replace(/[^0-9]/g, '') || '0';
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';

    if (!cleanCategoryId) {
      return err('Valid numeric category_id query parameter is required.', 400);
    }

    const cacheKey = treeId === '0'
      ? `ebay_tax_aspects:v1:${cleanCategoryId}`
      : `ebay_tax_aspects:v1:${treeId}:${cleanCategoryId}`;

    if (!force && env?.RATE_LIMIT_KV) {
      try {
        const cached = await env.RATE_LIMIT_KV.get(cacheKey, { type: 'json' });
        if (cached && Array.isArray(cached.required)) {
          let categoryPath = String(cached.category_path || '').trim();
          let categoryPathVersion = cached.category_path_v;
          const needsPathBackfill = (!categoryPath || (!categoryPath.includes(' > ') && categoryPathVersion !== 2)) && treeId === '0';
          if (needsPathBackfill) {
            try {
              const { token } = await resolveEbayPublicReadToken(env, auth.userId);
              const meta = await resolveEbayCategoryNameAndPath(env, token, cleanCategoryId);
              if (meta?.path) {
                categoryPath = meta.path;
                categoryPathVersion = 2;
                try {
                  await env.RATE_LIMIT_KV.put(
                    cacheKey,
                    JSON.stringify({ ...cached, category_path: categoryPath, category_path_v: 2 }),
                    { expirationTtl: ASPECTS_CACHE_TTL_SECONDS }
                  );
                } catch (_) {
                  // Fail-open on KV write failure
                }
              }
            } catch (_) {
              // Fail-open on best-effort breadcrumb hydration
            }
          }
          return ok({
            ...cached,
            ...(categoryPath ? { category_path: categoryPath } : {}),
            ...(categoryPathVersion === 2 ? { category_path_v: 2 } : {}),
            cached: true
          });
        }
      } catch (_) {
        // Fail-open on KV read failure
      }
    }

    try {
      const { token, tokenType } = await resolveEbayPublicReadToken(env, auth.userId);
      const restBase = getEbayApiBase(env);
      const targetUrl = `${restBase}/commerce/taxonomy/v1/category_tree/${encodeURIComponent(treeId)}/get_item_aspects_for_category?category_id=${encodeURIComponent(cleanCategoryId)}`;

      const res = await fetchWithTimeout(targetUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json'
        }
      }, 15000);

      if (res.status === 429) {
        return err('eBay Taxonomy API rate limit exceeded. Please try again shortly.', 429);
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn(`[taxonomy/aspects] eBay API returned ${res.status}:`, errText.slice(0, 200));
        return err(`eBay item aspects lookup failed (${res.status}).`, res.status >= 400 ? res.status : 502);
      }

      const data = await res.json().catch(() => ({}));
      const rawAspects = Array.isArray(data?.aspects) ? data.aspects : [];

      const required = [];
      const recommended = [];

      for (const item of rawAspects) {
        if (!item?.localizedAspectName) continue;
        const compacted = compactAspect(item);
        if (compacted.required) {
          required.push(compacted);
        } else if (compacted.usage === 'RECOMMENDED' || recommended.length < 25) {
          recommended.push(compacted);
        }
      }

      // Prioritize RECOMMENDED usage ahead of OPTIONAL and cap list size for snappy UI & compact KV storage
      recommended.sort((a, b) => {
        if (a.usage === 'RECOMMENDED' && b.usage !== 'RECOMMENDED') return -1;
        if (a.usage !== 'RECOMMENDED' && b.usage === 'RECOMMENDED') return 1;
        return 0;
      });

      let categoryPath = '';
      if (treeId === '0') {
        try {
          const meta = await resolveEbayCategoryNameAndPath(env, token, cleanCategoryId);
          if (meta?.path) categoryPath = meta.path;
        } catch (_) {
          // Fail-open on best-effort breadcrumb hydration
        }
      }

      const responseBody = {
        success: true,
        category_id: cleanCategoryId,
        category_tree_id: treeId,
        ...(categoryPath ? { category_path: categoryPath, category_path_v: 2 } : {}),
        token_type: tokenType,
        required,
        recommended: recommended.slice(0, 25),
        total_aspects: rawAspects.length,
        cached: false
      };

      if (env?.RATE_LIMIT_KV) {
        try {
          await env.RATE_LIMIT_KV.put(cacheKey, JSON.stringify(responseBody), {
            expirationTtl: ASPECTS_CACHE_TTL_SECONDS
          });
        } catch (_) {
          // Fail-open on KV write failure
        }
      }

      return ok(responseBody);
    } catch (e) {
      const status = e?.isTimeout ? 504 : (e?.statusCode || 502);
      return err(e?.message || 'Failed to fetch eBay item aspects.', status);
    }
  });
}
