import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  PHOTO_SINGLE_MAX_URLS,
  PHOTO_SINGLE_SUBREQUEST_CEILING,
  PHOTO_BATCH_MAX_ITEMS,
  PHOTO_BATCH_SUBREQUEST_CEILING,
  validateAllowedPhotoUrl,
  extractImageResolutionToken,
  reconstructEbayDisplayUrl,
  probePhotoUrl,
  summarizeProbeResults,
  computePhotoParity,
  findDuplicatePrimaryPhotos,
  validateVisualReviewPayload
} from '../functions/utils/photoVerification.js';
import {
  onRequestSummaryGet,
  onRequestVerifyItemPost,
  onRequestReviewItemPut,
  onRequestVerifyBatchPost,
  _resetPhotoBatchCooldownForTests
} from '../functions/api/photos/verification.js';
import {
  ATTENTION_RULES,
  evaluateAttentionRules,
  runAttentionDetection
} from '../functions/utils/attentionEngine.js';
import { computeListingCompleteness } from '../functions/utils/listingCompleteness.js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';

const NOW_ISO = '2026-12-22T15:00:00Z';
const NOW_MS = Date.parse(NOW_ISO);

function makeMuseReq(url, method = 'GET', body = null) {
  const req = new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Muse-Api-Key': 'test-muse-key'
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  setMuseAuthPayload(req, { userId: 'u1', email: 'jon@example.com', token_version: 1 });
  return req;
}

function makeMockResponse({ status = 200, headers = {}, onCancel = null } = {}) {
  const h = new Headers(headers);
  return {
    status,
    headers: h,
    body: {
      async cancel() {
        if (onCancel) onCancel();
      }
    }
  };
}

