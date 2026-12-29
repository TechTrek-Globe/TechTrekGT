import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import {
  EBAY_FIELD_LIMITS,
  clampEbayFieldValue,
  clampEbayAspects,
  buildEbayFieldLimitsPromptBlock
} from '../src/utils/ebayFieldLimits.js';
import {
  PLATFORM_RULES_REGISTRY,
  buildPlatformSystemPrompt
} from '../src/utils/platformListingRules.js';
import {
  AI_SCOPE_IDS,
  enforceAiScopeFields
} from '../src/utils/aiScopes.js';
import {
  generateEbayListingHtml,
  isDuplicateParagraph
} from '../src/utils/ebayTemplate.js';
import { generateEbayCopy } from '../src/utils/listingCopyGenerator.js';
import {
  generateAiPlatformListing,
  generateScopedAiListing
} from '../functions/api/ai/generate-ebay-details.js';
import {
  INVENTORY_DESCRIPTION_MAX_CHARS,
  CONDITION_DESCRIPTION_MAX_CHARS,
  OFFER_DESCRIPTION_MAX_CHARS,
  buildPushPreview,
  executePushWrite
} from '../functions/utils/syncPreview.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

function makeMockDb() {
  const auditRows = [];
  const snapshots = new Map();
  const items = new Map();

  function makeStmt(sql, bound = []) {
    return {
      _sql: sql,
      _bound: bound,
      bind(...args) {
        return makeStmt(sql, args);
      },
      async run() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('INSERT INTO sync_audit')) {
          auditRows.push({ sql: s, bound });
        }
        if (s.startsWith('UPDATE auction_items SET attributes = ?')) {
          const [nextAttrs, id] = bound;
          const existing = items.get(id);
          if (existing) items.set(id, { ...existing, attributes: nextAttrs });
        }
        return { success: true, meta: { changes: 1 } };
      },
      async first() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM ebay_sync_snapshots')) {
          return snapshots.get(bound[0]) || null;
        }
        if (s.includes('FROM sync_audit')) {
          return null;
        }
        if (s.includes('FROM auction_items')) {
          return items.get(bound[0]) || null;
        }
        return null;
      },
      async all() {
        return { results: [] };
      }
    };
  }

  return {
    auditRows,
    snapshots,
    items,
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      const results = [];
      for (const st of stmts) results.push(await st.run());
      return results;
    }
  };
}

function makeLongSanitizedHtml(targetLen = 5700) {
  const intro = '<div style="max-width:900px;background-color:#ffffff;color:#111111;"><p>Hand-signed Edmonton Oilers memorabilia puck authenticated for display.</p><ul>';
  const itemLi = '<li><strong>Detail:</strong> Authentic collector edition feature note for display quality.</li>';
  let out = intro;
  while (out.length < targetLen - 16) out += itemLi;
  return out.slice(0, targetLen - 11) + '</ul></div>';
}

