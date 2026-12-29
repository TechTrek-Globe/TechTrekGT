import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYNC_STATES, deriveSyncStatus, deriveLocalSaveLabel } from '../src/utils/syncStatus.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readSrc(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

describe('P0.1 Defect A: signup transition and failure handling', () => {
  it('AuthContext validates returned user payload, flags accountMayExist on 5xx/network, and logs sanitized outcomes', () => {
    const src = readSrc('src/context/AuthContext.jsx');
    assert.match(src, /if \(!data\.user \|\| !data\.user\.id\)/);
    assert.match(src, /error\.accountMayExist = true/);
    assert.match(src, /netErr\.accountMayExist = true/);
    assert.match(src, /SIGNUP_SUCCESS_UNVERIFIED/);
    assert.match(src, /SIGNUP_SUCCESS_VERIFIED/);
    assert.match(src, /SIGNUP_VALIDATION_ERROR/);
    assert.match(src, /SIGNUP_API_ERROR/);
    assert.match(src, /SIGNUP_NETWORK_ERROR/);
    // Ensure confirmEmailChange sets emailVerified true without breaking updateProfile
    const updateProfileBlock = src.slice(src.indexOf('const updateProfile ='), src.indexOf('const verifyEmail ='));
    assert.ok(!updateProfileBlock.includes('emailVerified: true'), 'updateProfile must not mark unverified user as verified');
    const confirmBlock = src.slice(src.indexOf('const confirmEmailChange ='), src.indexOf('const logout ='));
    assert.match(confirmBlock, /emailVerified: true, pendingEmail: null/);
  });

  it('AuthPage blocks unverified dashboard redirect, clears password on failure, focuses error banner, and guards double submit', () => {
    const src = readSrc('src/components/AuthPage.jsx');
    assert.match(src, /if \(isSubmitting\) return;/);
    assert.match(src, /regData\?\.user\?\.emailVerified === true && onAuthSuccess/);
    assert.match(src, /setPassword\(''\)/);
    assert.match(src, /errorBannerRef\.current\.focus\(\)/);
    assert.match(src, /role="alert"/);
    assert.match(src, /Sign in instead/);
    assert.match(src, /Creating account\.\.\./);
  });

  it('App.jsx does not redirect unverified sessions to /finance/dashboard and renders VerifyEmailGate', () => {
    const src = readSrc('src/App.jsx');
    assert.match(src, /if \(user && user\.emailVerified === false\)\s*\{\s*return;\s*\}/);
    assert.match(src, /<VerifyEmailGate onNavigateHome=\{onNavigateHome\} \/>/);
  });
});

describe('P0.1 Section 4: VerifyEmailGate controls and reload persistence', () => {
  it('VerifyEmailGate displays disabled email input, Check your email framing, change-email with password, Sign Out, and 60s resend cooldown', () => {
    const src = readSrc('src/components/VerifyEmailGate.jsx');
    assert.match(src, /Check your email to continue/);
    assert.match(src, /id="verify-gate-email"/);
    assert.match(src, /disabled/);
    assert.match(src, /readOnly/);
    assert.match(src, /verify-current-password/);
    assert.match(src, /updateProfile/);
    assert.match(src, /confirmEmailChange/);
    assert.match(src, /setResendCooldown\(60\)/);
    assert.match(src, /Resend code \(\$\{resendCooldown\}s\)/);
    assert.match(src, /aria-label="Sign out and clear session"/);
    assert.match(src, /<span>Sign Out<\/span>/);
  });

  it('resend-verification supports pending_email for authenticated unverified users after change-email', () => {
    const src = readSrc('functions/api/auth/resend-verification.js');
    assert.match(src, /auth\.user\.pending_email/);
    assert.match(src, /requestedEmail === String\(auth\.user\.pending_email\)\.toLowerCase\(\)/);
  });

  it('BudgetMetadataContext and LedgerDataContext gate background fetches on verified session to prevent unverified reload 401 logouts', () => {
    const metaSrc = readSrc('src/context/BudgetMetadataContext.jsx');
    assert.match(metaSrc, /if \(isAuthenticated && user && user\.emailVerified === false\)/);
    const ledgerSrc = readSrc('src/context/LedgerDataContext.jsx');
    assert.match(ledgerSrc, /const isVerifiedSession = isAuthenticated && Boolean\(user\) && user\.emailVerified !== false;/);
    assert.match(ledgerSrc, /if \(!isVerifiedSession \|\| \(!isDbLoaded && !needsCloudInit && !dbLoadError\) \|\| hasAutoPulledRef\.current\) return;/);
    assert.match(ledgerSrc, /if \(prev === false && curr === true && isAuthenticated\)/);
  });
});

