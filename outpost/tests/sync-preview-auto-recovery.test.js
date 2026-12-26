import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import {
  STALE_PUSH_CHANGED_NOTICE,
  STALE_PULL_CHANGED_NOTICE,
  buildPatchForSelection,
  doesPushPatchDifferFromSelection,
  areProposedPayloadsEqualForSelection,
  isProposedPayloadMismatchError,
  executeApplyWithAutoRecovery
} from '../src/utils/syncDiffHelpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makeMismatchError(msg = 'Proposed payload changed since preview (mismatch: proposed_payload). Run dry_run / sync-preview again.') {
  const err = new Error(msg);
  err.status = 409;
  err.code = 'PREVIEW_TOKEN_MISMATCH';
  err.mismatch_component = 'proposed_payload';
  return err;
}

describe('syncDiffHelpers: proposed_payload alignment & auto-recovery', () => {
  it('buildPatchForSelection scopes explicit push patch strictly to selectedFields and canonicalizes aliases', () => {
    const pushPatch = {
      title: 'Signed Ball',
      description_html: '<p>Updated HTML</p>',
      ebay_aspects: { Brand: ['Rawlings'], Features: ['Signed'] },
      condition_description: 'Mint'
    };

    const scopedDescOnly = buildPatchForSelection(null, ['description'], pushPatch, false);
    assert.deepEqual(scopedDescOnly, { description: '<p>Updated HTML</p>' });

    const scopedDescAndAspects = buildPatchForSelection(null, ['aspects', 'ebay_description'], pushPatch, false);
    assert.deepEqual(scopedDescAndAspects, {
      description: '<p>Updated HTML</p>',
      aspects: { Brand: ['Rawlings'], Features: ['Signed'] }
    });

    assert.equal(buildPatchForSelection(null, ['description'], pushPatch, true), undefined);
  });

  it('doesPushPatchDifferFromSelection detects extra keys not in selected_fields_default', () => {
    const pushPatch = {
      title: 'Unchanged Title',
      description_html: '<p>Changed</p>',
      aspects: { Brand: ['Rawlings'] }
    };
    assert.equal(doesPushPatchDifferFromSelection(pushPatch, ['description', 'aspects']), true);
    assert.equal(doesPushPatchDifferFromSelection(pushPatch, ['title', 'description', 'aspects']), false);
  });

  it('areProposedPayloadsEqualForSelection ignores aspect key/value reordering and unrelated fields', () => {
    const prev = {
      changed_fields: [
        { field: 'title', proposed_value: 'Old Title', outpost_value: 'Old Title' },
        { field: 'description', proposed_value: '<p>Same</p>', outpost_value: '<p>Same</p>' },
        { field: 'aspects', proposed_value: { Brand: ['Rawlings'], Features: ['Signed', 'COA'] }, outpost_value: { Brand: ['Rawlings'], Features: ['Signed', 'COA'] } }
      ]
    };
    const nextUnrelatedChanged = {
      changed_fields: [
        { field: 'title', proposed_value: 'New Unrelated Title', outpost_value: 'New Unrelated Title' },
        { field: 'description', proposed_value: '<p>Same</p>', outpost_value: '<p>Same</p>' },
        { field: 'aspects', proposed_value: { Features: ['COA', 'Signed'], Brand: ['Rawlings'] }, outpost_value: { Features: ['COA', 'Signed'], Brand: ['Rawlings'] } }
      ]
    };
    assert.equal(
      areProposedPayloadsEqualForSelection(prev, nextUnrelatedChanged, ['description', 'aspects'], 'push'),
      true
    );

    const nextSelectedChanged = {
      changed_fields: [
        { field: 'description', proposed_value: '<p>Actually changed</p>', outpost_value: '<p>Actually changed</p>' },
        { field: 'aspects', proposed_value: { Brand: ['Rawlings'], Features: ['Signed', 'COA'] }, outpost_value: { Brand: ['Rawlings'], Features: ['Signed', 'COA'] } }
      ]
    };
    assert.equal(
      areProposedPayloadsEqualForSelection(prev, nextSelectedChanged, ['description', 'aspects'], 'push'),
      false
    );
  });

  it('isProposedPayloadMismatchError recognizes both mismatch_component and message text', () => {
    assert.equal(isProposedPayloadMismatchError(makeMismatchError()), true);
    assert.equal(isProposedPayloadMismatchError(new Error('Something failed (mismatch: proposed_payload)')), true);
    assert.equal(isProposedPayloadMismatchError(new Error('Network timeout')), false);
  });

  it('auto-refreshes and retries apply once seamlessly when selected-field payload is identical', async () => {
    const initialPreview = {
      preview_token: 'tok-stale',
      changed_fields: [
        { field: 'description', proposed_value: '<p>Hello</p>', outpost_value: '<p>Hello</p>' },
        { field: 'title', proposed_value: 'Title A', outpost_value: 'Title A' }
      ],
      proposed_patch: { description: '<p>Hello</p>' }
    };
    const refreshedPreview = {
      preview_token: 'tok-fresh',
      changed_fields: [
        { field: 'description', proposed_value: '<p>Hello</p>', outpost_value: '<p>Hello</p>' },
        { field: 'title', proposed_value: 'Title B (unrelated)', outpost_value: 'Title B (unrelated)' }
      ],
      proposed_patch: { description: '<p>Hello</p>' }
    };

    const previewCalls = [];
    const applyCalls = [];
    let refreshedCallbackCount = 0;
    let staleChangedCount = 0;
    let keyCounter = 0;

    const result = await executeApplyWithAutoRecovery({
      itemId: 'item-123',
      direction: 'push',
      preview: initialPreview,
      selectedFields: ['description'],
      pushPatch: null,
      idempotencyKey: 'push_0',
      makeIdempotencyKey: (prefix) => `${prefix}_${++keyCounter}`,
      previewFn: async (args) => {
        previewCalls.push(args);
        return refreshedPreview;
      },
      applyFn: async (args) => {
        applyCalls.push(args);
        if (applyCalls.length === 1) throw makeMismatchError();
        return { success: true, changed: ['description'] };
      },
      onPreviewRefreshed: () => { refreshedCallbackCount += 1; },
      onStaleDiffChanged: () => { staleChangedCount += 1; },
      maxRetries: 1
    });

    assert.equal(result.status, 'applied');
    assert.equal(result.retried, true);
    assert.equal(previewCalls.length, 1);
    assert.deepEqual(previewCalls[0].selected_fields, ['description']);
    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[0].preview_token, 'tok-stale');
    assert.equal(applyCalls[1].preview_token, 'tok-fresh');
    assert.equal(applyCalls[1].idempotency_key, 'push_1');
    assert.equal(refreshedCallbackCount, 1);
    assert.equal(staleChangedCount, 0);
  });

  it('updates diff in place without auto-pushing when selected-field payload actually changed', async () => {
    const initialPreview = {
      preview_token: 'tok-stale',
      changed_fields: [
        { field: 'description', proposed_value: '<p>Version 1</p>', outpost_value: '<p>Version 1</p>' },
        { field: 'aspects', proposed_value: { Brand: ['Nike'] }, outpost_value: { Brand: ['Nike'] } }
      ]
    };
    const refreshedPreview = {
      preview_token: 'tok-fresh',
      changed_fields: [
        { field: 'description', proposed_value: '<p>Version 2 (AI updated)</p>', outpost_value: '<p>Version 2 (AI updated)</p>' },
        { field: 'aspects', proposed_value: { Brand: ['Nike'] }, outpost_value: { Brand: ['Nike'] } }
      ]
    };

    const applyCalls = [];
    let staleState = null;

    const result = await executeApplyWithAutoRecovery({
      itemId: 'item-123',
      direction: 'push',
      preview: initialPreview,
      selectedFields: ['description', 'aspects'],
      pushPatch: null,
      idempotencyKey: 'push_0',
      makeIdempotencyKey: (p) => `${p}_next`,
      previewFn: async () => refreshedPreview,
      applyFn: async (args) => {
        applyCalls.push(args);
        throw makeMismatchError();
      },
      onStaleDiffChanged: (preview, nextSelected, notice) => {
        staleState = { preview, nextSelected, notice };
      },
      maxRetries: 1
    });

    assert.equal(result.status, 'diff_changed');
    assert.equal(result.retried, false);
    assert.equal(applyCalls.length, 1, 'Must NOT auto-apply when outbound value changed');
    assert.ok(staleState);
    assert.equal(staleState.preview.preview_token, 'tok-fresh');
    assert.deepEqual(staleState.nextSelected, ['aspects', 'description']);
    assert.equal(staleState.notice, STALE_PUSH_CHANGED_NOTICE);
    assert.match(STALE_PULL_CHANGED_NOTICE, /Pull again/);
  });

  it('enforces 1-retry cap when both initial apply and single retry fail with proposed_payload mismatch', async () => {
    const preview = {
      preview_token: 'tok-1',
      changed_fields: [
        { field: 'description', proposed_value: '<p>Same</p>', outpost_value: '<p>Same</p>' }
      ]
    };
    const previewCalls = [];
    const applyCalls = [];
    let staleCalled = 0;

    const result = await executeApplyWithAutoRecovery({
      itemId: 'item-123',
      direction: 'push',
      preview,
      selectedFields: ['description'],
      pushPatch: null,
      idempotencyKey: 'push_0',
      makeIdempotencyKey: (p) => `${p}_${applyCalls.length}`,
      previewFn: async (args) => {
        previewCalls.push(args);
        return { ...preview, preview_token: 'tok-2' };
      },
      applyFn: async (args) => {
        applyCalls.push(args);
        throw makeMismatchError();
      },
      onStaleDiffChanged: () => { staleCalled += 1; },
      maxRetries: 1
    });

    assert.equal(result.status, 'retry_exhausted');
    assert.equal(previewCalls.length, 1, 'Must only refresh once under 1-retry cap');
    assert.equal(applyCalls.length, 2, 'Must attempt at most 1 retry (2 total apply calls)');
    assert.equal(staleCalled, 1);
  });

  it('rethrows non-recoverable errors immediately without refreshing or retrying', async () => {
    const preview = {
      preview_token: 'tok-1',
      changed_fields: [{ field: 'title', proposed_value: 'A', outpost_value: 'A' }]
    };
    let previewCount = 0;
    await assert.rejects(
      () => executeApplyWithAutoRecovery({
        itemId: 'item-123',
        direction: 'push',
        preview,
        selectedFields: ['title'],
        pushPatch: null,
        idempotencyKey: 'push_0',
        makeIdempotencyKey: () => 'push_1',
        previewFn: async () => {
          previewCount += 1;
          return preview;
        },
        applyFn: async () => {
          const e = new Error('eBay API unavailable');
          e.status = 502;
          e.code = 'EBAY_API_ERROR';
          throw e;
        }
      }),
      /eBay API unavailable/
    );
    assert.equal(previewCount, 0);
  });
});