describe('Canonical eBay field character-limit registry', () => {
  test('defines exact canonical limits and reuses them across registries and syncPreview', () => {
    assert.deepEqual(EBAY_FIELD_LIMITS, {
      title: 80,
      subtitle: 55,
      sku: 50,
      conditionDescription: 1000,
      aspectName: 40,
      aspectValue: 65,
      inventoryDescription: 4000,
      offerListingDescription: 500000
    });
    assert.equal(PLATFORM_RULES_REGISTRY.ebay.titleMaxUtf16, 80);
    assert.equal(PLATFORM_RULES_REGISTRY.ebay.descriptionMaxChars, 500000);
    assert.equal(INVENTORY_DESCRIPTION_MAX_CHARS, 4000);
    assert.equal(CONDITION_DESCRIPTION_MAX_CHARS, 1000);
    assert.equal(OFFER_DESCRIPTION_MAX_CHARS, 500000);

    const promptBlock = buildEbayFieldLimitsPromptBlock();
    assert.match(promptBlock, /80 characters max/);
    assert.match(promptBlock, /55 characters max/);
    assert.match(promptBlock, /50 characters max/);
    assert.match(promptBlock, /1,000 characters max/);
    assert.match(promptBlock, /40 characters max/);
    assert.match(promptBlock, /65 characters max/);
    assert.match(promptBlock, /4,000 characters max/);
    assert.match(promptBlock, /500,000 characters max/);

    const ebaySystemPrompt = buildPlatformSystemPrompt('ebay');
    assert.ok(ebaySystemPrompt.includes('1,000 characters max'));
    assert.ok(ebaySystemPrompt.includes('65 characters max'));
    assert.ok(ebaySystemPrompt.includes('NEVER repeat the Block 1 item overview paragraph'));
  });

  test('clamps oversized title, conditionDescription, subtitle, sku, and aspect names/values deterministically', () => {
    const longTitle = 'Wayne Gretzky Signed Edmonton Oilers Authentic Display Hockey Puck With Special Championship Inscription Extra Words Here';
    const tc = clampEbayFieldValue('title', longTitle);
    assert.equal(tc.clamped, true);
    assert.ok(tc.value.length <= 80);
    assert.equal(tc.limit, 80);

    const longCond = 'Clean display condition. '.repeat(60);
    const cc = clampEbayFieldValue('conditionDescription', longCond);
    assert.equal(cc.clamped, true);
    assert.ok(cc.value.length <= 1000);
    assert.equal(cc.limit, 1000);

    const asp = clampEbayAspects({
      'Very Long Custom Aspect Name Exceeding Forty Characters Limit': [
        'This single aspect value is definitely way longer than sixty five characters allowed by eBay'
      ],
      Team: ['Edmonton Oilers']
    });
    assert.ok(asp.clamped_fields.length >= 2);
    for (const [k, vals] of Object.entries(asp.aspects)) {
      assert.ok(k.length <= 40, `Aspect name must be <= 40 chars: ${k}`);
      for (const v of vals) {
        assert.ok(v.length <= 65, `Aspect value must be <= 65 chars: ${v}`);
      }
    }
  });
});

