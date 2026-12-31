import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPullPreview, buildPushPreview } from '../functions/utils/syncPreview.js';
import {
  CONDITION_DESCRIPTION_TREATMENT,
  SYNTHESIZED_ASPECTS,
  buildCanonicalComparison,
  buildCanonicalInSyncSummary
} from '../src/utils/canonicalFieldModel.js';
import { resolveSectionSyncStatus, SECTION_BY_KEY } from '../src/utils/listingSections.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(here, 'fixtures', 'simpsons-op-261116-pg6l.json');
const SECRET = 'test-secret-canonical-sync-parity-1234567890';
const USER_ID = 'usr-simpsons';

function loadFixture() {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
}

/** Mock D1 that counts writes so the test can prove zero applies. */
function makeCountingDb(items = []) {
  const state = { writes: 0, reads: 0 };
  const db = {
    prepare(sql) {
      return {
        sql,
        binds: [],
        bind(...args) {
          this.binds = args;
          return this;
        },
        async first() {
          state.reads += 1;
          if (sql.includes('FROM auction_items')) return items[0] || null;
          return null;
        },
        async all() {
          state.reads += 1;
          return { results: [] };
        },
        async run() {
          state.writes += 1;
          return { success: true, meta: { changes: 1 } };
        }
      };
    },
    async batch(stmts) {
      state.writes += 1;
      return Promise.all(stmts.map(s => s.run()));
    }
  };
  return { db, state };
}

async function buildPreviews() {
  const fixture = loadFixture();
  const { db, state } = makeCountingDb([fixture.item]);
  const env = { DB: db, JWT_SECRET: SECRET };
  const pull = await buildPullPreview({
    env,
    userId: USER_ID,
    actor: 'jon_ui',
    item: fixture.item,
    liveInventory: fixture.live_inventory,
    liveOffer: fixture.live_offer
  });
  const push = await buildPushPreview({
    env,
    userId: USER_ID,
    actor: 'jon_ui',
    item: fixture.item,
    liveInventory: fixture.live_inventory,
    liveOffer: fixture.live_offer,
    patch: {}
  });
  return { fixture, pull, push, writes: state.writes };
}

function changedFieldNames(preview) {
  return (preview.changed_fields || []).map(f => f.field);
}

function badgeStatus(sectionKey, preview) {
  return resolveSectionSyncStatus(SECTION_BY_KEY[sectionKey], {
    isLinked: true,
    hasLiveComparison: true,
    fieldSyncStatus: preview.field_sync_status || null,
    changedFieldSet: new Set(changedFieldNames(preview))
  });
}

const SECTION_PRIORITY = { differs: 4, ebay_newer: 3, outpost_newer: 2, in_sync: 1, not_compared: 0 };

/** Winner the canonical model predicts for a section (same priority ladder as the badge). */
function canonicalSectionWinner(canonical, sectionKey) {
  const section = SECTION_BY_KEY[sectionKey];
  let winner = null;
  for (const field of section.fields) {
    const status = canonical.field_status?.[field] || 'in_sync';
    if (winner === null || SECTION_PRIORITY[status] > SECTION_PRIORITY[winner]) winner = status;
  }
  return winner || 'in_sync';
}

