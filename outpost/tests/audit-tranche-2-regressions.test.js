import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getItemFloorMetrics, formatOfferDropdownLabel } from '../src/utils/pricingMetrics.js';
import { formatEvidenceEntries } from '../src/utils/attentionHelpers.js';
import {
  formatCurrencyInput,
  formatDecimalInput,
  sanitizeNumericInputDisplay
} from '../src/utils/formulaPreview.js';
import { buildFormFromItem, buildItemPayloadFromForm } from '../src/utils/itemFormMapper.js';
import {
  isOrderCancelled,
  isOrderCancelPending,
  isOrderFulfilled,
  formatShippingServiceLabel,
  formatFulfillmentStatusLabel,
  formatCancelStateLabel,
  formatCarrierLabel,
  formatCaseTypeLabel,
  formatCaseStatusLabel,
  formatCaseSourceLabel,
  formatCaseReasonLabel,
  formatCaseBadgeLabel,
  formatCapabilityStatusLabel,
  getOrderStatusPresentation
} from '../src/utils/orderFormatting.js';
import {
  hydrateMarketPricingTitle,
  getAttentionQueue
} from '../functions/utils/attentionEngine.js';
import { computeTaxLedgerRow, summarizeTaxLedger } from '../src/utils/taxLedgerMath.js';
import { buildEbayImageFallbackUrls } from '../src/utils/imageFallback.js';
import {
  filterCompOutliers,
  dedupeCompEntries,
  dedupeCompValues,
  parseBrowseSummaryItems,
  adaptSnapshotToLegacyCompsResponse,
  evaluatePricingGuidance,
  formatAutoFetchCompsBanner
} from '../functions/utils/pricingComps.js';
import { computeManualAvg } from '../functions/utils/auction.js';
import { resolveListingStartYMD, getPacificYMD, formatIsoDate } from '../functions/api/ebay/analytics.js';
import { isActionableMarketAlert } from '../functions/api/market-alerts.js';
import {
  canonicalizeDashboardAuthenticator,
  aggregateDashboardAuthenticators,
  aggregateDashboardAttributionAuth,
  normalizeDashboardCategories
} from '../functions/api/dashboard.js';
import { computeCompsSummary } from '../src/utils/ebayEnrichment.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