describe('AI Update Item prompt injection and post-AI clamping', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('clamps oversized AI scoped outputs and sanitizes description HTML', async () => {
    const longCond = 'Excellent condition collectible piece. '.repeat(45);
    const longAspectVal = 'Super lengthy specification description value that exceeds sixty five characters easily';
    const capturedPrompts = [];

    globalThis.fetch = async (_url, init = {}) => {
      const body = JSON.parse(init.body || '{}');
      capturedPrompts.push(body?.systemInstruction?.parts?.[0]?.text || '');
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                condition_subheader: longCond,
                features: ['Clean signature', 'Ships protected'],
                description: 'A crisp signed puck ready for display.',
                specs: {
                  'Very Long Specification Label That Exceeds Forty Chars Easily': longAspectVal,
                  Team: 'Edmonton Oilers'
                },
                compatibility: ''
              })
            }]
          }
        }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const env = { GEMINI_API_KEY: 'test-key-limits' };
    const res = await generateScopedAiListing(env, { title: 'Bill Ranford Signed Puck' }, AI_SCOPE_IDS.LISTING_COPY);
    assert.equal(res.success, true);
    assert.ok(capturedPrompts[0].includes('1,000 characters max'));
    assert.ok(capturedPrompts[0].includes('65 characters max'));
    assert.ok(res.proposed.condition_subheader.length <= 1000);
    assert.ok(res.clamped_fields.some(cf => cf.field === 'condition_subheader'));
    assert.ok(res.clamped_fields.some(cf => cf.field.startsWith('spec_name:')));
    assert.ok(res.clamped_fields.some(cf => cf.field.startsWith('spec:')));

    for (const line of res.proposed.specs.split('\n')) {
      const idx = line.indexOf(':');
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      assert.ok(k.length <= 40);
      assert.ok(v.length <= 65);
    }

    const enforcedTitle = enforceAiScopeFields(
      AI_SCOPE_IDS.TITLE_SUGGESTIONS,
      {
        channel_titles: {
          ebay: ['This eBay Title Suggestion Is Deliberately Far Over Eighty Characters Long For Clamping Verification']
        }
      },
      { platform: 'ebay' }
    );
    assert.ok(enforcedTitle.proposed.channel_titles.ebay[0].length <= 80);
    assert.ok(enforcedTitle.clamped_fields.some(cf => cf.field === 'channel_titles.ebay'));

    const enforcedHtml = enforceAiScopeFields(
      AI_SCOPE_IDS.FULL_OPTIMIZE,
      {
        channel_title: 'Oversized Title '.repeat(8).trim(),
        description_html: '<div vocab="https://schema.org"><p>Check <a href="https://example.com/item">our site</a> or visit www.example.com</p></div>'
      },
      { platform: 'ebay' }
    );
    assert.ok(enforcedHtml.proposed.channel_title.length <= 80);
    assert.ok(!enforcedHtml.proposed.description_html.includes('<a '));
    assert.ok(!enforcedHtml.proposed.description_html.includes('example.com'));
    assert.ok(!enforcedHtml.proposed.description_html.includes('schema.org'));
  });

  test('generateAiPlatformListing clamps oversized ebay title, subtitle, sku, condition_description, and item_specifics', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              title: 'Wayne Gretzky Signed Edmonton Oilers Hockey Puck Extra Overflow Words Beyond Eighty Characters',
              subtitle: 'Extra long subtitle text that definitely exceeds fifty five character eBay maximum',
              sku: 'OP-VERY-LONG-SKU-IDENTIFIER-THAT-EXCEEDS-FIFTY-CHARACTERS-LIMIT',
              condition_description: 'Very clean vintage display piece. '.repeat(45),
              item_specifics: {
                Team: 'Edmonton Oilers',
                Notes: 'Oversized item specific value that easily exceeds the sixty five character limit on eBay'
              },
              description_html: '<div><p>Verify at <a href="https://external.example.com">link</a>.</p></div>'
            })
          }]
        }
      }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    const res = await generateAiPlatformListing(
      { GEMINI_API_KEY: 'test-key-plat' },
      { platform: 'ebay', title: 'Wayne Gretzky Signed Puck', notes: 'Clean signed puck' }
    );
    assert.equal(res.success, true);
    assert.ok(res.payload.title.length <= 80);
    assert.ok(res.payload.subtitle.length <= 55);
    assert.ok(res.payload.sku.length <= 50);
    assert.ok(res.payload.condition_description.length <= 1000);
    assert.ok(String(res.payload.item_specifics.Notes).length <= 65);
    assert.ok(!res.payload.description_html.includes('<a '));
    assert.ok(!res.payload.description_html.includes('external.example.com'));
    assert.ok(res.clamped_fields.length >= 4);
  });

  test('WorkspaceAiPanel SSR renders clamped field indicator banner', async () => {
    const server = await createServer({
      root: outpostRoot,
      configFile: false,
      plugins: [react()],
      optimizeDeps: { noDiscovery: true },
      ssr: { external: ['react', 'react-dom'] },
      server: { middlewareMode: true },
      appType: 'custom'
    });
    try {
      const React = requireFromOutpost('react');
      const { renderToStaticMarkup } = requireFromOutpost('react-dom/server');
      const { WorkspaceAiPanel } = await server.ssrLoadModule('/src/components/listing/WorkspaceAiPanel.jsx');
      const html = renderToStaticMarkup(React.createElement(WorkspaceAiPanel, {
        isOpen: true,
        selectedScope: AI_SCOPE_IDS.DESCRIPTION_ONLY,
        activePlatform: 'ebay',
        pendingProposal: {
          scope: AI_SCOPE_IDS.DESCRIPTION_ONLY,
          diffs: [{ field: 'condition_subheader', label: 'Condition Subheader', before: 'old', after: 'new', isHtml: false }],
          clamped_fields: [{ field: 'condition_subheader', original_length: 1200, clamped_length: 998, limit: 1000 }]
        }
      }));
      assert.ok(html.includes('workspace-ai-clamped-notice'));
      assert.ok(html.includes('Clamped 1 field(s) to fit eBay character limits'));
      assert.ok(html.includes('condition_subheader (1200 -&gt; 998, max 1000)'));
    } finally {
      await server.close();
    }
  });
});

