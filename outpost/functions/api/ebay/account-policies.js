import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  fetchWithTimeout,
  getEbayApiBase,
  getEbayUserToken
} from './tokenHelper.js';

const ACCOUNT_POLICIES_CACHE_TTL_SECONDS = 3600; // 1 hour

function normalizeFulfillmentPolicy(p) {
  const domOpt = (p.shippingOptions || []).find(o => o.optionType === 'DOMESTIC') || p.shippingOptions?.[0];
  const svc = domOpt?.shippingServices?.[0] || null;
  const freeShipping = Boolean(svc?.freeShipping === true);
  const rawCost = svc?.shippingCost?.value != null ? parseFloat(svc.shippingCost.value) : null;
  const handlingDays = p.handlingTime?.value != null ? Number(p.handlingTime.value) : null;
  const isDefault = (p.categoryTypes || []).some(c => c.default === true);
  const serviceName = svc?.shippingServiceCode || '';

  const costText = freeShipping
    ? 'Free shipping'
    : (Number.isFinite(rawCost) ? `$${rawCost.toFixed(2)} shipping` : 'Standard shipping');
  const handlingText = Number.isFinite(handlingDays)
    ? `ships within ${handlingDays} business ${handlingDays === 1 ? 'day' : 'days'}`
    : 'ships promptly';

  return {
    id: p.fulfillmentPolicyId || '',
    name: p.name || 'Fulfillment Policy',
    handling_time_days: Number.isFinite(handlingDays) ? handlingDays : null,
    is_default: isDefault,
    free_shipping: freeShipping,
    shipping_cost: Number.isFinite(rawCost) ? rawCost : (freeShipping ? 0 : null),
    service_name: serviceName,
    cost_type: domOpt?.costType || null,
    summary: `${p.name || 'Shipping'} (${costText}, ${handlingText})`
  };
}

function normalizeReturnPolicy(p) {
  const returnsAccepted = Boolean(p.returnsAccepted);
  const periodDays = p.returnPeriod?.value != null ? Number(p.returnPeriod.value) : null;
  const payer = p.returnShippingCostPayer || '';
  const refundMethod = p.refundMethod || '';
  const isDefault = (p.categoryTypes || []).some(c => c.default === true);

  let summary;
  if (!returnsAccepted) {
    summary = `${p.name || 'Returns'}: No returns accepted`;
  } else {
    const daysText = Number.isFinite(periodDays) ? `${periodDays}-Day Returns` : 'Returns accepted';
    const payerText = payer ? ` (return shipping paid by ${payer.toLowerCase()})` : '';
    summary = `${daysText} accepted${payerText}`;
  }

  return {
    id: p.returnPolicyId || '',
    name: p.name || 'Return Policy',
    returns_accepted: returnsAccepted,
    return_period_days: Number.isFinite(periodDays) ? periodDays : null,
    shipping_cost_payer: payer,
    refund_method: refundMethod,
    is_default: isDefault,
    summary
  };
}

function normalizePaymentPolicy(p) {
  return {
    id: p.paymentPolicyId || '',
    name: p.name || 'Payment Policy',
    immediate_pay: Boolean(p.immediatePay),
    is_default: (p.categoryTypes || []).some(c => c.default === true)
  };
}

/**
 * GET /api/ebay/account-policies
 *
 * Fetches the authenticated seller's eBay Account API Business Policies
 * (fulfillment, return, and payment policies) for EBAY_US using `sell.account.readonly`.
 * Gracefully handles accounts not opted into Business Policies (`opted_in: false`)
 * and caches results per user in RATE_LIMIT_KV (`ebay_account_policies:v1:<userId>`)
 * with fail-open KV handling.
 */
