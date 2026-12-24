import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SYNC_STATES,
  deriveSyncStatus,
  deriveLocalSaveLabel,
  formatSyncTime
} from '../src/utils/syncStatus.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readSrc(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

describe('P0: deriveSyncStatus truthful sync states', () => {
  it('returns signed_out when not authenticated', () => {
    const info = deriveSyncStatus({ isAuthenticated: false });
    assert.equal(info.state, SYNC_STATES.SIGNED_OUT);
    assert.equal(info.showPersistentChip, false);
    assert.equal(info.canRetry, false);
  });

  it('returns not_backed_up (never synced) when lastSyncedAt is missing', () => {
    const info = deriveSyncStatus({
      isAuthenticated: true,
      isSyncing: false,
      syncError: null,
      lastSyncedAt: null,
      hasPendingQueue: false
    });
    assert.equal(info.state, SYNC_STATES.NOT_BACKED_UP);
    assert.equal(info.label, 'Not backed up yet');
    assert.equal(info.showPersistentChip, true);
    assert.equal(info.canRetry, true);
    assert.ok(!/account synced/i.test(info.label));
  });

  it('returns syncing when a push is in flight', () => {
    const info = deriveSyncStatus({
      isAuthenticated: true,
      isSyncing: true,
      lastSyncedAt: '2026-12-23T12:00:00Z'
    });
    assert.equal(info.state, SYNC_STATES.SYNCING);
    assert.equal(info.label, 'Syncing...');
    assert.equal(info.showPersistentChip, true);
    assert.equal(info.canRetry, false);
  });

  it('returns failed with retry when syncError is present', () => {
    const info = deriveSyncStatus({
      isAuthenticated: true,
      syncError: 'Network error',
      lastSyncedAt: null
    });
    assert.equal(info.state, SYNC_STATES.FAILED);
    assert.match(info.label, /Sync failed/i);
    assert.equal(info.showPersistentChip, true);
    assert.equal(info.canRetry, true);
  });

  it('returns queued when local changes are pending upload', () => {
    const info = deriveSyncStatus({
      isAuthenticated: true,
      hasPendingQueue: true,
      lastSyncedAt: null
    });
    assert.equal(info.state, SYNC_STATES.QUEUED);
    assert.match(info.label, /queued/i);
    assert.equal(info.showPersistentChip, true);
    assert.equal(info.canRetry, true);
  });

  it('returns synced with real timestamp only after backup succeeded', () => {
    const info = deriveSyncStatus({
      isAuthenticated: true,
      lastSyncedAt: '2026-12-23T15:30:00.000Z'
    });
    assert.equal(info.state, SYNC_STATES.SYNCED);
    assert.match(info.label, /^Backed up at /);
    assert.equal(info.showPersistentChip, false);
    assert.equal(info.canRetry, false);
  });

  it('formatSyncTime handles null, empty, clock strings, and timestamps', () => {
    assert.equal(formatSyncTime(null), null);
    assert.equal(formatSyncTime('   '), null);
    assert.equal(formatSyncTime('10:42 PM'), '10:42 PM');
    assert.ok(formatSyncTime(Date.now()));
  });
});

describe('P0: deriveLocalSaveLabel truthful persistence labels', () => {
  it('never claims Auto-saved in any state', () => {
    const cases = [
      deriveLocalSaveLabel({}),
      deriveLocalSaveLabel({ saveError: 'Quota exceeded' }),
      deriveLocalSaveLabel({ isSyncing: true }),
      deriveLocalSaveLabel({ hasPendingQueue: true }),
      deriveLocalSaveLabel({ syncError: '503' })
    ];
    for (const c of cases) {
      assert.ok(!/auto-saved/i.test(c.label), `Unexpected Auto-saved label: ${c.label}`);
    }
  });

  it('distinguishes save failure, syncing, queued, and saved locally', () => {
    assert.equal(deriveLocalSaveLabel({ saveError: 'Disk full' }).label, 'Save failed');
    assert.equal(deriveLocalSaveLabel({ isSyncing: true }).label, 'Syncing...');
    assert.equal(deriveLocalSaveLabel({ hasPendingQueue: true }).label, 'Saved locally (cloud pending)');
    assert.equal(deriveLocalSaveLabel({ syncError: 'Timeout' }).label, 'Saved locally (cloud pending)');
    assert.equal(deriveLocalSaveLabel({}).label, 'Saved locally');
  });
});

describe('P0: verify-first gate, auto first sync, and DB error recovery wiring', () => {
  it('App.jsx gates unverified authenticated users with VerifyEmailGate', () => {
    const src = readSrc('src/App.jsx');
    assert.match(src, /VerifyEmailGate/);
    assert.match(src, /user\.emailVerified === false/);
  });

  it('VerifyEmailGate provides code entry, resend, change email, and sign out', () => {
    const src = readSrc('src/components/VerifyEmailGate.jsx');
    assert.match(src, /verifyEmail/);
    assert.match(src, /resendVerification/);
    assert.match(src, /updateProfile/);
    assert.match(src, /logout/);
    assert.match(src, /Change email/i);
    assert.match(src, /Sign out/i);
  });

  it('CloudSyncSubPanel no longer hardcodes Account Synced', () => {
    const src = readSrc('src/components/settings/datasync/CloudSyncSubPanel.jsx');
    assert.ok(!src.includes('Account Synced'));
    assert.match(src, /deriveSyncStatus/);
    assert.match(src, /retryCloudSync/);
  });

  it('SettingsView and SettingsModal do not hardcode Auto-saved', () => {
    for (const file of ['src/components/SettingsView.jsx', 'src/components/SettingsModal.jsx']) {
      const src = readSrc(file);
      assert.ok(!src.includes('>Auto-saved<'), `${file} still hardcodes Auto-saved`);
      assert.match(src, /deriveLocalSaveLabel/);
    }
  });

  it('LedgerDataContext handles 404 key binding and automatic first sync triggers', () => {
    const src = readSrc('src/context/LedgerDataContext.jsx');
    assert.match(src, /loadedRecordKeyRef\.current = currentUserId/);
    assert.match(src, /hasSubstantiveBudgetData/);
    assert.match(src, /VERIFY_FIRST_SYNC/);
    assert.match(src, /baseVersion: 0, auto: true/);
    assert.match(src, /retryCloudSync/);
  });

  it('BudgetMetadataContext sets dbLoadError on catch and exposes retryDbLoad', () => {
    const src = readSrc('src/context/BudgetMetadataContext.jsx');
    assert.match(src, /const retryDbLoad = useCallback/);
    assert.match(src, /local budget database failed to open/i);
    assert.match(src, /retryDbLoad,/);
  });

  it('AppLayout hides KPI pill on DB error and shows retry/restore/diagnostics', () => {
    const src = readSrc('src/components/AppLayout.jsx');
    assert.match(src, /isDbLoaded && !dbLoadError/);
    assert.match(src, /handleExportDiagnostics/);
    assert.match(src, /Retry/);
    assert.match(src, /Restore from Cloud/);
    assert.match(src, /Export Diagnostics/);
  });

  it('no P0-touched file contains em dashes', () => {
    const files = [
      'src/utils/syncStatus.js',
      'src/components/VerifyEmailGate.jsx'
    ];
    for (const f of files) {
      const src = readSrc(f);
      assert.ok(!src.includes('\u2014'), `Em dash found in ${f}`);
    }
  });
});