describe('P0.1 Defect B: first mutation triggers automatic first backup and reactive queue UI', () => {
  it('LedgerDataContext uses reactive isSeedHydrated, avoids suppressing dirty on empty starter, and fixes savePendingSync arg order', () => {
    const src = readSrc('src/context/LedgerDataContext.jsx');
    assert.match(src, /const \[isSeedHydrated, setIsSeedHydrated\] = useState\(false\);/);
    assert.match(src, /if \(hasSeedData\)\s*\{\s*suppressDirtyUntilRef\.current = Date\.now\(\) \+ 2000;/);
    assert.match(src, /savePendingSync\(budgetRef\.current, '', targetLid\);/);
    assert.ok(!src.includes('savePendingSync(budgetRef.current, targetLid);'), 'Old savePendingSync arg order must be removed');
    assert.match(src, /setCloudSyncError\(null\);\s*setLastSyncedAt\(syncTs\);/);
  });

  it('Guardrail 1: first ledger matrix edit explicitly schedules 5s auto-push debounce when no cloud backup exists', () => {
    const src = readSrc('src/context/LedgerDataContext.jsx');
    assert.match(src, /const scheduleFirstCloudBackup = useCallback/);
    assert.match(src, /if \(lastSyncedAt \|\| cloudVersionRef\.current > 0\) return;/);
    assert.match(src, /pushCloudBackup\(syncPasscode, \{ auto: true, baseVersion: 0 \}\)/);
    assert.match(src, /AUTO_FIRST_BACKUP_TRIGGER/);
    const cellMatches = src.match(/scheduleFirstCloudBackup\(\);/g) || [];
    assert.ok(cellMatches.length >= 2, 'Both updateDailyMatrixCell and updateDailyMatrixCells must call scheduleFirstCloudBackup');
  });

  it('Queue/Diagnostics, DataSyncPanel, CloudSyncSubPanel, AppLayout, and Settings reflect reactive pending state', () => {
    for (const file of [
      'src/components/AppLayout.jsx',
      'src/components/settings/datasync/CloudSyncSubPanel.jsx',
      'src/components/settings/datasync/SyncQueueSubPanel.jsx',
      'src/components/settings/DataSyncPanel.jsx',
      'src/components/SettingsView.jsx',
      'src/components/SettingsModal.jsx'
    ]) {
      assert.match(readSrc(file), /isAutoPushPending/, `${file} must read isAutoPushPending`);
    }
    assert.match(readSrc('src/components/settings/datasync/SyncQueueSubPanel.jsx'), /1 Pending \(Auto-push scheduled\)/);
  });

  it('sync status state transitions follow Not backed up yet -> Queued -> Syncing -> Backed up at [time] / Sync failed', () => {
    const initial = deriveSyncStatus({ isAuthenticated: true, lastSyncedAt: null, hasPendingQueue: false });
    assert.equal(initial.state, SYNC_STATES.NOT_BACKED_UP);
    assert.equal(initial.showPersistentChip, true);

    const queued = deriveSyncStatus({ isAuthenticated: true, lastSyncedAt: null, hasPendingQueue: true });
    assert.equal(queued.state, SYNC_STATES.QUEUED);
    assert.equal(queued.shortLabel, 'Queued');
    assert.equal(queued.showPersistentChip, true);

    const syncing = deriveSyncStatus({ isAuthenticated: true, isSyncing: true, lastSyncedAt: null });
    assert.equal(syncing.state, SYNC_STATES.SYNCING);
    assert.equal(syncing.showPersistentChip, true);

    const synced = deriveSyncStatus({ isAuthenticated: true, lastSyncedAt: '2026-12-23T20:00:00.000Z' });
    assert.equal(synced.state, SYNC_STATES.SYNCED);
    assert.match(synced.label, /^Backed up at /);
    assert.equal(synced.showPersistentChip, false);

    const failed = deriveSyncStatus({ isAuthenticated: true, syncError: '503', lastSyncedAt: null });
    assert.equal(failed.state, SYNC_STATES.FAILED);
    assert.equal(failed.canRetry, true);
    assert.equal(deriveLocalSaveLabel({ hasPendingQueue: true }).label, 'Saved locally (cloud pending)');
  });

  it('Defect B root-cause guards: no fetchLedgerAccess metadata loop, stable 5s timer via pushCloudBackupRef, and full pending cleanup on sync/restore/logout', () => {
    const ledgerSrc = readSrc('src/context/LedgerDataContext.jsx');
    const metaSrc = readSrc('src/context/BudgetMetadataContext.jsx');
    const dataSyncSrc = readSrc('src/components/settings/DataSyncPanel.jsx');
    const queueSrc = readSrc('src/components/settings/datasync/SyncQueueSubPanel.jsx');

    // 1. fetchLedgerAccess must depend on stable setters, never on the unstable metadata context object
    const fetchAccessBlock = ledgerSrc.slice(
      ledgerSrc.indexOf('const fetchLedgerAccess = useCallback'),
      ledgerSrc.indexOf('const fetchAvailableLedgers = useCallback')
    );
    assert.match(fetchAccessBlock, /setMetadataLedgerRole, setMetadataLedgerPermissions/);
    assert.ok(!fetchAccessBlock.includes(', metadata]'), 'fetchLedgerAccess must not depend on unstable metadata object');
    assert.match(fetchAccessBlock, /isSamePerms/);

    // 2. 5s auto-backup effect uses pushCloudBackupRef and isReconciling so timer is never canceled by callback churn
    assert.match(ledgerSrc, /const pushCloudBackupRef = useRef\(pushCloudBackup\);/);
    assert.match(ledgerSrc, /await pushCloudBackupRef\.current\(syncPasscode, \{ auto: true \}\);/);
    assert.match(ledgerSrc, /\}, \[budgetForUI, isDbLoaded, isSeedHydrated, isAutoCloudBackupEnabled, isVerifiedSession, syncPasscode, currentUserId, activeLedgerId, syncConflict, isReconciling, didMigrateOnLoad, clearDidMigrateOnLoad\]\);/);

    // 3. pushCloudBackup clears pending flags and localStorage queue on success and identical-skip
    const pushBlock = ledgerSrc.slice(
      ledgerSrc.indexOf('const pushCloudBackup = useCallback'),
      ledgerSrc.indexOf('const retryCloudSync = useCallback')
    );
    const pendingClears = pushBlock.match(/setIsAutoPushPending\(false\);/g) || [];
    assert.ok(pendingClears.length >= 2, 'pushCloudBackup must clear isAutoPushPending on both identical-skip and success');
    const queueClears = pushBlock.match(/clearPendingSync\(targetLid\);/g) || [];
    assert.ok(queueClears.length >= 2, 'pushCloudBackup must clear cf_pending_sync on both identical-skip and success');

    // 4. Logout and sign-in hydration reset mount baseline and isDbLoaded so re-login never false-dirties
    assert.match(ledgerSrc, /isInitialMountRef\.current = true;\s*lastSeenDataRef\.current = \{ ui: null \};/);
    assert.match(metaSrc, /setLastCloudSyncTime\(null\);\s*setDbLoadError\(null\);\s*setNeedsCloudInit\(false\);\s*setLoadedForUserId\(null\);\s*setIsDbLoaded\(false\);/);
    assert.match(metaSrc, /async function initLocalStorageOrIndexedDB\(\) \{\s*setIsDbLoaded\(false\);/);

    // 5. Queue badge and subpanel refresh immediately when sync state settles
    assert.match(dataSyncSrc, /\[currentUserId, isCloudSyncing, isAutoPushPending, lastSyncedAt\]/);
    assert.match(queueSrc, /\[refreshQueue, isCloudSyncing, isAutoPushPending, lastSyncedAt\]/);
  });
});

describe('P0.1 Regressions: no false labels or em dashes', () => {
  it('contains no hardcoded Account Synced, Auto-saved, or em dashes in P0.1 files', () => {
    const files = [
      'src/context/AuthContext.jsx',
      'src/components/AuthPage.jsx',
      'src/components/VerifyEmailGate.jsx',
      'src/components/settings/datasync/CloudSyncSubPanel.jsx',
      'src/components/settings/datasync/SyncQueueSubPanel.jsx',
      'src/components/SettingsView.jsx',
      'src/components/SettingsModal.jsx',
      'functions/api/auth/resend-verification.js'
    ];
    for (const f of files) {
      const src = readSrc(f);
      assert.ok(!src.includes('Account Synced'), `${f} must not hardcode Account Synced`);
      assert.ok(!src.includes('>Auto-saved<'), `${f} must not hardcode Auto-saved`);
      assert.ok(!src.includes('\u2014'), `${f} must not contain em dashes`);
    }
  });
});
