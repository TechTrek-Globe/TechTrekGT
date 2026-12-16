import { requireAuth, withAuth, ok, err } from '../../../utils/guard.js';
import {
  fetchWithTimeout,
  getEbayApiBase,
  resolveEbayPublicReadToken
} from '../tokenHelper.js';

const SUGGEST_CACHE_TTL_SECONDS = 86400; // 24 hours

function normalizeQueryForKey(raw) {
  return String(raw || '')
    .replace(/["'`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function formatCategoryPath(suggestion) {
  const catName = String(suggestion?.category?.categoryName || '').trim();
  const ancestors = Array.isArray(suggestion?.categoryTreeNodeAncestors)
    ? [...suggestion.categoryTreeNodeAncestors]
        .sort((a, b) => Number(b.categoryTreeNodeLevel || 0) - Number(a.categoryTreeNodeLevel || 0))
        .map(a => String(a?.categoryName || '').trim())
        .filter(Boolean)
    : [];
  const reversedAncestors = [...ancestors].reverse();
  const parts = [...reversedAncestors, catName].filter(Boolean);
  return {
    ancestors: reversedAncestors,
    path: parts.join(' > ')
  };
}

/**
 * GET /api/ebay/taxonomy/suggest?q=...
 *
 * Queries eBay Commerce Taxonomy API get_category_suggestions for EBAY_US (category_tree_id=0).
 * Caches normalized suggestions in RATE_LIMIT_KV (`ebay_tax_suggest:v1:<normalized_query>`)
 * with 24h TTL inside fail-open try/catch blocks.
 */
export async function onRequestGet(context) {
  const { request, env } = context;

  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    const url = new URL(request.url);
    const rawQuery = url.searchParams.get('q') || '';
    const treeId = String(url.searchParams.get('category_tree_id') || '0').replace(/[^0-9]/g, '') || '0';
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';

    const cleanQuery = normalizeQueryForKey(rawQuery);
    if (!cleanQuery || cleanQuery.length < 2) {
      return err('Query parameter "q" (at least 2 characters) is required.', 400);
    }

    const normalizedKeyPart = cleanQuery.toLowerCase();
    const cacheKey = treeId === '0'
      ? `ebay_tax_suggest:v1:${normalizedKeyPart}`
      : `ebay_tax_suggest:v1:${treeId}:${normalizedKeyPart}`;

    if (!force && env?.RATE_LIMIT_KV) {
      try {
        const cached = await env.RATE_LIMIT_KV.get(cacheKey, { type: 'json' });
        if (cached && Array.isArray(cached.suggestions)) {
          return ok({ ...cached, cached: true });
        }
      } catch (_) {
        // Fail-open on KV read failure
      }
    }

    try {
      const { token, tokenType } = await resolveEbayPublicReadToken(env, auth.userId);
      const restBase = getEbayApiBase(env);
      const targetUrl = `${restBase}/commerce/taxonomy/v1/category_tree/${encodeURIComponent(treeId)}/get_category_suggestions?q=${encodeURIComponent(cleanQuery)}`;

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
        console.warn(`[taxonomy/suggest] eBay API returned ${res.status}:`, errText.slice(0, 200));
        return err(`eBay category lookup failed (${res.status}).`, res.status >= 400 ? res.status : 502);
      }

      const data = await res.json().catch(() => ({}));
      const rawList = Array.isArray(data?.categorySuggestions) ? data.categorySuggestions : [];
      const suggestions = rawList
        .slice(0, 5)
        .map(s => {
          const cid = String(s?.category?.categoryId || '').trim();
          const cname = String(s?.category?.categoryName || '').trim();
          if (!cid) return null;
          const { ancestors, path } = formatCategoryPath(s);
          return {
            categoryId: cid,
            categoryName: cname,
            categoryTreeNodeLevel: s?.categoryTreeNodeLevel ?? null,
            ancestors,
            path: path || cname
          };
        })
        .filter(Boolean);

      const responseBody = {
        success: true,
        query: cleanQuery,
        category_tree_id: treeId,
        token_type: tokenType,
        suggestions,
        cached: false
      };

      if (env?.RATE_LIMIT_KV) {
        try {
          await env.RATE_LIMIT_KV.put(cacheKey, JSON.stringify(responseBody), {
            expirationTtl: SUGGEST_CACHE_TTL_SECONDS
          });
        } catch (_) {
          // Fail-open on KV write failure
        }
      }

      return ok(responseBody);
    } catch (e) {
      const status = e?.isTimeout ? 504 : (e?.statusCode || 502);
      return err(e?.message || 'Failed to suggest eBay categories.', status);
    }
  });
}