describe('MUSE Audit Tranche 2 Regressions (#5, #6, #7, #8, #10, #13, #14)', () => {
  describe('#5 Price / Landed / Floor consistency', () => {
    it('returns identical breakEvenFloor and landedCost from single canonical helper', () => {
      const baseItem = {
        id: 'itm-t2-5',
        sku: 'OP-T2-0005',
        item_name: 'Signed Baseball',
        current_list_price: 89.99,
        true_total_cost: 30.00,
        buyer_shipping_cost: 6.95,
        est_shipping_cost: 6.95,
        platform_fee_pct: 0.136,
        platform_flat_fee: 0.40,
        ebay_promoted_rate: 0.02
      };

      const m = getItemFloorMetrics(baseItem);
      assert.equal(m.listPrice, 89.99);
      assert.equal(m.landedCost, 30.00);
      assert.equal(m.buyerTotalPrice, 96.94);
      assert.ok(m.breakEvenFloor > 0);
      assert.equal(m.breakEven, m.breakEvenFloor);
      assert.equal(m.hasManualFloorOverride, false);

      // Bundle children cost rolls into landedCost cleanly even when only bundle_landed_cost is present
      const bundled = getItemFloorMetrics({ ...baseItem, bundle_landed_cost: 42.50 });
      assert.equal(bundled.landedCost, 42.50);

      // Manual floor_price override stays consistent across callers
      const overridden = getItemFloorMetrics({ ...baseItem, floor_price: 55.00 });
      assert.equal(overridden.breakEvenFloor, 55.00);
      assert.equal(overridden.hasManualFloorOverride, true);
    });

    it('separates List Price and Floor Price in Offers dropdown label and never mixes floor under List', () => {
      const label = formatOfferDropdownLabel({
        sku: 'OP-100',
        item_name: 'Autographed Helmet',
        current_list_price: 120.00,
        true_total_cost: 45.00,
        est_shipping_cost: 9.95,
        platform_fee_pct: 0.136,
        platform_flat_fee: 0.40,
        floor_price: 68.50
      });
      assert.ok(label.includes('List: $120.00'));
      assert.ok(label.includes('Floor: $68.50'));
      assert.ok(!label.includes('List: $68.50'));

      const unpriced = formatOfferDropdownLabel({
        sku: 'OP-101',
        item_name: 'Unpriced Card',
        current_list_price: null,
        true_total_cost: 20.00,
        floor_price: 30.00
      });
      assert.ok(unpriced.includes('List: Unpriced'));
      assert.ok(unpriced.includes('Floor: $30.00'));
    });

    it('distinguishes list price, buyer total, and landed COGS in pricing guidance and Attention evidence', () => {
      const g = evaluatePricingGuidance({
        item: {
          current_list_price: 80.00,
          buyer_shipping_cost: 6.95,
          true_total_cost: 25.00,
          est_shipping_cost: 6.95,
          platform_fee_pct: 0.136,
          platform_flat_fee: 0.40
        },
        activeSnapshot: {
          id: 'snap-1',
          status: 'success',
          valid_count: 6,
          median_landed: 55.00,
          fetched_at: new Date().toISOString()
        }
      });
      assert.equal(g.item_price, 80.00);
      assert.equal(g.buyer_total_price, 86.95);
      assert.equal(g.landed_cost, 25.00);

      const entries = formatEvidenceEntries({
        price: 80,
        buyer_total_price: 86.95,
        item_landed: 86.95,
        landed_cost: 25,
        floor: 38.5
      });
      const keys = entries.map(e => e.key);
      assert.ok(!keys.includes('item_landed'), 'raw item_landed key should be hidden in favor of explicit labels');
      assert.equal(entries.find(e => e.key === 'price')?.label, 'List Price');
      assert.equal(entries.find(e => e.key === 'landed_cost')?.label, 'Landed Cost (COGS)');
      assert.equal(entries.find(e => e.key === 'buyer_total_price')?.label, 'Buyer Total (List + Ship)');
    });

    it('#5b hydrates stale legacy Attention "Priced at" titles on read without D1 writes', async () => {
      const ariRow = {
        rule: 'price_above_market',
        title: 'OP-ARI: Priced at $44.99 vs $29.99 market (+50%)'
      };
      assert.equal(
        hydrateMarketPricingTitle(ariRow, { mode: 'per_item', price: 39.00, item_landed: 44.99 }),
        'OP-ARI: Priced at $39.00 vs $29.99 market (+50%)'
      );

      // Falls back to linked auction_items.current_list_price when evidence.price is missing or matches item_landed
      const coldplayRow = {
        rule: 'price_below_market',
        title: 'OP-CP: Priced at $74.94 vs $105.00 market (-28%)'
      };
      assert.equal(
        hydrateMarketPricingTitle(coldplayRow, { mode: 'per_item', price: 74.94, item_landed: 74.94 }, { current_list_price: 68.95 }),
        'OP-CP: Priced at $68.95 vs $105.00 market (-28%)'
      );

      // Grouped titles remain unchanged
      const grouped = {
        rule: 'price_above_market',
        title: '4 Listed item(s) priced above market comps (>+25%)'
      };
      assert.equal(
        hydrateMarketPricingTitle(grouped, { grouped: true, mode: 'grouped' }, { current_list_price: 10 }),
        grouped.title
      );

      // Verify getAttentionQueue stays strictly read-only while returning hydrated titles
      const executedSql = [];
      const mockDb = {
        prepare(sql) {
          executedSql.push(sql);
          return {
            bind() {
              return {
                _sql: sql,
                async all() { return { results: [] }; },
                async first() { return null; }
              };
            }
          };
        },
        async batch(stmts) {
          return stmts.map(s => {
            if (s._sql.includes('FROM attention_items')) {
              return {
                results: [
                  {
                    id: 'att-ari',
                    rule: 'price_above_market',
                    severity: 'info',
                    status: 'open',
                    item_id: 'itm-ari',
                    title: 'OP-ARI: Priced at $44.99 vs $29.99 market (+50%)',
                    evidence_json: JSON.stringify({ mode: 'per_item', price: 39.00, item_landed: 44.99, benchmark: 29.99 }),
                    first_seen_at: '2026-12-20 10:00:00',
                    last_seen_at: '2026-12-25 10:00:00'
                  },
                  {
                    id: 'att-cp',
                    rule: 'price_below_market',
                    severity: 'info',
                    status: 'open',
                    item_id: 'itm-cp',
                    title: 'OP-CP: Priced at $74.94 vs $105.00 market (-28%)',
                    evidence_json: JSON.stringify({ mode: 'per_item', price: 74.94, item_landed: 74.94, benchmark: 105.00 }),
                    first_seen_at: '2026-12-20 10:00:00',
                    last_seen_at: '2026-12-25 10:00:00'
                  }
                ]
              };
            }
            if (s._sql.includes('FROM auction_items')) {
              return {
                results: [
                  { id: 'itm-ari', sku: 'OP-ARI', item_name: 'Ari Lehman', current_list_price: 39.00 },
                  { id: 'itm-cp', sku: 'OP-CP', item_name: 'Coldplay', current_list_price: 68.95 }
                ]
              };
            }
            return { results: [] };
          });
        }
      };

      const queue = await getAttentionQueue(mockDb, 'u-test', { status: 'open' });
      assert.equal(queue.store_reports.find(x => x.id === 'att-ari')?.title, 'OP-ARI: Priced at $39.00 vs $29.99 market (+50%)');
      assert.equal(queue.store_reports.find(x => x.id === 'att-cp')?.title, 'OP-CP: Priced at $68.95 vs $105.00 market (-28%)');
      assert.equal(queue.store_reports.find(x => x.id === 'att-cp')?.evidence?.price, 68.95);
      for (const sql of executedSql) {
        assert.equal(/^\s*(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)\b/i.test(sql), false, `getAttentionQueue must be read-only: ${sql}`);
      }
    });
  });

  describe('#6 Performance pre-listing traffic', () => {
    it('resolves listing start date from date_listed with created_at fallback', () => {
      assert.equal(resolveListingStartYMD({ date_listed: '2026-12-20', created_at: '2026-12-01T10:00:00Z' }), '20261220');
      assert.equal(resolveListingStartYMD({ date_listed: '', created_at: '2026-12-15T12:30:00Z' }), '20261215');
      assert.equal(resolveListingStartYMD({ date_listed: null, created_at: null }), null);
      assert.equal(formatIsoDate(getPacificYMD(1)).length, 10);
    });
  });

  describe('#7 Shipping/Orders state errors and raw enums', () => {
    it('never shows negative Ship in -Xh countdowns on cancelled orders', () => {
      const cancelled = {
        cancel_state: 'CANCELED',
        order_fulfillment_status: 'NOT_STARTED',
        hours_until_ship_by: -18.5,
        is_overdue: false
      };
      assert.equal(isOrderCancelled(cancelled), true);
      const pres = getOrderStatusPresentation(cancelled);
      assert.equal(pres.label, 'Cancelled');
      assert.equal(pres.showShipBy, false);
      assert.ok(!pres.label.includes('Ship in'));
      assert.ok(!pres.label.includes('-'));
    });

    it('never shows future Ship by deadlines on fulfilled orders', () => {
      const fulfilled = {
        cancel_state: 'NONE_REQUESTED',
        order_fulfillment_status: 'FULFILLED',
        hours_until_ship_by: 48,
        is_overdue: false
      };
      assert.equal(isOrderFulfilled(fulfilled), true);
      const pres = getOrderStatusPresentation(fulfilled);
      assert.equal(pres.label, 'Shipped');
      assert.equal(pres.showShipBy, false);
    });

    it('handles cancel-pending and active due-soon/overdue states properly', () => {
      assert.equal(isOrderCancelPending({ cancel_state: 'IN_PROGRESS' }), true);
      assert.equal(getOrderStatusPresentation({ cancel_state: 'IN_PROGRESS', hours_until_ship_by: -3 }).showShipBy, false);
      assert.equal(getOrderStatusPresentation({ order_fulfillment_status: 'NOT_STARTED', hours_until_ship_by: 5.5 }).label, 'Ship in 5.5h');
      assert.equal(getOrderStatusPresentation({ order_fulfillment_status: 'NOT_STARTED', hours_until_ship_by: -4, is_overdue: true }).label, 'Overdue (4h)');
    });

    it('maps raw eBay shipping, status, carrier, and case enums to human-readable labels', () => {
      assert.equal(formatShippingServiceLabel('ShippingMethodStandard'), 'Standard Shipping');
      assert.equal(formatShippingServiceLabel('USPSParcel'), 'USPS Ground / Parcel');
      assert.equal(formatShippingServiceLabel('USPSGroundAdvantage'), 'USPS Ground Advantage');
      assert.equal(formatShippingServiceLabel('UPSGround'), 'UPS Ground');
      assert.equal(formatShippingServiceLabel('FedExHomeDelivery'), 'FedEx Home Delivery');
      assert.equal(formatFulfillmentStatusLabel('NOT_STARTED'), 'Awaiting Shipment');
      assert.equal(formatFulfillmentStatusLabel('FULFILLED'), 'Shipped');
      assert.equal(formatCancelStateLabel('NONE_REQUESTED'), null);
      assert.equal(formatCancelStateLabel('CANCELED'), 'Cancelled');
      assert.equal(formatCarrierLabel('FEDEX'), 'FedEx');
      assert.equal(formatCaseTypeLabel('cancellation'), 'Cancellation');
      assert.equal(formatCaseStatusLabel('CLOSED'), 'Closed');
      assert.equal(formatCaseSourceLabel('FULFILLMENT_CANCEL'), 'Order update');
    });

    it('#7b formats compound colon-delimited statuses, reason codes, and generic enum fallbacks', () => {
      assert.equal(formatCaseBadgeLabel('CANCELLATION:CANCELED', ''), 'Cancellation: Cancelled');
      assert.equal(formatCaseBadgeLabel('cancellation', 'CANCELED'), 'Cancellation: Cancelled');
      assert.equal(formatCaseBadgeLabel('RETURN:READY FOR SHIPPING', ''), 'Return: Ready for Shipping');
      assert.equal(formatCaseBadgeLabel('RETURN', 'READY_FOR_SHIPPING'), 'Return: Ready for Shipping');
      assert.equal(formatCaseReasonLabel('BUYER_ASKED_CANCEL'), 'Buyer Asked to Cancel');
      assert.equal(formatCaseReasonLabel('ORDER_PLACED_BY_MISTAKE'), 'Order Placed by Mistake');
      assert.equal(formatCaseReasonLabel('CUSTOM_EBAY_REASON:PENDING_REVIEW'), 'Custom eBay Reason: Pending Review');
      assert.equal(formatCaseReasonLabel('Customer wrote a note about the box'), 'Customer wrote a note about the box');
      assert.equal(formatCapabilityStatusLabel('unavailable_scope_or_app_approval'), 'Available after updating eBay permissions');

      const tabSrc = fs.readFileSync(path.join(ROOT, 'src/components/operations/ReturnsCasesTab.jsx'), 'utf8');
      assert.equal(tabSrc.includes('border uppercase'), false, 'ReturnsCasesTab badge must not force CSS uppercase');
      assert.ok(tabSrc.includes('formatCaseBadgeLabel('));
      assert.ok(tabSrc.includes('formatCaseReasonLabel('));
    });
  });

  describe('#8 Dashboard alerts, aging reconciliation, categories, auth mix', () => {
    it('suppresses PENDING_SALE_MATCH, 0% change, and $0.00 New Avg alerts', () => {
      assert.equal(isActionableMarketAlert({ alert_type: 'PENDING_SALE_MATCH', old_value: 50, new_value: 0, percentage_change: 0 }), false);
      assert.equal(isActionableMarketAlert({ alert_type: 'DROP', old_value: 50, new_value: 0, percentage_change: -1 }), false);
      assert.equal(isActionableMarketAlert({ alert_type: 'DROP', old_value: 50, new_value: 50, percentage_change: 0 }), false);
      assert.equal(isActionableMarketAlert({ alert_type: 'DROP', old_value: 50, new_value: 35, percentage_change: -0.3 }), true);
      assert.equal(isActionableMarketAlert({ alert_type: 'SPIKE', old_value: 50, new_value: 75, percentage_change: 0.5 }), true);
    });

    it('excludes blank-name $0.00 category buckets and merges trimmed duplicates', () => {
      const result = normalizeDashboardCategories([
        { category: '', item_count: 2, active_count: 0, capital_tied_up: 0, sold_count: 2 },
        { category: null, item_count: 1, active_count: 1, capital_tied_up: 0, sold_count: 0 },
        { category: 'Jersey', item_count: 3, active_count: 3, capital_tied_up: 120.00, sold_count: 0 },
        { category: ' Jersey ', item_count: 1, active_count: 1, capital_tied_up: 30.00, sold_count: 0 },
        { category: 'Old Sold Cat', item_count: 2, active_count: 0, capital_tied_up: 0, sold_count: 2 }
      ]);
      assert.equal(result.length, 1);
      assert.equal(result[0].category, 'Jersey');
      assert.equal(result[0].item_count, 4);
      assert.equal(result[0].capital_tied_up, 150.00);
    });

    it('canonicalizes Uncertified/Raw and merges JSA + James Spence duplicates', () => {
      assert.equal(canonicalizeDashboardAuthenticator(null), 'Uncertified / Raw');
      assert.equal(canonicalizeDashboardAuthenticator(''), 'Uncertified / Raw');
      assert.equal(canonicalizeDashboardAuthenticator('Raw'), 'Uncertified / Raw');
      assert.equal(canonicalizeDashboardAuthenticator('Uncertified'), 'Uncertified / Raw');
      assert.equal(canonicalizeDashboardAuthenticator('Uncertified/Raw'), 'Uncertified / Raw');
      assert.equal(canonicalizeDashboardAuthenticator('James Spence'), 'JSA');
      assert.equal(canonicalizeDashboardAuthenticator('James Spence Authentication (JSA)'), 'JSA');
      assert.equal(canonicalizeDashboardAuthenticator('JSA #WP12345'), 'JSA');

      const merged = aggregateDashboardAuthenticators([
        { authenticator: 'JSA', count: 5, capital_tied_up: 200 },
        { authenticator: 'James Spence', count: 2, capital_tied_up: 80 },
        { authenticator: null, count: 3, capital_tied_up: 50 },
        { authenticator: 'Uncertified / Raw', count: 4, capital_tied_up: 60 },
        { authenticator: 'Raw', count: 1, capital_tied_up: 10 }
      ]);
      assert.equal(merged.length, 2);
      const rawBucket = merged.find(x => x.authenticator === 'Uncertified / Raw');
      const jsaBucket = merged.find(x => x.authenticator === 'JSA');
      assert.equal(rawBucket.count, 8);
      assert.equal(rawBucket.capital_tied_up, 120);
      assert.equal(jsaBucket.count, 7);
      assert.equal(jsaBucket.capital_tied_up, 280);

      const attr = aggregateDashboardAttributionAuth([
        { label: 'JSA', item_count: 2, sold_count: 1, net_profit: 30, sold_cost: 20, avg_days_to_sell: 10 },
        { label: 'James Spence Authentication', item_count: 2, sold_count: 1, net_profit: 50, sold_cost: 30, avg_days_to_sell: 20 }
      ]);
      assert.equal(attr.length, 1);
      assert.equal(attr[0].label, 'JSA');
      assert.equal(attr[0].item_count, 4);
      assert.equal(attr[0].sold_count, 2);
      assert.equal(attr[0].net_profit, 80);
      assert.equal(attr[0].avg_days_to_sell, 15);
    });
  });

  describe('#10 Tax ledger math presentation', () => {
    it('foots Gross + Ship Collected - COGS - Fees - Ship Cost = Net Gain and flags $0 COGS', () => {
      const sales = [
        {
          id: 's1',
          gross_sale_price: 70.00,
          buyer_shipping_paid: 6.95,
          true_total_cost: 1.00,
          platform_fees_amt: 11.86,
          promoted_listing_fee: 2.53,
          actual_shipping_cost: 6.82
        },
        {
          id: 's2',
          gross_sale_price: 40.00,
          buyer_shipping_paid: 0,
          true_total_cost: 0,
          platform_fees_amt: 5.84,
          promoted_listing_fee: 0,
          actual_shipping_cost: 5.00
        }
      ];

      const r1 = computeTaxLedgerRow(sales[0]);
      assert.equal(r1.netGain, 54.74);
      assert.equal(r1.missingCogs, false);
      assert.equal(Math.round((r1.gross + r1.shippingCollected - r1.cogs - r1.fees - r1.shipCost) * 100) / 100, r1.netGain);

      const r2 = computeTaxLedgerRow(sales[1]);
      assert.equal(r2.netGain, 29.16);
      assert.equal(r2.missingCogs, true);

      const totals = summarizeTaxLedger(sales);
      assert.equal(totals.missingCogsCount, 1);
      assert.equal(
        Math.round((totals.gross + totals.shippingCollected - totals.cogs - totals.fees - totals.shipCost) * 100) / 100,
        totals.netGain
      );
    });
  });

  describe('#13 Float leakage in numeric inputs', () => {
    it('rounds IEEE-754 floats cleanly to 2 decimal places on load, display, and save', () => {
      assert.equal(formatCurrencyInput(34.83000183105469), '34.83');
      assert.equal(formatDecimalInput(12.34000015258789, 2), '12.34');
      assert.equal(sanitizeNumericInputDisplay('34.83000183105469', 2, true), '34.83');
      assert.equal(sanitizeNumericInputDisplay('34.', 2, true), '34.');
      assert.equal(sanitizeNumericInputDisplay('34.8', 2, true), '34.8');

      const form = buildFormFromItem({
        item_name: 'Float Test Item',
        unit_price: 34.83000183105469,
        true_total_cost: 41.29999923706055,
        current_list_price: 89.98999786376953,
        etv: 19.989999771118164,
        tax_cost: 4.399999618530273,
        weight_oz: 16.250001907348633,
        addon_framing_cost: 25.000001907348633
      });
      assert.equal(form.unit_price, '34.83');
      assert.equal(form.true_total_cost, '41.30');
      assert.equal(form.current_list_price, '89.99');
      assert.equal(form.etv, '19.99');
      assert.equal(form.tax_cost, '4.40');
      assert.equal(form.weight_oz, '16.25');
      assert.equal(form.addon_framing_cost, '25.00');

      const payload = buildItemPayloadFromForm({
        ...form,
        current_list_price: '89.98999786376953',
        etv: '19.989999771118164'
      });
      assert.equal(payload.current_list_price, 89.99);
      assert.equal(payload.etv, 19.99);
    });
  });

  describe('#14 Snapshot photo fallbacks, comp deduplication, and preview median', () => {
    it('builds ordered fallback URLs for i.ebayimg.com EPS snapshots', () => {
      const urls = buildEbayImageFallbackUrls('https://i.ebayimg.com/images/g/abc123XYZ/s-l1600.jpg');
      assert.deepEqual(urls, [
        'https://i.ebayimg.com/images/g/abc123XYZ/s-l1600.jpg',
        'https://i.ebayimg.com/images/g/abc123XYZ/s-l1600.webp',
        'https://i.ebayimg.com/images/g/abc123XYZ/s-l500.jpg',
        'https://i.ebayimg.com/images/g/abc123XYZ/s-l500.webp'
      ]);
      assert.deepEqual(buildEbayImageFallbackUrls(''), []);
    });

    it('keeps dedupe: false by default in filterCompOutliers while deduplicating legacy 3-slot manual comps', () => {
      // Distinct listings that legitimately sell at the same price stay preserved by default
      const defaultRes = filterCompOutliers([50, 50, 80]);
      assert.equal(defaultRes.validValues.length, 3);
      assert.equal(defaultRes.avg, 60);
      assert.equal(defaultRes.median, 50);

      // Legacy 3-slot manual/saved comps pass { dedupe: true }
      const dedupedRes = filterCompOutliers([50, 50, 80], { dedupe: true });
      assert.deepEqual(dedupedRes.validValues, [50, 80]);
      assert.equal(dedupedRes.duplicateCount, 1);
      assert.deepEqual(dedupedRes.duplicateValues, [50]);
      assert.equal(dedupedRes.avg, 65);
      assert.equal(computeManualAvg(50, 50, 80), 65);
      assert.deepEqual(dedupeCompValues([25.00, 25.00, 40.00]), [25, 40]);

      // Default dedupe: false keeps duplicateValues empty
      assert.deepEqual(defaultRes.duplicateValues, []);

      // #14b Simpsons ($64.95 duplicate -> $62.47 avg) and Xavier Watts ($143.96 duplicate -> $99.48 avg)
      const simpsons = filterCompOutliers([64.95, 64.95, 59.99], { dedupe: true });
      assert.deepEqual(simpsons.duplicateValues, [64.95]);
      assert.equal(simpsons.duplicateCount, 1);
      assert.equal(simpsons.avg, 62.47);

      const xavier = filterCompOutliers([143.96, 143.96, 55.00], { dedupe: true });
      assert.deepEqual(xavier.duplicateValues, [143.96]);
      assert.equal(xavier.duplicateCount, 1);
      assert.equal(xavier.avg, 99.48);

      const editCompsSrc = fs.readFileSync(path.join(ROOT, 'src/components/edit/EditTabComps.jsx'), 'utf8');
      const pricingCardSrc = fs.readFileSync(path.join(ROOT, 'src/components/inventory/PricingCard.jsx'), 'utf8');
      assert.ok(editCompsSrc.includes('Duplicate excluded from avg:'));
      assert.ok(pricingCardSrc.includes('Duplicate excluded from avg:'));
    });

    it('deduplicates structured Browse listings by ID/title+price and never repeats slots for 1-2 comps', () => {
      const parsed = parseBrowseSummaryItems([
        { legacyItemId: '111', title: 'Ken Griffey Signed Ball', price: { value: '50.00', currency: 'USD' }, shippingOptions: [{ shippingCost: { value: '0' } }] },
        { legacyItemId: '111', title: 'Ken Griffey Signed Ball', price: { value: '50.00', currency: 'USD' }, shippingOptions: [{ shippingCost: { value: '0' } }] },
        { legacyItemId: '222', title: 'Ken Griffey Signed Ball', price: { value: '50.00', currency: 'USD' }, shippingOptions: [{ shippingCost: { value: '0' } }] },
        { legacyItemId: '333', title: 'Ken Griffey Signed Baseball JSA', price: { value: '70.00', currency: 'USD' }, shippingOptions: [{ shippingCost: { value: '0' } }] }
      ], { query: 'Ken Griffey Signed' });

      assert.equal(parsed.stats.valid_count, 2);
      assert.equal(parsed.entries.filter(e => e.exclusion_reason === 'duplicate').length, 2);

      const dedupedEntries = dedupeCompEntries([
        { ebay_item_id: '10', title: 'Item A', landed_cost: 40 },
        { ebay_item_id: '10', title: 'Item A', landed_cost: 40 },
        { ebay_item_id: '11', title: 'Item B', landed_cost: 40 }
      ]);
      assert.equal(dedupedEntries.length, 2);

      const oneCompLegacy = adaptSnapshotToLegacyCompsResponse({
        query: 'test',
        entries: [{ source: 'ebay_browse', is_valid: 1, comp_title: 'Only Comp', list_price: 55, landed_cost: 55, ebay_item_id: '999' }],
        soldComps: []
      });
      assert.equal(oneCompLegacy.active_comp_1, 55);
      assert.equal(oneCompLegacy.active_comp_2, null);
      assert.equal(oneCompLegacy.active_comp_3, null);

      const summary = computeCompsSummary({
        sold_comps: [
          { ebay_item_id: 's1', title: 'Ball', price: 60 },
          { ebay_item_id: 's1', title: 'Ball', price: 60 },
          { ebay_item_id: 's2', title: 'Ball Signed', price: 80 }
        ]
      });
      assert.equal(summary.soldAvg, 70);
      assert.equal(summary.median, 70);
    });

    it('shows both Avg and Median in Auto-Fetch comps preview banner', () => {
      const soldBanner = formatAutoFetchCompsBanner({
        sold_count: 3,
        active_count: 5,
        sold_avg: 65.5,
        median: 60.0
      });
      assert.ok(soldBanner.includes('Avg: $65.50'));
      assert.ok(soldBanner.includes('Median: $60.00'));

      const activeBanner = formatAutoFetchCompsBanner({
        sold_count: 0,
        active_count: 4,
        active_avg: 48.25,
        median: 45.0
      });
      assert.ok(activeBanner.includes('Avg: $48.25'));
      assert.ok(activeBanner.includes('Median: $45.00'));
    });
  });

  describe('Hygiene: zero em dashes across Tranche 2 files', () => {
    it('contains zero U+2014 em dashes in new and touched files', () => {
      const checkFiles = [
        'src/utils/orderFormatting.js',
        'src/utils/taxLedgerMath.js',
        'src/utils/imageFallback.js',
        'src/utils/pricingMetrics.js',
        'src/utils/attentionHelpers.js',
        'src/utils/formulaPreview.js',
        'src/utils/itemFormMapper.js',
        'src/components/operations/OffersWatchlistTab.jsx',
        'src/components/operations/ShippingQueueTab.jsx',
        'src/components/operations/ReturnsCasesTab.jsx',
        'src/components/dashboard/MarketAlertsPanel.jsx',
        'src/components/TaxReportModal.jsx',
        'src/components/photos/PhotoVerificationPanel.jsx',
        'functions/api/market-alerts.js',
        'functions/api/dashboard.js',
        'functions/api/reports/tax.js',
        'functions/api/ebay/analytics.js',
        'functions/utils/ebayOperations.js'
      ];
      for (const rel of checkFiles) {
        const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        assert.equal(text.includes('\u2014'), false, `${rel} must not contain U+2014 em dash`);
      }
    });
  });
});
