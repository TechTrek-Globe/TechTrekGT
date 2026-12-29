import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ATTENTION_RULES,
  evaluateAttentionRules,
  runAttentionDetection,
  getAttentionQueue
} from '../functions/utils/attentionEngine.js';
import { onRequestPost as itemPost } from '../functions/api/items/index.js';
import { onRequestPost as salePost } from '../functions/api/sales/index.js';
import { onRequestPut as salePut } from '../functions/api/sales/[id].js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';
import {
  formatEvidenceEntries,
  toEasternDateInputValue,
  selectDefaultUnmatchedOrderTab
} from '../src/utils/attentionHelpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const USER_ID = 'usr-unmatched-fix-1';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    async batch(statements) {
      const results = [];
      for (const stmt of statements) {
        if (typeof stmt.all === 'function') results.push(await stmt.all());
        else if (typeof stmt.run === 'function') results.push(await stmt.run());
      }
      return results;
    },
    prepare(sql) {
      let boundParams = [];
      return {
        bind(...params) {
          boundParams = params;
          return this;
        },
        async first() {
          return db.prepare(sql).get(...boundParams) || null;
        },
        async all() {
          return { results: db.prepare(sql).all(...boundParams) };
        },
        async run() {
          const info = db.prepare(sql).run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    }
  };
}

function makeAuthedReq(url, method = 'POST', body = undefined) {
  const req = new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Muse-Api-Key': 'test-muse-key' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  setMuseAuthPayload(req, { userId: USER_ID, email: 'owner@techtrekgt.com', name: 'Owner' });
  return req;
}