describe('Canonical field model parity - Simpsons OP-261116-PG6L', () => {
  it('drives pull and push previews with zero applies and one not-compared set', async () => {
    const { pull, push, writes } = await buildPreviews();
    assert.equal(writes, 0, 'zero applies: preview builders must not write to D1');
    assert.ok(pull.preview_token && push.preview_token);
    assert.equal(pull.canonical?.model_version, 1);
    assert.equal(push.canonical?.model_version, 1);

    const expectedNotCompared = [
      'subtitle',
      'description',
      'condition_description',
      'category_id',
      'ebay_promoted_rate',
      'best_offer_enabled',
      'shipping_policy',
      'return_policy',
      'payment_policy'
    ];
    for (const field of expectedNotCompared) {
      assert.ok(pull.canonical.not_compared_fields.includes(field), `pull Not compared: ${field}`);
      assert.ok(push.canonical.not_compared_fields.includes(field), `push Not compared: ${field}`);
    }

    for (const preview of [pull, push]) {
      const c = preview.canonical;
      assert.equal(c.counts.compared, c.in_sync_fields.length + c.differs_fields.length);
      assert.equal(c.counts.not_compared, c.not_compared_fields.length);
      assert.equal(
        c.field_status.subtitle,
        'not_compared',
        'Subtitle is never compared because the Sell Inventory API does not return it'
      );
      assert.equal(c.field_status.description, 'not_compared');
    }

    // The differs count must equal the canonical differ list, never a truncated badge count.
    assert.equal(pull.canonical.counts.differs, pull.canonical.differs_fields.length);
    assert.equal(
      pull.canonical.counts.differs,
      changedFieldNames(pull).filter(f => f !== 'condition_description').length,
      'canonical differs count matches the diff exactly (no 7 vs 8 truncation)'
    );
  });

  it('derives every section badge from the canonical diff (no misleading Outpost newer)', async () => {
    const { pull, push } = await buildPreviews();
    for (const preview of [pull, push]) {
      for (const section of Object.keys(SECTION_BY_KEY)) {
        assert.equal(
          badgeStatus(section, preview),
          canonicalSectionWinner(preview.canonical, section),
          `${preview.direction} badge mismatch for section ${section}`
        );
      }
    }
    assert.equal(badgeStatus('subtitle', pull), 'not_compared');
    assert.equal(badgeStatus('description', pull), 'not_compared');
    assert.equal(
      badgeStatus('aspects', pull),
      'differs',
      'eBay-only aspects (including synthesized aspects) read as a real diff, never In sync'
    );
    assert.equal(
      push.canonical.field_status.subtitle,
      'not_compared',
      'push never claims Outpost newer for a field nothing compared'
    );
  });

  it('counts only compared fields in Already in sync and lists Not compared separately', async () => {
    const { pull } = await buildPreviews();
    const summary = buildCanonicalInSyncSummary(pull.canonical);
    assert.match(summary.headline, /compared field/);
    assert.ok(pull.canonical.not_compared.length > 0);
    for (const nc of pull.canonical.not_compared) {
      assert.ok(nc.reason && nc.reason.length > 10, `Not compared reason for ${nc.field}`);
      assert.equal(pull.canonical.in_sync_fields.includes(nc.field), false);
      assert.equal(pull.canonical.differs_fields.includes(nc.field), false);
    }
  });

  it('gives condition_description exactly one treatment across pull, push, and badge', async () => {
    const { pull, push } = await buildPreviews();
    const pullCondDesc = (pull.fields || []).find(f => f.field === 'condition_description');
    assert.ok(pullCondDesc, 'condition_description row stays visible as a plain note');
    assert.equal(pullCondDesc.known_non_persistence, true);
    assert.equal(pullCondDesc.changed, false);
    assert.equal(pullCondDesc.default_selected, false);
    assert.equal(changedFieldNames(pull).includes('condition_description'), false);
    assert.equal(pull.condition_description_note, CONDITION_DESCRIPTION_TREATMENT.note);

    for (const preview of [pull, push]) {
      assert.equal(
        (preview.warnings || []).some(w => w.code === 'BLANK_OVERWRITE' && w.field === 'condition_description'),
        false,
        `${preview.direction} must never raise BLANK_OVERWRITE for condition_description`
      );
      assert.ok(preview.canonical.not_compared_fields.includes('condition_description'));
      assert.equal(preview.field_sync_status.condition_description, 'not_compared');
    }
    assert.equal(badgeStatus('condition', pull), 'not_compared');
  });

  it('marks synthesized aspects auto-fillable on pull and generated on push', async () => {
    const { pull, push } = await buildPreviews();
    for (const spec of SYNTHESIZED_ASPECTS) {
      const pullAspect = (pull.synthesized_aspects || []).find(a => a.name === spec.name);
      const pushAspect = (push.synthesized_aspects || []).find(a => a.name === spec.name);
      assert.ok(pullAspect, `pull synthesized aspect ${spec.name}`);
      assert.ok(pushAspect, `push synthesized aspect ${spec.name}`);
      assert.equal(pullAspect.source, 'generated');
      assert.equal(pullAspect.source_label, 'Generated by Outpost');
      assert.equal(pullAspect.pull, 'auto_fillable');
      assert.equal(pushAspect.push, 'generated');
      assert.equal(pullAspect.treatment, 'auto_fillable_on_pull');
      assert.equal(pushAspect.treatment, 'generated_on_push');
    }
  });

  it('flags the CU30123 vs CU30128 identity discrepancy separately without mutating it', async () => {
    const { fixture, pull, push } = await buildPreviews();
    const pullCert = (pull.fields || []).find(f => f.field === 'cert_number');
    assert.ok(pullCert, 'cert_number row is present in the pull diff');
    assert.equal(pullCert.outpost_value, 'CU30123');
    assert.equal(pullCert.ebay_value, 'CU30128');
    assert.equal(pullCert.conflict, true);
    assert.equal(pullCert.default_selected, false, 'cert identity facts are never default-selected');
    assert.ok((pullCert.risk_flags || []).some(f => f.code === 'cert_mismatch'));
    assert.ok(
      (pull.conflicts || []).some(c => c.type === 'cert_mismatch' && c.field === 'cert_number'),
      'cert mismatch is surfaced as its own conflict entry'
    );
    assert.equal(pull.canonical.field_status.cert_number, 'differs');

    assert.equal(changedFieldNames(push).includes('cert_number'), false);

    const after = loadFixture();
    assert.equal(after.item.cert_number, 'CU30123');
    assert.deepEqual(fixture.identity_facts, after.identity_facts);
  });

  it('builds a canonical comparison standalone from any preview-shaped payload', () => {
    const canonical = buildCanonicalComparison({
      fields: [
        { field: 'title', changed: true, ebay_value: 'A', outpost_value: 'B', sync_status: 'ebay_newer' },
        { field: 'subtitle', changed: false, ebay_value: '', outpost_value: '' }
      ],
      direction: 'pull'
    });
    assert.equal(canonical.field_status.title, 'ebay_newer');
    assert.equal(canonical.field_status.subtitle, 'not_compared');
    assert.equal(canonical.counts.differs, 1);
    assert.ok(canonical.not_compared_fields.includes('best_offer_enabled'));
  });
});

