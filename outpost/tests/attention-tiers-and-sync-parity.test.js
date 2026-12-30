import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ATTENTION_RULES,
  ACTIONABLE_RULES,
  STORE_REPORT_RULES,
  resolveAttentionTier,
  evaluateAttentionRules
} from '../functions/utils/attentionEngine.js';
import { isListedPhotoUnder4 } from '../functions/utils/listingCompleteness.js';
import { isBlankSyncFieldValue } from '../src/utils/aiGuardrails.js';
import { selectAttentionCounts, selectPhotoHealth } from '../src/utils/canonicalMetrics.js';
import { resolveAttentionOpenTarget, resolveActionableCardMeta } from '../src/utils/attentionHelpers.js';
import { resolveSectionSyncStatus, buildSectionComparisonModel } from '../src/utils/listingSections.js';
import { getAttentionSeverityCopy, LISTING_SYNC_STATUS_LABELS } from '../src/utils/plainEnglishCopy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readRel(rel) {
  return fs.readFileSync(path.join(rootDir, rel), 'utf8');
}

describe('Attention tiers, Pull/Push mode toggle, honest sync badges, and cron copy', () => {
  it('classifies actionable rules into actionable tier and keeps store reports passive info only', () => {
    assert.equal(resolveAttentionTier(ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR, 'critical'), 'critical');
    assert.equal(resolveAttentionTier(ATTENTION_RULES.SALE_FEE_DISCREPANCY, 'warning'), 'warning');

    for (const rule of [
      ATTENTION_RULES.AGING_LISTED_180D,
      ATTENTION_RULES.AGING_LISTED_90D,
      ATTENTION_RULES.PRICE_ABOVE_MARKET,
      ATTENTION_RULES.PRICE_BELOW_MARKET,
      ATTENTION_RULES.LISTED_PHOTOS_UNDER_4,
      ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE,
      ATTENTION_RULES.COMP_SNAPSHOT_STALE
    ]) {
      assert.ok(ACTIONABLE_RULES.has(rule), `${rule} must be in ACTIONABLE_RULES`);
      assert.equal(STORE_REPORT_RULES.has(rule), false, `${rule} must NOT be in STORE_REPORT_RULES`);
      assert.equal(resolveAttentionTier(rule, 'info'), 'actionable');
    }

    assert.equal(resolveAttentionTier(ATTENTION_RULES.MISSING_STORAGE_LOCATION, 'info'), 'info');
    assert.equal(resolveAttentionTier(ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS, 'info'), 'info');

    const copy = getAttentionSeverityCopy('actionable');
    assert.equal(copy.badge, 'Actionable - Improve listing');
  });

  it('surfaces Simpsons OP-261116-PG6L (2 photos) identically in listed_photos_under_4 and selectPhotoHealth', () => {
    const simpsons = {
      id: 'item-simpsons-pg6l',
      sku: 'OP-261116-PG6L',
      item_name: 'Simpsons Collector Edition Box',
      status: 'Listed',
      ebay_listing_id: '336944967567',
      current_list_price: 49.99,
      attributes: JSON.stringify({
        image_urls: [
          'https://i.ebayimg.com/images/g/simpsons1.jpg',
          'https://i.ebayimg.com/images/g/simpsons2.jpg'
        ]
      })
    };
    const healthyListed = {
      id: 'item-healthy',
      sku: 'OP-HEALTHY-01',
      item_name: 'Healthy Item',
      status: 'Listed',
      ebay_listing_id: '336900000001',
      current_list_price: 29.99,
      attributes: JSON.stringify({
        image_urls: [
          'https://i.ebayimg.com/images/g/1.jpg',
          'https://i.ebayimg.com/images/g/2.jpg',
          'https://i.ebayimg.com/images/g/3.jpg',
          'https://i.ebayimg.com/images/g/4.jpg'
        ]
      })
    };
    const availableWith1Photo = {
      id: 'item-avail',
      sku: 'OP-AVAIL-01',
      item_name: 'Available Draft',
      status: 'Available',
      attributes: JSON.stringify({
        image_urls: ['https://i.ebayimg.com/images/g/avail1.jpg']
      })
    };

    assert.equal(isListedPhotoUnder4(simpsons), true);
    assert.equal(isListedPhotoUnder4(healthyListed), false);
    assert.equal(isListedPhotoUnder4(availableWith1Photo), false);

    const evalOut = evaluateAttentionRules({
      items: [simpsons, healthyListed, availableWith1Photo],
      mode: 'd1_only'
    });
    const under4Findings = evalOut.findings.filter(f => f.rule === ATTENTION_RULES.LISTED_PHOTOS_UNDER_4);
    assert.equal(under4Findings.length, 1);
    assert.equal(under4Findings[0].evidence.sku, 'OP-261116-PG6L');
    assert.equal(under4Findings[0].evidence.photo_count, 2);
    assert.equal(under4Findings[0].evidence.current_value, '2 photo(s)');
    assert.equal(under4Findings[0].evidence.target_value, '4+ photos');
    assert.ok(under4Findings[0].evidence.reason.includes('2 photo(s)'));

    const photoHealth = selectPhotoHealth(
      { checked: 2, broken: 0, parity_drift: 0, mismatch_flagged: 0, duplicate_groups: 0 },
      {
        [simpsons.id]: { status: 'Listed', photo_count: 2, photo_source: 'outpost_attributes', top_deductions: [{ code: 'photos_under_4' }] },
        [healthyListed.id]: { status: 'Listed', photo_count: 4, photo_source: 'outpost_attributes', top_deductions: [] },
        [availableWith1Photo.id]: { status: 'Available', photo_count: 1, photo_source: 'outpost_attributes', top_deductions: [{ code: 'photos_under_4' }] }
      }
    );
    assert.equal(photoHealth.lowOrMissingPhotoCount, 1);

    const target = resolveAttentionOpenTarget(ATTENTION_RULES.LISTED_PHOTOS_UNDER_4, under4Findings[0].evidence);
    assert.equal(target.tab, 'details');
    assert.ok(target.highlightDeductionCodes.includes('photos_under_4'));

    const meta = resolveActionableCardMeta({
      ...under4Findings[0],
      evidence: { ...under4Findings[0].evidence, last_snooze_reason: 'Waiting on studio photos' }
    });
    assert.equal(meta.sku, 'OP-261116-PG6L');
    assert.equal(meta.itemName, 'Simpsons Collector Edition Box');
    assert.equal(meta.currentValue, '2 photo(s)');
    assert.equal(meta.targetValue, '4+ photos');
    assert.equal(meta.retainedReason, 'Waiting on studio photos');
    assert.equal(meta.fixLabel, 'Fix now: Add photos');
  });

  it('keeps Dashboard strip, badge count, and Attention buckets in lockstep', () => {
    const counts = selectAttentionCounts({
      counts: { critical: 1, warning: 2, actionable: 5, info: 2, store_reports_count: 2 }
    });
    assert.equal(counts.actionableTotal, 8);
    assert.equal(counts.actionable, 5);

    const dashSrc = readRel('src/components/DashboardView.jsx');
    assert.ok(dashSrc.includes('{attention.actionable} Actionable'));
    assert.ok(dashSrc.includes("onNavigate?.('attention?severity=actionable')"));

    const attViewSrc = readRel('src/components/AttentionView.jsx');
    assert.ok(attViewSrc.includes("setSeverityFilter('actionable')"));
    assert.ok(attViewSrc.includes('resolveActionableCardMeta(item)'));
  });

  it('fixes SyncDiffModal pull/push mode toggle so activeDirection never resets on toggle', () => {
    const modalSrc = readRel('src/components/sync/SyncDiffModal.jsx');
    const effectDepsMatch = modalSrc.match(/\[isOpen,\s*item\?\.id,\s*direction,\s*initialPreview,\s*pushPatch[^\]]*\]/);
    assert.ok(effectDepsMatch, 'expected initialization useEffect deps');
    assert.equal(effectDepsMatch[0].includes('isPull'), false, 'isPull must not be in init useEffect deps');
    assert.ok(modalSrc.includes('const handleSwitchDirection = (nextDirection) =>'));
    assert.ok(modalSrc.includes('data-testid="sync-mode-pull-btn"'));
    assert.ok(modalSrc.includes('data-testid="sync-mode-push-btn"'));
  });

  it('shows Not compared before live diff fetch and updates Coldplay CDPL to Differs on Description and Price after preview', () => {
    assert.equal(LISTING_SYNC_STATUS_LABELS.not_compared, 'Not compared');
    assert.equal(resolveSectionSyncStatus('description', { isLinked: true }), 'not_compared');
    assert.equal(resolveSectionSyncStatus('price_offers', { isLinked: true }), 'not_compared');

    const beforePreview = buildSectionComparisonModel({ isLinked: true, preview: null });
    assert.ok(beforePreview.every(row => row.status === 'not_compared'));

    const cdplPreview = {
      field_sync_status: {
        title: 'in_sync',
        description: 'differs',
        current_list_price: 'differs'
      },
      changed_fields: [
        { field: 'description', changed: true, default_selected: false },
        { field: 'current_list_price', changed: true, default_selected: false }
      ],
      fields: [
        { field: 'title', changed: false },
        { field: 'description', changed: true, outpost_value: '<p>Coldplay signed lithograph</p>', ebay_value: '' },
        { field: 'current_list_price', changed: true, outpost_value: 199.99, ebay_value: 179.99 }
      ]
    };
    const afterPreview = buildSectionComparisonModel({ isLinked: true, preview: cdplPreview });
    const byKey = Object.fromEntries(afterPreview.map(r => [r.section.key, r.status]));
    assert.equal(byKey.title, 'in_sync');
    assert.equal(byKey.description, 'differs');
    assert.equal(byKey.price_offers, 'differs');
  });

  it('treats empty or empty-HTML eBay description as blank for blank-overwrite guard', () => {
    assert.equal(isBlankSyncFieldValue('description', ''), true);
    assert.equal(isBlankSyncFieldValue('description', '   '), true);
    assert.equal(isBlankSyncFieldValue('description', '<p><br></p>'), true);
    assert.equal(isBlankSyncFieldValue('description', '<p>&nbsp;</p>'), true);
    assert.equal(isBlankSyncFieldValue('description', '<p>Coldplay signed vinyl</p>'), false);
  });

  it('uses Cloudflare Worker cron wording in SettingsView with zero Vercel references', () => {
    const settingsSrc = readRel('src/components/SettingsView.jsx');
    assert.ok(settingsSrc.includes('Cloudflare Worker cron'));
    assert.equal(/vercel/i.test(settingsSrc), false);
  });
});
