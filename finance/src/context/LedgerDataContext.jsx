// @ts-nocheck
import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { initialBudgetData } from '../initialData';
import { fakeDemoBudgetData } from '../demoPresetData';
import { useBudgetMetadata } from './BudgetMetadataContext';
import { useAuth } from './AuthContext';
import { apiFetch, pushCloudBackupOptimistic, flushPendingCloudSync, savePendingSync, getPendingSync, clearPendingSync, pendingSyncKey } from '../utils/api';
import { enqueueDelta, initDeltaQueueLifecycle, clearDeltaQueue } from '../utils/deltaQueue';
import { getBudgetData, saveBudgetData, clearAndRestoreBudgetData, clearBudgetData, migrateLegacyBudgetToUser, listBudgetRecordKeys, getCurrentUserId, budgetRecordKey, openDB, LEGACY_BUDGET_KEY } from '../utils/indexedDB';
import { processSpreadsheetImport } from '../utils/spreadsheet';
import { isBillDueInMonth, effectiveDueDay } from '../utils/paydayUtils';
import { allocateEarnerCredit, calculateRunningBalanceAsOf, resolveBillMonthState } from '../utils/ledgerEngine';
import { round2, parseMoney } from '../utils/formatters';
import { pruneInvalidMatrixDayKeys, runBudgetMigrations, migratePureInterestEntries, CURRENT_BUDGET_SCHEMA_VERSION } from '../migrations/budgetMigrations';
import { logSync, logTransaction, logMatrix, logLedger, logState } from '../utils/logger';
import { AlertTriangle } from 'lucide-react';
import { ALLOWED_BUDGET_KEYS } from '../utils/budgetSchema.js';
import { encryptBackupJson } from '../utils/encryptedBackup';
import { validateRestorePayload } from '../utils/restoreValidation';

export const LedgerDataContext = createContext(null);
export const LedgerDataStateContext = createContext(null);
export const LedgerDataDispatchContext = createContext(null);

const MIN_EPOCH_MS = 1e12;

function toValidEpochMs(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > MIN_EPOCH_MS) {
    return val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > MIN_EPOCH_MS) return asNum;
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > MIN_EPOCH_MS) return parsed;
  }
  if (val instanceof Date) {
    const ms = val.getTime();
    if (Number.isFinite(ms) && ms > MIN_EPOCH_MS) return ms;
  }
  return null;
}

function readStoredLastSyncedAt(uid) {
  try {
    if (typeof localStorage === 'undefined') return null;
    const lsKey = uid ? `tt_budget_last_synced_at:${uid}` : 'tt_budget_last_synced_at';
    const direct = toValidEpochMs(localStorage.getItem(lsKey));
    if (direct) return direct;
    const vKey = uid ? `tt_budget_cloud_version:${uid}` : 'tt_budget_cloud_version';
    return toValidEpochMs(localStorage.getItem(vKey));
  } catch {
    return null;
  }
}

function persistLastSyncedAt(uid, ts) {
  const epoch = toValidEpochMs(ts);
  if (!epoch) return null;
  try {
    if (typeof localStorage !== 'undefined') {
      const lsKey = uid ? `tt_budget_last_synced_at:${uid}` : 'tt_budget_last_synced_at';
      localStorage.setItem(lsKey, String(epoch));
    }
  } catch {}
  return epoch;
}

