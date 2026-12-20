import { test, describe } from 'node:test';
import assert from 'node:assert';

import {
  fetchEbayOrderForListing,
  getEbayOrderIdAliases,
  ebayOrderIdsEquivalent
} from '../functions/api/ebay/tokenHelper.js';

describe('[MED-12] eBay Fulfillment API order extraction after Trading XML retirement', () => {
  describe('fetchEbayOrderForListing Fulfillment API order extraction', () => {
    test('extracts order fields from the paginated Sell Fulfillment API fallback', async () => {
      const fulfillmentOrder = {
        orderId: '12-12345-67890',
        legacyOrderId: 'LEGACY-ORDER-999',
        creationDate: '2026-09-22T08:15:00.000Z',
        buyer: { username: 'order_buyer_999' },
        orderPaymentStatus: 'PAID',
        lineItems: [
          {
            legacyItemId: '550000000001',
            itemId: 'v1|550000000001|0',
            lineItemId: '10000000000001',
            sku: 'SKU-ORDERS-99',
            title: 'Matched Item In Fulfillment Scan',
            lineItemCost: { value: '110.00', currency: 'USD' },
            deliveryCost: { shippingCost: { value: '10.00', currency: 'USD' } }
          }
        ]
      };

      const originalFetch = globalThis.fetch;
      let filterRetried = false;
      try {
        globalThis.fetch = async (url) => {
          const urlStr = String(url);
          if (urlStr.includes('/sell/fulfillment/v1/order')) {
            // Reject the first filtered request to exercise the 400 retry path
            if (urlStr.includes('filter=') && !filterRetried) {
              filterRetried = true;
              return new Response(JSON.stringify({
                errors: [{ errorId: 1001, message: 'Invalid filter' }]
              }), { status: 400, headers: { 'Content-Type': 'application/json' } });
            }
            if (urlStr.includes('limit=100')) {
              return new Response(JSON.stringify({ orders: [], total: 1 }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
              });
            }
            return new Response(JSON.stringify({ orders: [fulfillmentOrder], total: 1 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          return new Response('{}', { status: 200 });
        };

        const order = await fetchEbayOrderForListing(
          { EBAY_CLIENT_ID: 'test' },
          'mock-token',
          '550000000001',
          'SKU-ORDERS-99',
          'Matched Item In Fulfillment Scan'
        );

        assert.ok(order);
        assert.strictEqual(order.orderId, '12-12345-67890');
        assert.strictEqual(order.legacyOrderId, 'LEGACY-ORDER-999');
        assert.strictEqual(order.buyerHandle, 'order_buyer_999');
        assert.strictEqual(order.lineItemCost, 110.00);
        assert.strictEqual(order.deliveryCost, 10.00);
        assert.strictEqual(order.saleDate, '2026-09-22');
        assert.strictEqual(order.isExactMatch, true);
        assert.strictEqual(order.source, 'fulfillment_api_paginated');
        assert.strictEqual(filterRetried, true, 'Filtered request should retry on HTTP 400');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('returns null when the Fulfillment API has no matching order', async () => {
      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = async (url) => {
          const urlStr = String(url);
          if (urlStr.includes('/sell/fulfillment/v1/order')) {
            return new Response(JSON.stringify({ orders: [], total: 0 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          return new Response('{}', { status: 200 });
        };

        const order = await fetchEbayOrderForListing(
          { EBAY_CLIENT_ID: 'test' },
          'mock-token',
          '550000000001',
          'SKU-NONE',
          'No Matching Order'
        );
        assert.strictEqual(order, null);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('normalizes legacy, synthetic, and modern eBay order ID aliases', () => {
      assert.ok(getEbayOrderIdAliases('123456789012-sale').includes('123456789012'));
      assert.ok(getEbayOrderIdAliases('123456789012-555').includes('123456789012'));
      assert.ok(ebayOrderIdsEquivalent('12-12345-67890', ' 12-12345-67890 '));
      assert.ok(ebayOrderIdsEquivalent('336679216292-sale', '336679216292'));
      assert.strictEqual(ebayOrderIdsEquivalent('12-12345-67890', '99-99999-99999'), false);
    });
  });
});