describe('Attention Plain-English Copy & Unmatched eBay Order Fix Workflow', () => {
  const NOW = new Date('2026-12-25T15:00:00Z').getTime();

  it('emits plain-English summary, buyer shipping when > 0, and humanized clears_when on unmatched_ebay_order', () => {
    const { findings } = evaluateAttentionRules({
      items: [],
      sales: [],
      opsOrders: [
        {
          ebay_order_id: '16-15575-24840',
          item_id: null,
          sale_id: null,
          sku: null,
          ebay_listing_id: '336788888123',
          title_snapshot: 'Vintage Magic Holetite Pencil Buttonhole Trick',
          buyer_handle: 'magic_fan',
          order_created_at: '2026-12-20T02:30:00Z',
          order_payment_status: 'PAID',
          order_fulfillment_status: 'FULFILLED',
          cancel_state: 'NONE_REQUESTED',
          gross_item_amount: 8.00,
          buyer_shipping_amount: 4.50
        }
      ],
      opsTablesAvailable: true,
      mode: 'd1_only',
      nowMs: NOW
    });

    const unm = findings.find(f => f.rule === ATTENTION_RULES.UNMATCHED_EBAY_ORDER);
    assert.ok(unm, 'unmatched_ebay_order finding must fire');
    assert.equal(unm.fingerprint, 'order:unmatched_ebay_order:16-15575-24840');
    assert.equal(
      unm.evidence.summary,
      'eBay shows this order was paid, but no matching sale is recorded in your Outpost Sales Log yet.'
    );
    assert.equal(
      unm.evidence.clears_when,
      'Clears automatically once this order is linked to a sale in your Sales Log.'
    );
    assert.equal(unm.evidence.buyer_shipping_amount, 4.5);
    assert.equal(unm.evidence.tab, 'shipping');

    // UI evidence formatter omits internal tab & summary keys and applies friendly labels
    const entries = formatEvidenceEntries(unm.evidence);
    const keys = entries.map(e => e.key);
    assert.equal(keys.includes('tab'), false, 'tab must be hidden from details grid');
    assert.equal(keys.includes('summary'), false, 'summary must be hidden from details grid');
    assert.equal(entries.find(e => e.key === 'title_snapshot')?.label, 'Item');
    assert.equal(entries.find(e => e.key === 'gross_item_amount')?.value, '$8.00');
    assert.equal(entries.find(e => e.key === 'buyer_shipping_amount')?.value, '$4.50');
    assert.equal(entries.find(e => e.key === 'ebay_order_id')?.label, 'eBay Order ID');
  });

  it('removes raw SQL table and column jargon from clears_when across attentionEngine.js', () => {
    const engineSrc = fs.readFileSync(
      new URL('../functions/utils/attentionEngine.js', import.meta.url),
      'utf8'
    );
    const clearsLines = engineSrc
      .split(/\r?\n/)
      .filter(line => line.includes('clears_when:'));
    assert.ok(clearsLines.length >= 20, 'expected to audit all clears_when lines');

    const bannedTokens = [
      'auction_sales',
      'auction_items',
      'ebay_orders',
      'attributes.ebay_title',
      'attributes.ebay_description',
      'weight_oz',
      'pkg_length_in',
      'storage_location',
      'listing_status',
      'cert_verified',
      'current_list_price',
      'cert_number'
    ];
    for (const line of clearsLines) {
      for (const token of bannedTokens) {
        assert.equal(
          line.includes(token),
          false,
          `clears_when must not expose raw DB identifier "${token}": ${line.trim()}`
        );
      }
    }
  });

  it('selects the smartest default tab and converts UTC order timestamps to Eastern YYYY-MM-DD', () => {
    assert.equal(toEasternDateInputValue('2026-12-16T02:30:00Z'), '2026-12-15');
    assert.equal(toEasternDateInputValue('2026-12-15'), '2026-12-15');

    const ev = {
      ebay_order_id: '16-15575-24840',
      ebay_listing_id: '336788888123',
      gross_item_amount: 25.00,
      order_created_at: '2026-12-20T18:00:00Z'
    };

    // 1. Matching active item -> existing_item
    const r1 = selectDefaultUnmatchedOrderTab(
      ev,
      [{ id: 'item-1', status: 'Listed', ebay_listing_id: '336788888123', item_name: 'Matched' }],
      []
    );
    assert.equal(r1.defaultTab, 'existing_item');
    assert.equal(r1.matchedItem?.id, 'item-1');

    // 2. No active item, strong unlinked sale match -> link_sale
    const r2 = selectDefaultUnmatchedOrderTab(
      ev,
      [{ id: 'item-other', status: 'Available', ebay_listing_id: '999999999999' }],
      [{ id: 'sale-1', platform: 'eBay', gross_sale_price: 25.00, sale_date: '2026-12-20', ebay_order_id: null }]
    );
    assert.equal(r2.defaultTab, 'link_sale');
    assert.equal(r2.matchedSale?.id, 'sale-1');

    // 3. No active item and no unlinked sale match -> create_and_record (and detects listingIdTakenBySoldItem)
    const r3 = selectDefaultUnmatchedOrderTab(
      ev,
      [],
      [{ id: 'sale-old', platform: 'eBay', gross_sale_price: 25.00, sale_date: '2026-12-01', ebay_order_id: '16-00000-11111', ebay_listing_id: '336788888123' }]
    );
    assert.equal(r3.defaultTab, 'create_and_record');
    assert.equal(r3.listingIdTakenBySoldItem, true);
  });

  describe('End-to-end D1 resolution workflows', () => {
    let db;
    let env;

    beforeEach(() => {
      db = createMockD1();
      db._raw.prepare(`
        INSERT INTO users (id, email, password_hash, name, status, token_version)
        VALUES (?, 'owner@techtrekgt.com', 'hash', 'Owner', 'Active', 1)
      `).run(USER_ID);
      db._raw.prepare(`
        INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, date_acquired)
        VALUES ('inv-1', ?, 'INV-001', 100, '2026-06-01')
      `).run(USER_ID);
      db._raw.prepare(`
        INSERT INTO auction_platforms (id, user_id, name, fee_pct, flat_fee, is_default)
        VALUES ('plat-ebay', ?, 'eBay', 0.136, 0.40, 1)
      `).run(USER_ID);
      env = { DB: db, JWT_SECRET: 'test-secret-32-bytes-minimum-length' };
    });

    it('Tab A (POST /api/sales) links ebay_orders.sale_id and auto-resolves unmatched_ebay_order', async () => {
      db._raw.prepare(`
        INSERT INTO auction_items (id, user_id, invoice_id, item_name, sku, status, ebay_listing_id, unit_price, true_total_cost)
        VALUES ('item-a1', ?, 'inv-1', 'Signed Jersey', 'OP-261201-AAA1', 'Listed', '336700000001', 20, 20)
      `).run(USER_ID);
      db._raw.prepare(`
        INSERT INTO ebay_orders (
          id, user_id, ebay_order_id, ebay_listing_id, title_snapshot, buyer_handle,
          order_created_at, order_payment_status, order_fulfillment_status, cancel_state, gross_item_amount
        ) VALUES (
          'eo-a1', ?, '16-15575-00001', '336700000001', 'Signed Jersey', 'buyer_a',
          '2026-12-20T12:00:00Z', 'PAID', 'FULFILLED', 'NONE_REQUESTED', 75.00
        )
      `).run(USER_ID);

      await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs: NOW });
      let open = db._raw.prepare("SELECT * FROM attention_items WHERE user_id = ? AND rule = 'unmatched_ebay_order' AND status = 'open'").all(USER_ID);
      assert.equal(open.length, 1);

      const postRes = await salePost({
        request: makeAuthedReq('https://techtrekgt.com/outpost/api/v1/sales', 'POST', {
          item_id: 'item-a1',
          sale_date: '2026-12-20',
          platform: 'eBay',
          buyer_handle: 'buyer_a',
          gross_sale_price: 75.00,
          ebay_order_id: '16-15575-00001',
          ebay_order_id_source: 'manual'
        }),
        env
      });
      assert.equal(postRes.status, 201);
      const postBody = await postRes.json();

      const orderRow = db._raw.prepare('SELECT sale_id, item_id FROM ebay_orders WHERE ebay_order_id = ?').get('16-15575-00001');
      assert.equal(orderRow.sale_id, postBody.sale.id);
      assert.equal(orderRow.item_id, 'item-a1');

      await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs: NOW + 1000 });
      open = db._raw.prepare("SELECT * FROM attention_items WHERE user_id = ? AND rule = 'unmatched_ebay_order' AND status = 'open'").all(USER_ID);
      assert.equal(open.length, 0);
      const resolved = db._raw.prepare("SELECT * FROM attention_items WHERE user_id = ? AND rule = 'unmatched_ebay_order' AND status = 'resolved'").all(USER_ID);
      assert.equal(resolved.length, 1);
    });

    it('Tab B (POST /api/items + POST /api/sales) creates item, records sale, and auto-resolves unmatched_ebay_order', async () => {
      db._raw.prepare(`
        INSERT INTO ebay_orders (
          id, user_id, ebay_order_id, ebay_listing_id, title_snapshot, buyer_handle,
          order_created_at, order_payment_status, order_fulfillment_status, cancel_state, gross_item_amount
        ) VALUES (
          'eo-b1', ?, '16-15575-24840', '336788888123', 'Vintage Magic Holetite Pencil Trick', 'magic_fan',
          '2026-12-20T12:00:00Z', 'PAID', 'FULFILLED', 'NONE_REQUESTED', 8.00
        )
      `).run(USER_ID);

      await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs: NOW });
      assert.equal(
        db._raw.prepare("SELECT COUNT(*) AS c FROM attention_items WHERE user_id = ? AND rule = 'unmatched_ebay_order' AND status = 'open'").get(USER_ID).c,
        1
      );

      const itemRes = await itemPost({
        request: makeAuthedReq('https://techtrekgt.com/outpost/api/v1/items', 'POST', {
          item_name: 'Vintage Magic Holetite Pencil Trick',
          unit_price: 0,
          true_total_cost: 0,
          ebay_listing_id: '336788888123',
          platform: 'eBay',
          date_acquired: '2026-12-20'
        }),
        env
      });
      assert.equal(itemRes.status, 201);
      const itemBody = await itemRes.json();

      const saleRes = await salePost({
        request: makeAuthedReq('https://techtrekgt.com/outpost/api/v1/sales', 'POST', {
          item_id: itemBody.item.id,
          sale_date: '2026-12-20',
          platform: 'eBay',
          buyer_handle: 'magic_fan',
          gross_sale_price: 8.00,
          ebay_order_id: '16-15575-24840',
          ebay_order_id_source: 'manual'
        }),
        env
      });
      assert.equal(saleRes.status, 201);

      await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs: NOW + 1000 });
      assert.equal(
        db._raw.prepare("SELECT COUNT(*) AS c FROM attention_items WHERE user_id = ? AND rule = 'unmatched_ebay_order' AND status = 'open'").get(USER_ID).c,
        0
      );
    });

    it('Tab C (PUT /api/sales/:id) links existing sale to ebay_orders and auto-resolves unmatched_ebay_order', async () => {
      db._raw.prepare(`
        INSERT INTO auction_items (id, user_id, invoice_id, item_name, sku, status, unit_price, true_total_cost)
        VALUES ('item-c1', ?, 'inv-1', 'Unlinked Sale Item', 'OP-261201-CCC1', 'Sold', 10, 10)
      `).run(USER_ID);
      db._raw.prepare(`
        INSERT INTO auction_sales (
          id, user_id, item_id, sale_date, platform, gross_sale_price,
          platform_fees_amt, net_proceeds, true_total_cost, net_profit, roi_pct, ebay_order_id
        ) VALUES (
          'sale-c1111111', ?, 'item-c1', '2026-12-20', 'eBay', 42.00,
          6.11, 35.89, 10, 25.89, 2.589, NULL
        )
      `).run(USER_ID);
      db._raw.prepare(`
        INSERT INTO ebay_orders (
          id, user_id, ebay_order_id, title_snapshot, buyer_handle,
          order_created_at, order_payment_status, order_fulfillment_status, cancel_state, gross_item_amount
        ) VALUES (
          'eo-c1', ?, '16-15575-00003', 'Unlinked Sale Item', 'buyer_c',
          '2026-12-20T12:00:00Z', 'PAID', 'FULFILLED', 'NONE_REQUESTED', 42.00
        )
      `).run(USER_ID);

      await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs: NOW });
      assert.equal(
        db._raw.prepare("SELECT COUNT(*) AS c FROM attention_items WHERE user_id = ? AND rule = 'unmatched_ebay_order' AND status = 'open'").get(USER_ID).c,
        1
      );

      const putRes = await salePut({
        request: makeAuthedReq('https://techtrekgt.com/outpost/api/v1/sales/sale-c1111111', 'PUT', {
          ebay_order_id: '16-15575-00003',
          ebay_order_id_source: 'manual'
        }),
        env
      });
      assert.equal(putRes.status, 200);

      const orderRow = db._raw.prepare('SELECT sale_id FROM ebay_orders WHERE ebay_order_id = ?').get('16-15575-00003');
      assert.equal(orderRow.sale_id, 'sale-c1111111');

      await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs: NOW + 1000 });
      assert.equal(
        db._raw.prepare("SELECT COUNT(*) AS c FROM attention_items WHERE user_id = ? AND rule = 'unmatched_ebay_order' AND status = 'open'").get(USER_ID).c,
        0
      );
    });

    it('getAttentionQueue backfills missing image_url and ebay_listing_id on stored grouped items via ebay_sync_snapshots', async () => {
      db._raw.prepare(`
        INSERT INTO auction_items (id, user_id, invoice_id, item_name, sku, status, ebay_listing_id, unit_price, true_total_cost)
        VALUES ('item-snap-1', ?, 'inv-1', 'Snapshot Fallback Item', 'OP-SNAP-001', 'Listed', '336712345678', 15, 15)
      `).run(USER_ID);
      db._raw.prepare(`
        INSERT INTO ebay_sync_snapshots (id, user_id, item_id, ebay_listing_id, ebay_snapshot_json, outpost_hash, ebay_hash)
        VALUES ('snap-1', ?, 'item-snap-1', '336712345678', ?, 'hash-op-1', 'hash-eb-1')
      `).run(USER_ID, JSON.stringify({ image_urls: { cover: 'ebayimg:/images/g/SNAPBACK' } }));
      db._raw.prepare(`
        INSERT INTO attention_items (
          id, user_id, rule, severity, fingerprint, item_id, title, evidence_json, status, first_seen_at, last_seen_at, occurrence_count
        ) VALUES (
          'att-grp-1', ?, 'missing_storage_location', 'info', 'group:missing_storage_location', NULL,
          '1 Listed item(s) missing storage location', ?, 'open', datetime('now'), datetime('now'), 1
        )
      `).run(USER_ID, JSON.stringify({
        grouped: true,
        count: 1,
        items: [{ item_id: 'item-snap-1', sku: 'OP-SNAP-001', item_name: 'Snapshot Fallback Item' }]
      }));

      const queue = await getAttentionQueue(db, USER_ID, { status: 'open', severity: 'info' });
      const grp = queue.items.find(i => i.id === 'att-grp-1');
      assert.ok(grp);
      assert.equal(grp.evidence.items[0].ebay_listing_id, '336712345678');
      assert.equal(grp.evidence.items[0].image_url, 'https://i.ebayimg.com/images/g/SNAPBACK/s-l1600.jpg');
    });
  });

  it('contains zero em dashes across all touched and new files', () => {
    const files = [
      'functions/utils/attentionEngine.js',
      'functions/api/sales/index.js',
      'functions/api/sales/[id].js',
      'src/utils/auctionApi.js',
      'src/utils/attentionHelpers.js',
      'src/components/AttentionView.jsx',
      'src/components/attention/FixUnmatchedOrderModal.jsx',
      'tests/attention-unmatched-order-fix.test.js'
    ];
    for (const f of files) {
      const content = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${f} must not contain em dashes`);
    }
  });
});
