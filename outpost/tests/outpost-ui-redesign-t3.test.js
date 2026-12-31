import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { onRequestPost as syncPreviewPost } from '../functions/api/ebay/sync-preview.js';
import { onRequestPost as syncApplyPost } from '../functions/api/ebay/sync-apply.js';
import { onRequestPost as reviseItemPost } from '../functions/api/ebay/revise-item.js';
import {
  LISTING_SECTIONS,
  formatConditionDisplay,
  mapReconcileFieldToSection,
  resolveSectionSyncStatus,
  selectDefaultOpenSections,
  buildConflictGuidance
} from '../src/utils/listingSections.js';
import { getAttentionSeverityCopy } from '../src/utils/plainEnglishCopy.js';
import { resolveAttentionOpenTarget } from '../src/utils/attentionHelpers.js';
import { ATTENTION_RULES } from '../functions/utils/attentionEngine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));
const auctionSchema = fs.readFileSync(path.join(outpostRoot, 'auction-schema.sql'), 'utf8');

const JWT_SECRET = 'test-jwt-secret-t3-redesign-32-bytes-ok!!!!';
const ENC_KEY = 'test-enc-key-t3-redesign-32-bytes-ok!!!!!!';
const USER_ID = 'usr-t3-simpsons';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';

const SIMPSONS_ITEM_ID = 'item-26111600-0000-4000-8000-00000000pg6l';
const SIMPSONS_SKU = 'OP-261116-PG6L';
const SIMPSONS_LISTING_ID = '336900112233';
const SIMPSONS_OFFER_ID = '426900112233';