export function LedgerDataProvider({ children }) {
  const { isAuthenticated, currentUserId, user } = useAuth();
  const isVerifiedSession = isAuthenticated && Boolean(user) && user.emailVerified !== false;
  const metadata = useBudgetMetadata();
  const {
    metadataState,
    setMetadataState,
    isDbLoaded,
    needsCloudInit,
    loadedForUserId,
    dbLoadAttempt,
    dbLoadError,
    loadedRecordKeyRef,
    setSaveError,
    initialLedgerSeed,
    getBillMonthlyCost,
    getAccountMonthlyExpenses,
    isAutoCloudBackupEnabled,
    isSyncOnLoadEnabled,
    setLastCloudSyncTime,
    setLedgerRole: setMetadataLedgerRole,
    setLedgerPermissions: setMetadataLedgerPermissions,
    setDbLoadError: setMetadataDbLoadError,
    setIsDbLoaded: setMetadataIsDbLoaded,
    setNeedsCloudInit: setMetadataNeedsCloudInit,
    didMigrateOnLoad,
    clearDidMigrateOnLoad,
    isPersonDepositDay,
    getPersonDepositAmountForAccount,
    getPersonExtraSavingsDepositAmountForAccount
  } = metadata;

  const [dailyMatrix, setDailyMatrix] = useState({});
  const [lineItems, setLineItems] = useState([]);
  const [transactions, setTransactions] = useState([]);

  // Cloud vault sync state (unlocked automatically when user is signed in)
  const [syncPasscode, setSyncPasscode] = useState('');
  const [isSyncUnlockedManual, setIsSyncUnlocked] = useState(false);
  const isSyncUnlocked = isAuthenticated || isSyncUnlockedManual;

  // Shared ledger collaboration state & tenant isolation
  const [activeLedgerId, setActiveLedgerId] = useState(() => {
    try { return sessionStorage.getItem('finance_active_ledger_id') || currentUserId; } catch { return currentUserId; }
  });
  const [ledgerRole, setLedgerRole] = useState('owner');
  const [ledgerPermissions, setLedgerPermissions] = useState({
    read: true,
    edit: true,
    manageShares: true,
    isOwner: true,
    role: 'owner'
  });
  const isReadOnly = ledgerRole === 'viewer' || !ledgerPermissions?.edit;
  const [availableLedgers, setAvailableLedgers] = useState([]);
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);

  // CRIT-002: Legacy budget migration confirmation state
  const [showMigrationConfirm, setShowMigrationConfirm] = useState(false);
  const [pendingMigrationUserId, setPendingMigrationUserId] = useState(null);

  const dailyMatrixRef = useRef(dailyMatrix);
  dailyMatrixRef.current = dailyMatrix;
  const [matrixVersion, setMatrixVersion] = useState(0);

  const metadataStateRef = useRef(metadataState);
  metadataStateRef.current = metadataState;

  const transactionsRef = useRef(transactions);
  transactionsRef.current = transactions;

  const lineItemsRef = useRef(lineItems);
  lineItemsRef.current = lineItems;

  const budgetRef = useRef(null);

  // Track unsaved local changes to avoid losing data on tab close or navigation
  const isPendingSaveRef = useRef(false);
  const switchLedgerAbortRef = useRef(null);

  useEffect(() => {
    return () => {
      if (switchLedgerAbortRef.current) {
        switchLedgerAbortRef.current.abort();
      }
    };
  }, []);

  const flushSaveToIndexedDB = useCallback(() => {
    if (!isPendingSaveRef.current || !budgetRef.current) return;
    // FIX-04: Never write under a key different from the one loaded.
    // This prevents a race where currentUserId changes mid-session.
    const saveUid = currentUserId || getCurrentUserId();
    const loadedKey = loadedRecordKeyRef?.current;
    if (loadedKey && saveUid && saveUid !== loadedKey) {
      console.warn('[FIX-04] Blocked flush: save key', saveUid, 'differs from loaded key', loadedKey);
      return;
    }
    const savePayload = budgetRef.current;
    isPendingSaveRef.current = false;
    saveBudgetData(savePayload, saveUid, activeLedgerId)
      .then(() => {
        setSaveError(null);
        logState('INDEXEDDB_FLUSH', 'Flushed pending budget state to IndexedDB', {
          recordKey: budgetRecordKey(saveUid),
          accountsCount: savePayload?.accounts?.length,
          billsCount: savePayload?.bills?.length,
          matrixEntriesCount: Object.keys(savePayload?.dailyMatrix || {}).length
        });
      })
      .catch(err => {
        console.error('Failed to flush budget to IndexedDB:', err);
        isPendingSaveRef.current = true;
        setSaveError('Local storage save failed. Browser storage quota may be exceeded.');
      });
  }, [setSaveError, currentUserId, loadedRecordKeyRef]);

  // Sync initial seed loaded from IndexedDB by BudgetMetadataProvider
  const isSeedHydratedRef = useRef(false);
  const [isSeedHydrated, setIsSeedHydrated] = useState(false);
  useEffect(() => {
    if (!isDbLoaded) {
      isSeedHydratedRef.current = false;
      setIsSeedHydrated(false);
      return;
    }
    if (initialLedgerSeed) {
      const hasSeedData = Boolean(
        (initialLedgerSeed.dailyMatrix && Object.keys(initialLedgerSeed.dailyMatrix).length > 0) ||
        (Array.isArray(initialLedgerSeed.lineItems) && initialLedgerSeed.lineItems.length > 0) ||
        (Array.isArray(initialLedgerSeed.transactions) && initialLedgerSeed.transactions.length > 0)
      );
      if (hasSeedData) {
        suppressDirtyUntilRef.current = Date.now() + 2000;
      }
      if (initialLedgerSeed.dailyMatrix) {
        setDailyMatrix(initialLedgerSeed.dailyMatrix);
        dailyMatrixRef.current = initialLedgerSeed.dailyMatrix;
        setMatrixVersion(v => v + 1);
      }
      if (initialLedgerSeed.lineItems) setLineItems(initialLedgerSeed.lineItems);
      if (initialLedgerSeed.transactions) setTransactions(initialLedgerSeed.transactions);
    }
    isSeedHydratedRef.current = true;
    setIsSeedHydrated(true);
  }, [isDbLoaded, initialLedgerSeed]);

  // FIX-01 / CRIT-002: On sign-out or session-expiry, always flush pending saves and
  // clear in-memory state so the next user never sees stale data.
  // IndexedDB deletion is ONLY allowed when the user explicitly signed out (reason 'logout')
  // AND has opted in via the "Remove data from this device" setting (defaults to false).
  // Session expiry, inactivity timeouts, and all other automated reasons must NOT delete local data.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleUserLogout = async (e) => {
      const userId = e?.detail?.userId;
      const uid = userId || currentUserId || getCurrentUserId();
      const reason = e?.detail?.reason || 'logout';
      logSync('USER_LOGOUT', 'Processing logout event', { userId: uid, reason });

      // Always flush any pending in-memory write to IndexedDB first
      try { flushSaveToIndexedDB(); } catch {}

      // Always clear the pending sync queue and version markers
      try {
        await clearPendingSync(uid);
        if (activeLedgerId && activeLedgerId !== uid) {
          await clearPendingSync(activeLedgerId);
        }
      } catch {}

      // FIX-01: IndexedDB deletion is restricted to explicit user sign-out only.
      // Session expiry, inactivity timeouts, and all automated reasons preserve local data.
      const isExplicitLogout = reason === 'logout';
      const shouldRemoveData = isExplicitLogout && (() => {
        try {
          const stored = localStorage.getItem('tt_remove_data_on_logout');
          // Default is true (FIN-SEC-03 / ADR-0002): remove local data on explicit sign-out unless explicitly set to 'false'
          return stored !== 'false';
        } catch {
          return true;
        }
      })();

      if (shouldRemoveData) {
        logSync('USER_LOGOUT', 'Removing local budget record per user opt-in setting', { userId: uid });
        try { await clearBudgetData(uid); } catch {}
      } else {
        logSync('USER_LOGOUT', 'Preserving local budget data in IndexedDB', { userId: uid, reason, isExplicitLogout });
      }
      
      try {
        if (uid) {
          localStorage.removeItem(`tt_budget_cloud_version:${uid}`);
          localStorage.removeItem(`tt_budget_last_modified:${uid}`);
          localStorage.removeItem(`tt_budget_last_synced_at:${uid}`);
        }
        localStorage.removeItem('tt_budget_cloud_version');
        localStorage.removeItem('tt_budget_last_modified');
        localStorage.removeItem('tt_budget_last_synced_at');
      } catch {}
      try { window.sessionStorage.removeItem('tt_signed_in_user_id'); } catch {}

      // Reset React state & refs to clean defaults immediately to eliminate stale cross-user leaks
      setDailyMatrix(initialBudgetData.dailyMatrix || {});
      dailyMatrixRef.current = initialBudgetData.dailyMatrix || {};
      setLineItems(initialBudgetData.lineItems || []);
      lineItemsRef.current = initialBudgetData.lineItems || [];
      setTransactions(initialBudgetData.transactions || []);
      transactionsRef.current = initialBudgetData.transactions || [];
      setMatrixVersion(v => v + 1);
      setSyncPasscode('');
      setIsSyncUnlocked(false);
      setSyncConflict(null);
      setCloudVersion(0);
      cloudVersionRef.current = 0;
      setIsCloudSyncing(false);
      setCloudSyncError(null);
      setLastSyncedAt(null);
      setIsAutoPushPending(false);
      if (firstBackupTimerRef.current) {
        clearTimeout(firstBackupTimerRef.current);
        firstBackupTimerRef.current = null;
      }
      hasAutoPulledRef.current = false;
      reconcileUserIdRef.current = null;
      reconcileInFlightRef.current = false;
      setIsReconciling(false);
      autoConflictPendingRef.current = false;
      conflictResolvedAtRef.current = 0;
      suppressDirtyUntilRef.current = 0;
      autoPushPendingRef.current = false;
      migrationSyncPendingRef.current = false;
      isInitialMountRef.current = true;
      lastSeenDataRef.current = { ui: null };
      isSeedHydratedRef.current = false;
      setIsSeedHydrated(false);
      lastSyncedPayloadHashRef.current = null;
      budgetRef.current = null;
      isPendingSaveRef.current = false;
      setActiveLedgerId(null);
      setLedgerRole('owner');
      setLedgerPermissions({ read: true, edit: true, manageShares: true, isOwner: true, role: 'owner' });
      setAvailableLedgers([]);
      setIsShareModalOpen(false);
      clearDeltaQueue();
      try { window.sessionStorage.removeItem('finance_active_ledger_id'); } catch {}
    };
    window.addEventListener('techtrek:user-logout', handleUserLogout);
    return () => window.removeEventListener('techtrek:user-logout', handleUserLogout);
  }, [flushSaveToIndexedDB, currentUserId]);

  // FIX-31: Initialize browser lifecycle hooks to flush pending delta mutations on tab hide / unload
  useEffect(() => {
    return initDeltaQueueLifecycle(() => activeLedgerId || currentUserId || getCurrentUserId());
  }, [activeLedgerId, currentUserId]);



  // Combined full budget object representation for compatibility and persistence
  const getFullBudget = useCallback(() => ({
    ...metadataStateRef.current,
    dailyMatrix: dailyMatrixRef.current,
    lineItems: lineItemsRef.current,
    transactions: transactionsRef.current
  }), []);

  // Sync full budget to ref for persistence
  useEffect(() => {
    budgetRef.current = getFullBudget();
  }, [metadataState, matrixVersion, lineItems, transactions, getFullBudget]);

  // UI-facing budget that excludes frequently changing matrix data to prevent re-renders
  const budgetForUI = useMemo(() => ({
    ...metadataState,
    lineItems,
    transactions
  }), [metadataState, lineItems, transactions]);

  // Silently save combined budget to IndexedDB whenever metadata or ledger state changes (debounced 500ms)
  useEffect(() => {
    if (!isDbLoaded) return;
    // FIX-04: Block autosave when a load error is active - prevents blank starter from
    // overwriting a real record that failed to load.
    if (dbLoadError) return;
    // FIX-04: For authenticated users, require currentUserId to be settled before saving.
    if (isAuthenticated && !currentUserId) return;
    // FIX-04: Never save a blank budget over a non-empty record.
    // A save is considered blank when all substantive arrays are empty AND dailyMatrix is empty.
    const budget = budgetRef.current;
    if (budget && loadedRecordKeyRef?.current) {
      const isBlank = (
        (!budget.accounts || budget.accounts.length === 0) &&
        (!budget.people || budget.people.length === 0) &&
        (!budget.bills || budget.bills.length === 0) &&
        (!budget.fundingGoals || budget.fundingGoals.length === 0) &&
        (!budget.dailyMatrix || Object.keys(budget.dailyMatrix).length === 0)
      );
      if (isBlank) {
        // Starter/blank data - do not auto-save over an existing record.
        // The user must take an explicit action (restore, import, clear) first.
        return;
      }
    }
    // FIX-04: Verify save key matches loaded key.
    const saveUid = currentUserId || getCurrentUserId();
    const loadedKey = loadedRecordKeyRef?.current;
    if (loadedKey && saveUid && saveUid !== loadedKey) return;
    isPendingSaveRef.current = true;
    const timer = setTimeout(() => {
      if (isPendingSaveRef.current && budgetRef.current) {
        isPendingSaveRef.current = false;
        saveBudgetData(budgetRef.current, saveUid, activeLedgerId)
          .then(() => {
            setSaveError(null);
            logState('INDEXEDDB_AUTO_SAVE', 'Debounced budget auto-save to IndexedDB complete', {
              recordKey: budgetRecordKey(saveUid, activeLedgerId)
            });
          })
          .catch(err => {
            console.error('Failed to save budget to IndexedDB:', err);
            setSaveError('Local storage save failed. Browser storage quota may be exceeded.');
          });
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [budgetForUI, matrixVersion, isDbLoaded, dbLoadError, isAuthenticated, setSaveError, currentUserId, loadedRecordKeyRef, activeLedgerId]);

  // Flush pending save on tab close, page hide, or visibility change
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushSaveToIndexedDB();
      }
    };
    const handleBeforeUnload = () => {
      flushSaveToIndexedDB();
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handleBeforeUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      flushSaveToIndexedDB();
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [flushSaveToIndexedDB]);

  const [cloudVersion, setCloudVersion] = useState(() => {
    try {
      const uid = getCurrentUserId();
      // P3: version marker scoped to userId so users cannot collide
      const vKey = uid ? `tt_budget_cloud_version:${uid}` : 'tt_budget_cloud_version';
      const v = typeof localStorage !== 'undefined' ? localStorage.getItem(vKey) : null;
      return v ? parseInt(v, 10) : 0;
    } catch {
      return 0;
    }
  });
  const cloudVersionRef = useRef(cloudVersion);
  const reconcileUserIdRef = useRef(null);
  const reconcileInFlightRef = useRef(false);
  const autoConflictPendingRef = useRef(false);
  const conflictResolvedAtRef = useRef(0);
  const suppressDirtyUntilRef = useRef(0);
  const migrationSyncPendingRef = useRef(false);
  useEffect(() => {
    cloudVersionRef.current = cloudVersion;
  }, [cloudVersion]);

  const [syncConflict, setSyncConflict] = useState(null);
  const [isCloudSyncing, setIsCloudSyncing] = useState(false);
  const [cloudSyncError, setCloudSyncError] = useState(null);
  const [lastSyncedAt, setLastSyncedAt] = useState(() => readStoredLastSyncedAt(getCurrentUserId()));
  const [isAutoPushPending, setIsAutoPushPending] = useState(false);
  const [isReconciling, setIsReconciling] = useState(false);
  const firstBackupTimerRef = useRef(null);
  const lastSyncedPayloadHashRef = useRef(null);

  const hydrateLastSyncedAt = useCallback((ts, targetUid = null) => {
    const epoch = toValidEpochMs(ts);
    if (!epoch) return;
    const uid = targetUid || activeLedgerId || currentUserId || getCurrentUserId();
    persistLastSyncedAt(uid, epoch);
    setLastSyncedAt(prev => (prev && prev >= epoch ? prev : epoch));
    setLastCloudSyncTime(new Date(epoch).toLocaleTimeString());
  }, [activeLedgerId, currentUserId, setLastCloudSyncTime]);

  // Hydrate persisted sync timestamp on reload or ledger/user switch so header chip matches Backup panel immediately
  useEffect(() => {
    if (!isVerifiedSession) return;
    const targetLid = activeLedgerId || currentUserId;
    if (!targetLid) return;
    const storedTs = readStoredLastSyncedAt(targetLid) || readStoredLastSyncedAt(currentUserId);
    if (storedTs) {
      setLastSyncedAt(prev => (prev && prev >= storedTs ? prev : storedTs));
      setLastCloudSyncTime(prev => prev || new Date(storedTs).toLocaleTimeString());
    }
  }, [isVerifiedSession, activeLedgerId, currentUserId, setLastCloudSyncTime]);

  // Reset reconcile single-flight guards when the user clicks Retry on a DB load error
  useEffect(() => {
    if (dbLoadAttempt > 0) {
      hasAutoPulledRef.current = false;
      reconcileUserIdRef.current = null;
    }
  }, [dbLoadAttempt]);

  const hasSubstantiveBudgetData = useCallback((b) => {
    if (!b || typeof b !== 'object') return false;
    return Boolean(
      (Array.isArray(b.accounts) && b.accounts.length > 0) ||
      (Array.isArray(b.people) && b.people.length > 0) ||
      (Array.isArray(b.bills) && b.bills.length > 0) ||
      (Array.isArray(b.fundingGoals) && b.fundingGoals.length > 0) ||
      (b.dailyMatrix && Object.keys(b.dailyMatrix).length > 0)
    );
  }, []);

  const computePayloadFingerprint = useCallback((b) => {
    if (!b || typeof b !== 'object') return '';
    try {
      const o = {};
      for (const k of ALLOWED_BUDGET_KEYS) {
        if (b[k] !== undefined) o[k] = b[k];
      }
      const str = JSON.stringify(o);
      let h = 2166136261;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return `${str.length}:${(h >>> 0).toString(16)}`;
    } catch {
      return '';
    }
  }, []);

  // Cloud Vault Push Backup (Optimistic + Fallback Queue)
  const pushCloudBackup = useCallback(async (passcode, options = {}) => {
    if (ledgerRole === 'viewer' || !ledgerPermissions.edit) {
      logSync('PUSH_SKIPPED_VIEWER', 'Skipping cloud backup: user has read-only viewer role');
      return { success: true, skipped: true, role: 'viewer' };
    }
    const targetLid = options.ledgerId || activeLedgerId || currentUserId;
    const payloadHash = computePayloadFingerprint(budgetRef.current);
    if (options.auto && !options.force && !options.manual && payloadHash && lastSyncedPayloadHashRef.current === `${targetLid}:${payloadHash}`) {
      logSync('PUSH_SKIPPED_IDENTICAL', 'Skipping auto cloud backup: payload hash unchanged since last sync');
      autoPushPendingRef.current = false;
      setIsAutoPushPending(false);
      if (firstBackupTimerRef.current) {
        clearTimeout(firstBackupTimerRef.current);
        firstBackupTimerRef.current = null;
      }
      clearPendingSync(targetLid);
      if (targetLid !== currentUserId) clearPendingSync(currentUserId);
      return { success: true, skipped: true, unchanged: true, version: cloudVersionRef.current };
    }
    logSync('PUSH_DISPATCH', 'Executing pushCloudBackup from LedgerDataContext', { hasPasscode: Boolean(passcode), options, targetLid });
    let effectiveBaseVersion = options.baseVersion !== undefined ? options.baseVersion : cloudVersionRef.current;
    if (!effectiveBaseVersion) {
      try {
        const bvUid = targetLid || currentUserId || getCurrentUserId();
        const storedBv = parseInt(localStorage.getItem(bvUid ? `tt_budget_cloud_version:${bvUid}` : 'tt_budget_cloud_version') || '0', 10) || 0;
        if (storedBv > 0) effectiveBaseVersion = storedBv;
      } catch {}
    }
    setIsCloudSyncing(true);
    let result;
    try {
      result = await pushCloudBackupOptimistic(passcode, budgetRef.current, {
        baseVersion: effectiveBaseVersion,
        force: options.force,
        auto: options.auto,
        manual: options.manual,
        ledgerId: targetLid
      }, currentUserId || getCurrentUserId());
    } finally {
      setIsCloudSyncing(false);
    }
    if (result.success) {
      if (payloadHash) {
        lastSyncedPayloadHashRef.current = `${targetLid}:${payloadHash}`;
      }
      const syncTs = toValidEpochMs(result.version) || Date.now();
      const uid = targetLid || currentUserId || getCurrentUserId();
      if (result.version) {
        cloudVersionRef.current = result.version;
        setCloudVersion(result.version);
        // P3: scope to target ledger / userId
        const vKey = uid ? `tt_budget_cloud_version:${uid}` : 'tt_budget_cloud_version';
        const mKey = uid ? `tt_budget_last_modified:${uid}` : 'tt_budget_last_modified';
        try { localStorage.setItem(vKey, String(result.version)); } catch {}
        try { localStorage.setItem(mKey, String(result.version)); } catch {}
      }
      persistLastSyncedAt(uid, syncTs);
      autoPushPendingRef.current = false;
      migrationSyncPendingRef.current = false;
      setIsAutoPushPending(false);
      if (firstBackupTimerRef.current) {
        clearTimeout(firstBackupTimerRef.current);
        firstBackupTimerRef.current = null;
      }
      clearPendingSync(targetLid);
      if (targetLid !== currentUserId) clearPendingSync(currentUserId);
      autoConflictPendingRef.current = false;
      setSyncConflict(null);
      setCloudSyncError(null);
      setLastSyncedAt(syncTs);
      setLastCloudSyncTime(new Date(syncTs).toLocaleTimeString());
    } else if (result.conflict) {
      setCloudSyncError('Cloud has newer changes from another device.');
      if (options.auto) {
        autoConflictPendingRef.current = true;
        if (Date.now() - conflictResolvedAtRef.current < 10000) return result;
      }
      const uid = targetLid || currentUserId || getCurrentUserId();
      const mKey = uid ? `tt_budget_last_modified:${uid}` : 'tt_budget_last_modified';
      const localTimestamp = parseInt(localStorage.getItem(mKey) || '0', 10) || Date.now();
      setSyncConflict(prev => (prev && prev.serverVersion === result.serverVersion) ? prev : {
        serverData: result.serverData,
        serverVersion: result.serverVersion,
        localTimestamp
      });
    } else if (result.suspicious) {
      setCloudSyncError(result.error || 'Backup blocked by safety check.');
      logSync('CLOUD_BACKUP_SUSPICIOUS', 'Cloud backup rejected by server <10% shrink guard', {
        ledgerId: targetLid,
        auto: Boolean(options.auto),
        error: result.error
      }, 'warn');
    } else {
      setCloudSyncError(result.error || 'Cloud backup failed.');
    }
    return result;
  }, [setLastCloudSyncTime, currentUserId, activeLedgerId, ledgerRole, ledgerPermissions, computePayloadFingerprint]);

  const retryCloudSync = useCallback(async () => {
    return pushCloudBackup(syncPasscode, { auto: false, force: false });
  }, [pushCloudBackup, syncPasscode]);


  // Restore budget state from imported JSON backup
  const restoreFromBackup = useCallback(async (parsedData, isInternal = false) => {
    if (!parsedData || typeof parsedData !== 'object') {
      throw new Error('Invalid backup file format.');
    }
    // FIN-SEC-12: recursively validate the client-supplied restore payload (rejects
    // __proto__/constructor/prototype keys and caps nesting depth) before applying state.
    // Internal cloud restores are already deep-validated server-side via validateBudgetPayloadDetailed.
    if (!isInternal) {
      validateRestorePayload(parsedData);
    }
    if (!isInternal && (ledgerRole === 'viewer' || !ledgerPermissions?.edit)) {
      throw new Error('Cannot restore backup to a shared ledger in read-only mode.');
    }

    const dataToRestore = {
      ...parsedData,
      // Default missing schemaVersion to 9 (not CURRENT_BUDGET_SCHEMA_VERSION) so FIX-27 still
      // bypasses destructive legacy V2-V8 migrations while idempotent V10/V11/V12 migrations run.
      schemaVersion: (
        parsedData.schemaVersion !== undefined &&
        parsedData.schemaVersion !== null &&
        Number.isFinite(Number(parsedData.schemaVersion))
      ) ? Number(parsedData.schemaVersion) : 9
    };
    const { budget: migratedData, wasMigrated: restoreWasMigrated } = runBudgetMigrations(dataToRestore);
    const { budget: interestMigrated, modifiedCount: interestMigratedCount } = migratePureInterestEntries(migratedData || dataToRestore);
    const effectiveData = interestMigrated || migratedData || dataToRestore;
    const needsPostRestoreSync = Boolean(restoreWasMigrated || (interestMigratedCount || 0) > 0);

    // CRIT-003: Build merged metadata using ALLOWED_BUDGET_KEYS so every persisted key round-trips
    const mergedMetadata = {};
    for (const key of ALLOWED_BUDGET_KEYS) {
      const value = effectiveData[key];
      if (Array.isArray(value)) {
        mergedMetadata[key] = value;
      } else if (key === 'theme') {
        mergedMetadata[key] = typeof value === 'string' && value ? value : 'dark';
      } else if (key === 'hideDashboardHeader') {
        mergedMetadata[key] = Boolean(value);
      } else if (key === 'dailyMatrix' || key === 'lineItems' || key === 'transactions') {
        // These are handled separately
        continue;
      } else if (value !== undefined && value !== null) {
        mergedMetadata[key] = value;
      } else {
        mergedMetadata[key] = initialBudgetData[key] || (Array.isArray(initialBudgetData[key]) ? [] : {});
      }
    }

    // FIX-02: Restore dailyMatrix exactly as provided. Future-dated credit cells are
    // legitimate historical records and must not be silently deleted on restore.
    const newDailyMatrix = (effectiveData.dailyMatrix && typeof effectiveData.dailyMatrix === 'object')
      ? { ...effectiveData.dailyMatrix }
      : {};
    const newLineItems = Array.isArray(effectiveData.lineItems) ? effectiveData.lineItems : [];
    const newTransactions = Array.isArray(effectiveData.transactions) ? effectiveData.transactions : [];

    const fullMerged = {
      ...mergedMetadata,
      dailyMatrix: newDailyMatrix,
      lineItems: newLineItems,
      transactions: newTransactions,
      schemaVersion: CURRENT_BUDGET_SCHEMA_VERSION
    };

    suppressDirtyUntilRef.current = Date.now() + 2000;
    autoPushPendingRef.current = false;
    setIsAutoPushPending(false);
    await clearAndRestoreBudgetData(fullMerged, currentUserId || getCurrentUserId(), activeLedgerId);
    dailyMatrixRef.current = newDailyMatrix;
    metadataStateRef.current = mergedMetadata;
    transactionsRef.current = newTransactions;
    lineItemsRef.current = newLineItems;
    budgetRef.current = fullMerged;
    const targetLid = activeLedgerId || currentUserId || getCurrentUserId();
    if (needsPostRestoreSync) {
      suppressDirtyUntilRef.current = 0;
      migrationSyncPendingRef.current = true;
      autoPushPendingRef.current = true;
      setIsAutoPushPending(true);
      lastSyncedPayloadHashRef.current = '';
      try {
        const mKey = targetLid ? `tt_budget_last_modified:${targetLid}` : 'tt_budget_last_modified';
        localStorage.setItem(mKey, String(Date.now()));
      } catch {}
    } else {
      suppressDirtyUntilRef.current = Date.now() + 2000;
      autoPushPendingRef.current = false;
      setIsAutoPushPending(false);
      const restoredHash = computePayloadFingerprint(fullMerged);
      if (restoredHash && targetLid) {
        lastSyncedPayloadHashRef.current = `${targetLid}:${restoredHash}`;
      }
    }

    setMetadataState(mergedMetadata);
    setDailyMatrix(newDailyMatrix);
    setMatrixVersion(v => v + 1);
    setLineItems(newLineItems);
    setTransactions(newTransactions);
    return true;
  }, [setMetadataState, currentUserId, activeLedgerId, ledgerRole, ledgerPermissions, computePayloadFingerprint]);

  const resolveConflictKeepLocal = useCallback(async () => {
    logSync('CONFLICT_RESOLVE', 'User chose to keep local data (force push to cloud)');
    try {
      const res = await pushCloudBackup(syncPasscode, { force: true });
      if (res?.success) {
        setSyncConflict(null);
      }
      return res;
    } catch (err) {
      logSync('CONFLICT_RESOLVE_ERROR', `Failed to keep local and overwrite cloud: ${err.message}`, { error: err.message }, 'error');
      throw err;
    } finally {
      conflictResolvedAtRef.current = Date.now();
      suppressDirtyUntilRef.current = Date.now() + 1500;
      autoConflictPendingRef.current = false;
    }
  }, [pushCloudBackup, syncPasscode]);

  const resolveConflictUseCloud = useCallback(async () => {
    if (!syncConflict || !syncConflict.serverData) return;
    logSync('CONFLICT_RESOLVE', 'User chose to use cloud data (restore cloud backup)');
    try {
      await restoreFromBackup(syncConflict.serverData, true);
      if (syncConflict.serverVersion) {
        setCloudVersion(syncConflict.serverVersion);
        const uid = currentUserId || getCurrentUserId();
        const vKey = uid ? `tt_budget_cloud_version:${uid}` : 'tt_budget_cloud_version';
        const mKey = uid ? `tt_budget_last_modified:${uid}` : 'tt_budget_last_modified';
        try {
          localStorage.setItem(vKey, String(syncConflict.serverVersion));
          localStorage.setItem(mKey, String(syncConflict.serverVersion));
        } catch {}
      }
      setLastCloudSyncTime(new Date().toLocaleTimeString());
      setSyncConflict(null);
    } catch (err) {
      logSync('CONFLICT_RESOLVE_ERROR', `Failed to restore cloud version: ${err.message}`, { error: err.message }, 'error');
      throw err;
    } finally {
      conflictResolvedAtRef.current = Date.now();
      autoConflictPendingRef.current = false;
    }
  }, [syncConflict, restoreFromBackup, setLastCloudSyncTime, currentUserId]);

  // Cloud Vault Pull Restore
  const pullCloudRestore = useCallback(async (passcode, options = {}) => {
    const targetLid = options?.ledgerId || activeLedgerId || currentUserId;
    logSync('PULL_REQUEST', `Requesting cloud restore from Cloudflare Worker API for ledger ${targetLid}`);
    const headers = { 'Content-Type': 'application/json' };
    const code = passcode || syncPasscode;
    if (code) {
      headers['X-Sync-Passcode'] = code;
    }
    const res = await apiFetch(`/api/sync/restore?ledgerId=${encodeURIComponent(targetLid)}`, {
      method: 'GET',
      headers
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 404) {
      logSync('PULL_NOT_FOUND', 'No cloud backup exists yet; initializing fresh local workspace', { targetLid });
      if (loadedRecordKeyRef) loadedRecordKeyRef.current = currentUserId;
      if (setMetadataDbLoadError) setMetadataDbLoadError(null);
      if (setMetadataNeedsCloudInit) setMetadataNeedsCloudInit(false);
      if (setMetadataIsDbLoaded) setMetadataIsDbLoaded(true);
      return { success: true, empty: true };
    }
    if (!res.ok || !data.success || !data.budget) {
      logSync('PULL_FAILED', `Cloud restore failed: ${data.error || res.statusText}`, { status: res.status }, 'error');
      throw new Error(data.error || 'Failed to restore data from Cloud Vault.');
    }
    logSync('PULL_SUCCESS', 'Cloud restore payload received successfully', { updatedAt: data.updatedAt });
    await restoreFromBackup(data.budget, true);
    if (setMetadataDbLoadError) setMetadataDbLoadError(null);
    if (setMetadataNeedsCloudInit) setMetadataNeedsCloudInit(false);
    if (setMetadataIsDbLoaded) setMetadataIsDbLoaded(true);
    const syncedMs = toValidEpochMs(data.version) || toValidEpochMs(data.updatedAt) || Date.now();
    persistLastSyncedAt(targetLid, syncedMs);
    setLastSyncedAt(syncedMs);
    setLastCloudSyncTime(new Date(syncedMs).toLocaleTimeString());
    return data;
  }, [syncPasscode, restoreFromBackup, setLastCloudSyncTime, activeLedgerId, currentUserId, loadedRecordKeyRef, setMetadataDbLoadError, setMetadataNeedsCloudInit, setMetadataIsDbLoaded]);

  const fetchLedgerAccess = useCallback(async (targetId) => {
    const lid = targetId || activeLedgerId || currentUserId;
    if (!isAuthenticated || !lid) return;
    try {
      const res = await apiFetch(`/api/finance/ledgers/${encodeURIComponent(lid)}/access`);
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data?.role) {
          setLedgerRole(prev => (prev === data.role ? prev : data.role));
          const perms = data.permissions || {
            read: data.role !== 'none',
            edit: data.role === 'owner' || data.role === 'admin' || data.role === 'editor',
            manageShares: data.role === 'owner' || data.role === 'admin',
            isOwner: data.role === 'owner',
            role: data.role
          };
          const isSamePerms = (prev) => (
            Boolean(prev) &&
            prev.read === perms.read &&
            prev.edit === perms.edit &&
            prev.manageShares === perms.manageShares &&
            prev.isOwner === perms.isOwner &&
            prev.role === perms.role
          );
          setLedgerPermissions(prev => (isSamePerms(prev) ? prev : perms));
          if (setMetadataLedgerRole) setMetadataLedgerRole(prev => (prev === data.role ? prev : data.role));
          if (setMetadataLedgerPermissions) setMetadataLedgerPermissions(prev => (isSamePerms(prev) ? prev : perms));
        }
      }
    } catch (e) {
      console.warn('[LedgerDataContext] Failed to fetch ledger access:', e);
    }
  }, [isAuthenticated, activeLedgerId, currentUserId, setMetadataLedgerRole, setMetadataLedgerPermissions]);

  const fetchAvailableLedgers = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await apiFetch('/api/finance/ledgers');
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (Array.isArray(data?.ledgers)) {
          setAvailableLedgers(data.ledgers);
        }
      }
    } catch (e) {
      console.warn('[LedgerDataContext] Failed to fetch available ledgers:', e);
    }
  }, [isAuthenticated]);

  const switchLedger = useCallback(async (newLedgerId) => {
    if (!newLedgerId || newLedgerId === activeLedgerId) return;
    if (switchLedgerAbortRef.current) {
      switchLedgerAbortRef.current.abort();
    }
    const abortController = new AbortController();
    switchLedgerAbortRef.current = abortController;
    const { signal } = abortController;

    logSync('SWITCH_LEDGER', `Switching active ledger to: ${newLedgerId}`);
    try {
      const accessRes = await apiFetch(`/api/finance/ledgers/${encodeURIComponent(newLedgerId)}/access`, { signal });
      if (signal.aborted) return;
      let accessRole = 'owner';
      let accessPerms = { read: true, edit: true, manageShares: true, isOwner: true, role: 'owner' };
      if (accessRes.ok) {
        const accessData = await accessRes.json().catch(() => ({}));
        if (accessData?.role) {
          accessRole = accessData.role;
          accessPerms = accessData.permissions || {
            read: accessData.role !== 'none',
            edit: accessData.role === 'owner' || accessData.role === 'admin' || accessData.role === 'editor',
            manageShares: accessData.role === 'owner' || accessData.role === 'admin',
            isOwner: accessData.role === 'owner',
            role: accessData.role
          };
        }
      } else if (accessRes.status === 403 || accessRes.status === 404) {
        console.warn(`[LedgerDataContext] Access denied or ledger not found: ${newLedgerId}`);
        setSaveError('You do not have access to this ledger.');
        return;
      }

      const res = await apiFetch(`/api/sync/restore?ledgerId=${encodeURIComponent(newLedgerId)}`, { signal });
      if (signal.aborted) return;
      if (!res.ok) {
        console.error(`[LedgerDataContext] Failed to fetch data for ledger ${newLedgerId}: status ${res.status}`);
        setSaveError(`Failed to load ledger data (status ${res.status}). Active ledger unchanged.`);
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (signal.aborted) return;

      if (!data?.budget) {
        console.warn(`[LedgerDataContext] No budget payload returned for ledger ${newLedgerId}`);
        setSaveError('Ledger has no saved budget data.');
        return;
      }

      setActiveLedgerId(newLedgerId);
      setLedgerRole(accessRole);
      setLedgerPermissions(accessPerms);
      if (setMetadataLedgerRole) setMetadataLedgerRole(accessRole);
      if (setMetadataLedgerPermissions) setMetadataLedgerPermissions(accessPerms);

      try { sessionStorage.setItem('finance_active_ledger_id', newLedgerId); } catch {}

      await restoreFromBackup(data.budget, true);
      const cloudTime = data.version || (data.updatedAt ? new Date(data.updatedAt).getTime() : 0);
      if (cloudTime > 0) {
        cloudVersionRef.current = cloudTime;
        setCloudVersion(cloudTime);
        persistLastSyncedAt(newLedgerId, cloudTime);
        setLastSyncedAt(cloudTime);
        setLastCloudSyncTime(new Date(cloudTime).toLocaleTimeString());
        try {
          localStorage.setItem(`tt_budget_cloud_version:${newLedgerId}`, String(cloudTime));
          localStorage.setItem(`tt_budget_last_modified:${newLedgerId}`, String(cloudTime));
        } catch {}
      }
    } catch (e) {
      if (e?.name === 'AbortError') {
        logSync('SWITCH_LEDGER', `Switch to ${newLedgerId} aborted by newer switch request`);
        return;
      }
      console.error('[LedgerDataContext] Failed to pull data for switched ledger:', e);
      setSaveError('Failed to load shared ledger.');
    } finally {
      if (switchLedgerAbortRef.current === abortController) {
        switchLedgerAbortRef.current = null;
      }
    }
  }, [activeLedgerId, restoreFromBackup, setSaveError, setMetadataLedgerRole, setMetadataLedgerPermissions]);

  // Sync access and available ledgers on auth or ledger change (verified sessions only)
  useEffect(() => {
    if (isVerifiedSession) {
      const lid = activeLedgerId || currentUserId;
      if (lid && !activeLedgerId) {
        setActiveLedgerId(lid);
      }
      fetchLedgerAccess(lid);
      fetchAvailableLedgers();
    }
  }, [isVerifiedSession, currentUserId, activeLedgerId, fetchLedgerAccess, fetchAvailableLedgers]);

  // Export complete JSON backup helper using Blob API
  const exportBackupJson = useCallback(() => {
    try {
      const jsonStr = JSON.stringify(budgetRef.current, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const downloadAnchor = document.createElement('a');
      const dateStr = new Date().toISOString().split('T')[0];
      downloadAnchor.href = url;
      downloadAnchor.download = `techtrek_backup_${dateStr}.json`;
      document.body.appendChild(downloadAnchor);
      downloadAnchor.click();
      downloadAnchor.remove();
      URL.revokeObjectURL(url);
      return true;
    } catch (err) {
      console.error('Failed to export JSON backup:', err);
      return false;
    }
  }, []);

  // FIN-SEC-04: passphrase-encrypted JSON backup export (WebCrypto AES-GCM + PBKDF2).
  // The versioned envelope is produced by src/utils/encryptedBackup.js; the passphrase
  // is never persisted or logged.
  const exportBackupJsonEncrypted = useCallback(async (passphrase) => {
    try {
      const envelope = await encryptBackupJson(budgetRef.current, passphrase);
      const blob = new Blob([envelope], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const downloadAnchor = document.createElement('a');
      const dateStr = new Date().toISOString().split('T')[0];
      downloadAnchor.href = url;
      downloadAnchor.download = `techtrek_backup_encrypted_${dateStr}.json`;
      document.body.appendChild(downloadAnchor);
      downloadAnchor.click();
      downloadAnchor.remove();
      URL.revokeObjectURL(url);
      return true;
    } catch (err) {
      console.error('Failed to export encrypted JSON backup:', err);
      return false;
    }
  }, []);

  // Silent background retry effect for pending sync queue on app load or network recovery
  useEffect(() => {
    const handleOnlineRetry = async () => {
      logSync('ONLINE_RECOVER', 'Browser back online; flushing pending sync queue');
      const flushed = await flushPendingCloudSync(syncPasscode, currentUserId);
      if (flushed) {
        try {
          const fv = parseInt(localStorage.getItem(currentUserId ? `tt_budget_cloud_version:${currentUserId}` : 'tt_budget_cloud_version') || '0', 10) || 0;
          if (fv > 0) { cloudVersionRef.current = fv; setCloudVersion(fv); }
          const syncTs = toValidEpochMs(fv) || Date.now();
          persistLastSyncedAt(currentUserId, syncTs);
          setCloudSyncError(null);
          setLastSyncedAt(syncTs);
          autoPushPendingRef.current = false;
          setIsAutoPushPending(false);
        } catch {}
        setLastCloudSyncTime(new Date().toLocaleTimeString());
      }
    };

    if (isVerifiedSession && isSyncOnLoadEnabled === false) {
      handleOnlineRetry();
    }

    window.addEventListener('online', handleOnlineRetry);
    return () => window.removeEventListener('online', handleOnlineRetry);
  }, [isVerifiedSession, syncPasscode, setLastCloudSyncTime, isSyncOnLoadEnabled, currentUserId]);

  // Initial auto cloud restore / 2-way sync on authenticated load or fresh sign-in
  const hasAutoPulledRef = useRef(false);
  const prevAuthRef = useRef(isAuthenticated);
  const prevUserIdRef = useRef(currentUserId);
  useEffect(() => {
    if (!prevAuthRef.current && isAuthenticated) {
      hasAutoPulledRef.current = false;
    }
    if (currentUserId && currentUserId !== prevUserIdRef.current) {
      hasAutoPulledRef.current = false;
      isInitialMountRef.current = true;
      lastSeenDataRef.current = { ui: null };
      autoPushPendingRef.current = false;
      setIsAutoPushPending(false);
      // CRIT-002: migrate legacy unkeyed record only when the target user record is empty AND user confirms
      (async () => {
        try {
          const db = await openDB();
          const legacyKey = LEGACY_BUDGET_KEY;
          const userKey = budgetRecordKey(currentUserId);
          
          const tx = db.transaction('app_state', 'readonly');
          const store = tx.objectStore('app_state');
          
          const legacyRequest = store.get(legacyKey);
          const userRequest = store.get(userKey);
          
          Promise.all([
            new Promise((resolve, reject) => {
              legacyRequest.onsuccess = () => resolve(legacyRequest.result);
              legacyRequest.onerror = () => reject(legacyRequest.error);
            }),
            new Promise((resolve, reject) => {
              userRequest.onsuccess = () => resolve(userRequest.result);
              userRequest.onerror = () => reject(userRequest.error);
            })
          ]).then(([legacy, userData]) => {
            if (legacy && typeof legacy === 'object' && (!userData || typeof userData !== 'object')) {
              // Legacy record exists and user record is empty - show confirmation
              setPendingMigrationUserId(currentUserId);
              setShowMigrationConfirm(true);
            }
          }).catch(err => {
            console.warn('Legacy budget migration check failed:', err?.message || err);
          });
        } catch (err) {
          console.warn('Legacy budget migration check failed:', err?.message || err);
        }
      })();
    }
    prevUserIdRef.current = currentUserId;
    prevAuthRef.current = isAuthenticated;
  }, [isAuthenticated, currentUserId]);

  useEffect(() => {
    if (!isVerifiedSession || (!isDbLoaded && !needsCloudInit && !dbLoadError) || hasAutoPulledRef.current) return;
    if (!currentUserId || loadedForUserId !== currentUserId || reconcileUserIdRef.current === currentUserId || reconcileInFlightRef.current) return;
    if (isSyncOnLoadEnabled === false) {
      const localData = budgetRef.current;
      const isLocalEmpty = !localData || (!localData.accounts?.length && !localData.bills?.length && !localData.fundingGoals?.length);
      if (!isLocalEmpty && !needsCloudInit && !dbLoadError) {
        const targetLid = activeLedgerId || currentUserId;
        if (targetLid && !readStoredLastSyncedAt(targetLid)) {
          apiFetch(`/api/sync/versions?ledgerId=${encodeURIComponent(targetLid)}`)
            .then(r => (r.ok ? r.json().catch(() => null) : null))
            .then(d => {
              const ts = d?.ongoingSync?.updatedAt || d?.ongoingSync?.updatedAtMs;
              if (ts) hydrateLastSyncedAt(ts, targetLid);
            })
            .catch(() => {});
        }
        return;
      }
    }

    reconcileUserIdRef.current = currentUserId;
    reconcileInFlightRef.current = true;
    setIsReconciling(true);
    (async () => {
      let shouldFlushPending = true;
      try {
        hasAutoPulledRef.current = true;
        const budgetFingerprint = (b) => {
          if (!b) return '';
          const o = {};
          for (const k of ALLOWED_BUDGET_KEYS) {
            if (k !== 'schemaVersion' && b[k] !== undefined) o[k] = b[k];
          }
          return JSON.stringify(o);
        };
        const targetLid = activeLedgerId || sessionStorage.getItem('finance_active_ledger_id') || currentUserId;
        const queryParam = targetLid ? `?ledgerId=${encodeURIComponent(targetLid)}` : '';
        const res = await apiFetch(`/api/sync/restore${queryParam}`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json' }
        });
        const cloudData = await res.json().catch(() => null);

        if (res.ok && cloudData && cloudData.success && cloudData.budget) {
          if (loadedRecordKeyRef) loadedRecordKeyRef.current = currentUserId;
          if (setMetadataDbLoadError) setMetadataDbLoadError(null);
          if (setMetadataNeedsCloudInit) setMetadataNeedsCloudInit(false);
          if (setMetadataIsDbLoaded) setMetadataIsDbLoaded(true);
          // P3: scope version markers to userId
          const uid = currentUserId || getCurrentUserId();
          const vKey = uid ? `tt_budget_cloud_version:${uid}` : 'tt_budget_cloud_version';
          const mKey = uid ? `tt_budget_last_modified:${uid}` : 'tt_budget_last_modified';
          const localTimeStr = localStorage.getItem(mKey);
          const localTime = localTimeStr ? parseInt(localTimeStr, 10) : 0;
          const cloudTime = cloudData.version || (cloudData.updatedAt ? new Date(cloudData.updatedAt).getTime() : 0);
          const cloudSyncTs = toValidEpochMs(cloudData.version) || toValidEpochMs(cloudData.updatedAt) || Date.now();
          const existingCloudTs = toValidEpochMs(cloudData.version) || toValidEpochMs(cloudData.updatedAt) || null;
          if (existingCloudTs) {
            persistLastSyncedAt(uid, existingCloudTs);
            setLastSyncedAt(prev => (prev && prev >= existingCloudTs ? prev : existingCloudTs));
            setLastCloudSyncTime(new Date(existingCloudTs).toLocaleTimeString());
          }
          const localData = budgetRef.current;
          // P3: include fundingGoals in empty check - local with goals is never empty
          const isLocalEmpty = !localData || (!localData.accounts?.length && !localData.bills?.length && !localData.fundingGoals?.length);
          const savedCloudVersion = cloudVersionRef.current || parseInt(localStorage.getItem(vKey) || '0', 10) || 0;

          logSync('CONFLICT_CHECK', 'Evaluated local vs cloud timestamps for 2-way sync', {
            localTime,
            cloudTime,
            savedCloudVersion,
            isLocalEmpty
          });

          if (isLocalEmpty) {
            shouldFlushPending = false;
            clearPendingSync(uid);
            autoPushPendingRef.current = false;
            setIsAutoPushPending(false);
            await restoreFromBackup(cloudData.budget, true);
            cloudVersionRef.current = cloudTime;
            setCloudVersion(cloudTime);
            if (cloudTime > 0) {
              try {
                localStorage.setItem(vKey, String(cloudTime));
                if (!autoPushPendingRef.current && !migrationSyncPendingRef.current) {
                  localStorage.setItem(mKey, String(cloudTime));
                }
              } catch {}
            }
            if (autoPushPendingRef.current || migrationSyncPendingRef.current) {
              await pushCloudBackup(syncPasscode, { baseVersion: cloudTime, auto: true });
            } else {
              setCloudSyncError(null);
              persistLastSyncedAt(uid, cloudSyncTs);
              setLastSyncedAt(cloudSyncTs);
              setLastCloudSyncTime(new Date(cloudSyncTs).toLocaleTimeString());
            }
          } else if (budgetFingerprint(localData) === budgetFingerprint(cloudData.budget)) {
            const cloudSchemaVer = Number(cloudData.budget.schemaVersion || 1);
            const localSchemaVer = Number(localData.schemaVersion || CURRENT_BUDGET_SCHEMA_VERSION);
            if (cloudSchemaVer < localSchemaVer || didMigrateOnLoad) {
              // Content matches apart from schema version upgrade (e.g. V11 -> V12):
              // mark dirty and auto-sync so the server copy persists the new schema.
              shouldFlushPending = false;
              autoPushPendingRef.current = true;
              setIsAutoPushPending(true);
              if (didMigrateOnLoad && clearDidMigrateOnLoad) clearDidMigrateOnLoad();
              cloudVersionRef.current = Math.max(cloudTime, savedCloudVersion);
              setCloudVersion(Math.max(cloudTime, savedCloudVersion));
              await pushCloudBackup(syncPasscode, { baseVersion: Math.max(savedCloudVersion, cloudTime), auto: true });
            } else {
              // Identical content: adopt the cloud version silently, never prompt
              shouldFlushPending = false;
              clearPendingSync(uid);
              autoPushPendingRef.current = false;
              setIsAutoPushPending(false);
              const adopted = Math.max(cloudTime, savedCloudVersion);
              const adoptedTs = toValidEpochMs(adopted) || cloudSyncTs;
              const syncedHash = computePayloadFingerprint(localData);
              if (syncedHash && uid) {
                lastSyncedPayloadHashRef.current = `${uid}:${syncedHash}`;
              }
              cloudVersionRef.current = adopted;
              setCloudVersion(adopted);
              setCloudSyncError(null);
              persistLastSyncedAt(uid, adoptedTs);
              setLastSyncedAt(adoptedTs);
              setLastCloudSyncTime(new Date(adoptedTs).toLocaleTimeString());
              if (adopted > 0) {
                try {
                  localStorage.setItem(vKey, String(adopted));
                  localStorage.setItem(mKey, String(adopted));
                } catch {}
              }
            }
          } else if (cloudTime > savedCloudVersion || (savedCloudVersion === 0 && cloudTime > localTime)) {
            // Cloud is more recent than this login's last sync: use cloud without prompting
            shouldFlushPending = false;
            clearPendingSync(uid);
            autoPushPendingRef.current = false;
            setIsAutoPushPending(false);
            await restoreFromBackup(cloudData.budget, true);
            cloudVersionRef.current = cloudTime;
            setCloudVersion(cloudTime);
            if (cloudTime > 0) {
              try {
                localStorage.setItem(vKey, String(cloudTime));
                if (!autoPushPendingRef.current) {
                  localStorage.setItem(mKey, String(cloudTime));
                }
              } catch {}
            }
            if (autoPushPendingRef.current) {
              // restoreFromBackup migrated an older cloud snapshot (e.g. V11 -> V12):
              // keep dirty truthful and push migrated data to the server.
              await pushCloudBackup(syncPasscode, { baseVersion: cloudTime, auto: true });
            } else {
              setCloudSyncError(null);
              persistLastSyncedAt(uid, cloudSyncTs);
              setLastSyncedAt(cloudSyncTs);
              setLastCloudSyncTime(new Date(cloudSyncTs).toLocaleTimeString());
            }
          } else if (localTime > savedCloudVersion) {
            // Local changed since last sync and cloud has nothing newer: push local
            shouldFlushPending = false;
            await pushCloudBackup(syncPasscode, { baseVersion: Math.max(savedCloudVersion, cloudTime), auto: true });
          } else {
            const cloudSchemaVer = Number(cloudData.budget.schemaVersion || 1);
            const localSchemaVer = Number(localData?.schemaVersion || CURRENT_BUDGET_SCHEMA_VERSION);
            if (localSchemaVer > cloudSchemaVer || didMigrateOnLoad || migrationSyncPendingRef.current) {
              shouldFlushPending = false;
              migrationSyncPendingRef.current = true;
              autoPushPendingRef.current = true;
              setIsAutoPushPending(true);
              if (didMigrateOnLoad && clearDidMigrateOnLoad) clearDidMigrateOnLoad();
              await pushCloudBackup(syncPasscode, { baseVersion: Math.max(savedCloudVersion, cloudTime), auto: true });
            } else {
              // P1-Entry 2: Cloud backup confirmed up-to-date on reload; hydrate sync timestamp so header chip matches Backup panel.
              const hydratedTs = toValidEpochMs(cloudTime) || toValidEpochMs(savedCloudVersion) || cloudSyncTs;
              persistLastSyncedAt(uid, hydratedTs);
              setCloudSyncError(null);
              setLastSyncedAt(hydratedTs);
              setLastCloudSyncTime(new Date(hydratedTs).toLocaleTimeString());
            }
          }
        } else if (res.status === 404) {
          // Brand-new authenticated user with no cloud backup yet: unblock starter workspace
          // and bind loadedRecordKeyRef so subsequent IndexedDB saves target this user slot.
          if (loadedRecordKeyRef) loadedRecordKeyRef.current = currentUserId;
          if (setMetadataDbLoadError) setMetadataDbLoadError(null);
          if (setMetadataNeedsCloudInit) setMetadataNeedsCloudInit(false);
          if (setMetadataIsDbLoaded) setMetadataIsDbLoaded(true);
          // P0: Automatically trigger first cloud sync if verified user already has local data.
          const canAutoSync = isAutoCloudBackupEnabled !== false && (!user || user.emailVerified !== false);
          if (canAutoSync && hasSubstantiveBudgetData(budgetRef.current)) {
            shouldFlushPending = false;
            await pushCloudBackup(syncPasscode, { baseVersion: 0, auto: true });
          }
        } else if (needsCloudInit) {
          if (setMetadataNeedsCloudInit) setMetadataNeedsCloudInit(false);
          if (setMetadataDbLoadError) {
            setMetadataDbLoadError(
              'Your account data could not be loaded from local storage or Cloud Vault. ' +
              'Please retry or check your connection to recover your data.'
            );
          }
        }
      } catch (err) {
        logSync('AUTO_SYNC_CHECK_ERROR', `Initial auto cloud sync check failed: ${err?.message || err}`, { error: String(err) }, 'warn');
        console.info('Initial auto cloud sync check:', err?.message || err);
        if (needsCloudInit) {
          if (setMetadataNeedsCloudInit) setMetadataNeedsCloudInit(false);
          if (setMetadataDbLoadError) {
            setMetadataDbLoadError(
              'Your account data could not be loaded from local storage and Cloud Vault could not be reached. ' +
              'Please retry once your connection is restored.'
            );
          }
        }
      } finally {
        reconcileInFlightRef.current = false;
        setIsReconciling(false);
        if (shouldFlushPending && !autoConflictPendingRef.current) {
          try {
            if (await flushPendingCloudSync(syncPasscode, currentUserId)) {
              const fv = parseInt(localStorage.getItem(currentUserId ? `tt_budget_cloud_version:${currentUserId}` : 'tt_budget_cloud_version') || '0', 10) || 0;
              if (fv > 0) { cloudVersionRef.current = fv; setCloudVersion(fv); }
              const flushTs = toValidEpochMs(fv) || Date.now();
              persistLastSyncedAt(currentUserId, flushTs);
              autoPushPendingRef.current = false;
              setIsAutoPushPending(false);
              setCloudSyncError(null);
              setLastSyncedAt(flushTs);
              setLastCloudSyncTime(new Date(flushTs).toLocaleTimeString());
            }
          } catch {}
        }
      }
    })();
  }, [isVerifiedSession, isDbLoaded, needsCloudInit, loadedForUserId, dbLoadError, isSyncOnLoadEnabled, isAutoCloudBackupEnabled, restoreFromBackup, pushCloudBackup, syncPasscode, setLastCloudSyncTime, currentUserId, computePayloadFingerprint, activeLedgerId, setMetadataDbLoadError, setMetadataNeedsCloudInit, setMetadataIsDbLoaded, loadedRecordKeyRef, user, hasSubstantiveBudgetData, didMigrateOnLoad, clearDidMigrateOnLoad]);

  // P0/P0.1: Reset reconcile guards and trigger first automatic cloud sync when email verification completes.
  const prevEmailVerifiedRef = useRef(user?.emailVerified);
  useEffect(() => {
    const prev = prevEmailVerifiedRef.current;
    const curr = user?.emailVerified;
    prevEmailVerifiedRef.current = curr;
    if (prev === false && curr === true && isAuthenticated) {
      hasAutoPulledRef.current = false;
      reconcileUserIdRef.current = null;
      if (isDbLoaded && isAutoCloudBackupEnabled !== false && !lastSyncedAt && hasSubstantiveBudgetData(budgetRef.current)) {
        logSync('VERIFY_FIRST_SYNC', 'Email verified with local data present; triggering automatic first cloud sync');
        pushCloudBackup(syncPasscode, { auto: true, baseVersion: cloudVersionRef.current || 0 }).catch(() => {});
      }
    }
  }, [user?.emailVerified, isAuthenticated, isDbLoaded, isAutoCloudBackupEnabled, lastSyncedAt, hasSubstantiveBudgetData, pushCloudBackup, syncPasscode]);

  // Debounced Auto Cloud Backup effect (5-second debounce on structural/non-matrix changes)
  // FIX-31: matrixVersion removed from deps - matrix changes are delta-synced via deltaQueue,
  // except when no cloud backup exists yet (handled by scheduleFirstCloudBackup).
  const isInitialMountRef = useRef(true);
  const lastSeenDataRef = useRef({ ui: null });
  const autoPushPendingRef = useRef(false);

  const scheduleFirstCloudBackup = useCallback(() => {
    if (!isVerifiedSession || isAutoCloudBackupEnabled === false) return;
    if (lastSyncedAt || cloudVersionRef.current > 0) return;
    autoPushPendingRef.current = true;
    setIsAutoPushPending(true);
    const dirtyUid = activeLedgerId || currentUserId || getCurrentUserId();
    try { localStorage.setItem(dirtyUid ? `tt_budget_last_modified:${dirtyUid}` : 'tt_budget_last_modified', String(Date.now())); } catch {}
    if (firstBackupTimerRef.current) {
      clearTimeout(firstBackupTimerRef.current);
    }
    firstBackupTimerRef.current = setTimeout(async () => {
      firstBackupTimerRef.current = null;
      autoPushPendingRef.current = false;
      setIsAutoPushPending(false);
      try {
        logSync('AUTO_FIRST_BACKUP_TRIGGER', '5-second debounce expired after first matrix edit; triggering first cloud backup');
        await pushCloudBackup(syncPasscode, { auto: true, baseVersion: 0 });
      } catch (err) {
        logSync('AUTO_BACKUP_ERROR', `First auto cloud backup failed: ${err.message}`, { error: err.message }, 'error');
      }
    }, 5000);
  }, [isVerifiedSession, isAutoCloudBackupEnabled, lastSyncedAt, activeLedgerId, currentUserId, pushCloudBackup, syncPasscode]);

  useEffect(() => {
    return () => {
      if (firstBackupTimerRef.current) {
        clearTimeout(firstBackupTimerRef.current);
        firstBackupTimerRef.current = null;
      }
    };
  }, []);

  const pushCloudBackupRef = useRef(pushCloudBackup);
  pushCloudBackupRef.current = pushCloudBackup;

  useEffect(() => {
    if (!isDbLoaded || !isSeedHydrated || !isVerifiedSession) return;
    if (isAutoCloudBackupEnabled === false) return;

    // Establish initial baseline once hydrated without swallowing subsequent user mutations.
    // Exception: if a schema migration (e.g. V11 -> V12) modified local data on load, keep it dirty
    // so the normal auto-sync pushes migrated fields to the server.
    if (isInitialMountRef.current) {
      isInitialMountRef.current = false;
      lastSeenDataRef.current = { ui: budgetForUI };
      if (didMigrateOnLoad || autoPushPendingRef.current || migrationSyncPendingRef.current) {
        if (didMigrateOnLoad && clearDidMigrateOnLoad) clearDidMigrateOnLoad();
        migrationSyncPendingRef.current = true;
        autoPushPendingRef.current = true;
        setIsAutoPushPending(true);
        const dirtyUid = activeLedgerId || currentUserId || getCurrentUserId();
        try { localStorage.setItem(dirtyUid ? `tt_budget_last_modified:${dirtyUid}` : 'tt_budget_last_modified', String(Date.now())); } catch {}
      } else {
        return;
      }
    }

    const dataChanged = lastSeenDataRef.current.ui !== budgetForUI;
    lastSeenDataRef.current = { ui: budgetForUI };
    if (dataChanged) {
      if (Date.now() < suppressDirtyUntilRef.current) {
        if (!migrationSyncPendingRef.current) {
          autoPushPendingRef.current = false;
          setIsAutoPushPending(false);
          return;
        }
      } else {
        autoPushPendingRef.current = true;
        setIsAutoPushPending(true);
        const dirtyUid = activeLedgerId || currentUserId || getCurrentUserId();
        try { localStorage.setItem(dirtyUid ? `tt_budget_last_modified:${dirtyUid}` : 'tt_budget_last_modified', String(Date.now())); } catch {}
      }
    }
    if (!autoPushPendingRef.current) return;
    if (syncConflict || isReconciling || reconcileInFlightRef.current || autoConflictPendingRef.current) return;

    const timer = setTimeout(async () => {
      autoPushPendingRef.current = false;
      setIsAutoPushPending(false);
      try {
        logSync('AUTO_BACKUP_TRIGGER', '5-second debounce expired; triggering auto cloud backup');
        await pushCloudBackupRef.current(syncPasscode, { auto: true });
      } catch (err) {
        logSync('AUTO_BACKUP_ERROR', `Auto cloud backup failed: ${err.message}`, { error: err.message }, 'error');
        console.error('Auto cloud backup failed:', err);
      }
    }, 5000);

    return () => clearTimeout(timer);
  }, [budgetForUI, isDbLoaded, isSeedHydrated, isAutoCloudBackupEnabled, isVerifiedSession, syncPasscode, currentUserId, activeLedgerId, syncConflict, isReconciling, didMigrateOnLoad, clearDidMigrateOnLoad]);

  // Flush pending structural auto-backup on tab hide or unload
  useEffect(() => {
    if (!isVerifiedSession || isAutoCloudBackupEnabled === false) return;
    const flushAutoBackupOnLeave = () => {
      if (!autoPushPendingRef.current || !budgetRef.current) return;
      if (syncConflict || reconcileInFlightRef.current || autoConflictPendingRef.current) return;
      const targetLid = activeLedgerId || currentUserId || getCurrentUserId();
      savePendingSync(budgetRef.current, '', targetLid);
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        autoPushPendingRef.current = false;
        setIsAutoPushPending(false);
        pushCloudBackupRef.current(syncPasscode, { auto: true }).catch(() => {});
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushAutoBackupOnLeave();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('beforeunload', flushAutoBackupOnLeave);
    window.addEventListener('pagehide', flushAutoBackupOnLeave);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('beforeunload', flushAutoBackupOnLeave);
      window.removeEventListener('pagehide', flushAutoBackupOnLeave);
    };
  }, [isVerifiedSession, isAutoCloudBackupEnabled, activeLedgerId, currentUserId, syncConflict, syncPasscode]);

  // Load 100% Fake Demo Preset Data
  const loadDemoPreset = useCallback(() => {
    setMetadataState({
      accounts: fakeDemoBudgetData.accounts || [],
      people: fakeDemoBudgetData.people || [],
      bills: fakeDemoBudgetData.bills || [],
      loans: fakeDemoBudgetData.loans || [],
      fundingGoals: fakeDemoBudgetData.fundingGoals || [],
      dashboardWidgets: fakeDemoBudgetData.dashboardWidgets || initialBudgetData.dashboardWidgets,
      theme: fakeDemoBudgetData.theme || 'dark',
      hideDashboardHeader: Boolean(fakeDemoBudgetData.hideDashboardHeader)
    });
    setDailyMatrix(fakeDemoBudgetData.dailyMatrix || {});
    setLineItems(fakeDemoBudgetData.lineItems || []);
    setTransactions(fakeDemoBudgetData.transactions || []);
  }, [setMetadataState]);

  // Reset to default budget data
  const resetToDefaults = useCallback(async () => {
    if (ledgerRole === 'viewer' || !ledgerPermissions?.edit) {
      console.warn('[LedgerDataContext] resetToDefaults blocked: read-only viewer role');
      return;
    }
    setMetadataState({
      accounts: initialBudgetData.accounts || [],
      people: initialBudgetData.people || [],
      bills: initialBudgetData.bills || [],
      loans: initialBudgetData.loans || [],
      fundingGoals: initialBudgetData.fundingGoals || [],
      dashboardWidgets: initialBudgetData.dashboardWidgets || [],
      theme: 'dark',
      hideDashboardHeader: false
    });
    setDailyMatrix(initialBudgetData.dailyMatrix || {});
    setLineItems(initialBudgetData.lineItems || []);
    setTransactions(initialBudgetData.transactions || []);
    await saveBudgetData(initialBudgetData, currentUserId || getCurrentUserId(), activeLedgerId);
  }, [setMetadataState, currentUserId, activeLedgerId, ledgerRole, ledgerPermissions]);

  // Clear all data (100% clean slate)
  const clearAllData = useCallback(async () => {
    if (ledgerRole === 'viewer' || !ledgerPermissions?.edit) {
      console.warn('[LedgerDataContext] clearAllData blocked: read-only viewer role');
      return;
    }
    await clearBudgetData(currentUserId || getCurrentUserId(), activeLedgerId);
    setMetadataState({
      accounts: [],
      people: [],
      bills: [],
      loans: [],
      fundingGoals: [],
      dashboardWidgets: initialBudgetData.dashboardWidgets || [],
      theme: 'dark',
      hideDashboardHeader: false
    });
    setDailyMatrix({});
    setLineItems([]);
    setTransactions([]);
    if (dbLoadError) {
      if (setMetadataDbLoadError) setMetadataDbLoadError(null);
      if (setMetadataIsDbLoaded) setMetadataIsDbLoaded(true);
    }
  }, [setMetadataState, currentUserId, activeLedgerId, ledgerRole, ledgerPermissions, dbLoadError, setMetadataDbLoadError, setMetadataIsDbLoaded]);

  // Clear all transactions, matrix actuals, and imported balance history for a specific account
  const clearAccountTransactions = useCallback(async (accountId) => {
    if (!accountId) return { success: false, error: 'No account specified.' };
    if (ledgerRole === 'viewer' || !ledgerPermissions?.edit) {
      console.warn('[LedgerDataContext] clearAccountTransactions blocked: read-only viewer role');
      return { success: false, error: 'Read-only viewer cannot clear account transactions.' };
    }

    // 1. Remove all transactions for this account
    const remainingTransactions = (transactionsRef.current || []).filter(t => t.accountId !== accountId);
    const removedCount = (transactionsRef.current || []).length - remainingTransactions.length;
    transactionsRef.current = remainingTransactions;
    setTransactions(remainingTransactions);

    // 2. Clean out dailyMatrix cells for this account
    const cleanMatrix = {};
    let cellsPurged = 0;
    Object.entries(dailyMatrixRef.current || {}).forEach(([k, v]) => {
      if (!k.startsWith(`${accountId}_`)) {
        cleanMatrix[k] = v;
      } else {
        cellsPurged++;
      }
    });
    dailyMatrixRef.current = cleanMatrix;
    setDailyMatrix(cleanMatrix);
    setMatrixVersion(v => v + 1);

    logTransaction('BATCH_DELETE_TRANSACTIONS', `Cleared transactions & matrix cells for account ${accountId}`, {
      accountId,
      transactionsRemoved: removedCount,
      matrixCellsPurged: cellsPurged,
      remainingTxnCount: remainingTransactions.length
    });

    // 3. Reset the account's ledger metadata (importedLedgerRows, ledgerMode, startingBalance, extraStartingBalance)
    setMetadataState(prev => {
      const updatedAccounts = (prev.accounts || []).map(acc => {
        if (acc.id === accountId) {
          return {
            ...acc,
            importedLedgerRows: {},
            ledgerMode: 'projected',
            // P12-a: preserve existing startingBalance/dates - clearing transactions does not reset the balance
            startingBalance: acc.startingBalance ?? 0,
            extraStartingBalance: acc.extraStartingBalance ?? 0,
            startDate: acc.startDate ?? acc.balanceAsOfDate ?? new Date().toISOString().split('T')[0],
            balanceAsOfDate: acc.balanceAsOfDate ?? acc.startDate ?? new Date().toISOString().split('T')[0]
          };

        }
        return acc;
      });

      return {
        ...prev,
        accounts: updatedAccounts
      };
    });

    return { success: true };
  }, [setMetadataState, ledgerRole, ledgerPermissions]);

  // Clears future matrix credit cells (> today) so live funding goals govern future months cleanly
  const clearFutureMatrixCredits = useCallback(async (asOfDate = new Date()) => {
    if (ledgerRole === 'viewer' || !ledgerPermissions?.edit) {
      console.warn('[LedgerDataContext] clearFutureMatrixCredits blocked: read-only viewer role');
      return { success: false, removedCount: 0 };
    }
    const todayMidnight = new Date(asOfDate.getFullYear(), asOfDate.getMonth(), asOfDate.getDate());
    const todayIso = `${todayMidnight.getFullYear()}-${String(todayMidnight.getMonth() + 1).padStart(2, '0')}-${String(todayMidnight.getDate()).padStart(2, '0')}`;

    const creditKeyPattern = /^(.+)_(\d{4}-\d{2})_(\d{1,2})_(?:extra_)?credit_(.+)$/;
    let removedCount = 0;
    const cleanMatrix = { ...dailyMatrixRef.current };

    for (const [key] of Object.entries(cleanMatrix)) {
      const match = key.match(creditKeyPattern);
      if (!match) continue;
      const [, accountId, monthKey, dayStr] = match;
      const day = parseInt(dayStr, 10);
      const cellIso = `${monthKey}-${String(day).padStart(2, '0')}`;

      if (cellIso > todayIso) {
        delete cleanMatrix[key];
        removedCount++;
      }
    }

    if (removedCount > 0) {
      dailyMatrixRef.current = cleanMatrix;
      setDailyMatrix(cleanMatrix);
      setMatrixVersion(v => v + 1);
      logLedger('CLEAR_FUTURE_CREDITS', `Cleared ${removedCount} future stored credit cells`, {
        removedCount,
        asOfDate: todayIso
      });
      if (budgetRef.current) {
        budgetRef.current.dailyMatrix = cleanMatrix;
        isPendingSaveRef.current = true;
        await saveBudgetData(budgetRef.current, currentUserId || getCurrentUserId(), activeLedgerId).catch(() => {});
        // FIX-02: Standard CAS push only - no force override. Cloud backup is
        // caller-initiated and must not bypass version conflict detection.
        if (isAuthenticated) {
          pushCloudBackup(syncPasscode, { auto: true }).catch(() => {});
        }
      }
    }
    return { success: true, removedCount };
  }, [currentUserId, isAuthenticated, pushCloudBackup, syncPasscode, activeLedgerId, ledgerRole, ledgerPermissions]);

  // C8: Prunes ghost calendar day keys (e.g. Feb 30/31, Sep 31) from active matrix and syncs
  const pruneGhostMatrixDayKeys = useCallback(async () => {
    if (ledgerRole === 'viewer' || !ledgerPermissions?.edit) {
      console.warn('[LedgerDataContext] pruneGhostMatrixDayKeys blocked: read-only viewer role');
      return { success: false, removedCount: 0, removedKeys: [] };
    }
    const { cleanedMatrix, removedCount, removedKeys } = pruneInvalidMatrixDayKeys(dailyMatrixRef.current || {});
    if (removedCount > 0) {
      dailyMatrixRef.current = cleanedMatrix;
      setDailyMatrix(cleanedMatrix);
      setMatrixVersion(v => v + 1);
      logLedger('PRUNE_GHOST_KEYS', `Pruned ${removedCount} invalid calendar day keys`, { removedKeys });
      if (budgetRef.current) {
        budgetRef.current.dailyMatrix = cleanedMatrix;
        isPendingSaveRef.current = true;
        saveBudgetData(budgetRef.current, currentUserId || getCurrentUserId(), activeLedgerId).catch(() => {});
        if (isAuthenticated) {
          // FIX-03: Standard CAS push - pruning ghost keys must not force-overwrite cloud.
          pushCloudBackup(syncPasscode, { auto: true }).catch(() => {});
        }
      }
    }
    return { success: true, removedCount, removedKeys };
  }, [currentUserId, isAuthenticated, pushCloudBackup, syncPasscode, activeLedgerId, ledgerRole, ledgerPermissions]);

  // Selective per-namespace spreadsheet import
  const importSpreadsheetSelective = useCallback(({ namespaces, strategies, data, dryRun = false, resolutions = {} }) => {
    if (ledgerRole === 'viewer' || !ledgerPermissions?.edit) {
      console.warn('[LedgerDataContext] importSpreadsheetSelective blocked: read-only viewer role');
      return { success: false, error: 'Read-only viewer cannot import data.' };
    }
    const result = processSpreadsheetImport({
      namespaces,
      strategies,
      data,
      metadataState: metadataStateRef.current,
      lineItems: lineItemsRef.current,
      dailyMatrix: dailyMatrixRef.current,
      transactions: transactionsRef.current,
      dryRun,
      resolutions
    });

    if (!result.success) return result;
    if (result.requiresResolution) return result;
    
    if (dryRun) {
      return { success: true, projected: result };
    }

    if (result.metadataState) {
      setMetadataState(result.metadataState);
    }
    if (result.lineItems) {
      setLineItems(result.lineItems);
    }
    if (result.dailyMatrix) {
      dailyMatrixRef.current = result.dailyMatrix;
      setDailyMatrix(result.dailyMatrix);
      setMatrixVersion(v => v + 1);
    }
    if (result.transactions) {
      setTransactions(result.transactions);
    }

    return { success: true };
  }, [setMetadataState, ledgerRole, ledgerPermissions]);


  // --- Line Item Operations ---
  const getLineItem = useCallback((billId, monthKey) => {
    return lineItemsRef.current.find(li => li.billId === billId && li.monthKey === monthKey);
  }, []);

  const upsertLineItem = useCallback((billId, monthKey, actualAmount) => {
    if (ledgerRole === 'viewer' || !ledgerPermissions?.edit) {
      console.warn('[LedgerDataContext] upsertLineItem blocked: read-only viewer role');
      return;
    }
    logLedger('UPSERT_LINE_ITEM', `Recorded actual line item for bill ${billId} in ${monthKey}: $${actualAmount}`, { billId, monthKey, actualAmount });
    setLineItems(prev => {
      const existing = prev.findIndex(li => li.billId === billId && li.monthKey === monthKey);
      const updated = [...prev];
      const entry = { billId, monthKey, actualAmount: parseMoney(actualAmount, 0), updatedAt: Date.now() };
      if (existing >= 0) {
        updated[existing] = { ...updated[existing], ...entry };
      } else {
        updated.push(entry);
      }
      return updated;
    });
  }, [ledgerRole, ledgerPermissions]);

  const getBillMonthStatus = useCallback((bill, monthKey, todayStr) => {
    if (!bill || !monthKey) return null;
    return resolveBillMonthState(bill, bill.accountId, monthKey, {
      dailyMatrix: dailyMatrixRef.current || {},
      lineItems: lineItemsRef.current || [],
      transactions: transactionsRef.current || [],
      todayStr
    });
  }, []);

  const getActualAmount = useCallback((billId, monthKey) => {
    const bill = (metadataState.bills || []).find(b => b.id === billId);
    if (bill && monthKey) {
      const state = resolveBillMonthState(bill, bill.accountId, monthKey, {
        dailyMatrix: dailyMatrixRef.current || {},
        lineItems: lineItemsRef.current || [],
        transactions: transactionsRef.current || []
      });
      if (state.hasActualInMonth) return state.actualAmount;
    }
    const li = lineItemsRef.current.find(item => item.billId === billId && item.monthKey === monthKey);
    return li ? li.actualAmount : null;
  }, [metadataState.bills]);

  const getEffectiveAmount = useCallback((bill, monthKey) => {
    if (bill && monthKey) {
      const state = resolveBillMonthState(bill, bill.accountId, monthKey, {
        dailyMatrix: dailyMatrixRef.current || {},
        lineItems: lineItemsRef.current || [],
        transactions: transactionsRef.current || []
      });
      return state.effectiveAmount;
    }
    const li = lineItemsRef.current.find(item => item.billId === bill?.id && item.monthKey === monthKey);
    return li ? li.actualAmount : getBillMonthlyCost(bill);
  }, [getBillMonthlyCost]);

  const getTotalActualExpenses = useCallback((monthKey, billsOverride) => {
    const bills = billsOverride || metadataState.bills || [];
    // P9: exclude archived bills from actual expense total
    return round2(bills.filter(b => !b.isArchived).reduce((sum, b) => {
      return round2(sum + getEffectiveAmount(b, monthKey));
    }, 0));
  }, [metadataState.bills, getEffectiveAmount]);

  const getAccountActualExpenses = useCallback((accountId, monthKey, billsOverride) => {
    const bills = billsOverride || metadataState.bills || [];
    return round2(bills
      // P9: exclude archived bills from account actual expense total
      .filter(b => !b.isArchived && b.accountId === accountId)
      .reduce((sum, b) => round2(sum + getEffectiveAmount(b, monthKey)), 0));
  }, [metadataState.bills, getEffectiveAmount]);

  // --- Derived Balance Helpers ---


  // Derives the latest known balance for an account from importedLedgerRows or transactions
  const getAccountDerivedBalance = useCallback((accountId, accountsOverride) => {
    const accounts = accountsOverride || metadataState.accounts || [];
    const acc = accounts.find(a => a.id === accountId);
    if (!acc) return 0;

    // Priority 1: importedLedgerRows (most recent date's total ending balance)
    if (acc.importedLedgerRows && typeof acc.importedLedgerRows === 'object') {
      const dates = Object.keys(acc.importedLedgerRows).sort();
      if (dates.length > 0) {
        const latest = acc.importedLedgerRows[dates[dates.length - 1]];
        if (typeof latest === 'number') return latest;
        if (latest && typeof latest === 'object' && typeof latest.totalEnding === 'number') return latest.totalEnding;
      }
    }

    // Priority 2: transactions with running balance
    const accTxns = (transactionsRef.current || []).filter(t => t.accountId === accountId && t.balance !== undefined);
    if (accTxns.length > 0) {
      const sorted = [...accTxns].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
      return sorted[sorted.length - 1].balance;
    }

    return 0;
  }, []);

  const getAccountProjectedEndBalance = useCallback((accountId, monthKey) => {
    const derivedBalance = getAccountDerivedBalance(accountId);
    const projectedExpenses = monthKey ? getAccountActualExpenses(accountId, monthKey) : getAccountMonthlyExpenses(accountId);
    return derivedBalance - projectedExpenses;
  }, [getAccountDerivedBalance, getAccountActualExpenses, getAccountMonthlyExpenses]);

  const getAccountActualEndBalance = useCallback((accountId, monthKey) => {
    const derivedBalance = getAccountDerivedBalance(accountId);
    const actualExpenses = getAccountActualExpenses(accountId, monthKey);
    return derivedBalance - actualExpenses;
  }, [getAccountDerivedBalance, getAccountActualExpenses]);

  // --- Daily Matrix Cell Operations ---
  const getDailyMatrix = useCallback(() => dailyMatrixRef.current || {}, []);

  const getDailyMatrixCell = useCallback((accountId, monthKey, day, field) => {
    const key = `${accountId}_${monthKey}_${day}_${field}`;
    return dailyMatrixRef.current[key];
  }, []);

  const updateDailyMatrixCell = useCallback((accountId, monthKey, day, field, value) => {
    if (ledgerRole === 'viewer' || !ledgerPermissions.edit) {
      console.warn('[LedgerDataContext] Cell edit blocked: read-only viewer role');
      return;
    }
    const key = `${accountId}_${monthKey}_${day}_${field}`;
    
    const isTextField = field.endsWith('_desc');
    const cleanValue = isTextField ? (value || '') : (value === '' || value === null || value === undefined ? '' : round2(value));

    const currentVal = dailyMatrixRef.current[key];
    if (currentVal === cleanValue) return;
    if ((currentVal === undefined || currentVal === null || currentVal === '') && (cleanValue === undefined || cleanValue === null || cleanValue === '')) {
      return;
    }

    const prevNum = parseMoney(currentVal, 0);
    const newNum = parseMoney(cleanValue, 0);
    logTransaction('UPDATE_CELL_AMOUNT', `Matrix cell amount updated: ${key} = ${cleanValue}`, {
      accountId,
      monthKey,
      day,
      field,
      previousValue: currentVal,
      newValue: cleanValue,
      diff: round2(newNum - prevNum)
    });
    
    // Mutate ref and sync state for reactive components and persistence
    dailyMatrixRef.current[key] = cleanValue;
    setDailyMatrix({ ...dailyMatrixRef.current });
    setMatrixVersion(v => v + 1);

    // Delta sync (FIX-31): Enqueue granular cell upsert (authenticated only)
    if (isAuthenticated) {
      enqueueDelta({
        op: 'upsert_matrix_cell',
        ledgerId: activeLedgerId || currentUserId,
        key,
        numValue: isTextField ? null : (cleanValue === '' ? null : cleanValue),
        strValue: isTextField ? cleanValue : null
      });
    }

    // P0.1 Guardrail 1: First ledger matrix edit schedules the 5s first-backup debounce
    // even when budgetForUI did not change.
    if (!lastSyncedAt && cloudVersionRef.current === 0) {
      scheduleFirstCloudBackup();
    }
  }, [ledgerRole, ledgerPermissions, activeLedgerId, currentUserId, isAuthenticated, lastSyncedAt, scheduleFirstCloudBackup]);

  const updateDailyMatrixCells = useCallback((updates) => {
    if (ledgerRole === 'viewer' || !ledgerPermissions.edit) {
      console.warn('[LedgerDataContext] Batch edit blocked: read-only viewer role');
      return;
    }
    if (!updates || typeof updates !== 'object') return;
    let hasChanges = false;
    for (const [k, v] of Object.entries(updates)) {
      if (dailyMatrixRef.current[k] !== v) {
        dailyMatrixRef.current[k] = v;
        hasChanges = true;
      }
    }
    if (hasChanges) {
      logTransaction('BATCH_UPDATE_CELLS', `Batch update applied to ${Object.keys(updates).length} matrix cells`, {
        updatedKeysCount: Object.keys(updates).length,
        sampleKeys: Object.keys(updates).slice(0, 5)
      });
      setDailyMatrix({ ...dailyMatrixRef.current });
      setMatrixVersion(v => v + 1);

      // Delta sync (FIX-31): Enqueue granular batch cell upserts (authenticated only)
      if (isAuthenticated) {
        const lid = activeLedgerId || currentUserId;
        for (const [k, v] of Object.entries(updates)) {
          const isText = k.endsWith('_desc');
          const numVal = isText ? null : (typeof v === 'number' && Number.isFinite(v) ? v : (v === '' || v == null ? null : Number(v)));
          const strVal = isText ? (v || '') : null;
          enqueueDelta({
            op: 'upsert_matrix_cell',
            ledgerId: lid,
            key: k,
            numValue: numVal,
            strValue: strVal
          });
        }
      }

      // P0.1 Guardrail 1: First ledger matrix batch edit schedules the 5s first-backup debounce
      // even when budgetForUI did not change.
      if (!lastSyncedAt && cloudVersionRef.current === 0) {
        scheduleFirstCloudBackup();
      }
    }
  }, [ledgerRole, ledgerPermissions, activeLedgerId, currentUserId, isAuthenticated, lastSyncedAt, scheduleFirstCloudBackup]);

  const moveDailyMatrixCell = useCallback((accountId, sourceMonthKey, sourceDay, targetMonthKey, targetDay, field, value, extraData = {}, targetField) => {
    if (ledgerRole === 'viewer' || !ledgerPermissions.edit) {
      console.warn('[LedgerDataContext] Move cell blocked: read-only viewer role');
      return;
    }
    const resolvedTargetField = targetField || field;
    const sourceKey = `${accountId}_${sourceMonthKey}_${sourceDay}_${field}`;
    const targetKey = `${accountId}_${targetMonthKey}_${targetDay}_${resolvedTargetField}`;
    // FIN-AUDIT-004: Bail if source and target resolve to the same matrix key
    if (sourceKey === targetKey) return;
    const cleanValue = round2(value);

    // Snapshot prior state for optimistic rollback
    const prevSourceValue = dailyMatrixRef.current[sourceKey];
    const prevTargetValue = dailyMatrixRef.current[targetKey];
    const sourceDescKey = field === 'other_amount'
      ? `${accountId}_${sourceMonthKey}_${sourceDay}_other_desc`
      : field === 'other_credit_amount'
        ? `${accountId}_${sourceMonthKey}_${sourceDay}_other_credit_desc`
        : null;
    const targetDescKey = resolvedTargetField === 'other_amount'
      ? `${accountId}_${targetMonthKey}_${targetDay}_other_desc`
      : resolvedTargetField === 'other_credit_amount'
        ? `${accountId}_${targetMonthKey}_${targetDay}_other_credit_desc`
        : null;
    const prevSourceDesc = sourceDescKey ? dailyMatrixRef.current[sourceDescKey] : undefined;
    const prevTargetDesc = targetDescKey ? dailyMatrixRef.current[targetDescKey] : undefined;

    try {
      logTransaction('MOVE_CELL_DATE', `Relocated cell [${field}] from ${sourceMonthKey}-${sourceDay} to ${targetMonthKey}-${targetDay}`, {
        accountId,
        sourceDate: `${sourceMonthKey}-${sourceDay}`,
        targetDate: `${targetMonthKey}-${targetDay}`,
        field,
        targetField: resolvedTargetField,
        value: cleanValue,
        extraData
      });

      let hasChanges = false;
      if (dailyMatrixRef.current[sourceKey] !== 0) {
        dailyMatrixRef.current[sourceKey] = 0;
        hasChanges = true;
      }
      if (dailyMatrixRef.current[targetKey] !== cleanValue) {
        dailyMatrixRef.current[targetKey] = cleanValue;
        hasChanges = true;
      }

      if (field === 'other_amount') {
        const sourceDesc = extraData.otherDesc ?? (dailyMatrixRef.current[sourceDescKey] || '');
        dailyMatrixRef.current[sourceDescKey] = '';
        dailyMatrixRef.current[targetDescKey] = sourceDesc;
        hasChanges = true;
      } else if (field === 'other_credit_amount') {
        // BUG-3 full fix: move paired other_credit_desc alongside other_credit_amount
        const sourceDesc = extraData.otherCreditDesc ?? (dailyMatrixRef.current[sourceDescKey] || '');
        dailyMatrixRef.current[sourceDescKey] = '';
        dailyMatrixRef.current[targetDescKey] = sourceDesc;
        hasChanges = true;
      }

      if (hasChanges) {
        setDailyMatrix({ ...dailyMatrixRef.current });
        setMatrixVersion(v => v + 1);

        // Delta sync (FIX-31): Enqueue relocated cell updates (authenticated only)
        if (isAuthenticated) {
          const lid = activeLedgerId || currentUserId;
          enqueueDelta({
            op: 'upsert_matrix_cell',
            ledgerId: lid,
            key: sourceKey,
            numValue: 0,
            strValue: null
          });
          enqueueDelta({
            op: 'upsert_matrix_cell',
            ledgerId: lid,
            key: targetKey,
            numValue: cleanValue,
            strValue: null
          });
          if (sourceDescKey) {
            enqueueDelta({
              op: 'upsert_matrix_cell',
              ledgerId: lid,
              key: sourceDescKey,
              numValue: null,
              strValue: ''
            });
          }
          if (targetDescKey) {
            const sourceDescVal = field === 'other_amount'
              ? (extraData.otherDesc ?? (dailyMatrixRef.current[sourceDescKey] || ''))
              : (extraData.otherCreditDesc ?? (dailyMatrixRef.current[sourceDescKey] || ''));
            enqueueDelta({
              op: 'upsert_matrix_cell',
              ledgerId: lid,
              key: targetDescKey,
              numValue: null,
              strValue: sourceDescVal
            });
          }
        }
      }
    } catch (err) {
      // Optimistic state rollback upon failure
      dailyMatrixRef.current[sourceKey] = prevSourceValue;
      dailyMatrixRef.current[targetKey] = prevTargetValue;
      if (sourceDescKey && prevSourceDesc !== undefined) dailyMatrixRef.current[sourceDescKey] = prevSourceDesc;
      if (targetDescKey && prevTargetDesc !== undefined) dailyMatrixRef.current[targetDescKey] = prevTargetDesc;
      setDailyMatrix({ ...dailyMatrixRef.current });
      setMatrixVersion(v => v + 1);
      console.error('Failed to move matrix cell, rolled back state:', err);
      throw err;
    }
  }, [ledgerRole, ledgerPermissions, activeLedgerId, currentUserId, isAuthenticated]);

  // Calculates true running balance from start date to target date using matrix simulation rules
  const getCalculatedBalanceAsOf = useCallback((accountId, targetDateObj) => {
    return calculateRunningBalanceAsOf({
      targetAccountId: accountId,
      targetDate: targetDateObj,
      metadataState: metadataStateRef.current,
      dailyMatrix: dailyMatrixRef.current,
      transactions: transactionsRef.current,
      lineItems: lineItemsRef.current,
      detailed: true
    });
  }, []);

  const getTotalCashOnHand = useCallback((accountsOverride, asOfDate) => {
    const accounts = accountsOverride || metadataState.accounts || [];
    const targetDate = asOfDate || new Date();
    return round2(accounts.reduce((sum, acc) => {
      const balObj = getCalculatedBalanceAsOf(acc.id, targetDate);
      return sum + (balObj?.totalEnd ?? parseMoney(acc.startingBalance, 0));
    }, 0));
  }, [metadataState.accounts, getCalculatedBalanceAsOf]);

  const getTotalMonthEndCashOnHand = useCallback((accountsOverride, targetDate) => {
    const accounts = accountsOverride || metadataState.accounts || [];
    const baseDate = targetDate || new Date();
    const endOfMonthDate = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 0);
    return round2(accounts.reduce((sum, acc) => {
      const balObj = getCalculatedBalanceAsOf(acc.id, endOfMonthDate);
      return sum + (balObj?.totalEnd ?? parseMoney(acc.startingBalance, 0));
    }, 0));
  }, [metadataState.accounts, getCalculatedBalanceAsOf]);

  const stateValue = useMemo(() => ({
    budget: budgetForUI,
    lineItems,
    transactions,
    matrixVersion,
    syncPasscode,
    isSyncUnlocked,
    syncConflict,
    cloudVersion,
    isCloudSyncing: isCloudSyncing || isReconciling,
    cloudSyncError,
    lastSyncedAt,
    isAutoPushPending,
    activeLedgerId,
    ledgerRole,
    ledgerPermissions,
    isReadOnly,
    availableLedgers,
    isShareModalOpen
  }), [
    budgetForUI, lineItems, transactions, matrixVersion, syncPasscode,
    isSyncUnlocked, syncConflict, cloudVersion, isCloudSyncing, isReconciling, cloudSyncError,
    lastSyncedAt, isAutoPushPending, activeLedgerId, ledgerRole,
    ledgerPermissions, isReadOnly, availableLedgers, isShareModalOpen
  ]);

  const actionsValue = useMemo(() => ({
    matrixVersion,
    getDailyMatrix,
    getDailyMatrixCell,
    updateDailyMatrixCell,
    updateDailyMatrixCells,
    moveDailyMatrixCell,
    upsertLineItem,
    getLineItem,
    getActualAmount,
    getEffectiveAmount,
    getBillMonthStatus,
    getTotalActualExpenses,
    getAccountActualExpenses,
    getAccountDerivedBalance,
    getAccountProjectedEndBalance,
    getAccountActualEndBalance,
    getCalculatedBalanceAsOf,
    getTotalCashOnHand,
    getTotalMonthEndCashOnHand,
    loadDemoPreset,
    resetToDefaults,
    clearAllData,
    clearAccountTransactions,
    importSpreadsheetSelective,
    exportBackupJson,
    exportBackupJsonEncrypted,
    restoreFromBackup,
    pushCloudBackup,
    retryCloudSync,
    hydrateLastSyncedAt,
    pullCloudRestore,
    setSyncPasscode,
    setIsSyncUnlocked,
    setSyncConflict,
    resolveConflictKeepLocal,
    resolveConflictUseCloud,
    clearFutureMatrixCredits,
    pruneGhostMatrixDayKeys,
    switchLedger,
    fetchLedgerAccess,
    fetchAvailableLedgers,
    setIsShareModalOpen,
    setActiveLedgerId
  }), [
    getDailyMatrix,
    getDailyMatrixCell,
    updateDailyMatrixCell,
    updateDailyMatrixCells,
    moveDailyMatrixCell,
    upsertLineItem,
    getLineItem,
    getActualAmount,
    getEffectiveAmount,
    getBillMonthStatus,
    getTotalActualExpenses,
    getAccountActualExpenses,
    getAccountDerivedBalance,
    getAccountProjectedEndBalance,
    getAccountActualEndBalance,
    getCalculatedBalanceAsOf,
    getTotalCashOnHand,
    getTotalMonthEndCashOnHand,
    loadDemoPreset,
    resetToDefaults,
    clearAllData,
    clearAccountTransactions,
    clearFutureMatrixCredits,
    pruneGhostMatrixDayKeys,
    importSpreadsheetSelective,
    exportBackupJson,
    exportBackupJsonEncrypted,
    restoreFromBackup,
    pushCloudBackup,
    retryCloudSync,
    hydrateLastSyncedAt,
    pullCloudRestore,
    setSyncPasscode,
    setIsSyncUnlocked,
    setSyncConflict,
    resolveConflictKeepLocal,
    resolveConflictUseCloud,
    switchLedger,
    fetchLedgerAccess,
    fetchAvailableLedgers,
    setIsShareModalOpen,
    setActiveLedgerId,
    matrixVersion
  ]);

  const contextValue = useMemo(() => ({
    ...stateValue,
    ...actionsValue
  }), [stateValue, actionsValue]);

  return (
    <LedgerDataDispatchContext.Provider value={actionsValue}>
      <LedgerDataStateContext.Provider value={stateValue}>
        <LedgerDataContext.Provider value={contextValue}>
          {children}
          {/* CRIT-002: Legacy Budget Migration Confirmation Dialog */}
          {showMigrationConfirm && pendingMigrationUserId && (
            <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
              <div className="w-full max-w-md p-6 rounded-2xl glass-card border border-amber-600/60 bg-gradient-to-br from-slate-900 via-slate-900 to-amber-950/30 text-slate-100 shadow-2xl space-y-5">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-xl bg-amber-500/20 text-amber-400 border border-amber-500/30">
                    <AlertTriangle className="w-6 h-6" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-slate-100">Migrate Legacy Budget Data?</h3>
                    <p className="text-xs text-slate-400">
                      Found existing budget data from a previous version. Import it for this user?
                    </p>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-slate-800/80 border border-slate-700/60 space-y-1 text-xs">
                  <div className="text-slate-400 text-[11px] font-semibold uppercase tracking-wider">What This Does</div>
                  <p className="text-slate-300 leading-relaxed">
                    Copies your existing local budget (accounts, bills, earners, ledger) into the new user-scoped storage for <strong>{pendingMigrationUserId}</strong>. This is a one-time migration that only happens when a user record is empty.
                  </p>
                </div>

                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      setShowMigrationConfirm(false);
                      setPendingMigrationUserId(null);
                    }}
                    className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold border border-slate-700 transition-all cursor-pointer"
                  >
                    Skip (Start Fresh)
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const migrated = await migrateLegacyBudgetToUser(pendingMigrationUserId);
                        logSync('USER_MIGRATION', 'User confirmed legacy budget migration', { userId: pendingMigrationUserId, migrated });
                        if (migrated) {
                          const refreshed = await getBudgetData(pendingMigrationUserId);
                          if (refreshed && typeof refreshed === 'object') {
                            await restoreFromBackup(refreshed);
                          }
                        }
                      } catch (err) {
                        console.warn('Legacy budget migration failed:', err?.message || err);
                      } finally {
                        setShowMigrationConfirm(false);
                        setPendingMigrationUserId(null);
                      }
                    }}
                    className="px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold transition-all shadow-md cursor-pointer"
                  >
                    Migrate My Data
                  </button>
                </div>
              </div>
            </div>
          )}

          {syncConflict && (
            <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
              <div className="w-full max-w-lg p-6 rounded-2xl glass-card border border-amber-600/60 bg-gradient-to-br from-slate-900 via-slate-900 to-amber-950/30 text-slate-100 shadow-2xl space-y-5">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-xl bg-amber-500/20 text-amber-400 border border-amber-500/30">
                    <AlertTriangle className="w-6 h-6" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-slate-100">Budget Sync Conflict</h3>
                    <p className="text-xs text-slate-400">
                      Your budget changed on another device. Keep local or use cloud?
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="p-3 rounded-xl bg-slate-800/80 border border-slate-700/60 space-y-1">
                    <div className="text-slate-400 text-[11px] font-semibold uppercase tracking-wider">Local Changes</div>
                    <div className="font-mono text-slate-200">
                      {syncConflict.localTimestamp ? new Date(syncConflict.localTimestamp).toLocaleString() : 'Recent offline'}
                    </div>
                    <p className="text-[10px] text-slate-400">Current device edits</p>
                  </div>
                  <div className="p-3 rounded-xl bg-purple-950/40 border border-purple-800/60 space-y-1">
                    <div className="text-purple-300 text-[11px] font-semibold uppercase tracking-wider">Cloud Version</div>
                    <div className="font-mono text-slate-200">
                      {syncConflict.serverVersion ? new Date(syncConflict.serverVersion).toLocaleString() : 'Remote update'}
                    </div>
                    <p className="text-[10px] text-slate-400">Changed on another device</p>
                  </div>
                </div>

                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={resolveConflictKeepLocal}
                    className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold border border-slate-700 transition-all cursor-pointer"
                  >
                    Keep Local (Overwrite Cloud)
                  </button>
                  <button
                    type="button"
                    onClick={resolveConflictUseCloud}
                    className="px-4 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold transition-all shadow-md cursor-pointer"
                  >
                    Use Cloud (Overwrite Local)
                  </button>
                </div>
              </div>
            </div>
          )}
        </LedgerDataContext.Provider>
      </LedgerDataStateContext.Provider>
    </LedgerDataDispatchContext.Provider>
  );
}

export function useLedgerData() {
  const ctx = useContext(LedgerDataContext);
  if (!ctx) {
    throw new Error('useLedgerData must be used within a LedgerDataProvider');
  }
  return ctx;
}

export function useLedgerDataState() {
  const ctx = useContext(LedgerDataStateContext);
  if (!ctx) {
    throw new Error('useLedgerDataState must be used within a LedgerDataProvider');
  }
  return ctx;
}

export function useLedgerDataDispatch() {
  const ctx = useContext(LedgerDataDispatchContext);
  if (!ctx) {
    throw new Error('useLedgerDataDispatch must be used within a LedgerDataProvider');
  }
  return ctx;
}

