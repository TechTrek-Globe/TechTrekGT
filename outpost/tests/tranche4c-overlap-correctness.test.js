/**
 * Tranche 4C (Overlap and Correctness Sweep: items 4c and 4d) acceptance tests.
 * Evidence fixture: Fred McGriff bat OP-260727-PBHM (eBay 336898745307).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import {
  TIMELINE_SOURCES,
  classifyAuditTimelineSource,
  buildUnifiedItemTimeline
} from '../src/utils/itemTimeline.js';
import { computeDaysOnMarket } from '../functions/utils/auction.js';
import { computeListingCompleteness } from '../functions/utils/listingCompleteness.js';
import { dedupeAspectMapKeys } from '../functions/utils/ebayAspects.js';
import { onRequestGet as itemHistoryGetHandler } from '../functions/api/items/[id]/history.js';
import { createToken } from '../functions/utils/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

const MCGRIFF_FIXTURE = Object.freeze({
  id: 'item-mcgriff-pbhm',
  sku: 'OP-260727-PBHM',
  item_name: 'Fred McGriff Signed Autographed Baseball Bat',
  ebay_title: 'Fred McGriff Signed Baseball Bat Crime Dog JSA Authenticated',
  category: 'Bat',
  athlete_person: 'Fred McGriff',
  team_or_band: 'Atlanta Braves',
  sport_genre: 'Baseball',
  brand: 'Rawlings',
  authenticator: 'JSA',
  cert_number: 'PBHM12345',
  cert_verified: 1,
  item_condition: 'Like New',
  condition_notes: 'Clean barrel, crisp blue ink signature with JSA hologram intact.',
  notes: 'INTERNAL_ONLY_LOT_REF_998877',
  included_in_sale: 'Signed bat and JSA COA card',
  status: 'Listed',
  listing_status: 'Active',
  platform: 'eBay',
  ebay_listing_id: '336898745307',
  date_listed: '2026-11-15',
  current_list_price: 114.99,
  floor_price: 112.23,
  min_sell_price: 112.23,
  true_total_cost: 79.82,
  unit_price: 72.00,
  est_shipping_cost: 14.50,
  buyer_shipping_cost: 0,
  platform_fee_pct: 0.136,
  platform_flat_fee: 0.40,
  target_margin_pct: 0.15,
  weight_oz: 48,
  pkg_length_in: 36,
  pkg_width_in: 5,
  pkg_height_in: 5,
  image_url: 'https://i.ebayimg.com/images/g/mcgriff1/s-l1600.jpg',
  image_urls: [
    'https://i.ebayimg.com/images/g/mcgriff1/s-l1600.jpg',
    'https://i.ebayimg.com/images/g/mcgriff2/s-l1600.jpg',
    'https://i.ebayimg.com/images/g/mcgriff3/s-l1600.jpg'
  ],
  is_vinescout: 0,
  attributes: JSON.stringify({
    specs: 'Barrel: Black\nBrand: Rawlings',
    features: 'Hand-signed in blue ink\nJSA Witness hologram',
    ebay_description: '<p>Authentic Fred McGriff signed Rawlings baseball bat with JSA hologram certification. Clean barrel with crisp blue ink autograph. Ships carefully packed in a sturdy bat tube.</p>',
    category_id: '27286',
    ebay_aspects: {
      'Brand:': ['Rawlings'],
      Brand: ['Rawlings'],
      '  sport :  ': ['Baseball'],
      Sport: 'Baseball',
      Player: ['Fred McGriff']
    },
    ebay_aspects_required: ['Brand', 'Sport'],
    image_urls: [
      'https://i.ebayimg.com/images/g/mcgriff1/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/mcgriff2/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/mcgriff3/s-l1600.jpg'
    ]
  })
});

const SAMPLE_AUDIT_ROWS = [
  {
    id: 'aud_1',
    operation_id: 'op_push_1',
    phase: 'outcome',
    user_id: 'u1',
    item_id: MCGRIFF_FIXTURE.id,
    actor: 'jon_ui',
    operation: 'push_to_ebay',
    direction: 'outpost_to_ebay',
    result: 'applied',
    ebay_listing_id: '336898745307',
    changes: [{ field: 'title', before: 'Old title', after: MCGRIFF_FIXTURE.ebay_title }],
    reversible: 1,
    created_at: '2026-12-28T16:00:00Z'
  },
  {
    id: 'aud_2',
    operation_id: 'op_edit_notes',
    phase: 'single',
    user_id: 'u1',
    item_id: MCGRIFF_FIXTURE.id,
    actor: 'jon_ui',
    operation: 'local_edit',
    direction: 'local_only',
    result: 'applied',
    changes: [{ field: 'condition_notes', before: 'Old notes', after: MCGRIFF_FIXTURE.condition_notes }],
    reversible: 1,
    created_at: '2026-12-28T14:00:00Z'
  },
  {
    id: 'aud_3',
    operation_id: 'op_edit_price',
    phase: 'single',
    user_id: 'u1',
    item_id: MCGRIFF_FIXTURE.id,
    actor: 'jon_ui',
    operation: 'local_edit',
    direction: 'local_only',
    result: 'applied',
    changes: [{ field: 'current_list_price', before: 129.99, after: 114.99 }],
    reversible: 1,
    created_at: '2026-12-27T18:00:00Z'
  },
  {
    id: 'aud_4',
    operation_id: 'op_comps_stub',
    phase: 'single',
    user_id: 'u1',
    item_id: MCGRIFF_FIXTURE.id,
    actor: 'jon_ui',
    operation: 'pull_ebay_comps',
    direction: 'ebay_to_outpost',
    result: 'no_changes',
    changes: [],
    reversible: 0,
    created_at: '2026-12-28T15:00:02Z'
  }
];

const SAMPLE_COMP_SNAPSHOTS = [
  {
    id: 'cs_mcgriff_1',
    item_id: MCGRIFF_FIXTURE.id,
    source: 'ebay_browse',
    status: 'success',
    query_text: 'Fred McGriff Signed Bat JSA',
    entries_count: 8,
    valid_count: 6,
    p25_landed: 99.99,
    median_landed: 119.99,
    p75_landed: 149.99,
    item_price_at_fetch: 114.99,
    item_floor_at_fetch: 112.23,
    actor: 'jon_ui',
    fetched_at: '2026-12-28T15:00:00Z'
  }
];

describe('Tranche 4C: (4c) Single photo manager ownership guards', () => {
  it('mounts PhotoDropExtractor and PhotoVerificationPanel strictly inside EditTabDetails', () => {
    const editDir = path.join(outpostRoot, 'src/components/edit');
    const editFiles = fs.readdirSync(editDir).filter(f => f.endsWith('.jsx'));
    for (const file of editFiles) {
      const content = fs.readFileSync(path.join(editDir, file), 'utf8');
      if (file === 'EditTabDetails.jsx') {
        assert.ok(content.includes('<PhotoDropExtractor'), 'EditTabDetails must mount PhotoDropExtractor');
        assert.ok(content.includes('<PhotoVerificationPanel'), 'EditTabDetails must mount PhotoVerificationPanel');
        assert.ok(content.includes('data-testid="item-photo-manager"'), 'EditTabDetails must expose item-photo-manager container');
        assert.ok(content.includes('handleReorderGalleryImage'), 'EditTabDetails must support gallery reordering');
      } else {
        assert.equal(content.includes('PhotoDropExtractor'), false, `${file} must not import/mount PhotoDropExtractor`);
        assert.equal(content.includes('PhotoVerificationPanel'), false, `${file} must not import/mount PhotoVerificationPanel`);
        assert.equal(content.includes('interpretListingPhotosApi'), false, `${file} must not call AI photo interpret`);
        assert.equal(content.includes('verifyItemPhotos'), false, `${file} must not trigger eBay photo health checks`);
      }
    }
  });

  it('keeps zero duplicate standalone audit/history panels outside EditTabHistory', () => {
    const editDir = path.join(outpostRoot, 'src/components/edit');
    const editFiles = fs.readdirSync(editDir).filter(f => f.endsWith('.jsx'));
    for (const file of editFiles) {
      const content = fs.readFileSync(path.join(editDir, file), 'utf8');
      if (file === 'EditTabHistory.jsx') {
        assert.ok(content.includes('data-testid="item-timeline-owner"'));
        assert.ok(content.includes('data-testid="timeline-source-filters"'));
      } else {
        assert.equal(content.includes('getItemAuditHistory'), false, `${file} must not fetch item audit history`);
        assert.equal(content.includes('previewSyncUndo'), false, `${file} must not duplicate undo panel`);
        assert.equal(content.includes('Immutable Audit History'), false, `${file} must not render duplicate audit history panel`);
      }
    }
  });
});

describe('Tranche 4C: (4d) Unified item timeline logic and API endpoint', () => {
  it('merges Activity, Sync Audit, and Price/Comp chronologically with source labels and stub dedupe', () => {
    assert.equal(classifyAuditTimelineSource(SAMPLE_AUDIT_ROWS[0]), TIMELINE_SOURCES.SYNC_AUDIT);
    assert.equal(classifyAuditTimelineSource(SAMPLE_AUDIT_ROWS[1]), TIMELINE_SOURCES.ACTIVITY);
    assert.equal(classifyAuditTimelineSource(SAMPLE_AUDIT_ROWS[2]), TIMELINE_SOURCES.PRICE_COMP);
    assert.equal(classifyAuditTimelineSource(SAMPLE_AUDIT_ROWS[3]), TIMELINE_SOURCES.PRICE_COMP);

    const unified = buildUnifiedItemTimeline({
      auditRecords: SAMPLE_AUDIT_ROWS,
      compSnapshots: SAMPLE_COMP_SNAPSHOTS
    });

    // op_comps_stub is deduplicated against cs_mcgriff_1 (2s delta, no field changes)
    assert.equal(unified.entries.length, 4);
    assert.deepEqual(unified.source_counts, {
      all: 4,
      activity: 1,
      sync_audit: 1,
      price_comp: 2
    });

    // Chronological newest-first order
    assert.deepEqual(
      unified.entries.map(e => `${e.source}:${e.entry_type}:${e.id}`),
      [
        'sync_audit:audit:audit_op_push_1',
        'price_comp:comp_snapshot:comp_snap_cs_mcgriff_1',
        'activity:audit:audit_op_edit_notes',
        'price_comp:audit:audit_op_edit_price'
      ]
    );

    // Every entry labeled by source
    assert.deepEqual(
      unified.entries.map(e => e.source_label),
      ['Sync Audit', 'Price/Comp', 'Activity', 'Price/Comp']
    );

    // Source filtering preserves overall source_counts
    const onlyPriceComp = buildUnifiedItemTimeline({
      auditRecords: SAMPLE_AUDIT_ROWS,
      compSnapshots: SAMPLE_COMP_SNAPSHOTS,
      source: 'price_comp'
    });
    assert.equal(onlyPriceComp.entries.length, 2);
    assert.equal(onlyPriceComp.source_counts.all, 4);
  });

  it('returns additive timeline fields from GET /api/items/:id/history with positional bindings', async () => {
    const secret = 'test-jwt-secret-tranche4c';
    const token = await createToken({ userId: 'u1', tv: 1 }, secret, 3600);
    const boundCalls = [];

    const mockDb = {
      prepare(sql) {
        return {
          bind(...args) {
            boundCalls.push({ sql, args });
            return {
              async first() {
                if (/FROM users/i.test(sql)) return { id: 'u1', token_version: 1, is_suspended: 0 };
                return null;
              },
              async all() {
                if (/FROM sync_audit/i.test(sql) && /undo_of IS NOT NULL/i.test(sql)) return { results: [] };
                if (/FROM sync_audit/i.test(sql)) {
                  return {
                    results: SAMPLE_AUDIT_ROWS.map(r => ({
                      ...r,
                      changes_json: JSON.stringify(r.changes),
                      ebay_error_json: null
                    }))
                  };
                }
                if (/FROM item_comp_snapshots/i.test(sql)) {
                  return { results: SAMPLE_COMP_SNAPSHOTS };
                }
                return { results: [] };
              }
            };
          }
        };
      }
    };

    const req = new Request(`https://techtrekgt.com/outpost/api/items/${MCGRIFF_FIXTURE.id}/history?source=price_comp`, {
      headers: { Cookie: `auth_token=${token}` }
    });
    const res = await itemHistoryGetHandler({
      request: req,
      env: { DB: mockDb, JWT_SECRET: secret },
      params: { id: MCGRIFF_FIXTURE.id }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.item_id, MCGRIFF_FIXTURE.id);
    assert.equal(body.total, 4, 'legacy records total preserved');
    assert.equal(body.comp_snapshots.length, 1);
    assert.equal(body.timeline_total, 2);
    assert.deepEqual(body.source_counts, {
      all: 4,
      activity: 1,
      sync_audit: 1,
      price_comp: 2
    });
    assert.ok(body.timeline.every(e => e.source === 'price_comp' && e.source_label === 'Price/Comp'));
    assert.ok(boundCalls.some(c => /FROM item_comp_snapshots/i.test(c.sql) && c.args[0] === 'u1' && c.args[1] === MCGRIFF_FIXTURE.id));
  });
});

describe('Tranche 4C: SSR rendering and 4a-4g regression checks (McGriff OP-260727-PBHM)', () => {
  it('renders single photo manager, read-only Listing preview, unified Item Timeline, and preserves 4a-4g invariants', async () => {
    const vite = await createServer({
      root: outpostRoot,
      configFile: false,
      plugins: [react()],
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      resolve: { dedupe: ['react', 'react-dom'] },
      ssr: { external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react', 'heic-to', 'heic-to/csp'] },
      optimizeDeps: { noDiscovery: true, include: [] }
    });

    try {
      const React = requireFromOutpost('react');
      const { renderToString } = requireFromOutpost('react-dom/server');
      const { EditItemModal } = await vite.ssrLoadModule('/src/components/EditItemModal.jsx');
      const { EditTabHistory } = await vite.ssrLoadModule('/src/components/edit/EditTabHistory.jsx');

      const renderModal = (initialTab) =>
        renderToString(React.createElement(EditItemModal, {
          isOpen: true,
          item: MCGRIFF_FIXTURE,
          initialTab,
          onClose: () => {},
          onUpdated: () => {}
        })).replace(/<!--[\s\S]*?-->/g, '');

      // (4c) Details hosts single Item Photo Manager with reorder controls
      const detailsHtml = renderModal('details');
      assert.ok(detailsHtml.includes('data-testid="item-photo-manager"'));
      assert.ok(detailsHtml.includes('Item Photo Manager'));
      assert.ok(detailsHtml.includes('Move photo 1 right'));
      assert.ok(detailsHtml.includes('Move photo 2 left'));
      assert.ok(detailsHtml.includes('Check Photo Health'));

      // (4c) Listing renders compact read-only preview + jump link, zero upload/interpret/health controls
      const listingHtml = renderModal('listing');
      assert.ok(listingHtml.includes('data-testid="listing-photo-preview-readonly"'));
      assert.ok(listingHtml.includes('3 photos'));
      assert.ok(listingHtml.includes('data-testid="listing-jump-to-photo-manager"'));
      assert.ok(listingHtml.includes('Manage Photos'));
      assert.equal(listingHtml.includes('Add Item Photos'), false);
      assert.equal(listingHtml.includes('Interpret'), false);
      assert.equal(listingHtml.includes('Check Photo Health'), false);

      // (4d) Activity renders unified Item Timeline with source filters and badges
      const unified = buildUnifiedItemTimeline({
        auditRecords: SAMPLE_AUDIT_ROWS,
        compSnapshots: SAMPLE_COMP_SNAPSHOTS
      });
      const timelineHtml = renderToString(React.createElement(EditTabHistory, {
        item: MCGRIFF_FIXTURE,
        initialEntries: unified.entries,
        initialSourceCounts: unified.source_counts
      })).replace(/<!--[\s\S]*?-->/g, '');

      assert.ok(timelineHtml.includes('data-testid="item-timeline-owner"'));
      assert.ok(timelineHtml.includes('Item Timeline (4)'));
      assert.ok(timelineHtml.includes('data-testid="timeline-source-filters"'));
      assert.ok(timelineHtml.includes('All (4)'));
      assert.ok(timelineHtml.includes('Activity (1)'));
      assert.ok(timelineHtml.includes('Sync Audit (1)'));
      assert.ok(timelineHtml.includes('Price/Comp (2)'));
      assert.ok(timelineHtml.includes('data-testid="timeline-source-badge-sync_audit"'));
      assert.ok(timelineHtml.includes('data-testid="timeline-source-badge-price_comp"'));
      assert.ok(timelineHtml.includes('data-testid="timeline-source-badge-activity"'));
      assert.ok(timelineHtml.includes('Fred McGriff Signed Bat JSA'));
      assert.ok(timelineHtml.includes('$119.99'));
      assert.ok(timelineHtml.includes('Immutable Audit History') === false);

      // (4d) Secondary tabs contain zero duplicate audit/history panels
      assert.equal(detailsHtml.includes('Item Timeline'), false);
      assert.equal(listingHtml.includes('Item Timeline'), false);
      assert.ok(listingHtml.includes('data-testid="comps-jump-to-timeline"'), 'Comps card links to unified Activity timeline');

      // (4a-4g) McGriff invariants remain green
      const comp = computeListingCompleteness(MCGRIFF_FIXTURE, { photoCount: 3, photoSource: 'outpost' });
      assert.equal(comp.score_label, 'Listing completeness');
      assert.ok(comp.score > 0 && comp.score <= 100);
      const deduped = dedupeAspectMapKeys(JSON.parse(MCGRIFF_FIXTURE.attributes).ebay_aspects);
      assert.deepEqual(Object.keys(deduped).sort(), ['Brand', 'Player', 'Sport']);
      const dom = computeDaysOnMarket(MCGRIFF_FIXTURE, new Date('2026-12-28T12:00:00Z'));
      assert.equal(dom, 43);
    } finally {
      await vite.close();
    }
  });

  it('contains zero em dashes across all Tranche 4C files', () => {
    const files = [
      'src/utils/itemTimeline.js',
      'functions/api/items/[id]/history.js',
      'src/components/edit/EditTabHistory.jsx',
      'src/components/edit/EditTabDetails.jsx',
      'src/components/edit/EditTabListing.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/comps/MarketPositionCard.jsx',
      'src/components/photos/PhotoVerificationPanel.jsx',
      'src/components/EditItemModal.jsx',
      'tests/tranche4c-overlap-correctness.test.js'
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${rel} must not contain em dashes`);
    }
  });
});