export async function onRequestGet(context) {
  const { request, env } = context;

  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    const url = new URL(request.url);
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
    const cacheKey = `ebay_account_policies:v1:${auth.userId}`;

    if (!force && env?.RATE_LIMIT_KV) {
      try {
        const cached = await env.RATE_LIMIT_KV.get(cacheKey, { type: 'json' });
        if (cached && cached.success) {
          return ok({ ...cached, cached: true });
        }
      } catch (_) {
        // Fail-open on KV read failure
      }
    }

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, auth.userId);
    } catch (tokenErr) {
      const status = tokenErr?.statusCode || 401;
      return err(tokenErr?.message || 'eBay account not connected.', status);
    }

    const restBase = getEbayApiBase(env);
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    };

    try {
      const [fulfillRes, returnRes, paymentRes] = await Promise.allSettled([
        fetchWithTimeout(`${restBase}/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US`, { headers }, 15000),
        fetchWithTimeout(`${restBase}/sell/account/v1/return_policy?marketplace_id=EBAY_US`, { headers }, 15000),
        fetchWithTimeout(`${restBase}/sell/account/v1/payment_policy?marketplace_id=EBAY_US`, { headers }, 15000)
      ]);

      const settledList = [fulfillRes, returnRes, paymentRes];
      for (const s of settledList) {
        if (s.status === 'rejected' && (s.reason?.isTimeout || s.reason?.statusCode === 504)) {
          return err(s.reason?.message || 'eBay Account API timed out.', 504);
        }
        if (s.status === 'fulfilled' && s.value?.status === 429) {
          return err('eBay Account API rate limit exceeded. Please try again shortly.', 429);
        }
      }

      const parseSettled = async (settled) => {
        if (settled.status !== 'fulfilled') return { ok: false, status: 502, data: null, errorText: '' };
        const res = settled.value;
        const text = await res.text().catch(() => '');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (_) {}
        return { ok: res.ok, status: res.status, data, errorText: text };
      };

      const [fParsed, rParsed, pParsed] = await Promise.all([
        parseSettled(fulfillRes),
        parseSettled(returnRes),
        parseSettled(paymentRes)
      ]);

      // Check for eBay "User is not eligible / opted in for Business Policies" (errorId 20403 / status 400)
      const combinedErr = `${fParsed.errorText} ${rParsed.errorText} ${pParsed.errorText}`;
      const notOptedIn =
        /not opted in|not eligible for business polic|20403/i.test(combinedErr) ||
        (fParsed.status === 400 && rParsed.status === 400);

      const excludeMotors = (arr) => {
        const list = Array.isArray(arr) ? arr : [];
        const nonMotors = list.filter(p => !(p.categoryTypes || []).every(c => c.name === 'MOTORS_VEHICLES'));
        return nonMotors.length > 0 ? nonMotors : list;
      };

      const fulfillmentPolicies = excludeMotors(fParsed.data?.fulfillmentPolicies).map(normalizeFulfillmentPolicy);
      const returnPolicies = excludeMotors(rParsed.data?.returnPolicies).map(normalizeReturnPolicy);
      const paymentPolicies = excludeMotors(pParsed.data?.paymentPolicies).map(normalizePaymentPolicy);

      const optedIn = !notOptedIn && (fulfillmentPolicies.length > 0 || returnPolicies.length > 0);

      const defaultFulfill = fulfillmentPolicies.find(p => p.is_default) || fulfillmentPolicies[0] || null;
      const defaultReturn = returnPolicies.find(p => p.is_default) || returnPolicies[0] || null;

      const recommendedShippingPolicy = defaultFulfill
        ? `Ships via ${defaultFulfill.service_name ? defaultFulfill.service_name.replace(/_/g, ' ') : 'tracked carrier'}${Number.isFinite(defaultFulfill.handling_time_days) ? ` within ${defaultFulfill.handling_time_days} business ${defaultFulfill.handling_time_days === 1 ? 'day' : 'days'}` : ''}. ${defaultFulfill.free_shipping ? 'Free domestic shipping included.' : (defaultFulfill.shipping_cost != null ? `Buyer shipping $${defaultFulfill.shipping_cost.toFixed(2)}.` : '')}`.trim()
        : null;

      const recommendedReturnPolicy = defaultReturn
        ? (defaultReturn.returns_accepted
          ? `${defaultReturn.return_period_days || 30}-Day Returns accepted if item is in original unaltered condition.${defaultReturn.shipping_cost_payer ? ` Return shipping paid by ${defaultReturn.shipping_cost_payer.toLowerCase()}.` : ''}`
          : 'No returns accepted unless item arrives damaged or not as described (eBay Money Back Guarantee applies).')
        : null;

      const responseBody = {
        success: true,
        opted_in: optedIn,
        fulfillment_policies: fulfillmentPolicies,
        return_policies: returnPolicies,
        payment_policies: paymentPolicies,
        recommended_shipping_policy: recommendedShippingPolicy,
        recommended_return_policy: recommendedReturnPolicy,
        cached: false
      };

      if (env?.RATE_LIMIT_KV) {
        try {
          await env.RATE_LIMIT_KV.put(cacheKey, JSON.stringify(responseBody), {
            expirationTtl: ACCOUNT_POLICIES_CACHE_TTL_SECONDS
          });
        } catch (_) {
          // Fail-open on KV write failure
        }
      }

      return ok(responseBody);
    } catch (e) {
      const status = e?.isTimeout ? 504 : (e?.statusCode || 502);
      return err(e?.message || 'Failed to load eBay business policies.', status);
    }
  });
}
