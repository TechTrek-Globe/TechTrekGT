/**
 * functions/utils/offerGraphqlAdapter.js - Tranche 2.1B fail-closed GraphQL Offer API adapter.
 *
 * Production graphqlapi.ebay.com/graphql returned HTTP 400 on schema introspection
 * queries (2026-12-29 probe). Therefore this module intentionally contains zero
 * introspection queries and zero guessed query/mutation field signatures.
 *
 * Every live call fails closed with 0 outbound fetches unless:
 *   1. OFFER_GRAPHQL_SCHEMA_VERIFIED === true (updated only after official field
 *      signatures are verified and fixture-tested), AND
 *   2. env.EBAY_OFFERS_LIVE_GRAPHQL_ENABLED === 'true', AND
 *   3. hasSellOfferScope(scopes) === true.
 *
 * Pure ESM, zero Node-only imports, zero Trading XML, zero Marketplace Insights,
 * zero em dashes.
 */

import { hasSellOfferScope } from './ebayScopes.js';
import { isOffersLiveGraphqlEnabled } from './offerControl.js';

export const OFFER_GRAPHQL_ENDPOINT = 'https://graphqlapi.ebay.com/graphql';
export const OFFER_GRAPHQL_SCHEMA_VERIFIED = false;
export const OFFER_GRAPHQL_GATED_MSG = 'Live buyer offer sync is paused while the store connection is finalized. Showing your saved offers.';

export function canExecuteOfferGraphql(env, scopes) {
  return Boolean(
    OFFER_GRAPHQL_SCHEMA_VERIFIED === true &&
    isOffersLiveGraphqlEnabled(env) &&
    hasSellOfferScope(scopes)
  );
}

/**
 * Fail-closed read adapter for buyer Best Offers.
 * Emits 0 outbound HTTP calls while schema verification or feature flag is off.
 */
export async function executeOfferGraphqlReadAdapter({ env, scopes } = {}) {
  if (!canExecuteOfferGraphql(env, scopes)) {
    return {
      ok: false,
      gated: true,
      outcome: 'disabled',
      code: 'OFFERS_GRAPHQL_GATED',
      graphql_sync_status: 'gated_pending_schema',
      message: OFFER_GRAPHQL_GATED_MSG,
      offers: []
    };
  }
  return {
    ok: false,
    gated: true,
    outcome: 'disabled',
    code: 'OFFERS_GRAPHQL_GATED',
    graphql_sync_status: 'gated_pending_schema',
    message: OFFER_GRAPHQL_GATED_MSG,
    offers: []
  };
}

/**
 * Fail-closed write adapter for accept / counter / decline buyer Best Offers.
 * Emits 0 outbound HTTP calls while schema verification or feature flag is off.
 */
export async function executeOfferGraphqlWriteAdapter({ env, scopes } = {}) {
  if (!canExecuteOfferGraphql(env, scopes)) {
    return {
      ok: false,
      gated: true,
      outcome: 'disabled',
      code: 'OFFERS_GRAPHQL_GATED',
      http_status: 503,
      message: OFFER_GRAPHQL_GATED_MSG
    };
  }
  return {
    ok: false,
    gated: true,
    outcome: 'disabled',
    code: 'OFFERS_GRAPHQL_GATED',
    http_status: 503,
    message: OFFER_GRAPHQL_GATED_MSG
  };
}
