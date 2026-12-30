import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveSyncStatus, SYNC_STATES } from '../src/utils/syncStatus.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('Residual HOLD (4): Cloud Backup initial synced load timestamp hydration', () => {
  it('deriveSyncStatus returns SYNCED (never Not backed up yet) when timestamp exists', () => {
    const info = deriveSyncStatus({
      isAuthenticated: true,
      isSyncing: false,
      syncError: null,
      lastSyncedAt: Date.parse('2026-12-29T20:00:00.000Z'),
      hasPendingQueue: false
    });
    assert.equal(info.state, SYNC_STATES.SYNCED);
    assert.match(info.label, /^Backed up at /);
    assert.doesNotMatch(info.label, /Not backed up yet/i);
  });

  it('LedgerDataContext exposes isReconciling in isCloudSyncing and hydrates cloud timestamp immediately', () => {
    const src = readRel('src/context/LedgerDataContext.jsx');
    assert.match(src, /isCloudSyncing:\s*isCloudSyncing\s*\|\|\s*isReconciling/);
    assert.match(src, /const existingCloudTs = toValidEpochMs\(cloudData\.version\) \|\| toValidEpochMs\(cloudData\.updatedAt\) \|\| null;/);
    assert.match(src, /persistLastSyncedAt\(uid, existingCloudTs\)/);
    assert.match(src, /readStoredLastSyncedAt\(targetLid\) \|\| readStoredLastSyncedAt\(currentUserId\)/);
    assert.match(src, /persistLastSyncedAt\(newLedgerId, cloudTime\)/);
  });

  it('SyncQueueSubPanel reads cloudVersion and handles active reconciling state', () => {
    const src = readRel('src/components/settings/datasync/SyncQueueSubPanel.jsx');
    assert.match(src, /lastSyncedAt,\s*cloudVersion/);
    assert.match(src, /Checking cloud backup status\.\.\./);
    assert.match(src, /effectiveSyncTime \? 'Active' : isCloudSyncing \? 'Syncing' : 'Idle'/);
  });
});

describe('Residual HOLD invariants: typography and regression anchors', () => {
  it('InlineEdit, LedgerView, AccountsPeoplePanel, SyncQueueSubPanel, and LedgerDataContext contain zero em dashes', () => {
    const files = [
      'src/components/InlineEdit.jsx',
      'src/components/LedgerView.jsx',
      'src/components/settings/AccountsPeoplePanel.jsx',
      'src/components/settings/datasync/SyncQueueSubPanel.jsx',
      'src/context/LedgerDataContext.jsx',
      'tests/unit-residual-hold-fixes.test.js',
      'tests/fix-residual-hold-defects.test.js'
    ];
    for (const f of files) {
      const src = readRel(f);
      assert.equal(src.includes('\u2014'), false, `Unexpected em dash found in ${f}`);
    }
  });

  it('LedgerView wires handleUndoClear banner testids and createPortal DragOverlay', () => {
    const src = readRel('src/components/LedgerView.jsx');
    assert.match(src, /data-testid="ledger-undo-clear-banner"/);
    assert.match(src, /data-testid="ledger-undo-clear-btn"/);
    assert.match(src, /previousDisplayValue/);
    assert.match(src, /createPortal\(\s*<DragOverlay[\s\S]*?dropAnimation=\{null\}[\s\S]*?zIndex=\{9999\}[\s\S]*?width:\s*'max-content'/);
    assert.match(src, /export class MatrixPointerSensor extends PointerSensor/);
    assert.match(src, /export class MatrixKeyboardSensor extends KeyboardSensor/);
    assert.match(src, /useSensor\(MatrixKeyboardSensor,/);
    assert.match(src, /export function MatrixDragOverlayPill/);
    assert.match(src, /export const matrixKeyboardCoordinateGetter/);
    assert.match(src, /export const matrixCollisionDetection/);
  });

  it('AccountsPeoplePanel surfaces active matrix override badges in People list and schedule modal', () => {
    const src = readRel('src/components/settings/AccountsPeoplePanel.jsx');
    assert.match(src, /export function findActiveCreditMatrixOverrides/);
    assert.match(src, /data-testid="person-matrix-override-badge"/);
    assert.match(src, /data-testid="schedule-modal-matrix-overrides"/);
  });
});
