import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { onRequestPost as repriceApplyPost } from '../functions/api/items/reprice-apply.js';
import { formatStructuredModalError, LISTING_SYNC_STATUS_LABELS } from '../src/utils/plainEnglishCopy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = path.resolve(__dirname, '..');
const auctionSchema = fs.readFileSync(path.join(outpostRoot, 'auction-schema.sql'), 'utf8');

const MODAL_PATH = path.join(outpostRoot, 'src/components/inventory/AgingMarkdownModal.jsx');
const MODAL_SRC = fs.readFileSync(MODAL_PATH, 'utf8');

const JWT_SECRET = 'test-aging-preview-jwt-secret-0123456789abcdef';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_ID = 'usr-aging-test';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.fulfillment';

const ITEM_A = 'item-aging-a';
const ITEM_B = 'item-aging-b';
const SKU_A = 'OP-261001-AAAA';
const SKU_B = 'OP-261001-BBBB';
const LISTING_A = '112233445566';
const LISTING_B = '112233445567';
const OFFER_A = '900000000001';
const OFFER_B = '900000000002';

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
  return new Response(body == null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makeReq(body) {
  return new Request('https://techtrekgt.com/outpost/api/items/reprice-apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: makeReq.cookie },
    body: JSON.stringify(body || {})
  });
}