describe('Description push >4,000-char HTML to offer.listingDescription and D1 sync', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('pushes 5,700-char sanitized HTML to offer.listingDescription, omits product.description, and updates D1 so listing is in-sync', async () => {
    const db = makeMockDb();
    const env = { DB: db, JWT_SECRET: 'test-secret-push-5700-bytes-key-1234567890' };
    const longHtml = makeLongSanitizedHtml(5700);
    assert.equal(longHtml.length, 5700);

    const item = {
      id: 'item-desc-5700',
      user_id: 'usr-test-1',
      sku: 'OP-DESC-5700',
      item_name: 'Bill Ranford Signed Hockey Puck',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: '336900000001',
      ebay_offer_id: '426900000001',
      ebay_inventory_sku: 'OP-DESC-5700',
      current_list_price: 75,
      buyer_shipping_cost: 6.95,
      quantity: 1,
      attributes: JSON.stringify({
        ebay_title: 'Bill Ranford Signed Hockey Puck',
        ebay_aspects: { Sport: ['Ice Hockey'] },
        category_id: '27286'
      })
    };
    db.items.set(item.id, item);

    let liveInventory = {
      sku: item.ebay_inventory_sku,
      condition: 'USED_EXCELLENT',
      product: {
        title: 'Bill Ranford Signed Hockey Puck',
        description: '<p>Old short description</p>',
        aspects: { Sport: ['Ice Hockey'] },
        imageUrls: ['https://i.ebayimg.com/images/g/TEST123/s-l1600.jpg']
      },
      availability: { shipToLocationAvailability: { quantity: 1 } }
    };
    let liveOffer = {
      offerId: item.ebay_offer_id,
      sku: item.ebay_inventory_sku,
      marketplaceId: 'EBAY_US',
      format: 'FIXED_PRICE',
      status: 'PUBLISHED',
      categoryId: '27286',
      availableQuantity: 1,
      listingDescription: '<p>Old short description</p>',
      pricingSummary: { price: { currency: 'USD', value: '75.00' } },
      listing: { listingId: item.ebay_listing_id, listingStatus: 'ACTIVE', soldQuantity: 0 }
    };

    const writtenPayloads = { inventory: null, offer: null };
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (init.method === 'PUT' && u.includes('/sell/inventory/v1/inventory_item/')) {
        const body = JSON.parse(init.body || '{}');
        writtenPayloads.inventory = body;
        liveInventory = { ...body, sku: item.ebay_inventory_sku };
        return new Response(null, { status: 204 });
      }
      if (init.method === 'PUT' && u.includes('/sell/inventory/v1/offer/')) {
        const body = JSON.parse(init.body || '{}');
        writtenPayloads.offer = body;
        liveOffer = { ...liveOffer, ...body };
        return new Response(null, { status: 204 });
      }
      if ((!init.method || init.method === 'GET') && u.includes('/sell/inventory/v1/inventory_item/')) {
        return new Response(JSON.stringify(liveInventory), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if ((!init.method || init.method === 'GET') && u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({ offers: [liveOffer] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const preview = await buildPushPreview({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory,
      liveOffer,
      patch: { description: longHtml }
    });
    const descField = preview.fields.find(f => f.field === 'description');
    assert.equal(descField.changed, true);
    assert.equal(descField.meta.inventory_description_skipped, true);

    const pushRes = await executePushWrite({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory,
      liveOffer,
      accessToken: 'test-token',
      ebayListingId: item.ebay_listing_id,
      ebayOfferId: item.ebay_offer_id,
      ebayInventorySku: item.ebay_inventory_sku,
      selectedFields: ['description'],
      patch: { description: longHtml },
      previewToken: preview.preview_token,
      payloadHash: preview.payload_hash,
      route: '/api/ebay/revise-item',
      forceSkipTokenVerify: true
    });

    assert.equal(pushRes.ok, true);
    assert.equal(pushRes.inventory_description_skipped, true);
    assert.equal('description' in writtenPayloads.inventory.product, false);
    assert.equal(writtenPayloads.offer.listingDescription, longHtml);
    assert.equal(writtenPayloads.offer.listingDescription.length, 5700);
    assert.equal(pushRes.unpersisted_fields.length, 0);

    // D1 attributes.ebay_description must be persisted even on /api/ebay/revise-item when previously absent
    const updatedItem = db.items.get(item.id);
    const updatedAttrs = JSON.parse(updatedItem.attributes);
    assert.equal(updatedAttrs.ebay_description, longHtml);

    // Subsequent preview reports in-sync (no_changes: true)
    const followUp = await buildPushPreview({
      env,
      userId: item.user_id,
      actor: 'owner',
      item: updatedItem,
      liveInventory,
      liveOffer,
      patch: {}
    });
    assert.equal(followUp.no_changes, true);
  });

  test('EditTabListing persists ebay_description on Save to Outpost and emits canonical description on push', () => {
    const modalSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/EditItemModal.jsx'), 'utf8');
    const listingSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/edit/EditTabListing.jsx'), 'utf8');
    assert.ok(modalSrc.includes('latestEbayHtmlRef.current'), 'EditItemModal must track latest eBay HTML for Save to Outpost');
    assert.ok(listingSrc.includes('onLatestEbayHtml'), 'EditTabListing must report latest eBay HTML to EditItemModal');
    assert.doesNotMatch(listingSrc, /onRequestPushPreview\(\{[\s\S]*?description_html:/, 'EditTabListing must not emit legacy description_html key');
  });
});

describe('eBay HTML description paragraph deduplication', () => {
  test('never repeats long description (>780 chars), matching conditionDetails, or AI lead paragraph', () => {
    const longParagraph = 'This collectible signed hockey puck commemorates the historic championship run with bold silver autograph placement across the front logo panel and clean display edges. '.repeat(6).trim();
    assert.ok(longParagraph.length > 780);

    const html = generateEbayListingHtml({
      title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck',
      athlete: 'Bill Ranford',
      teamOrBand: 'Edmonton Oilers',
      condition: 'Like New',
      conditionDetails: longParagraph,
      description: longParagraph,
      aiGeneratedMiddleSection: `<div style="background-color:#ffffff;"><p>${longParagraph}</p><ul><li><strong>Team:</strong> Edmonton Oilers</li></ul></div>`
    });

    const occurrences = html.split('commemorates the historic championship run').length - 1;
    assert.ok(occurrences <= 6, `Long description must appear once (6 repeats inside single paragraph), saw ${occurrences}`);
    assert.equal(isDuplicateParagraph(longParagraph, [longParagraph]), true);
    assert.ok(!html.includes('<a '));
    assert.ok(!html.includes('schema.org'));
  });

  test('Block 4 Buyer Note does not repeat conditionDetails on standard items', () => {
    const uniqueConditionNote = 'Crisp factory sealed corners with zero retail shelf wear visible on box flaps.';
    const copy = generateEbayCopy({
      item_name: 'Sony WH-1000XM5 Wireless Headphones',
      brand: 'Sony',
      category: 'Electronics'
    }, {
      condition: 'Brand New',
      conditionHeader: 'FACTORY SEALED',
      conditionSubheader: uniqueConditionNote,
      description: 'Active noise cancelling over-ear wireless headphones with carrying case.'
    });

    const count = copy.insertHtml.split(uniqueConditionNote).length - 1;
    assert.equal(count, 1, `conditionDetails must appear at most once in insertHtml, saw ${count}`);
    assert.ok(!copy.htmlBody.includes('<a '));
    assert.ok(!copy.htmlBody.includes('schema.org'));
  });
});