describe('modal wiring & Rules of Hooks guards', () => {
  it('EditItemModal flushes pending/in-flight auto-save and saves dirty edits before Push preview', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/components/EditItemModal.jsx'), 'utf8');
    assert.match(src, /const autoSaveInFlightRef = useRef\(null\);/);
    assert.match(src, /const flushPendingAutoSaveAsync = useCallback\(async \(\) =>/);
    assert.match(src, /const handleOpenPushPreview = useCallback\(async \(\) => \{\s*if \(!item\?\.id \|\| !form\.ebay_listing_id \|\| form\.status === 'Sold'\) return;\s*await flushPendingAutoSaveAsync\(\);/);
    assert.match(src, /if \(isDirty\) \{[\s\S]*await updateItem\(item\.id, payload\);[\s\S]*setSyncDiffItem\(targetItem\);/);
    assert.match(src, /item=\{syncDiffItem \|\| item\}/);
  });

  it('ListingCopyModal routes dirty Push clicks through handleSaveAndPushToEbay', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/components/ListingCopyModal.jsx'), 'utf8');
    assert.match(src, /if \(publishAction\.mode === 'push'\) \{\s*if \(isWorkspaceDirty \|\| savingItem \|\| savingAndPushing\) \{\s*await handleSaveAndPushToEbay\(\);\s*return;\s*\}/);
  });

  it('SyncDiffModal keeps preview_token synced on checkbox toggle with race guard and has zero hooks after early return', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/components/sync/SyncDiffModal.jsx'), 'utf8');
    assert.match(src, /const previewRefreshReqIdRef = useRef\(0\);/);
    assert.match(src, /const refreshPreviewForSelection = async \(nextSelected, basePreview\) =>/);
    assert.match(src, /if \(reqId !== previewRefreshReqIdRef\.current\) return;/);
    assert.match(src, /refreshingPreview \? 'Updating preview\.\.\.' : applyLabel/);
    assert.match(src, /executeApplyWithAutoRecovery\(/);

    const earlyReturnIdx = src.indexOf('if (!isOpen) return null;');
    assert.ok(earlyReturnIdx > 0, 'Early return must exist');
    const afterReturn = src.slice(earlyReturnIdx);
    assert.doesNotMatch(afterReturn, /\buse(State|Effect|Memo|Callback|Ref|Reducer|Context)\s*\(/);
  });

  it('SyncDiffModal SSR renders cleanly closed and open without React hook errors', async () => {
    const vite = await createServer({
      root: ROOT,
      configFile: false,
      logLevel: 'silent',
      plugins: [react()],
      ssr: { external: ['react', 'react-dom', 'lucide-react'] },
      server: { middlewareMode: true }
    });
    try {
      const { SyncDiffModal } = await vite.ssrLoadModule('/src/components/sync/SyncDiffModal.jsx');
      const closedHtml = renderToString(React.createElement(SyncDiffModal, {
        isOpen: false,
        item: { id: 'item-1', item_name: 'Test Item', ebay_listing_id: '12345' },
        direction: 'push'
      }));
      assert.equal(closedHtml, '');

      const openHtml = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Test Item', ebay_listing_id: '12345' },
        direction: 'push',
        initialPreview: {
          preview_token: 'tok-ssr',
          ebay_listing_id: '12345',
          title: 'Test Item',
          changed_fields: [
            {
              field: 'description',
              label: 'Description',
              ownership: 'shared',
              outpost_value: '<p>New</p>',
              ebay_value: '<p>Old</p>',
              proposed_value: '<p>New</p>',
              changed: true,
              default_selected: true,
              risk_flags: []
            }
          ],
          unchanged_fields: [],
          protected_fields: [],
          selected_fields_default: ['description']
        }
      }));
      assert.match(openHtml, /Push 1 field to eBay/);
      assert.match(openHtml, /Listing #(?:<!-- -->)?12345/);
    } finally {
      await vite.close();
    }
  });
});