function createPhotoMockDb(seed = {}) {
  const tables = {
    auction_items: (seed.auction_items || []).map(r => ({ ...r })),
    auction_sales: (seed.auction_sales || []).map(r => ({ ...r })),
    ebay_sync_snapshots: (seed.ebay_sync_snapshots || []).map(r => ({ ...r })),
    item_photo_verifications: (seed.item_photo_verifications || []).map(r => ({ ...r })),
    attention_items: (seed.attention_items || []).map(r => ({ ...r })),
    detection_runs: (seed.detection_runs || []).map(r => ({ ...r })),
    sync_audit: (seed.sync_audit || []).map(r => ({ ...r })),
    outpost_sync_settings: [],
    outpost_sync_history: [],
    sync_reconcile_runs: [],
    sync_reconcile_items: [],
    ebay_oauth_tokens: []
  };

  function exec(sql, binds = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (/^SELECT id, sku, item_name, status, ebay_listing_id, image_url, attributes, bundle_parent_id FROM auction_items WHERE id = \? AND user_id = \? LIMIT 1$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT id, sku, item_name, status, ebay_listing_id, cert_number, authenticator, cert_verified FROM auction_items WHERE id = \? AND user_id = \? LIMIT 1$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT id, sku, item_name, status, ebay_listing_id, image_url, attributes, authenticator, cert_number, cert_verified, cert_verified_at, bundle_parent_id FROM auction_items WHERE id = \? AND user_id = \? LIMIT 1$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT id, sku, item_name, status, ebay_listing_id, image_url, attributes, bundle_parent_id FROM auction_items WHERE user_id = \? AND status != 'Sold'$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.user_id === binds[0] && r.status !== 'Sold').map(r => ({ ...r })) };
    }
    if (/^SELECT i\.id, i\.sku, i\.item_name, i\.status, i\.ebay_listing_id, i\.image_url, i\.attributes, i\.bundle_parent_id, pv\.health_checked_at FROM auction_items i/i.test(q)) {
      const limit = Number(binds[1] || 10);
      const rows = tables.auction_items
        .filter(r => r.user_id === binds[0] && (r.status === 'Listed' || r.status === 'Available'))
        .map(r => {
          const pv = tables.item_photo_verifications.find(v => v.user_id === r.user_id && v.item_id === r.id);
          return { ...r, health_checked_at: pv?.health_checked_at || null };
        })
        .sort((a, b) => {
          if (!a.health_checked_at && b.health_checked_at) return -1;
          if (a.health_checked_at && !b.health_checked_at) return 1;
          return String(a.health_checked_at || '').localeCompare(String(b.health_checked_at || ''));
        })
        .slice(0, limit);
      return { results: rows };
    }
    if (/^SELECT id, sku, item_name, status, ebay_listing_id, image_url, attributes, bundle_parent_id FROM auction_items WHERE user_id = \? AND id IN/i.test(q)) {
      const userId = binds[0];
      const ids = new Set(binds.slice(1));
      return { results: tables.auction_items.filter(r => r.user_id === userId && ids.has(r.id)).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM auction_items WHERE user_id = \?$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM auction_sales WHERE user_id = \?$/i.test(q)) {
      return { results: tables.auction_sales.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = \? AND item_id = \? LIMIT 1$/i.test(q)) {
      return { results: tables.ebay_sync_snapshots.filter(r => r.user_id === binds[0] && r.item_id === binds[1]).map(r => ({ ebay_snapshot_json: r.ebay_snapshot_json })) };
    }
    if (/^SELECT item_id, ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = \? AND item_id IN/i.test(q)) {
      const userId = binds[0];
      const ids = new Set(binds.slice(1));
      return { results: tables.ebay_sync_snapshots.filter(r => r.user_id === userId && ids.has(r.item_id)).map(r => ({ item_id: r.item_id, ebay_snapshot_json: r.ebay_snapshot_json })) };
    }
    if (/^SELECT item_id, ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = \?$/i.test(q)) {
      return { results: tables.ebay_sync_snapshots.filter(r => r.user_id === binds[0]).map(r => ({ item_id: r.item_id, ebay_snapshot_json: r.ebay_snapshot_json })) };
    }
    if (/^SELECT \* FROM item_photo_verifications WHERE user_id = \? AND item_id = \? LIMIT 1$/i.test(q)) {
      return { results: tables.item_photo_verifications.filter(r => r.user_id === binds[0] && r.item_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT visual_status, observed_cert_number, review_notes FROM item_photo_verifications WHERE user_id = \? AND item_id = \? LIMIT 1$/i.test(q)) {
      return { results: tables.item_photo_verifications.filter(r => r.user_id === binds[0] && r.item_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM item_photo_verifications WHERE user_id = \?$/i.test(q)) {
      return { results: tables.item_photo_verifications.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    // Strict column-isolated HEALTH upsert
    if (/^INSERT INTO item_photo_verifications \(\s*id, user_id, item_id,\s*health_status,/i.test(q)) {
      const [
        id, user_id, item_id,
        health_status, total_urls_checked, healthy_url_count, broken_url_count,
        blocked_url_count, low_res_url_count, url_results_json,
        primary_photo_identity, parity_status, outpost_photo_count, ebay_photo_count,
        parity_detail_json, health_subrequest_count, health_checked_at, health_checked_by
      ] = binds;
      const existing = tables.item_photo_verifications.find(r => r.user_id === user_id && r.item_id === item_id);
      const patch = {
        health_status, total_urls_checked, healthy_url_count, broken_url_count,
        blocked_url_count, low_res_url_count, url_results_json,
        primary_photo_identity, parity_status, outpost_photo_count, ebay_photo_count,
        parity_detail_json, health_subrequest_count, health_checked_at, health_checked_by,
        updated_at: NOW_ISO
      };
      if (existing) {
        // ON CONFLICT updates ONLY health/parity columns!
        Object.assign(existing, patch);
      } else {
        tables.item_photo_verifications.push({
          id, user_id, item_id, ...patch,
          visual_status: 'unverified', checklist_json: '{}',
          observed_cert_number: null, review_notes: null,
          visual_reviewed_at: null, visual_reviewed_by: null,
          created_at: NOW_ISO
        });
      }
      return { results: [], success: true };
    }
    // Strict column-isolated VISUAL REVIEW upsert
    if (/^INSERT INTO item_photo_verifications \(\s*id, user_id, item_id,\s*visual_status,/i.test(q)) {
      const [
        id, user_id, item_id,
        visual_status, checklist_json, observed_cert_number, review_notes,
        visual_reviewed_at, visual_reviewed_by
      ] = binds;
      const existing = tables.item_photo_verifications.find(r => r.user_id === user_id && r.item_id === item_id);
      const patch = {
        visual_status, checklist_json, observed_cert_number, review_notes,
        visual_reviewed_at, visual_reviewed_by, updated_at: NOW_ISO
      };
      if (existing) {
        // ON CONFLICT updates ONLY visual review columns!
        Object.assign(existing, patch);
      } else {
        tables.item_photo_verifications.push({
          id, user_id, item_id,
          health_status: 'unchecked', total_urls_checked: 0, healthy_url_count: 0,
          broken_url_count: 0, blocked_url_count: 0, low_res_url_count: 0,
          url_results_json: '[]', primary_photo_identity: null, parity_status: 'unknown',
          outpost_photo_count: 0, ebay_photo_count: 0, parity_detail_json: '{}',
          health_subrequest_count: 0, health_checked_at: null, health_checked_by: null,
          ...patch, created_at: NOW_ISO
        });
      }
      return { results: [], success: true };
    }
    if (/^INSERT INTO sync_audit/i.test(q)) {
      tables.sync_audit.push({
        id: binds[0], operation_id: binds[1], phase: binds[2], user_id: binds[3],
        item_id: binds[4], sku_snapshot: binds[5], title_snapshot: binds[6],
        actor: binds[7], operation: binds[8], direction: binds[9], route: binds[10],
        changes_json: binds[13]
      });
      return { results: [], success: true };
    }
    if (/^SELECT \* FROM attention_items/i.test(q)) {
      return { results: tables.attention_items.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^INSERT INTO attention_items/i.test(q)) {
      tables.attention_items.push({
        id: binds[0], user_id: binds[1], rule: binds[2], severity: binds[3],
        fingerprint: binds[4], item_id: binds[5], title: binds[6], evidence_json: binds[7],
        status: 'open'
      });
      return { results: [], success: true };
    }
    if (/^INSERT INTO detection_runs/i.test(q)) {
      tables.detection_runs.push({ id: binds[0], user_id: binds[1] });
      return { results: [], success: true };
    }
    if (/^SELECT \* FROM outpost_sync_settings/i.test(q)) return { results: [] };
    if (/^SELECT \* FROM sync_reconcile_runs/i.test(q)) return { results: [] };
    if (/^SELECT user_id, ebay_user_id/i.test(q)) return { results: [] };
    if (/^SELECT COUNT\(\*\)/i.test(q)) return { results: [{ cnt: 0, count: 0, used: 0 }] };
    if (/ebay_orders|ebay_order_fulfillments|ebay_post_order_cases|ebay_offers|ebay_fee_reconciliations|ebay_funds_snapshots|item_comp_snapshots|market_comps/i.test(q)) {
      throw new Error('no such table: mock_skipped');
    }
    return { results: [], success: true };
  }

  return {
    tables,
    prepare(sql) {
      let binds = [];
      return {
        bind(...args) { binds = args; return this; },
        async first() { const r = exec(sql, binds); return r.results[0] || null; },
        async all() { return exec(sql, binds); },
        async run() { return exec(sql, binds); }
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.all());
      return out;
    }
  };
}

describe('Recommendation #5: Photo Verification', () => {
  it('enforces SSRF & strict HTTPS allowlist with zero fetches on rejected URLs', async () => {
    let fetchCalls = 0;
    const mockFetch = async () => { fetchCalls += 1; return makeMockResponse(); };

    const badUrls = [
      'http://i.ebayimg.com/images/g/abc/s-l1600.jpg',
      'https://localhost/image.jpg',
      'https://127.0.0.1/image.jpg',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/internal.png',
      'https://evil.example.com/photo.jpg',
      'https://user:pass@i.ebayimg.com/images/g/abc/s-l1600.jpg',
      'data:image/png;base64,AAAA'
    ];
    for (const u of badUrls) {
      const v = validateAllowedPhotoUrl(u);
      assert.equal(v.ok, false, `Expected reject for ${u}`);
      const probe = await probePhotoUrl(u, { fetchImpl: mockFetch });
      assert.equal(probe.ok, false);
      assert.equal(probe.subrequests, 0);
      assert.ok(probe.status === 'invalid_url' || probe.status === 'disallowed_host');
    }
    assert.equal(fetchCalls, 0, 'Disallowed URLs must never trigger fetch()');

    // Redirect escape blocked
    const redirectProbe = await probePhotoUrl('https://i.ebayimg.com/images/g/abc/s-l1600.jpg', {
      fetchImpl: async () => makeMockResponse({
        status: 302,
        headers: { location: 'https://169.254.169.254/secret.jpg' }
      })
    });
    assert.equal(redirectProbe.ok, false);
    assert.equal(redirectProbe.status, 'disallowed_host');
  });

  it('cancels response bodies on HEAD and 405 -> Range GET fallback probes', async () => {
    let headCanceled = 0;
    let getCanceled = 0;
    const calls = [];
    const probe = await probePhotoUrl('https://i.ebayimg.com/images/g/abc123/s-l1600.jpg', {
      fetchImpl: async (url, init) => {
        calls.push({ method: init.method, range: init.headers?.Range || null });
        if (init.method === 'HEAD') {
          return makeMockResponse({ status: 405, onCancel: () => { headCanceled += 1; } });
        }
        return makeMockResponse({
          status: 206,
          headers: { 'content-type': 'image/jpeg', 'content-range': 'bytes 0-1023/45000' },
          onCancel: () => { getCanceled += 1; }
        });
      }
    });
    assert.equal(probe.ok, true);
    assert.equal(probe.status, 'ok');
    assert.equal(probe.method_used, 'GET_RANGE');
    assert.equal(probe.content_length, 45000);
    assert.equal(probe.subrequests, 2);
    assert.equal(headCanceled, 1, 'HEAD body must be canceled');
    assert.equal(getCanceled, 1, 'Range GET body must be canceled');
    assert.equal(calls[1].range, 'bytes=0-1023');
  });

  it('classifies broken 404, invalid MIME, CDN 403 block, tiny file, timeout, and resolution tokens', async () => {
    const r404 = await probePhotoUrl('https://i.ebayimg.com/images/g/a/s-l1600.jpg', {
      fetchImpl: async () => makeMockResponse({ status: 404 })
    });
    assert.equal(r404.status, 'broken_http');

    const rMime = await probePhotoUrl('https://i.ebayimg.com/images/g/a/s-l1600.jpg', {
      fetchImpl: async () => makeMockResponse({ status: 200, headers: { 'content-type': 'text/html', 'content-length': '20000' } })
    });
    assert.equal(rMime.status, 'invalid_content_type');

    const r403 = await probePhotoUrl('https://m.media-amazon.com/images/I/abc._SL1500_.jpg', {
      fetchImpl: async () => makeMockResponse({ status: 403 })
    });
    assert.equal(r403.status, 'blocked_by_cdn');

    const rTiny = await probePhotoUrl('https://i.ebayimg.com/images/g/a/s-l1600.jpg', {
      fetchImpl: async () => makeMockResponse({ status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '1200' } })
    });
    assert.equal(rTiny.status, 'tiny_file');

    const rTimeout = await probePhotoUrl('https://i.ebayimg.com/images/g/a/s-l1600.jpg', {
      fetchImpl: async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; }
    });
    assert.equal(rTimeout.status, 'timeout');

    assert.deepEqual(extractImageResolutionToken('https://i.ebayimg.com/images/g/x/s-l1600.jpg'), { width_hint: 1600, quality: 'high' });
    assert.deepEqual(extractImageResolutionToken('https://i.ebayimg.com/images/g/x/s-l300.jpg'), { width_hint: 300, quality: 'low' });
    assert.deepEqual(extractImageResolutionToken('https://m.media-amazon.com/images/I/x._AC_SL1500_.jpg'), { width_hint: 1500, quality: 'high' });
    assert.equal(reconstructEbayDisplayUrl('ebayimg:/images/g/AbCd_123'), 'https://i.ebayimg.com/images/g/AbCd_123/s-l1600.jpg');
    assert.equal(
      reconstructEbayDisplayUrl('i.ebayimg.com/00/s/MTIwMFgxNjAw/z/vKUAAeSwsQBqul7E/$_57.PNG'),
      'https://i.ebayimg.com/00/s/MTIwMFgxNjAw/z/vKUAAeSwsQBqul7E/$_57.PNG'
    );
    assert.equal(
      reconstructEbayDisplayUrl('i.ebayimg.com/00/s/OTkwWDEzMjA=/z/ASkAAeSwtctquYm1/$_57.JPG'),
      'https://i.ebayimg.com/00/s/OTkwWDEzMjA=/z/ASkAAeSwtctquYm1/$_57.JPG'
    );
    assert.equal(reconstructEbayDisplayUrl('amazon:/images/I/123.jpg'), null);
    assert.equal(reconstructEbayDisplayUrl('evil.example.com/00/s/MTIwMFgxNjAw/z/abc/$_57.PNG'), null);
    assert.equal(reconstructEbayDisplayUrl('user:pass@i.ebayimg.com/00/s/MTIwMFgxNjAw/z/abc/$_57.PNG'), null);
    assert.equal(reconstructEbayDisplayUrl('i.ebayimg.com/00/s/MTIwMFgxNjAw/z/../$_57.PNG'), null);
    assert.equal(reconstructEbayDisplayUrl('i.ebayimg.com/00/s/MTIwMFgxNjAw/z/abc/$_57.PNG?x=1'), null);
    assert.equal(reconstructEbayDisplayUrl('i.ebayimg.com/00/s/MTIwMFgxNjAw/z/abc/$_57.PNG#frag'), null);
    assert.equal(reconstructEbayDisplayUrl('i.ebayimg.com/00/s/MTIwM FxNjAw/z/abc/$_57.PNG'), null);
    assert.equal(reconstructEbayDisplayUrl('i.ebayimg.com/00/s/MTIwMFgxNjAw/z/abc/$_57.svg'), null);
    assert.equal(reconstructEbayDisplayUrl('ebayimg:/images/g/abc/../def'), null);

    const agg = summarizeProbeResults([r404, rMime]);
    assert.equal(agg.health_status, 'broken');
    assert.equal(agg.broken_url_count, 2);
  });

  it('detects duplicate primary photos across SKUs while excluding Sold items and bundle pairs (D2)', () => {
    const dups = findDuplicatePrimaryPhotos([
      { id: 'i1', sku: 'SKU-1', status: 'Listed', image_url: 'https://i.ebayimg.com/images/g/SAME1/s-l1600.jpg' },
      { id: 'i2', sku: 'SKU-2', status: 'Available', image_url: 'https://i.ebayimg.com/images/g/SAME1/s-l500.jpg' },
      { id: 'i3', sku: 'SKU-3', status: 'Sold', image_url: 'https://i.ebayimg.com/images/g/SAME1/s-l1600.jpg' },
      { id: 'p1', sku: 'BUN-P', status: 'Listed', image_url: 'https://i.ebayimg.com/images/g/BUND1/s-l1600.jpg' },
      { id: 'c1', sku: 'BUN-C', status: 'Listed', bundle_parent_id: 'p1', image_url: 'https://i.ebayimg.com/images/g/BUND1/s-l1600.jpg' }
    ]);
    assert.equal(dups.length, 1);
    assert.equal(dups[0].identity, 'ebayimg:/images/g/SAME1');
    assert.equal(dups[0].items.length, 2);
  });

  it('computes photo parity drift and suppresses outpost_primary_only (D3)', () => {
    const snap = {
      image_urls: {
        cover: 'ebayimg:/images/g/A',
        set: ['ebayimg:/images/g/A', 'ebayimg:/images/g/B', 'ebayimg:/images/g/C'],
        ordered: ['ebayimg:/images/g/A', 'ebayimg:/images/g/B', 'ebayimg:/images/g/C']
      }
    };
    const sup = computePhotoParity(['https://i.ebayimg.com/images/g/A/s-l1600.jpg'], 'outpost_primary_only', snap);
    assert.equal(sup.parity_status, 'outpost_primary_only');

    const countDrift = computePhotoParity([
      'https://i.ebayimg.com/images/g/A/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/B/s-l1600.jpg'
    ], 'outpost_attributes', snap);
    assert.equal(countDrift.parity_status, 'count_mismatch');

    const coverDrift = computePhotoParity([
      'https://i.ebayimg.com/images/g/B/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/A/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/C/s-l1600.jpg'
    ], 'outpost_attributes', snap);
    assert.equal(coverDrift.parity_status, 'cover_mismatch');

    const matched = computePhotoParity([
      'https://i.ebayimg.com/images/g/A/s-l500.jpg',
      'https://i.ebayimg.com/images/g/B/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/C/s-l1600.jpg'
    ], 'outpost_attributes', snap);
    assert.equal(matched.parity_status, 'matched');

    assert.equal(computePhotoParity([], 'none', null).parity_status, 'unknown');
  });

  it('enforces strict column isolation on upserts AND never mutates cert_number on Tucker-shaped fixture (D4)', async () => {
    const db = createPhotoMockDb({
      auction_items: [{
        id: 'tucker-fixture',
        user_id: 'u1',
        sku: 'OP-260701-UUTU-FIX',
        item_name: 'Kyle Tucker Signed Photo (Fixture)',
        status: 'Listed',
        authenticator: 'Beckett',
        cert_number: 'WB833066',
        cert_verified: 0,
        image_url: 'https://i.ebayimg.com/images/g/TUCKER1/s-l1600.jpg',
        attributes: JSON.stringify({ image_urls: ['https://i.ebayimg.com/images/g/TUCKER1/s-l1600.jpg'] })
      }]
    });
    const env = { DB: db };

    // 1. Flag mismatch requires review notes
    const badReviewRes = await onRequestReviewItemPut({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/items/tucker-fixture/photo-review', 'PUT', {
        visual_status: 'mismatch_flagged',
        review_notes: ''
      }),
      env,
      params: { id: 'tucker-fixture' }
    });
    assert.equal(badReviewRes.status, 400);

    // 2. Save visual review FIRST
    const revRes = await onRequestReviewItemPut({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/items/tucker-fixture/photo-review', 'PUT', {
        visual_status: 'mismatch_flagged',
        checklist: { front_shot: true, hologram_coa_closeup: true, cert_matches_record: false },
        observed_cert_number: 'WB833190',
        review_notes: 'Hologram photo shows WB833190 vs record WB833066'
      }),
      env,
      params: { id: 'tucker-fixture' }
    });
    assert.equal(revRes.status, 200);

    // Verify cert_number & cert_verified were NOT touched
    assert.equal(db.tables.auction_items[0].cert_number, 'WB833066');
    assert.equal(db.tables.auction_items[0].cert_verified, 0);

    // 3. Run health probe AFTER -> MUST preserve visual review columns
    const probeRes = await onRequestVerifyItemPost({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/items/tucker-fixture/photo-verify', 'POST'),
      env,
      params: { id: 'tucker-fixture' }
    }, {
      fetchImpl: async () => makeMockResponse({
        status: 200,
        headers: { 'content-type': 'image/jpeg', 'content-length': '50000' }
      })
    });
    assert.equal(probeRes.status, 200);
    const rowAfterHealth = db.tables.item_photo_verifications[0];
    assert.equal(rowAfterHealth.health_status, 'ok');
    assert.equal(rowAfterHealth.visual_status, 'mismatch_flagged', 'health upsert must preserve visual_status');
    assert.equal(rowAfterHealth.observed_cert_number, 'WB833190', 'health upsert must preserve observed_cert_number');
    assert.equal(rowAfterHealth.review_notes, 'Hologram photo shows WB833190 vs record WB833066');

    // 4. Update visual review AGAIN -> MUST preserve health/parity columns
    const revRes2 = await onRequestReviewItemPut({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/items/tucker-fixture/photo-review', 'PUT', {
        visual_status: 'mismatch_flagged',
        checklist: { front_shot: true, hologram_coa_closeup: true, cert_matches_record: false },
        observed_cert_number: 'WB833190',
        review_notes: 'Reconfirmed mismatch with macro view'
      }),
      env,
      params: { id: 'tucker-fixture' }
    });
    assert.equal(revRes2.status, 200);
    const rowAfterReview2 = db.tables.item_photo_verifications[0];
    assert.equal(rowAfterReview2.health_status, 'ok', 'review upsert must preserve health_status');
    assert.equal(rowAfterReview2.healthy_url_count, 1, 'review upsert must preserve healthy_url_count');
    assert.equal(rowAfterReview2.health_checked_at, rowAfterHealth.health_checked_at, 'review upsert must preserve health_checked_at');

    // Verify both sync_audit operations logged
    assert.ok(db.tables.sync_audit.some(a => a.operation === 'photo_review_updated'));
    assert.ok(db.tables.sync_audit.some(a => a.operation === 'photo_health_checked'));
  });

  it('enforces single-item (12 URL / 16 subreq) and batch (10 item / 25 subreq / 5m cooldown) ceilings (D1)', async () => {
    _resetPhotoBatchCooldownForTests();
    const manyUrls = Array.from({ length: 15 }, (_, i) => `https://i.ebayimg.com/images/g/U${i}/s-l1600.jpg`);
    const singleDb = createPhotoMockDb({
      auction_items: [{
        id: 'many-1', user_id: 'u1', sku: 'MANY-1', status: 'Listed',
        image_url: manyUrls[0], attributes: JSON.stringify({ image_urls: manyUrls })
      }]
    });
    const singleRes = await onRequestVerifyItemPost({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/items/many-1/photo-verify', 'POST'),
      env: { DB: singleDb },
      params: { id: 'many-1' }
    }, {
      fetchImpl: async () => makeMockResponse({ status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '20000' } })
    });
    const singleJson = await singleRes.json();
    assert.equal(singleJson.verification.total_urls_checked, PHOTO_SINGLE_MAX_URLS);
    assert.equal(singleJson.skipped_urls.length, 3);
    assert.ok(singleJson.subrequest_count <= PHOTO_SINGLE_SUBREQUEST_CEILING);

    // Batch check default primary_only + 5m cooldown
    const batchItems = Array.from({ length: 12 }, (_, i) => ({
      id: `b-${i}`, user_id: 'u1', sku: `B-${i}`, status: 'Listed',
      image_url: `https://i.ebayimg.com/images/g/B${i}/s-l1600.jpg`,
      attributes: JSON.stringify({
        image_urls: [
          `https://i.ebayimg.com/images/g/B${i}/s-l1600.jpg`,
          `https://i.ebayimg.com/images/g/B${i}_2/s-l1600.jpg`
        ]
      })
    }));
    const batchDb = createPhotoMockDb({ auction_items: batchItems });
    const b1 = await onRequestVerifyBatchPost({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/photos/verify-batch', 'POST', {}),
      env: { DB: batchDb }
    }, {
      nowMs: NOW_MS,
      fetchImpl: async () => makeMockResponse({ status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '20000' } })
    });
    const b1Json = await b1.json();
    assert.equal(b1.status, 200);
    assert.equal(b1Json.primary_only, true);
    assert.equal(b1Json.checked, PHOTO_BATCH_MAX_ITEMS);
    assert.ok(b1Json.subrequest_count <= PHOTO_BATCH_SUBREQUEST_CEILING);

    const b2 = await onRequestVerifyBatchPost({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/photos/verify-batch', 'POST', {}),
      env: { DB: batchDb }
    }, { nowMs: NOW_MS + 30000 });
    assert.equal(b2.status, 429);
    _resetPhotoBatchCooldownForTests();
  });

  it('wires 51 Attention rules with +0 d1_only subrequests and zero overlap with Rec #2 and Rec #4', async () => {
    assert.equal(Object.keys(ATTENTION_RULES).length, 51);
    const db = createPhotoMockDb({
      auction_items: [
        {
          id: 'i-broken', user_id: 'u1', sku: 'BRK-1', status: 'Listed',
          image_url: 'https://i.ebayimg.com/images/g/SHARED/s-l1600.jpg',
          attributes: JSON.stringify({ image_urls: ['https://i.ebayimg.com/images/g/SHARED/s-l1600.jpg'] })
        },
        {
          id: 'i-dup', user_id: 'u1', sku: 'DUP-1', status: 'Available',
          image_url: 'https://i.ebayimg.com/images/g/SHARED/s-l500.jpg',
          attributes: JSON.stringify({ image_urls: ['https://i.ebayimg.com/images/g/SHARED/s-l500.jpg'] })
        },
        {
          id: 'i-tucker', user_id: 'u1', sku: 'OP-260701-UUTU-FIX', status: 'Listed',
          authenticator: 'Beckett', cert_number: 'WB833066', cert_verified: 0,
          image_url: 'https://i.ebayimg.com/images/g/TUCKER/s-l1600.jpg',
          attributes: JSON.stringify({ image_urls: ['https://i.ebayimg.com/images/g/TUCKER/s-l1600.jpg'] })
        }
      ],
      ebay_sync_snapshots: [{
        user_id: 'u1',
        item_id: 'i-broken',
        ebay_snapshot_json: JSON.stringify({
          image_urls: { cover: 'ebayimg:/images/g/OTHER', set: ['ebayimg:/images/g/OTHER'], ordered: ['ebayimg:/images/g/OTHER'] }
        })
      }],
      item_photo_verifications: [
        {
          item_id: 'i-broken', user_id: 'u1', health_status: 'broken',
          broken_url_count: 1, total_urls_checked: 1, parity_status: 'cover_mismatch',
          outpost_photo_count: 1, ebay_photo_count: 1, visual_status: 'unverified'
        },
        {
          item_id: 'i-tucker', user_id: 'u1', health_status: 'ok',
          broken_url_count: 0, total_urls_checked: 1, parity_status: 'outpost_primary_only',
          outpost_photo_count: 1, ebay_photo_count: 3, visual_status: 'mismatch_flagged',
          observed_cert_number: 'WB833190', review_notes: 'Photo WB833190 vs record WB833066'
        }
      ]
    });

    const run = await runAttentionDetection({ DB: db }, 'u1', {
      mode: 'd1_only', trigger: 'manual', actor: 'muse_api', nowMs: NOW_MS
    });
    assert.equal(run.subrequest_count, 0, 'd1_only detection must remain at +0 subrequests');

    const rules = new Set(db.tables.attention_items.map(a => a.rule));
    assert.ok(rules.has(ATTENTION_RULES.PHOTO_URL_BROKEN));
    assert.ok(rules.has(ATTENTION_RULES.PHOTO_DUPLICATE_ACROSS_ITEMS));
    assert.ok(rules.has(ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT));
    assert.ok(rules.has(ATTENTION_RULES.PHOTO_HOLOGRAM_MISMATCH));

    // Confirm outpost_primary_only did NOT fire photo_ebay_parity_drift for i-tucker
    assert.equal(
      db.tables.attention_items.some(a => a.rule === ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT && a.item_id === 'i-tucker'),
      false
    );

    // Check schema-absent graceful skip
    const evalNoTable = evaluateAttentionRules({
      items: db.tables.auction_items,
      photoVerifTableAvailable: false,
      mode: 'd1_only',
      nowMs: NOW_MS
    });
    assert.equal(evalNoTable.evaluatedRules.has(ATTENTION_RULES.PHOTO_URL_BROKEN), false);
    assert.equal(evalNoTable.evaluatedRules.has(ATTENTION_RULES.PHOTO_DUPLICATE_ACROSS_ITEMS), true);
  });

  it('preserves listingCompleteness.js score baselines unchanged while enriching meta and ops_checklist', () => {
    const item = {
      id: 'c1',
      status: 'Listed',
      current_list_price: 50,
      floor_price: 30,
      est_shipping_cost: 6.95,
      item_condition: 'New',
      image_url: 'https://i.ebayimg.com/images/g/C1/s-l1600.jpg',
      attributes: JSON.stringify({
        ebay_title: 'Signed Baseball JSA COA Authenticated Collectible Display Ready',
        ebay_description: 'A'.repeat(220),
        category_id: '27261',
        image_urls: Array.from({ length: 4 }, (_, i) => `https://i.ebayimg.com/images/g/C${i}/s-l1600.jpg`),
        weight_oz: 12,
        pkg_length_in: 6,
        pkg_width_in: 6,
        pkg_height_in: 6
      })
    };
    const withoutPv = computeListingCompleteness(item, { nowIso: NOW_ISO });
    const withPv = computeListingCompleteness(item, {
      nowIso: NOW_ISO,
      photoVerification: {
        health_status: 'ok',
        broken_url_count: 0,
        low_res_url_count: 0,
        parity_status: 'matched',
        visual_status: 'verified',
        health_checked_at: NOW_ISO
      }
    });
    assert.equal(withPv.score, withoutPv.score, 'Rec #4 score baseline must not drift');
    assert.equal(withPv.grade, withoutPv.grade);
    const photosCat = withPv.categories.find(c => c.key === 'photos');
    assert.equal(photosCat.meta.health_status, 'ok');
    assert.equal(photosCat.meta.visual_status, 'verified');
    assert.equal(withPv.ops_checklist.photo_health_passed, true);
    assert.equal(withPv.ops_checklist.photo_visual_verified, true);
  });

  it('serves GET /api/photos/summary with 0 subrequests', async () => {
    const db = createPhotoMockDb({
      auction_items: [{
        id: 's1', user_id: 'u1', sku: 'S1', status: 'Listed',
        image_url: 'https://i.ebayimg.com/images/g/S1/s-l1600.jpg',
        attributes: JSON.stringify({ image_urls: ['https://i.ebayimg.com/images/g/S1/s-l1600.jpg'] })
      }]
    });
    const res = await onRequestSummaryGet({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/photos/summary', 'GET'),
      env: { DB: db }
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.subrequest_count, 0);
    assert.equal(json.counts.total_active_items, 1);
    assert.equal(json.counts.unchecked, 1);
  });

  it('validates review payload and contains zero em dashes across Recommendation #5 files', () => {
    assert.equal(validateVisualReviewPayload({ visual_status: 'invalid' }).ok, false);
    assert.equal(validateVisualReviewPayload({ visual_status: 'mismatch_flagged', review_notes: 'x' }).ok, false);
    assert.equal(validateVisualReviewPayload({ visual_status: 'verified', checklist: { front_shot: true } }).ok, true);

    const files = [
      'functions/utils/photoVerification.js',
      'functions/api/photos/verification.js',
      'src/components/photos/PhotoVerificationPanel.jsx',
      'migrations/0027_photo_verification.sql',
      'tests/photo-verification-rec5.test.js'
    ];
    for (const f of files) {
      const content = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${f} must not contain em dashes`);
    }
  });
});