describe('AgingMarkdownModal: preview_tokens, fresh idempotency keys, 4-part error surfacing', () => {
  it('wires the dry_run preview batch, per-item preview_token, fresh idempotency_key, and 4-part cards', () => {
    // Preview-first gating: a dry_run: true batch mints the tokens.
    assert.match(MODAL_SRC, /applyRepricePreviewOrCommit\(\s*\{\s*dry_run:\s*true/);
    // Per-item preview token is stored and replayed on apply.
    assert.match(MODAL_SRC, /preview_token:\s*row\.preview_token \|\| res\?\.preview_tokens\?\.\[row\.id\]/);
    assert.match(MODAL_SRC, /preview_token:\s*pv\.preview_token/);
    // Fresh idempotency_key per apply attempt and per retry.
    assert.match(MODAL_SRC, /idempotency_key:\s*`aging_\$\{c\.item_id\}_\$\{stamp\}`/);
    const stampDecls = MODAL_SRC.match(/const stamp = `\$\{Date\.now\(\)\}_\$\{Math\.random\(\)\.toString\(36\)\.slice\(2, 8\)\}`;/g) || [];
    assert.equal(stampDecls.length, 1, 'stamp must be re-minted inside each apply attempt');
    // Retry always reloads a fresh preview instead of reusing a consumed or rejected token.
    assert.match(MODAL_SRC, /const handleRetryFailed = async \(\) => \{[\s\S]*?await fetchPreviewBatch\(targets\.map\(toPreviewEntry\)\)/);
    // 4-part structured error card: Code, Reason, Unchanged, Next step.
    assert.match(MODAL_SRC, /formatStructuredModalError\(/);
    assert.match(MODAL_SRC, /\{entry\.card\.code\}/);
    assert.match(MODAL_SRC, /\{entry\.card\.reason\}/);
    assert.match(MODAL_SRC, /<strong>Unchanged:<\/strong> \{entry\.card\.unchanged\}/);
    assert.match(MODAL_SRC, /<strong>Next step:<\/strong> \{entry\.card\.nextStep\}/);
    // Preview clarity copy: $0.00 to check.
    assert.match(MODAL_SRC, /LISTING_SYNC_STATUS_LABELS\.previewCostNote/);
    assert.match(LISTING_SYNC_STATUS_LABELS.previewCostNote, /\$0\.00 to check/);
    // Generic failure copy removed from the apply path.
    assert.equal(/Failed to apply repricing markdown/.test(MODAL_SRC), false);
  });

  it('has zero em dashes in the modal source and preview copy', () => {
    assert.equal(MODAL_SRC.includes('\u2014'), false);
    assert.equal(LISTING_SYNC_STATUS_LABELS.previewCostNote.includes('\u2014'), false);
  });

  describe('SSR render', () => {
    let server = null;

    before(async () => {
      server = await createServer({
        root: outpostRoot,
        configFile: false,
        plugins: [react()],
        server: { middlewareMode: true, hmr: false },
        appType: 'custom',
        logLevel: 'error',
        optimizeDeps: { noDiscovery: true, include: [] },
        resolve: { dedupe: ['react', 'react-dom'] },
        ssr: { external: ['react', 'react-dom', 'react-dom/server', 'lucide-react'] }
      });
    });

    after(async () => {
      if (server) {
        await server.close();
        server = null;
      }
    });

    it('renders the preview-first gate copy and never the generic "Request failed" wording', async () => {
      const { AgingMarkdownModal } = await server.ssrLoadModule('/src/components/inventory/AgingMarkdownModal.jsx');
      const html = renderToString(React.createElement(AgingMarkdownModal, {
        isOpen: true,
        onClose: () => {},
        onApplied: () => {}
      }));

      assert.ok(html.includes('Select at least one eligible row to preview.'));
      assert.ok(html.includes('Apply Markdowns (0)'));
      assert.ok(html.includes('Floor-Guarded'));
      assert.equal(html.includes('Request failed'), false);
      assert.equal(html.includes('\u2014'), false);
    });
  });
});

describe('AgingMarkdownModal batch contract: reprice-apply preview tokens and rejections', () => {
  let db;
  let env;
  let originalFetch;
  let calls;
  let simulate25016 = false;

  function seedItem({ id, sku, name, listing, offer, price, cost, shipping }) {
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, ebay_listing_id, ebay_offer_id,
        ebay_inventory_sku, current_list_price, true_total_cost, est_shipping_cost,
        platform_flat_fee, platform_fee_pct, boost_pct, quantity, attributes,
        created_at, updated_at
      ) VALUES (?, ?, 'inv-aging-1', ?, ?, 'Listed', ?, ?, ?, ?, ?, ?, 0.30, 0.1325, 0, 1, '{}', datetime('now'), datetime('now'))
    `).run(id, USER_ID, sku, name, listing, offer, sku, price, cost, shipping);
  }

  const priceOf = (id) =>
    db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(id).current_list_price;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    calls = [];
    simulate25016 = false;
    db = createMockD1();
    env = {
      DB: db,
      JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: ENC_KEY,
      EBAY_CLIENT_ID: 'test-ebay-client-id',
      EBAY_CLIENT_SECRET: 'test-ebay-client-secret',
      EBAY_ENV: 'sandbox'
    };
    const token = await createToken({ userId: USER_ID, email: 'owner@techtrekgt.test' }, JWT_SECRET, 3600);
    makeReq.cookie = `auth_token=${token}`;

    const encA = await encryptToken('access-tok', ENC_KEY);
    const encR = await encryptToken('refresh-tok', ENC_KEY);
    const exp = new Date(Date.now() + 7200000).toISOString();

    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, role, created_at)
      VALUES (?, 'owner@techtrekgt.test', 'salt:hash', 'Owner', 'admin', datetime('now'))
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at)
      VALUES ('tok-aging-1', ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(USER_ID, encA, encR, exp, exp, WRITE_SCOPES);
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv-aging-1', ?, 'INV-AGING-01', 90.0)
    `).run(USER_ID);

    seedItem({
      id: ITEM_A, sku: SKU_A, name: 'Aging Test Item A', listing: LISTING_A, offer: OFFER_A,
      price: 100.00, cost: 30.00, shipping: 5.00
    });
    seedItem({
      id: ITEM_B, sku: SKU_B, name: 'Aging Test Item B', listing: LISTING_B, offer: OFFER_B,
      price: 50.00, cost: 40.00, shipping: 5.00
    });

    const livePrices = new Map([[OFFER_A, '100.00'], [OFFER_B, '50.00']]);
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : null;
      calls.push({ method, url: u, body });
      if (u.includes('/sell/inventory/v1/offer?')) {
        return jsonRes({
          offers: [
            { offerId: OFFER_A, sku: SKU_A, status: 'PUBLISHED', listing: { listingId: LISTING_A, listingStatus: 'ACTIVE' } },
            { offerId: OFFER_B, sku: SKU_B, status: 'PUBLISHED', listing: { listingId: LISTING_B, listingStatus: 'ACTIVE' } }
          ],
          total: 2
        });
      }
      if (u.includes('/sell/inventory/v1/offer/') && method === 'GET') {
        const offerId = u.split('/sell/inventory/v1/offer/')[1]?.split('?')[0] || '';
        const sku = offerId === OFFER_A ? SKU_A : (offerId === OFFER_B ? SKU_B : '');
        return jsonRes({
          offerId,
          sku,
          status: 'PUBLISHED',
          pricingSummary: { price: { currency: 'USD', value: livePrices.get(offerId) || '0.00' } }
        });
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        if (simulate25016) {
          return jsonRes({
            responses: [{
              statusCode: 400,
              sku: SKU_A,
              offerId: OFFER_A,
              errors: [{
                errorId: 25016,
                domain: 'API_INVENTORY',
                category: 'Request',
                message: 'The A description is required. value is invalid.',
                parameters: [{ name: '0', value: 'DESCRIPTION' }]
              }]
            }]
          }, 207);
        }
        const reqs = body?.requests || [];
        for (const r of reqs) {
          const offerId = r?.offers?.[0]?.offerId;
          const price = r?.offers?.[0]?.price?.value;
          if (offerId && price) livePrices.set(offerId, price);
        }
        return jsonRes({
          responses: reqs.map(r => ({ statusCode: 200, sku: r.sku, offerId: r.offers?.[0]?.offerId }))
        });
      }
      return jsonRes({}, 200);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('collects per-item preview_token + floor/clamp metadata from a dry_run batch, then applies with fresh idempotency keys', async () => {
    const dryRes = await repriceApplyPost({
      request: makeReq({
        dry_run: true,
        items: [
          { id: ITEM_A, suggested_price: 90.00, tier: '31-60d' },
          { id: ITEM_B, suggested_price: 40.00, tier: '90d+' }
        ]
      }),
      env
    });
    const dryJson = await dryRes.json();
    assert.equal(dryRes.status, 200);
    assert.equal(dryJson.dry_run, true);
    assert.equal(dryJson.results.length, 2);

    const rowA = dryJson.results.find(r => r.id === ITEM_A);
    const rowB = dryJson.results.find(r => r.id === ITEM_B);
    assert.equal(rowA.new_price, 90);
    assert.equal(rowA.floor_clamped, false);
    assert.equal(rowA.requested_price, 90);
    assert.ok(rowA.preview_token && rowA.preview_token.includes('.'));
    // Item B's proposed markdown breaches its floor, so the server clamps it.
    assert.equal(rowB.floor_clamped, true);
    assert.equal(rowB.new_price, 52.22);
    assert.equal(rowB.break_even_floor, 52.22);
    assert.equal(rowB.requested_price, 40);
    assert.equal(dryJson.preview_tokens[ITEM_A], rowA.preview_token);
    assert.equal(dryJson.preview_tokens[ITEM_B], rowB.preview_token);
    // A dry run never touches eBay or D1 prices.
    assert.equal(calls.some(c => c.url.includes('bulk_update_price_quantity')), false);
    assert.equal(priceOf(ITEM_A), 100);
    assert.equal(priceOf(ITEM_B), 50);

    // Apply sends the per-item preview_token and a fresh idempotency_key per item.
    const applyRes = await repriceApplyPost({
      request: makeReq({
        dry_run: false,
        items: [
          {
            id: ITEM_A,
            suggested_price: rowA.requested_price,
            tier: '31-60d',
            sync_ebay: true,
            preview_token: rowA.preview_token,
            idempotency_key: 'aging_item-aging-a_attempt1'
          },
          {
            id: ITEM_B,
            suggested_price: rowB.requested_price,
            tier: '90d+',
            sync_ebay: true,
            preview_token: rowB.preview_token,
            idempotency_key: 'aging_item-aging-b_attempt1'
          }
        ]
      }),
      env
    });
    const applyJson = await applyRes.json();
    assert.equal(applyRes.status, 200);
    assert.equal(applyJson.success, true);
    assert.equal(applyJson.updated_count, 2);
    assert.equal(applyJson.failed_count, 0);
    assert.equal(priceOf(ITEM_A), 90);
    assert.equal(priceOf(ITEM_B), 52.22);

    const auditKeys = db._raw
      .prepare('SELECT idempotency_key FROM sync_audit WHERE user_id = ? AND idempotency_key IS NOT NULL')
      .all(USER_ID)
      .map(r => r.idempotency_key);
    assert.ok(auditKeys.includes('aging_item-aging-a_attempt1'));
    assert.ok(auditKeys.includes('aging_item-aging-b_attempt1'));

    const bulkCalls = calls.filter(c => c.url.includes('bulk_update_price_quantity'));
    assert.equal(bulkCalls.length, 2);
    assert.deepEqual(bulkCalls[0].body, {
      requests: [{ sku: SKU_A, offers: [{ offerId: OFFER_A, price: { currency: 'USD', value: '90.00' } }] }]
    });
  });

  it('rejects a consumed token with 409 + retry_preview_token and leaves the Outpost price unchanged', async () => {
    const dryJson = await (await repriceApplyPost({
      request: makeReq({
        dry_run: true,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d' }]
      }),
      env
    })).json();
    const token = dryJson.results[0].preview_token;

    const firstJson = await (await repriceApplyPost({
      request: makeReq({
        dry_run: false,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d', sync_ebay: true, preview_token: token, idempotency_key: 'aging_a_consumed_1' }]
      }),
      env
    })).json();
    assert.equal(firstJson.success, true);
    assert.equal(priceOf(ITEM_A), 90);

    // Reusing the now-consumed token with a fresh key must fail closed.
    const reuseRes = await repriceApplyPost({
      request: makeReq({
        dry_run: false,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d', sync_ebay: true, preview_token: token, idempotency_key: 'aging_a_consumed_2' }]
      }),
      env
    });
    assert.equal(reuseRes.status, 409);
    const reuseJson = await reuseRes.json();
    assert.equal(reuseJson.success, false);
    assert.equal(reuseJson.code, 'STALE_PREVIEW');
    assert.ok(reuseJson.retry_preview_token);
    assert.notEqual(reuseJson.retry_preview_token, token);
    assert.equal(priceOf(ITEM_A), 90);
    assert.equal(Array.isArray(reuseJson.results), false, 'batch aborts without per-row results');

    // 4-part hydration used by the modal.
    const card = formatStructuredModalError({ data: reuseJson, message: reuseJson.error });
    assert.equal(card.code, 'STALE_PREVIEW');
    assert.match(card.reason, /changed since this preview was created/i);
    assert.match(card.unchanged, /90\.00/);
    assert.ok(card.nextStep.length > 0);
  });

  it('surfaces an eBay rejection as a 4-part card with retry_preview_token and zero D1 price change', async () => {
    const dryJson = await (await repriceApplyPost({
      request: makeReq({
        dry_run: true,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d' }]
      }),
      env
    })).json();
    const token = dryJson.results[0].preview_token;

    simulate25016 = true;
    const failRes = await repriceApplyPost({
      request: makeReq({
        dry_run: false,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d', sync_ebay: true, preview_token: token, idempotency_key: 'aging_a_ebay_1' }]
      }),
      env
    });
    const failJson = await failRes.json();
    assert.equal(failJson.success, false);
    assert.equal(failJson.code, 'EBAY_25016');
    const failedRow = failJson.results.find(r => r.id === ITEM_A);
    assert.equal(failedRow.success, false);
    assert.equal(failedRow.code, 'EBAY_25016');
    assert.match(failedRow.error, /25016/);
    assert.match(failedRow.unchanged_note, /100\.00/);
    assert.ok(failedRow.next_step.length > 0);
    assert.ok(failedRow.retry_preview_token);
    // Outpost price stays unchanged when eBay rejects.
    assert.equal(priceOf(ITEM_A), 100);

    const card = formatStructuredModalError({ data: failedRow, message: failedRow.error });
    assert.equal(card.code, 'eBay Error 25016');
    assert.equal(card.field, 'DESCRIPTION');
    assert.match(card.reason, /description/i);
    assert.match(card.unchanged, /100\.00/);
    assert.ok(card.nextStep.length > 0);
    assert.equal([card.code, card.reason, card.unchanged, card.nextStep].every(v => Boolean(v)), true);
  });

  it('completes the retry after the preview token is refreshed', async () => {
    const dryJson = await (await repriceApplyPost({
      request: makeReq({
        dry_run: true,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d' }]
      }),
      env
    })).json();
    const firstToken = dryJson.results[0].preview_token;

    simulate25016 = true;
    const failJson = await (await repriceApplyPost({
      request: makeReq({
        dry_run: false,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d', sync_ebay: true, preview_token: firstToken, idempotency_key: 'aging_a_retry_1' }]
      }),
      env
    })).json();
    const retryToken = failJson.results.find(r => r.id === ITEM_A).retry_preview_token;
    assert.ok(retryToken);
    assert.notEqual(retryToken, firstToken);
    assert.equal(priceOf(ITEM_A), 100);

    // Retry: the modal re-runs the dry_run preview, then resends with the refreshed token + a new key.
    const refreshed = await (await repriceApplyPost({
      request: makeReq({
        dry_run: true,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d' }]
      }),
      env
    })).json();
    const freshToken = refreshed.results[0].preview_token;
    assert.notEqual(freshToken, firstToken);
    assert.equal(refreshed.results[0].new_price, 90);

    simulate25016 = false;
    const okJson = await (await repriceApplyPost({
      request: makeReq({
        dry_run: false,
        items: [{ id: ITEM_A, suggested_price: 90.00, tier: '31-60d', sync_ebay: true, preview_token: freshToken, idempotency_key: 'aging_a_retry_2' }]
      }),
      env
    })).json();
    assert.equal(okJson.success, true);
    assert.equal(priceOf(ITEM_A), 90);
    assert.equal(okJson.results.find(r => r.id === ITEM_A).ebay_sync_status, 'success');
  });
});