const SIMPSONS_ITEM_FIXTURE = {
  id: SIMPSONS_ITEM_ID,
  sku: SIMPSONS_SKU,
  item_name: 'Simpsons Collector Edition Box',
  ebay_listing_id: SIMPSONS_LISTING_ID,
  ebay_offer_id: SIMPSONS_OFFER_ID,
  listing_status: 'Active',
  item_condition: 'LIKE_NEW',
  current_list_price: 49.99,
  floor_price: 38.00,
  landed_cost: 25.00,
  target_margin_pct: 15,
  quantity: 1,
  attributes: JSON.stringify({
    ebay_title: 'Simpsons Collector Edition Box Complete',
    ebay_subtitle: '',
    ebay_description: '<p>Complete collector box in great shape.</p>',
    ebay_aspects: { Franchise: ['The Simpsons'], Type: ['Collectible'] },
    category_id: '261328',
    shipping_policy: 'Standard Shipping',
    return_policy: '30-day returns',
    image_urls: ['https://i.ebayimg.com/images/g/simpsons1.jpg']
  })
};

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  return {
    _raw: db,
    prepare(sql) {
      let boundParams = [];
      return {
        bind(...params) { boundParams = params; return this; },
        async first() { return db.prepare(sql).get(...boundParams) || null; },
        async all() { return { results: db.prepare(sql).all(...boundParams) }; },
        async run() {
          const info = db.prepare(sql).run(...boundParams);
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        }
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  };
}

function jsonRes(body, status = 200) {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makeReq(url, { cookie = '', body = undefined } = {}) {
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe('Outpost UI Redesign T3: Per-Section Listing Builder and Unified Reconcile UI', () => {
  describe('8-section registry and sync-status resolution', () => {
    it('defines all 8 ordered sections and maps reconcile fields accurately', () => {
      assert.equal(LISTING_SECTIONS.length, 8);
      assert.deepEqual(
        LISTING_SECTIONS.map(s => s.title),
        [
          'Title',
          'Subtitle',
          'Description',
          'Item Specifics',
          'Condition',
          'Photos',
          'Price & Offers',
          'Shipping & Returns'
        ]
      );
      assert.equal(mapReconcileFieldToSection('title'), 'title');
      assert.equal(mapReconcileFieldToSection('ebay_subtitle'), 'subtitle');
      assert.equal(mapReconcileFieldToSection('description'), 'description');
      assert.equal(mapReconcileFieldToSection('ebay_aspects'), 'aspects');
      assert.equal(mapReconcileFieldToSection('condition'), 'condition');
      assert.equal(mapReconcileFieldToSection('item_condition'), 'condition');
      assert.equal(mapReconcileFieldToSection('image_urls'), 'photos');
      assert.equal(mapReconcileFieldToSection('current_list_price'), 'price_offers');
      assert.equal(mapReconcileFieldToSection('shipping_policy'), 'shipping_returns');
      assert.equal(mapReconcileFieldToSection('cert_number'), null);
    });

    it('resolves all 6 section statuses (including not_compared) and default open sections cleanly', () => {
      assert.equal(resolveSectionSyncStatus('title', { isLinked: false }), 'draft');
      assert.equal(resolveSectionSyncStatus('title', { isLinked: true }), 'not_compared');
      assert.equal(resolveSectionSyncStatus('title', { isLinked: true, hasLiveComparison: true }), 'in_sync');
      assert.equal(
        resolveSectionSyncStatus('condition', {
          isLinked: true,
          fieldSyncStatus: { condition: 'differs' }
        }),
        'differs'
      );
      assert.equal(
        resolveSectionSyncStatus('description', {
          isLinked: true,
          fieldSyncStatus: { description: 'outpost_newer' }
        }),
        'outpost_newer'
      );
      assert.equal(
        resolveSectionSyncStatus('price_offers', {
          isLinked: true,
          fieldSyncStatus: { current_list_price: 'ebay_newer' }
        }),
        'ebay_newer'
      );

      const openListing = selectDefaultOpenSections({
        title: 'in_sync',
        condition: 'differs',
        description: 'outpost_newer',
        price_offers: 'ebay_newer'
      }, { maxAutoOpen: 2, mode: 'listing' });
      assert.deepEqual(openListing, ['description', 'condition']);

      const openReconcile = selectDefaultOpenSections({
        title: 'in_sync',
        condition: 'differs'
      }, { mode: 'reconcile' });
      assert.deepEqual(openReconcile, ['condition']);
    });

    it('formats condition labels and builds plain-English conflict guidance for OP-261116-PG6L', () => {
      assert.equal(formatConditionDisplay('LIKE_NEW'), 'Used - Like New');
      assert.equal(formatConditionDisplay('USED_GOOD'), 'Pre-owned - Good');
      const guidance = buildConflictGuidance({
        field: 'condition',
        localValue: 'LIKE_NEW',
        ebayValue: 'USED_GOOD',
        sku: SIMPSONS_SKU,
        itemName: 'Simpsons Collector Edition Box'
      });
      assert.equal(guidance.sectionKey, 'condition');
      assert.equal(guidance.localDisplay, 'Used - Like New');
      assert.equal(guidance.ebayDisplay, 'Pre-owned - Good');
      assert.equal(guidance.recommendedAction, 'pull_ebay');
      assert.ok(guidance.consequence.includes('Used - Like New'));
      assert.ok(guidance.consequence.includes('Pre-owned - Good'));
      assert.ok(guidance.recommendation.includes('Use eBay'));

      const sev = getAttentionSeverityCopy('critical');
      assert.equal(sev.badge, 'Critical - Action needed now');
      assert.equal(
        resolveAttentionOpenTarget(ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR, {
          sku: SIMPSONS_SKU,
          field: 'condition'
        }).tab,
        'listing'
      );
      assert.equal(
        resolveAttentionOpenTarget(ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR, {
          sku: SIMPSONS_SKU,
          field: 'cert_number'
        }).tab,
        'details'
      );
    });
  });

  describe('Simpsons OP-261116-PG6L backend contracts & MUSE golden-response assertions', () => {
    let db;
    let env;
    let cookie;
    let originalFetch;
    let ebayState;

    function seedSimpsons() {
      db._raw.prepare(`
        INSERT INTO auction_items (
          id, user_id, invoice_id, sku, item_name, status,
          ebay_listing_id, ebay_offer_id, ebay_inventory_sku, listing_status,
          item_condition, current_list_price, quantity, attributes
        ) VALUES (?, ?, 'inv-t3-1', ?, ?, 'Listed', ?, ?, ?, 'Active', ?, ?, 1, ?)
      `).run(
        SIMPSONS_ITEM_ID,
        USER_ID,
        SIMPSONS_SKU,
        SIMPSONS_ITEM_FIXTURE.item_name,
        SIMPSONS_LISTING_ID,
        SIMPSONS_OFFER_ID,
        SIMPSONS_SKU,
        'LIKE_NEW',
        49.99,
        SIMPSONS_ITEM_FIXTURE.attributes
      );

      db._raw.prepare(`
        INSERT INTO ebay_sync_snapshots (
          id, user_id, item_id, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
          outpost_snapshot_json, ebay_snapshot_json,
          outpost_field_hashes_json, ebay_field_hashes_json,
          outpost_hash, ebay_hash
        ) VALUES ('snap-t3-simpsons', ?, ?, ?, ?, ?, ?, ?, '{}', '{}', 'oh-init', 'eh-init')
      `).run(
        USER_ID,
        SIMPSONS_ITEM_ID,
        SIMPSONS_LISTING_ID,
        SIMPSONS_OFFER_ID,
        SIMPSONS_SKU,
        JSON.stringify({ condition: 'LIKE_NEW' }),
        JSON.stringify({ condition: 'USED_GOOD' })
      );

      db._raw.prepare(`
        INSERT INTO attention_items (
          id, user_id, rule, severity, fingerprint, item_id,
          title, evidence_json, status, occurrence_count
        ) VALUES (?, ?, ?, 'critical', ?, ?, ?, ?, 'open', 1)
      `).run(
        'att-t3-simpsons',
        USER_ID,
        ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR,
        `reconcile:${SIMPSONS_SKU}:condition`,
        SIMPSONS_ITEM_ID,
        `${SIMPSONS_SKU} condition conflict`,
        JSON.stringify({
          run_id: 'rec_t3_1',
          conflict_count: 1,
          error_count: 0,
          conflict_details: [{
            item_id: SIMPSONS_ITEM_ID,
            sku: SIMPSONS_SKU,
            field: 'condition',
            local_value: 'LIKE_NEW',
            ebay_value: 'USED_GOOD'
          }]
        })
      );
    }

    function stubEbay() {
      ebayState = {
        inventory: {
          sku: SIMPSONS_SKU,
          condition: 'USED_GOOD',
          conditionDescription: null,
          availability: { shipToLocationAvailability: { quantity: 1 } },
          product: {
            title: 'Simpsons Collector Edition Box Complete',
            description: '<p>Complete collector box in great shape.</p>',
            imageUrls: ['https://i.ebayimg.com/images/g/simpsons1.jpg'],
            aspects: { Franchise: ['The Simpsons'], Type: ['Collectible'] }
          }
        },
        offer: {
          offerId: SIMPSONS_OFFER_ID,
          sku: SIMPSONS_SKU,
          marketplaceId: 'EBAY_US',
          format: 'FIXED_PRICE',
          status: 'PUBLISHED',
          categoryId: '261328',
          availableQuantity: 1,
          listingDescription: '<p>Complete collector box in great shape.</p>',
          pricingSummary: { price: { value: '49.99', currency: 'USD' } },
          listing: { listingId: SIMPSONS_LISTING_ID, listingStatus: 'ACTIVE', soldQuantity: 0, listedQuantity: 1 },
          listingPolicies: { fulfillmentPolicyId: 'fp-1', paymentPolicyId: 'pp-1', returnPolicyId: 'rp-1' },
          merchantLocationKey: 'outpost-default',
          listingDuration: 'GTC'
        }
      };

      globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (u.includes(`/inventory_item/${encodeURIComponent(SIMPSONS_SKU)}`)) {
          if (method === 'GET') return jsonRes(ebayState.inventory, 200);
          if (method === 'PUT') {
            ebayState.inventory = JSON.parse(opts.body);
            return jsonRes(null, 204);
          }
        }
        if (u.includes(`/offer?sku=`)) {
          return jsonRes({ offers: [ebayState.offer], total: 1 }, 200);
        }
        if (u.includes(`/offer/${SIMPSONS_OFFER_ID}`) && method === 'GET') {
          return jsonRes(ebayState.offer, 200);
        }
        if (u.includes(`/offer/${SIMPSONS_OFFER_ID}`) && method === 'PUT') {
          ebayState.offer = { ...ebayState.offer, ...JSON.parse(opts.body) };
          return jsonRes(null, 204);
        }
        if (u.includes('/buy/browse/')) {
          return jsonRes({
            itemId: `v1|${SIMPSONS_LISTING_ID}|0`,
            title: ebayState.inventory.product.title,
            condition: 'Pre-owned - Good',
            price: { value: '49.99', currency: 'USD' }
          }, 200);
        }
        return jsonRes({ error: `Unexpected fetch: ${method} ${u}` }, 500);
      };
    }

    beforeEach(async () => {
      originalFetch = globalThis.fetch;
      db = createMockD1();
      env = { DB: db, JWT_SECRET, TOKEN_ENCRYPTION_KEY: ENC_KEY, EBAY_ENV: 'sandbox' };
      const token = await createToken({ userId: USER_ID, email: 'jon@techtrekgt.test' }, JWT_SECRET, 3600);
      cookie = `auth_token=${token}`;
      const encA = await encryptToken('access-tok', ENC_KEY);
      const encR = await encryptToken('refresh-tok', ENC_KEY);
      const exp = new Date(Date.now() + 7200000).toISOString();

      db._raw.prepare(`
        INSERT INTO users (id, email, password_hash, name, role, created_at)
        VALUES (?, 'jon@techtrekgt.test', 'salt:hash', 'Jon', 'admin', datetime('now'))
      `).run(USER_ID);
      db._raw.prepare(`
        INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at)
        VALUES ('tok-t3-1', ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(USER_ID, encA, encR, exp, exp, WRITE_SCOPES);
      db._raw.prepare(`
        INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
        VALUES ('inv-t3-1', ?, 'INV-T3-01', 25.0)
      `).run(USER_ID);
      seedSimpsons();
      stubEbay();
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('pull condition updates D1, writes baseline, emits additive MUSE metadata, and runs subtitle fee guard', async () => {
      const previewRes = await syncPreviewPost({
        request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
          cookie,
          body: { item_id: SIMPSONS_ITEM_ID, direction: 'pull', selected_fields: ['condition'] }
        }),
        env
      });
      assert.equal(previewRes.status, 200);
      const preview = await previewRes.json();
      assert.ok(preview.preview_token);
      assert.ok(typeof preview.correlation_id === 'string' && preview.correlation_id.length > 0);
      assert.equal(typeof preview.baseline_present, 'boolean');
      assert.equal(typeof preview.field_sync_status, 'object');
      assert.equal(typeof preview.ebay_offer_metadata, 'object');
      assert.ok(preview.changed_fields.some(f => f.field === 'condition'));
      assert.equal(preview.changed_fields.some(f => f.field === 'subtitle'), false, 'empty subtitle must be omitted');

      const applyRes = await syncApplyPost({
        request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
          cookie,
          body: {
            item_id: SIMPSONS_ITEM_ID,
            direction: 'pull',
            selected_fields: ['condition'],
            preview_token: preview.preview_token
          }
        }),
        env
      });
      assert.equal(applyRes.status, 200);
      const applied = await applyRes.json();
      assert.equal(applied.success, true);
      assert.ok(typeof applied.correlation_id === 'string' && applied.correlation_id.length > 0);
      assert.equal(
        db._raw.prepare('SELECT item_condition FROM auction_items WHERE id = ?').get(SIMPSONS_ITEM_ID).item_condition,
        'USED_GOOD'
      );
      const snap = db._raw.prepare(
        'SELECT outpost_snapshot_json, ebay_snapshot_json FROM ebay_sync_snapshots WHERE item_id = ?'
      ).get(SIMPSONS_ITEM_ID);
      assert.ok(snap, 'ebay_sync_snapshots baseline row must be written');
      assert.equal(JSON.parse(snap.outpost_snapshot_json).condition, 'USED_GOOD');
      assert.equal(JSON.parse(snap.ebay_snapshot_json).condition, 'USED_GOOD');
    });

    it('push condition updates eBay + D1 + baseline, and non-empty subtitle emits SUBTITLE_UPGRADE_FEE_NOTICE', async () => {
      const previewRes = await syncPreviewPost({
        request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
          cookie,
          body: {
            item_id: SIMPSONS_ITEM_ID,
            direction: 'push',
            patch: { condition: 'LIKE_NEW', subtitle: 'Mint Complete Box' }
          }
        }),
        env
      });
      assert.equal(previewRes.status, 200);
      const preview = await previewRes.json();
      assert.ok(preview.preview_token);
      assert.ok(preview.correlation_id);
      const subtitleField = preview.changed_fields.find(f => f.field === 'subtitle');
      assert.ok(subtitleField, 'non-empty subtitle must appear in changed_fields');
      assert.equal(preview.selected_fields_default.includes('subtitle'), false, 'subtitle must default unchecked');
      assert.ok(
        JSON.stringify(preview).includes('SUBTITLE_UPGRADE_FEE_NOTICE'),
        'non-empty subtitle push preview must emit SUBTITLE_UPGRADE_FEE_NOTICE'
      );

      const condPreviewRes = await syncPreviewPost({
        request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
          cookie,
          body: {
            item_id: SIMPSONS_ITEM_ID,
            direction: 'push',
            selected_fields: ['condition'],
            patch: { condition: 'LIKE_NEW' }
          }
        }),
        env
      });
      const condPreview = await condPreviewRes.json();
      const applyRes = await syncApplyPost({
        request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
          cookie,
          body: {
            item_id: SIMPSONS_ITEM_ID,
            direction: 'push',
            selected_fields: ['condition'],
            patch: { condition: 'LIKE_NEW' },
            preview_token: condPreview.preview_token
          }
        }),
        env
      });
      assert.equal(applyRes.status, 200);
      const applied = await applyRes.json();
      assert.equal(applied.success, true);
      assert.ok(applied.correlation_id);
      assert.equal(ebayState.inventory.condition, 'LIKE_NEW');
      assert.equal(
        db._raw.prepare('SELECT item_condition FROM auction_items WHERE id = ?').get(SIMPSONS_ITEM_ID).item_condition,
        'LIKE_NEW'
      );
    });

    it('revise-item condition-only dry_run returns 200 with preview_token and correlation_id', async () => {
      const res = await reviseItemPost({
        request: makeReq('https://outpost.techtrekgt.test/api/ebay/revise-item', {
          cookie,
          body: { item_id: SIMPSONS_ITEM_ID, condition: 'USED_VERY_GOOD', dry_run: true }
        }),
        env
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.dry_run, true);
      assert.ok(body.preview_token);
      assert.ok(typeof body.correlation_id === 'string' && body.correlation_id.length > 0);
      assert.ok(body.changed.includes('condition'));
    });
  });

  describe('Unified SSR parity across EditItemModal, SyncDiffModal, and AttentionView', () => {
    it('renders all 8 section cards, sticky footer, single price invariant, and unified SyncDiffModal', async () => {
      const vite = await createServer({
        root: outpostRoot,
        configFile: false,
        logLevel: 'error',
        plugins: [react()],
        server: { middlewareMode: true, ws: false },
        appType: 'custom'
      });

      try {
        const React = requireFromOutpost('react');
        const { renderToString } = requireFromOutpost('react-dom/server');
        const { EditItemModal } = await vite.ssrLoadModule('/src/components/EditItemModal.jsx');
        const { SyncDiffModal } = await vite.ssrLoadModule('/src/components/sync/SyncDiffModal.jsx');

        const listingHtml = renderToString(React.createElement(EditItemModal, {
          isOpen: true,
          item: SIMPSONS_ITEM_FIXTURE,
          initialTab: 'listing',
          onClose: () => {},
          onUpdated: () => {}
        })).replace(/<!--[\s\S]*?-->/g, '');

        for (const section of LISTING_SECTIONS) {
          assert.ok(
            listingHtml.includes(`data-testid="listing-section-card-${section.key}"`),
            `EditItemModal Listing tab must render section card ${section.key}`
          );
        }
        assert.ok(listingHtml.includes('Save final to Outpost'));
        assert.ok(listingHtml.includes('Preview full diff'));
        assert.ok(listingHtml.includes('Push final to eBay'));
        assert.ok(listingHtml.includes('$0.00 to check'));
        assert.equal((listingHtml.match(/data-testid="single-save-to-outpost-btn"/g) || []).length, 1);
        assert.equal((listingHtml.match(/data-testid="single-push-to-ebay-btn"/g) || []).length, 1);
        assert.ok(listingHtml.includes('id="listing-current-price"'));

        const pricingHtml = renderToString(React.createElement(EditItemModal, {
          isOpen: true,
          item: SIMPSONS_ITEM_FIXTURE,
          initialTab: 'pricing',
          onClose: () => {},
          onUpdated: () => {}
        })).replace(/<!--[\s\S]*?-->/g, '');
        assert.equal(pricingHtml.includes('id="listing-current-price"'), false, 'Pricing tab must stay read-only');

        const mockPreview = {
          direction: 'pull',
          preview_token: 'tok-preview-t3',
          baseline_present: true,
          field_sync_status: { condition: 'differs' },
          selected_fields_default: ['condition'],
          fields: [
            {
              field: 'condition',
              label: 'Condition',
              sync_status: 'differs',
              changed: true,
              before: 'LIKE_NEW',
              after: 'USED_GOOD'
            }
          ],
          changed_fields: [
            {
              field: 'condition',
              label: 'Condition',
              sync_status: 'differs',
              changed: true,
              before: 'LIKE_NEW',
              after: 'USED_GOOD'
            }
          ],
          unchanged_fields: [],
          protected_fields: []
        };

        const diffHtml = renderToString(React.createElement(SyncDiffModal, {
          isOpen: true,
          item: SIMPSONS_ITEM_FIXTURE,
          direction: 'pull',
          initialPreview: mockPreview,
          initialSection: 'condition',
          allowDirectionSwitch: true,
          conflictGuidance: buildConflictGuidance({
            field: 'condition',
            localValue: 'LIKE_NEW',
            ebayValue: 'USED_GOOD',
            sku: SIMPSONS_SKU,
            itemName: SIMPSONS_ITEM_FIXTURE.item_name
          }),
          onClose: () => {},
          onApplied: () => {}
        })).replace(/<!--[\s\S]*?-->/g, '');

        assert.ok(diffHtml.includes('data-testid="listing-section-card-condition"'), 'SyncDiffModal must reuse ListingSectionCard');
        assert.ok(diffHtml.includes('Outpost copy'));
        assert.ok(diffHtml.includes('eBay live copy'));
        assert.ok(diffHtml.includes('Final copy'));
        assert.ok(diffHtml.includes('Use Outpost'));
        assert.ok(diffHtml.includes('Use eBay'));
        assert.ok(diffHtml.includes('Pull section'));
        assert.ok(diffHtml.includes('Push section'));
        assert.ok(diffHtml.includes('$0.00 to check'));
      } finally {
        await vite.close();
      }
    });
  });

  describe('Dead-code deletion, route count, and typography hygiene', () => {
    it('deletes obsolete listing components with zero remaining references', () => {
      const deleted = [
        'src/components/listing/ListingPricingBar.jsx',
        'src/components/listing/EbayIntelligenceDrawer.jsx',
        'src/components/listing/LiveCompsMarginDrawer.jsx'
      ];
      for (const rel of deleted) {
        assert.equal(fs.existsSync(path.join(outpostRoot, rel)), false, `${rel} must be deleted`);
      }
    });

    it('keeps zero em dashes across T3 files', () => {
      const t3Files = [
        'src/utils/listingSections.js',
        'src/components/listing/ListingSectionCard.jsx',
        'src/components/listing/ListingSectionBoard.jsx',
        'src/components/edit/EditTabListing.jsx',
        'src/components/edit/EditModalFooter.jsx',
        'src/components/EditItemModal.jsx',
        'src/components/sync/SyncDiffModal.jsx',
        'src/components/sync/ReconcileQueueModal.jsx',
        'src/components/AttentionView.jsx',
        'src/utils/attentionHelpers.js',
        'src/utils/plainEnglishCopy.js',
        'src/utils/itemFormMapper.js',
        'src/utils/syncDiffHelpers.js',
        'src/utils/auctionApi.js',
        'functions/utils/itemTypeSchema.js',
        'functions/utils/syncModel.js',
        'functions/utils/syncSnapshot.js',
        'functions/utils/syncPreview.js',
        'functions/utils/pricingComps.js',
        'functions/api/ebay/sync-preview.js',
        'functions/api/ebay/sync-apply.js',
        'functions/api/ebay/revise-item.js',
        'tests/outpost-ui-redesign-t3.test.js'
      ];
      for (const rel of t3Files) {
        const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
        assert.equal(text.includes('\u2014'), false, `${rel} must not contain em dashes`);
      }
    });
  });
});
