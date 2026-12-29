// @ts-nocheck
import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { initialBudgetData, DEFAULT_DASHBOARD_WIDGETS } from '../initialData';
import { useAuth } from './AuthContext';
import { 
  isPersonDepositDay, 
  getPersonDepositAmountForAccount, 
  getPersonExtraSavingsDepositAmountForAccount, 
  getAccountSaveExtraPersonPortion, 
  getNextBillDueDate, 
  getPersonBillMonthlyPortionForAccount, 
  getPersonBillPerPaycheckPortionForAccount,
  getAnnualAmount,
  getMonthlyAmount,
  getAmountPerPaycheck,
  calculateDashboardTotalsForContributor,
  generatePaycheckTransactions
} from '../utils/paydayUtils';
import { getApiUrl } from '../utils/api';
import { round2, parseMoney } from '../utils/formatters';
import { getBudgetData, getCurrentUserId, saveBudgetData } from '../utils/indexedDB';
import { runBudgetMigrations, CURRENT_BUDGET_SCHEMA_VERSION, pruneInvalidMatrixDayKeys } from '../migrations/budgetMigrations';
import { ALLOWED_BUDGET_KEYS } from '../utils/budgetSchema.js';
import { 
  getDebugEnabled, 
  setDebugEnabled, 
  getCategoryStates, 
  setCategoryEnabled, 
  setAllCategories, 
  resetCategoryDefaults, 
  subscribeToDebugLogs, 
  logDebug, 
  logInfo,
  logLedger,
  logMatrix,
  logTransaction,
  logState
} from '../utils/logger';

export const BudgetMetadataContext = createContext(null);
export const BudgetMetadataStateContext = createContext(null);
export const BudgetMetadataDispatchContext = createContext(null);

const STORAGE_KEY = 'personal_budget_app_data_v1';

function healDailyMatrix(matrix) {
  return (matrix && typeof matrix === 'object') ? { ...matrix } : {};
}

// Migrates legacy amount/frequency goals to the new per-paycheck flat model and maps to real account IDs
function migrateFundingGoals(goals, people, accounts) {
  const accList = Array.isArray(accounts) ? accounts : [];
  const goalList = Array.isArray(goals) ? goals : [];

  return goalList.map(g => {
    let amountPerPay = g.amountPerPay;
    if (amountPerPay === undefined) {
      const person = (people || []).find(p => p.id === g.contributorId);
      amountPerPay = getAmountPerPaycheck(g.amount, g.frequency, person?.payFrequency);
    }
    
    // P2: Removed hardcoded self-heal corrections that silently mutated stored goal amounts.
    // Stored amountPerPay values are preserved exactly as-is.
    // See docs/incident/DIAGNOSIS.md C5 for the proposed versioned migration plan.

    // Remap accountId if it points to a preset ID and a real matching account exists
    let targetAccountId = g.accountId;
    if (accList.length > 0) {
      const directMatch = accList.find(a => a.id === targetAccountId);
      if (!directMatch) {
        let nameMatch = null;
        if (targetAccountId.includes('mortgage') || targetAccountId === 'acc-mortgage-checking') {
          nameMatch = accList.find(a => a.name && a.name.toLowerCase().includes('mortgage'));
        } else if (targetAccountId.includes('hoa') || targetAccountId === 'acc-hoa-savings') {
          nameMatch = accList.find(a => a.name && a.name.toLowerCase().includes('hoa'));
        } else if (targetAccountId.includes('bills') || targetAccountId === 'acc-bills-checking') {
          nameMatch = accList.find(a => a.name && a.name.toLowerCase().includes('bills'));
        }
        if (nameMatch) {
          targetAccountId = nameMatch.id;
        }
      }
    }

    const migrated = {
      ...g,
      accountId: targetAccountId,
      amountPerPay: round2(amountPerPay)
    };
    delete migrated.amount;
    delete migrated.frequency;
    return migrated;
  });
}

export function BudgetMetadataProvider({ children }) {
  const { isAuthenticated, user, isLoading: isAuthLoading } = useAuth();
  const [selectedPersonId, setSelectedPersonId] = useState(() => {
    try { return localStorage.getItem('trekledger_selected_person_id') || 'all'; }
    catch { return 'all'; }
  });

  const [metadataState, setMetadataState] = useState({
    accounts: initialBudgetData.accounts || [],
    people: initialBudgetData.people || [],
    bills: initialBudgetData.bills || [],
    loans: initialBudgetData.loans || [],
    fundingGoals: initialBudgetData.fundingGoals || [],
    dashboardWidgets: initialBudgetData.dashboardWidgets || DEFAULT_DASHBOARD_WIDGETS,
    theme: initialBudgetData.theme || 'dark',
    hideDashboardHeader: Boolean(initialBudgetData.hideDashboardHeader)
  });

  const [initialLedgerSeed, setInitialLedgerSeed] = useState({
    dailyMatrix: initialBudgetData.dailyMatrix || {},
    lineItems: initialBudgetData.lineItems || [],
    transactions: initialBudgetData.transactions || []
  });

  const [isDbLoaded, setIsDbLoaded] = useState(false);
  const [needsCloudInit, setNeedsCloudInit] = useState(false);
  const [loadedForUserId, setLoadedForUserId] = useState(null);
  const [dbLoadError, setDbLoadError] = useState(null);
  const [dbLoadAttempt, setDbLoadAttempt] = useState(0);
  const [didMigrateOnLoad, setDidMigrateOnLoad] = useState(false);
  const clearDidMigrateOnLoad = useCallback(() => setDidMigrateOnLoad(false), []);
  const [saveError, setSaveError] = useState(null);
  const retryDbLoad = useCallback(() => {
    setDbLoadError(null);
    setSaveError(null);
    setNeedsCloudInit(false);
    setLoadedForUserId(null);
    setDidMigrateOnLoad(false);
    setIsDbLoaded(false);
    setDbLoadAttempt(a => a + 1);
  }, []);
  // FIX-04: Track the IndexedDB key used for the successful load so saves always
  // go to the same slot, even if auth state changes mid-session.
  const loadedRecordKeyRef = useRef(null);

  // Shared Ledger RBAC Access State
  const [ledgerRole, setLedgerRole] = useState('owner');
  const [ledgerPermissions, setLedgerPermissions] = useState({
    read: true,
    edit: true,
    manageShares: true,
    isOwner: true,
    role: 'owner'
  });
  const isReadOnly = ledgerRole === 'viewer' || (ledgerPermissions && !ledgerPermissions.edit);

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState('accounts');

  // Debug Logging State & Real-time Subscription
  const [isDebugMode, setIsDebugModeState] = useState(() => getDebugEnabled());
  const [categoryStates, setCategoryStatesState] = useState(() => getCategoryStates());
  const [debugLogs, setDebugLogs] = useState([]);

  useEffect(() => {
    const unsubscribe = subscribeToDebugLogs((event) => {
      if (event.type === 'STATUS_CHANGE') {
        setIsDebugModeState(event.isDebugEnabled);
        if (event.categoryStates) setCategoryStatesState(event.categoryStates);
      } else if (event.type === 'CATEGORIES_CHANGE') {
        if (event.categoryStates) setCategoryStatesState(event.categoryStates);
      } else if (event.type === 'LOG_ENTRY') {
        setDebugLogs(prev => [event.entry, ...prev].slice(0, 500));
      }
    });
    return unsubscribe;
  }, []);

  const setDebugMode = useCallback((enabled) => {
    const boolVal = Boolean(enabled);
    setDebugEnabled(boolVal);
    setIsDebugModeState(boolVal);
    if (boolVal) {
      logInfo('SYSTEM', 'Verbose debug mode activated');
    }
  }, []);

  const toggleCategory = useCallback((catKey, enabled) => {
    setCategoryEnabled(catKey, enabled);
  }, []);

  const enableAllCategories = useCallback(() => {
    setAllCategories(true);
  }, []);

  const disableAllCategories = useCallback(() => {
    setAllCategories(false);
  }, []);

  const resetCategories = useCallback(() => {
    resetCategoryDefaults();
  }, []);

  const clearDebugLogs = useCallback(() => {
    setDebugLogs([]);
  }, []);

  const addDebugLog = useCallback((category, message, payload, level) => {
    logDebug(category, message, payload, level);
  }, []);

  const metadataStateRef = useRef(metadataState);
  metadataStateRef.current = metadataState;

  useEffect(() => {
    try { localStorage.removeItem('trekledger_active_view'); }
    catch { /* ignore */ }
  }, []);

  useEffect(() => {
    try { localStorage.setItem('trekledger_selected_person_id', selectedPersonId); }
    catch { /* ignore */ }
  }, [selectedPersonId]);

  // Handle user logout and clear stale metadata state
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleLogout = () => {
      setMetadataState({
        schemaVersion: CURRENT_BUDGET_SCHEMA_VERSION,
        accounts: initialBudgetData.accounts || [],
        people: initialBudgetData.people || [],
        bills: initialBudgetData.bills || [],
        loans: initialBudgetData.loans || [],
        fundingGoals: initialBudgetData.fundingGoals || [],
        dashboardWidgets: initialBudgetData.dashboardWidgets || DEFAULT_DASHBOARD_WIDGETS,
        theme: initialBudgetData.theme || 'dark',
        hideDashboardHeader: Boolean(initialBudgetData.hideDashboardHeader)
      });
      setInitialLedgerSeed({
        dailyMatrix: initialBudgetData.dailyMatrix || {},
        lineItems: initialBudgetData.lineItems || [],
        transactions: initialBudgetData.transactions || []
      });
      setSaveError(null);
      setLastCloudSyncTime(null);
      setDbLoadError(null);
      setNeedsCloudInit(false);
      setLoadedForUserId(null);
      setIsDbLoaded(false);
      loadedRecordKeyRef.current = null;
    };
    window.addEventListener('techtrek:user-logout', handleLogout);
    return () => window.removeEventListener('techtrek:user-logout', handleLogout);
  }, []);

  // Load initial data from IndexedDB or legacy localStorage
  // FIX-04: Do not run until AuthContext has resolved (isAuthLoading === false).
  // If authenticated, require user.id - never fall back to the legacy key.
  useEffect(() => {
    if (isAuthLoading) return; // Wait for /api/auth/me to complete
    if (isAuthenticated && user && user.emailVerified === false) {
      // P0.1 / P1-Entry 1: Reset pre-login anonymous ready state while unverified so
      // emailVerified: false -> true never races reconcile against stale isDbLoaded=true.
      setIsDbLoaded(false);
      setNeedsCloudInit(false);
      setDbLoadError(null);
      setLoadedForUserId(null);
      return;
    }

    async function initLocalStorageOrIndexedDB() {
      setIsDbLoaded(false);
      setNeedsCloudInit(false);
      let userId = null;
      try {
        // FIX-04: For authenticated users, require a real user.id.
        // Never use the legacy anonymous key for a signed-in user.
        if (isAuthenticated) {
          if (!user?.id) {
            // Auth resolved but user.id is missing - do not load or mark ready.
            setDbLoadError('Authenticated user id is missing. Please sign out and sign in again.');
            return;
          }
          userId = user.id;
        } else {
          // Unauthenticated: use session cookie fallback (anonymous / offline mode)
          userId = getCurrentUserId();
        }

        // CRIT-002: Use user-scoped record key if user is authenticated
        const activeLid = (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('finance_active_ledger_id')) || null;
        const storedRaw = await getBudgetData(userId, activeLid);
        if (storedRaw && typeof storedRaw === 'object') {
          // Record found - track the exact key so saves always go here.
          loadedRecordKeyRef.current = userId;
          setDbLoadError(null);
          const { budget: stored, wasMigrated } = runBudgetMigrations(storedRaw);
          if (wasMigrated) {
            setDidMigrateOnLoad(true);
            try {
              const dirtyKey = userId ? `tt_budget_last_modified:${userId}` : 'tt_budget_last_modified';
              localStorage.setItem(dirtyKey, String(Date.now()));
            } catch {}
            saveBudgetData(stored, userId, activeLid).catch(err => {
              console.warn('Migration save failed:', err);
              setSaveError('Migration save failed.');
            });
          } else {
            setDidMigrateOnLoad(false);
          }

          setMetadataState({
            schemaVersion: stored.schemaVersion || CURRENT_BUDGET_SCHEMA_VERSION,
            accounts: Array.isArray(stored.accounts) ? stored.accounts : initialBudgetData.accounts,
            people: Array.isArray(stored.people) ? stored.people : initialBudgetData.people,
            bills: Array.isArray(stored.bills) ? stored.bills.map(b => {
              const raw = b.bankMatchNames !== undefined ? b.bankMatchNames : (b.matchingKey || b.matching_key || '');
              const amt = parseMoney(b.amount, 0);
              return { ...b, amount: amt, matchingKey: b.matchingKey ?? raw, bankMatchNames: b.bankMatchNames ?? raw };
            }) : initialBudgetData.bills,
            loans: Array.isArray(stored.loans) ? stored.loans : initialBudgetData.loans,
            fundingGoals: migrateFundingGoals(
              Array.isArray(stored.fundingGoals) ? stored.fundingGoals : (initialBudgetData.fundingGoals || []),
              Array.isArray(stored.people) ? stored.people : initialBudgetData.people,
              Array.isArray(stored.accounts) ? stored.accounts : initialBudgetData.accounts
            ),
            dashboardWidgets: Array.isArray(stored.dashboardWidgets)
              ? (() => {
                  const existingIds = new Set(stored.dashboardWidgets.map(w => w.id));
                  const missing = DEFAULT_DASHBOARD_WIDGETS.filter(w => !existingIds.has(w.id));
                  return [...stored.dashboardWidgets, ...missing];
                })()
              : DEFAULT_DASHBOARD_WIDGETS,
            theme: stored.theme || 'dark',
            hideDashboardHeader: Boolean(stored.hideDashboardHeader)
          });

          setInitialLedgerSeed({
            dailyMatrix: (stored.dailyMatrix && typeof stored.dailyMatrix === 'object') ? healDailyMatrix(stored.dailyMatrix) : {},
            lineItems: Array.isArray(stored.lineItems) ? stored.lineItems : [],
            transactions: Array.isArray(stored.transactions) ? stored.transactions : []
          });
          setNeedsCloudInit(false);
          setLoadedForUserId(userId || 'anon');
          setIsDbLoaded(true);
        } else if (isAuthenticated) {
          // P1-Entry 1 / FIX-04: Authenticated user has no local IndexedDB record yet
          // (fresh browser profile or cleared browser data). Keep isDbLoaded=false so
          // blank defaults are never saved over a remote backup, and defer error surfacing
          // until LedgerDataContext checks Cloud Vault (GET /api/sync/restore).
          setDbLoadError(null);
          setNeedsCloudInit(true);
          setLoadedForUserId(userId);
        } else {
          // Unauthenticated: check for legacy localStorage data
          const legacy = localStorage.getItem(STORAGE_KEY);
          if (legacy) {
            const parsedRaw = JSON.parse(legacy);
            if (parsedRaw && typeof parsedRaw === 'object') {
              const { budget: parsed } = runBudgetMigrations(parsedRaw);
              setMetadataState({
                schemaVersion: parsed.schemaVersion || CURRENT_BUDGET_SCHEMA_VERSION,
                accounts: Array.isArray(parsed.accounts) ? parsed.accounts : initialBudgetData.accounts,
                people: Array.isArray(parsed.people) ? parsed.people : initialBudgetData.people,
                bills: Array.isArray(parsed.bills) ? parsed.bills.map(b => {
                  const raw = b.bankMatchNames !== undefined ? b.bankMatchNames : (b.matchingKey || b.matching_key || '');
                  const amt = parseMoney(b.amount, 0);
                  return { ...b, amount: amt, matchingKey: b.matchingKey ?? raw, bankMatchNames: b.bankMatchNames ?? raw };
                }) : initialBudgetData.bills,
                loans: Array.isArray(parsed.loans) ? parsed.loans : initialBudgetData.loans,
                fundingGoals: migrateFundingGoals(
                  Array.isArray(parsed.fundingGoals) ? parsed.fundingGoals : (initialBudgetData.fundingGoals || []),
                  Array.isArray(parsed.people) ? parsed.people : initialBudgetData.people,
                  Array.isArray(parsed.accounts) ? parsed.accounts : initialBudgetData.accounts
                ),
                dashboardWidgets: Array.isArray(parsed.dashboardWidgets)
                  ? parsed.dashboardWidgets
                  : DEFAULT_DASHBOARD_WIDGETS,
                theme: parsed.theme || 'dark',
                hideDashboardHeader: Boolean(parsed.hideDashboardHeader)
              });

              setInitialLedgerSeed({
                dailyMatrix: (parsed.dailyMatrix && typeof parsed.dailyMatrix === 'object') ? healDailyMatrix(parsed.dailyMatrix) : {},
                lineItems: Array.isArray(parsed.lineItems) ? parsed.lineItems : [],
                transactions: Array.isArray(parsed.transactions) ? parsed.transactions : []
              });
              localStorage.removeItem(STORAGE_KEY);
              setLoadedForUserId(userId || 'anon');
              setIsDbLoaded(true);
            }
          } else {
            // Fresh state for unauthenticated user with no stored data
            loadedRecordKeyRef.current = userId;
            setMetadataState({
              schemaVersion: CURRENT_BUDGET_SCHEMA_VERSION,
              accounts: initialBudgetData.accounts || [],
              people: initialBudgetData.people || [],
              bills: initialBudgetData.bills || [],
              loans: initialBudgetData.loans || [],
              fundingGoals: initialBudgetData.fundingGoals || [],
              dashboardWidgets: initialBudgetData.dashboardWidgets || DEFAULT_DASHBOARD_WIDGETS,
              theme: initialBudgetData.theme || 'dark',
              hideDashboardHeader: Boolean(initialBudgetData.hideDashboardHeader)
            });
            setInitialLedgerSeed({
              dailyMatrix: initialBudgetData.dailyMatrix || {},
              lineItems: initialBudgetData.lineItems || [],
              transactions: initialBudgetData.transactions || []
            });
            setLoadedForUserId(userId || 'anon');
            setIsDbLoaded(true);
          }
        }
      } catch (err) {
        console.error('Failed to load metadata from IndexedDB:', err);
        setSaveError('Failed to load budget metadata from local database.');
        setNeedsCloudInit(false);
        setLoadedForUserId(userId || null);
        setDbLoadError(
          'Your local budget database failed to open or could not be read. ' +
          'You can retry loading, restore your latest backup from Cloud Vault, or export diagnostics.'
        );
        // Do not set isDbLoaded=true on error - prevents blank save overwriting real data.
      }
    }

    initLocalStorageOrIndexedDB();
  }, [isAuthLoading, isAuthenticated, user?.id, user?.emailVerified, setSaveError, dbLoadAttempt]);

  // Auto Cloud Backup State & Control (default true for authenticated seamless sync)
  const [isAutoCloudBackupEnabled, setIsAutoCloudBackupEnabled] = useState(() => {
    try {
      const stored = localStorage.getItem('cf_auto_backup_enabled');
      return stored === null ? true : stored === 'true';
    } catch {
      return true;
    }
  });

  // Sync on Load State & Control (default true for authenticated multi-device sync)
  const [isSyncOnLoadEnabled, setIsSyncOnLoadEnabled] = useState(() => {
    try {
      const stored = localStorage.getItem('cf_sync_on_load_enabled');
      return stored === null ? true : stored === 'true';
    } catch {
      return true;
    }
  });

  const [lastCloudSyncTime, setLastCloudSyncTime] = useState(null);

  const toggleAutoCloudBackup = useCallback((enableBool) => {
    const val = Boolean(enableBool);
    try { localStorage.setItem('cf_auto_backup_enabled', String(val)); }
    catch {}
    setIsAutoCloudBackupEnabled(val);
  }, []);

  const toggleSyncOnLoad = useCallback((enableBool) => {
    const val = Boolean(enableBool);
    try { localStorage.setItem('cf_sync_on_load_enabled', String(val)); }
    catch {}
    setIsSyncOnLoadEnabled(val);
  }, []);

  // Account Operations
  const addAccount = useCallback((accountData) => {
    if (isReadOnly) return null;
    const newAcc = {
      id: accountData.id || `acc-${Date.now()}`,
      name: accountData.name || 'New Account',
      type: accountData.type || 'checking',
      startingBalance: round2(accountData.startingBalance, 0),
      extraStartingBalance: round2(accountData.extraStartingBalance, 0),
      saveExtraMonthly: parseMoney(accountData.saveExtraMonthly, 0),
      enableExtraSavings: accountData.enableExtraSavings ?? true,
      color: accountData.color || 'blue',
      notes: accountData.notes || '',
      ledgerMode: accountData.ledgerMode || (accountData.importedLedgerRows && Object.keys(accountData.importedLedgerRows).length > 0 ? 'import' : 'manual'),
      importedLedgerRows: accountData.importedLedgerRows || {},
      ...(accountData.interestSettings ? { interestSettings: accountData.interestSettings } : {})
    };
    logLedger('ADD_ACCOUNT', `Added new account: "${newAcc.name}" (${newAcc.type})`, { account: newAcc });
    setMetadataState(prev => ({
      ...prev,
      accounts: [...prev.accounts, newAcc]
    }));
    return newAcc;
  }, [isReadOnly]);

  const updateAccount = useCallback((id, updatedData) => {
    if (isReadOnly) return;
    logLedger('UPDATE_ACCOUNT', `Updated account: ${id}`, { id, updatedData });
    setMetadataState(prev => ({
      ...prev,
      accounts: prev.accounts.map(acc => acc.id === id ? { ...acc, ...updatedData } : acc)
    }));
  }, [isReadOnly]);

  const deleteAccount = useCallback((id) => {
    if (isReadOnly) return;
    logLedger('DELETE_ACCOUNT', `Deleted account: ${id}`, { id });
    setMetadataState(prev => ({
      ...prev,
      accounts: prev.accounts.filter(acc => acc.id !== id),
      bills: prev.bills.map(b => b.accountId === id ? { ...b, accountId: prev.accounts.find(a => a.id !== id)?.id || '' } : b),
      fundingGoals: (prev.fundingGoals || []).filter(g => g.accountId !== id),
      loans: (prev.loans || []).map(l => l.accountId === id ? { ...l, accountId: '' } : l),
      saveExtraSplits: (() => {
        const next = { ...(prev.saveExtraSplits || {}) };
        delete next[id];
        return next;
      })(),
      overflowSplits: (() => {
        const next = { ...(prev.overflowSplits || {}) };
        delete next[id];
        return next;
      })()
    }));
  }, [isReadOnly]);

  // Person Operations
  const addPerson = useCallback((personData) => {
    if (isReadOnly) return null;
    const newPersonId = `person-${Date.now()}`;
    const newPerson = {
      id: newPersonId,
      name: personData.name || 'New Person',
      role: personData.role || 'Member',
      payFrequency: personData.payFrequency || 'bi-weekly',
      payDay1: personData.payDay1 || 15,
      payDay2: personData.payDay2 || 'last',
      payOffsetDays: personData.payOffsetDays ?? 0,
      anchorDate: personData.anchorDate || '',
      payWeekday: personData.payWeekday ?? 5,
      businessDayAdjustment: personData.businessDayAdjustment || 'none',
      postingOffsetBusinessDays: parseInt(personData.postingOffsetBusinessDays, 10) || 0,
      isActive: personData.isActive !== false,
      accountAllocations: personData.accountAllocations || {},
      grossPerPay: parseMoney(personData.grossPerPay, 0),
      netPerPay: parseMoney(personData.netPerPay, 0),
      color: personData.color || 'purple'
    };
    logMatrix('ADD_EARNER', `Added earner: "${newPerson.name}" (${newPerson.payFrequency})`, { person: newPerson });
    setMetadataState(prev => ({
      ...prev,
      people: [...prev.people, newPerson],
      bills: prev.bills.map(b => ({
        ...b,
        splits: { ...b.splits, [newPersonId]: 0 }
      }))
    }));
    return newPerson;
  }, [isReadOnly]);

  const updatePerson = useCallback((id, updatedData) => {
    if (isReadOnly) return;
    logMatrix('UPDATE_EARNER', `Updated earner: ${id}`, { id, updatedData });
    setMetadataState(prev => ({
      ...prev,
      people: prev.people.map(p => p.id === id ? { ...p, ...updatedData } : p)
    }));
  }, [isReadOnly]);

  const deletePerson = useCallback((id) => {
    if (isReadOnly) return;
    logMatrix('DELETE_EARNER', `Deleted earner: ${id}`, { id });
    setMetadataState(prev => ({
      ...prev,
      people: prev.people.filter(p => p.id !== id),
      bills: prev.bills.map(b => {
        const newSplits = { ...b.splits };
        delete newSplits[id];
        return { ...b, splits: newSplits };
      }),
      fundingGoals: (prev.fundingGoals || []).filter(g => g.contributorId !== id),
      saveExtraSplits: (() => {
        const next = {};
        for (const [accId, splits] of Object.entries(prev.saveExtraSplits || {})) {
          const s = { ...splits };
          delete s[id];
          next[accId] = s;
        }
        return next;
      })(),
      overflowSplits: (() => {
        const next = {};
        for (const [accId, splits] of Object.entries(prev.overflowSplits || {})) {
          const s = { ...splits };
          delete s[id];
          next[accId] = s;
        }
        return next;
      })()
    }));
  }, [isReadOnly]);

  // Bill Operations
  const addBill = useCallback((billData) => {
    if (isReadOnly) return null;
    setMetadataState(prev => {
      const count = prev.people.length || 1;
      const initialSplits = {};
      prev.people.forEach(p => {
        initialSplits[p.id] = Math.round(100 / count);
      });

      const defaultDueMonths = billData.dueMonths || (
        billData.dueMonth ? [parseInt(billData.dueMonth)] :
        billData.period === 'Annual' ? [1] :
        billData.period === 'Semi-Annual' ? [1, 7] :
        billData.period === 'Quarterly' ? [1, 4, 7, 10] :
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
      );

      const rawMatch = billData.bankMatchNames !== undefined ? billData.bankMatchNames : (billData.matchingKey || billData.matching_key || '');

      const newBill = {
        id: `bill-${Date.now()}`,
        name: billData.name || 'New Bill',
        amount: parseMoney(billData.amount, 0),
        period: billData.period || 'Monthly',
        accountId: billData.accountId || prev.accounts[0]?.id || '',
        dueDay: parseInt(billData.dueDay) || 1,
        dueMonths: defaultDueMonths,
        paymentSource: billData.paymentSource || 'Auto Pay',
        notes: billData.notes || '',
        matchingKey: rawMatch,
        bankMatchNames: rawMatch,
        splits: billData.splits || initialSplits
      };

      logMatrix('ADD_BILL', `Added bill: "${newBill.name}" ($${newBill.amount}, Due: Day ${newBill.dueDay})`, { bill: newBill });

      return {
        ...prev,
        bills: [...prev.bills, newBill]
      };
    });
  }, [isReadOnly]);

  const updateBill = useCallback((id, updatedData) => {
    if (isReadOnly) return;
    if (updatedData.accountId) {
      logTransaction('REASSIGN_BILL_ACCOUNT', `Reassigned bill ${id} to account ${updatedData.accountId}`, { billId: id, newAccountId: updatedData.accountId });
    }
    if (updatedData.splits) {
      logTransaction('REASSIGN_BILL_SPLITS', `Updated earner split allocation on bill ${id}`, { billId: id, splits: updatedData.splits });
    }
    const syncedData = { ...updatedData };
    if (syncedData.bankMatchNames !== undefined && syncedData.matchingKey === undefined) {
      syncedData.matchingKey = syncedData.bankMatchNames;
    } else if (syncedData.matchingKey !== undefined && syncedData.bankMatchNames === undefined) {
      syncedData.bankMatchNames = syncedData.matchingKey;
    }
    logMatrix('UPDATE_BILL', `Updated bill schedule/details: ${id}`, { id, updatedData: syncedData });
    setMetadataState(prev => ({
      ...prev,
      bills: prev.bills.map(b => b.id === id ? { ...b, ...syncedData } : b)
    }));
  }, [isReadOnly]);

  const deleteBill = useCallback((id) => {
    if (isReadOnly) return;
    logMatrix('DELETE_BILL', `Deleted bill: ${id}`, { id });
    setMetadataState(prev => ({
      ...prev,
      bills: prev.bills.filter(b => b.id !== id)
    }));
  }, [isReadOnly]);

  const updateBillSplits = useCallback((billId, splitsMap) => {
    if (isReadOnly) return;
    logTransaction('REASSIGN_BILL_SPLITS', `Direct splits update for bill ${billId}`, { billId, splitsMap });
    setMetadataState(prev => ({
      ...prev,
      bills: prev.bills.map(b => b.id === billId ? { ...b, splits: splitsMap } : b)
    }));
  }, [isReadOnly]);

  const archiveBill = useCallback((id) => {
    if (isReadOnly) return;
    logMatrix('ARCHIVE_BILL', `Archived bill: ${id}`, { id });
    setMetadataState(prev => ({
      ...prev,
      bills: prev.bills.map(b => b.id === id ? { ...b, isArchived: true } : b)
    }));
  }, [isReadOnly]);

  const unarchiveBill = useCallback((id) => {
    if (isReadOnly) return;
    logMatrix('UNARCHIVE_BILL', `Unarchived bill: ${id}`, { id });
    setMetadataState(prev => ({
      ...prev,
      bills: prev.bills.map(b => b.id === id ? { ...b, isArchived: false } : b)
    }));
  }, [isReadOnly]);

  // Loan Operations
  const addLoan = useCallback((loanData) => {
    if (isReadOnly) return null;
    const loanId = loanData?.id || `loan-${Date.now()}`;
    const newLoan = {
      id: loanId,
      name: loanData?.name || 'New Loan',
      description: loanData?.description || 'Loan Amortization',
      principal: parseMoney(loanData?.principal, 250000),
      annualInterestRate: parseMoney(loanData?.annualInterestRate, 6.25),
      termMonths: parseInt(loanData?.termMonths, 10) || 360,
      monthlyPayment: parseMoney(loanData?.monthlyPayment, 0),
      extraPayment: parseMoney(loanData?.extraPayment, 0),
      accountId: loanData?.accountId || '',
      isArchived: false,
      startDate: loanData?.startDate || '2024-01-01',
      interestCompounding: loanData?.interestCompounding || 'monthly',
      paymentFrequency: loanData?.paymentFrequency || 'monthly',
      paymentType: loanData?.paymentType || 'amortizing'
    };
    setMetadataState(prev => ({
      ...prev,
      loans: [...(prev.loans || []), newLoan]
    }));
    return loanId;
  }, [isReadOnly]);

  const updateLoan = useCallback((id, loanData) => {
    if (isReadOnly) return;
    setMetadataState(prev => ({
      ...prev,
      loans: (prev.loans || []).map(l => l.id === id ? { ...l, ...loanData } : l)
    }));
  }, [isReadOnly]);

  const archiveLoan = useCallback((id) => {
    if (isReadOnly) return;
    setMetadataState(prev => ({
      ...prev,
      loans: (prev.loans || []).map(l => l.id === id ? { ...l, isArchived: true } : l)
    }));
  }, [isReadOnly]);

  const unarchiveLoan = useCallback((id) => {
    if (isReadOnly) return;
    setMetadataState(prev => ({
      ...prev,
      loans: (prev.loans || []).map(l => l.id === id ? { ...l, isArchived: false } : l)
    }));
  }, [isReadOnly]);

  const deleteLoan = useCallback((id) => {
    if (isReadOnly) return;
    setMetadataState(prev => ({
      ...prev,
      loans: (prev.loans || []).filter(l => l.id !== id)
    }));
  }, [isReadOnly]);

  // Funding Goals Operations
  const addFundingGoal = useCallback((goalData) => {
    if (isReadOnly) return null;
    const newGoal = {
      id: goalData?.id || `goal-${Date.now()}`,
      contributorId: goalData?.contributorId || '',
      accountId: goalData?.accountId || '',
      name: goalData?.name || 'Funding Goal',
      amountPerPay: parseMoney(goalData?.amountPerPay ?? goalData?.amount, 0)
    };
    logMatrix('ADD_FUNDING_GOAL', `Added funding goal for contributor ${newGoal.contributorId} on account ${newGoal.accountId}`, { goal: newGoal });
    setMetadataState(prev => ({
      ...prev,
      fundingGoals: [...(prev.fundingGoals || []), newGoal]
    }));
    return newGoal;
  }, [isReadOnly]);

  const updateFundingGoal = useCallback((id, updatedData) => {
    if (isReadOnly) return;
    logMatrix('UPDATE_FUNDING_GOAL', `Updated funding goal ${id}`, { id, updatedData });
    setMetadataState(prev => ({
      ...prev,
      fundingGoals: (prev.fundingGoals || []).map(g => g.id === id ? { ...g, ...updatedData } : g)
    }));
  }, [isReadOnly]);

  const deleteFundingGoal = useCallback((id) => {
    if (isReadOnly) return;
    logMatrix('DELETE_FUNDING_GOAL', `Deleted funding goal ${id}`, { id });
    setMetadataState(prev => ({
      ...prev,
      fundingGoals: (prev.fundingGoals || []).filter(g => g.id !== id)
    }));
  }, [isReadOnly]);

  const setFundingGoals = useCallback((newGoals) => {
    if (isReadOnly) return;
    logMatrix('SET_FUNDING_GOALS', `Bulk set ${newGoals?.length || 0} funding goals`, { count: newGoals?.length });
    setMetadataState(prev => ({
      ...prev,
      fundingGoals: Array.isArray(newGoals) ? newGoals : []
    }));
  }, [isReadOnly]);

  // Dashboard Widgets & Theme
  const getDashboardWidgets = useCallback(() => {
    if (metadataState.dashboardWidgets && Array.isArray(metadataState.dashboardWidgets) && metadataState.dashboardWidgets.length > 0) {
      return metadataState.dashboardWidgets;
    }
    return DEFAULT_DASHBOARD_WIDGETS;
  }, [metadataState.dashboardWidgets]);

  const updateDashboardWidgets = useCallback((newWidgets) => {
    if (isReadOnly) return;
    logState('DISPATCH_WIDGETS', 'Updated dashboard widgets configuration', { count: newWidgets?.length });
    setMetadataState(prev => ({
      ...prev,
      dashboardWidgets: newWidgets
    }));
  }, [isReadOnly]);

  const toggleDashboardWidgetVisibility = useCallback((id) => {
    if (isReadOnly) return;
    setMetadataState(prev => {
      const current = (prev.dashboardWidgets && Array.isArray(prev.dashboardWidgets) && prev.dashboardWidgets.length > 0)
        ? prev.dashboardWidgets
        : DEFAULT_DASHBOARD_WIDGETS;
      const updated = current.map(w => w.id === id ? { ...w, visible: !w.visible } : w);
      return { ...prev, dashboardWidgets: updated };
    });
  }, [isReadOnly]);

  const reorderDashboardWidgets = useCallback((fromIndex, toIndex) => {
    if (isReadOnly) return;
    setMetadataState(prev => {
      const current = [...((prev.dashboardWidgets && Array.isArray(prev.dashboardWidgets) && prev.dashboardWidgets.length > 0)
        ? prev.dashboardWidgets
        : DEFAULT_DASHBOARD_WIDGETS)];
      if (fromIndex < 0 || fromIndex >= current.length || toIndex < 0 || toIndex >= current.length) return prev;
      const [moved] = current.splice(fromIndex, 1);
      current.splice(toIndex, 0, moved);
      return { ...prev, dashboardWidgets: current };
    });
  }, [isReadOnly]);

  const setDashboardWidgetWidth = useCallback((id, width) => {
    if (isReadOnly) return;
    setMetadataState(prev => {
      const current = (prev.dashboardWidgets && Array.isArray(prev.dashboardWidgets) && prev.dashboardWidgets.length > 0)
        ? prev.dashboardWidgets
        : DEFAULT_DASHBOARD_WIDGETS;
      const updated = current.map(w => w.id === id ? { ...w, width, customWidth: undefined, customHeight: undefined } : w);
      return { ...prev, dashboardWidgets: updated };
    });
  }, [isReadOnly]);

  const setDashboardWidgetCustomSize = useCallback((id, customSize) => {
    if (isReadOnly) return;
    setMetadataState(prev => {
      const current = (prev.dashboardWidgets && Array.isArray(prev.dashboardWidgets) && prev.dashboardWidgets.length > 0)
        ? prev.dashboardWidgets
        : DEFAULT_DASHBOARD_WIDGETS;
      const updated = current.map(w => w.id === id ? { ...w, customWidth: customSize?.customWidth, customHeight: customSize?.customHeight } : w);
      return { ...prev, dashboardWidgets: updated };
    });
  }, [isReadOnly]);

  const resetDashboardWidgets = useCallback(() => {
    if (isReadOnly) return;
    setMetadataState(prev => ({
      ...prev,
      dashboardWidgets: DEFAULT_DASHBOARD_WIDGETS
    }));
  }, [isReadOnly]);

  const toggleHideDashboardHeader = useCallback((hideVal) => {
    setMetadataState(prev => ({
      ...prev,
      hideDashboardHeader: hideVal !== undefined ? Boolean(hideVal) : !prev.hideDashboardHeader
    }));
  }, []);

  const theme = metadataState.theme || 'dark';

  const setTheme = useCallback((newTheme) => {
    logState('DISPATCH_THEME', `Changed theme to: ${newTheme}`, { theme: newTheme });
    setMetadataState(prev => ({
      ...prev,
      theme: newTheme
    }));
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      if (theme === 'light') {
        document.documentElement.classList.add('light');
        document.documentElement.classList.remove('dark');
      } else {
        document.documentElement.classList.add('dark');
        document.documentElement.classList.remove('light');
      }
    }
  }, [theme]);

  // Calculation Utilities
  const getMonthlyNetIncome = useCallback((person) => {
    if (!person) return 0;
    const net = parseMoney(person.netPerPay, 0);
    if (person.payFrequency === 'semi-monthly') return round2(net * 2);
    if (person.payFrequency === 'bi-weekly') return round2((net * 26) / 12);
    if (person.payFrequency === 'weekly') return round2((net * 52) / 12);
    return round2(net);
  }, []);

  const getMonthlyGrossIncome = useCallback((person) => {
    if (!person) return 0;
    const gross = parseMoney(person.grossPerPay, 0);
    if (person.payFrequency === 'semi-monthly') return round2(gross * 2);
    if (person.payFrequency === 'bi-weekly') return round2((gross * 26) / 12);
    if (person.payFrequency === 'weekly') return round2((gross * 52) / 12);
    return round2(gross);
  }, []);

  const getTotalMonthlyNetIncome = useCallback((peopleOverride) => {
    const people = peopleOverride || metadataState.people || [];
    return round2(people.reduce((sum, p) => sum + getMonthlyNetIncome(p), 0));
  }, [metadataState.people, getMonthlyNetIncome]);

  const getTotalMonthlyGrossIncome = useCallback((peopleOverride) => {
    const people = peopleOverride || metadataState.people || [];
    return round2(people.reduce((sum, p) => sum + getMonthlyGrossIncome(p), 0));
  }, [metadataState.people, getMonthlyGrossIncome]);

  const getBillMonthlyCost = useCallback((bill) => {
    if (!bill) return 0;
    const amt = Math.abs(parseMoney(bill.amount, 0));
    if (bill.period === 'Semi-Annual') return round2(amt / 6);
    if (bill.period === 'Annual') return round2(amt / 12);
    if (bill.period === 'Quarterly') return round2(amt / 3);
    if (bill.period === 'Weekly') return round2((amt * 52) / 12);
    if (bill.period === 'Custom' || bill.period === 'Specific Months') {
      const count = Array.isArray(bill.dueMonths) && bill.dueMonths.length > 0 ? bill.dueMonths.length : 12;
      return round2((amt * count) / 12);
    }
    return round2(amt);
  }, []);

  const getTotalMonthlyExpenses = useCallback((billsOverride) => {
    const bills = billsOverride || metadataState.bills || [];
    // P9: exclude archived bills from monthly expense total
    return round2(bills.filter(b => !b.isArchived).reduce((sum, b) => sum + getBillMonthlyCost(b), 0));
  }, [metadataState.bills, getBillMonthlyCost]);

  const getAccountMonthlyExpenses = useCallback((accountId, billsOverride) => {
    const bills = billsOverride || metadataState.bills || [];
    return round2(bills
      // P9: exclude archived bills from account monthly expense total
      .filter(b => !b.isArchived && b.accountId === accountId)
      .reduce((sum, b) => sum + getBillMonthlyCost(b), 0));
  }, [metadataState.bills, getBillMonthlyCost]);

  const getBillPersonMonthlyPortion = useCallback((bill, personId) => {
    if (!bill) return 0;
    const monthlyCost = getBillMonthlyCost(bill);
    const pct = parseMoney(bill.splits?.[personId], 0);
    return round2((monthlyCost * pct) / 100);
  }, [getBillMonthlyCost]);

  const getPersonMonthlyTotal = useCallback((personId, stateOverride) => {
    const state = stateOverride || metadataState;
    const person = (state.people || []).find(p => p.id === personId);
    if (!person) {
      return round2((state.bills || []).filter(b => !b.isArchived).reduce((sum, b) => sum + getBillPersonMonthlyPortion(b, personId), 0));
    }
    const validAccountIds = new Set((state.accounts || []).map(a => a.id));
    const accountBillsTotal = (state.accounts || []).reduce((sum, acc) => {
      return sum + getPersonBillMonthlyPortionForAccount(person, acc.id, state);
    }, 0);
    const unassignedBillsTotal = (state.bills || []).filter(b => !b.isArchived && (!b.accountId || !validAccountIds.has(b.accountId))).reduce((sum, b) => {
      return sum + getBillPersonMonthlyPortion(b, personId);
    }, 0);
    const billsTotal = round2(accountBillsTotal + unassignedBillsTotal);
    const extraSavingsTotal = round2((state.accounts || []).reduce((sum, acc) => {
      return sum + getAccountSaveExtraPersonPortion(acc, person, state);
    }, 0));
    return round2(billsTotal + extraSavingsTotal);
  }, [metadataState, getBillPersonMonthlyPortion]);

  const getPersonPerPaycheckTotal = useCallback((personId, stateOverride) => {
    const state = stateOverride || metadataState;
    const person = (state.people || []).find(p => p.id === personId);
    if (!person) return 0;
    const monthlyTotal = getPersonMonthlyTotal(personId, state);
    // Invert MONTHLY_DISPLAY_PERIODS (the same factor used to build the monthly total):
    //   bi-weekly = 2 paychecks/mo baseline  -> divide by 2
    //   semi-monthly = 2 paychecks/mo exact  -> divide by 2
    //   weekly = 4 weeks/mo baseline          -> divide by 4
    //   monthly = 1                           -> return as-is
    if (person.payFrequency === 'semi-monthly') return round2(monthlyTotal / 2);
    if (person.payFrequency === 'bi-weekly')    return round2(monthlyTotal / 2);
    if (person.payFrequency === 'weekly')       return round2(monthlyTotal / 4);
    return round2(monthlyTotal);
  }, [metadataState, getPersonMonthlyTotal]);

  const getUpcomingBills = useCallback((limit = 5, stateOverride) => {
    const state = stateOverride || metadataState;
    const today = new Date();
    // P9: exclude archived bills from upcoming bills list
    const mapped = (state.bills || []).filter(b => !b.isArchived).map(bill => {
      const dueDate = getNextBillDueDate(bill, today);
      const diffTime = dueDate.getTime() - today.getTime();
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      const acc = (state.accounts || []).find(a => a.id === bill.accountId);
      return {
        ...bill,
        monthlyCost: getBillMonthlyCost(bill),
        accountName: acc?.name || 'Unassigned',
        accountColor: acc?.color || 'blue',
        daysUntilDue: Math.max(0, diffDays),
        dueDateFormatted: dueDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      };
    });
    return mapped.sort((a, b) => a.daysUntilDue - b.daysUntilDue).slice(0, limit);
  }, [metadataState, getBillMonthlyCost]);

  // Static / starting balance fallback when LedgerDataContext running simulation is unavailable
  const getTotalCashOnHand = useCallback((accountsOverride) => {
    const accounts = accountsOverride || metadataState.accounts || [];
    return accounts.reduce((sum, acc) => {
      let bal = 0;
      if (acc.importedLedgerRows && typeof acc.importedLedgerRows === 'object') {
        const dates = Object.keys(acc.importedLedgerRows).sort();
        if (dates.length > 0) {
          const latest = acc.importedLedgerRows[dates[dates.length - 1]];
          if (typeof latest === 'number') bal = latest;
          else if (latest && typeof latest === 'object' && typeof latest.totalEnding === 'number') bal = latest.totalEnding;
        }
      }
      if (!bal) {
        const sReg = parseMoney(acc.startingBalance, 0);
        const sExtra = acc.enableExtraSavings !== false ? parseMoney(acc.extraStartingBalance, 0) : 0;
        bal = round2(sReg + sExtra);
      }
      return round2(sum + bal);
    }, 0);
  }, [metadataState.accounts]);

  const stateValue = useMemo(() => ({
    budget: metadataState,
    metadataState,
    accounts: metadataState.accounts,
    people: metadataState.people,
    bills: metadataState.bills,
    loans: metadataState.loans,
    fundingGoals: metadataState.fundingGoals || [],
    theme,
    hideDashboardHeader: Boolean(metadataState.hideDashboardHeader),
    dashboardWidgets: getDashboardWidgets(),
    selectedPersonId,
    isSettingsOpen,
    settingsTab,
    isDbLoaded,
    needsCloudInit,
    loadedForUserId,
    dbLoadAttempt,
    didMigrateOnLoad,
    saveError,
    dbLoadError,
    loadedRecordKeyRef,
    initialLedgerSeed,
    isAutoCloudBackupEnabled,
    isSyncOnChangeEnabled: isAutoCloudBackupEnabled,
    isSyncOnLoadEnabled,
    lastCloudSyncTime,
    isDebugMode,
    categoryStates,
    debugLogs,
    ledgerRole,
    ledgerPermissions,
    isReadOnly
  }), [
    metadataState,
    theme,
    getDashboardWidgets,
    selectedPersonId,
    isSettingsOpen,
    settingsTab,
    isDbLoaded,
    needsCloudInit,
    loadedForUserId,
    dbLoadAttempt,
    didMigrateOnLoad,
    saveError,
    dbLoadError,
    initialLedgerSeed,
    isAutoCloudBackupEnabled,
    isSyncOnLoadEnabled,
    lastCloudSyncTime,
    isDebugMode,
    categoryStates,
    debugLogs,
    ledgerRole,
    ledgerPermissions,
    isReadOnly
  ]);

  const actionsValue = useMemo(() => ({
    setMetadataState,
    setTheme,
    toggleHideDashboardHeader,
    updateDashboardWidgets,
    toggleDashboardWidgetVisibility,
    setDashboardWidgetWidth,
    setDashboardWidgetCustomSize,
    reorderDashboardWidgets,
    resetDashboardWidgets,
    setSelectedPersonId,
    setIsSettingsOpen,
    setSettingsTab,
    setSaveError,
    setDebugMode,
    toggleCategory,
    enableAllCategories,
    disableAllCategories,
    resetCategories,
    clearDebugLogs,
    addDebugLog,
    setLedgerRole,
    setLedgerPermissions,
    setIsDbLoaded,
    setNeedsCloudInit,
    setDbLoadError,
    retryDbLoad,
    clearDidMigrateOnLoad,
    // actions
    addAccount,
    updateAccount,
    deleteAccount,
    addPerson,
    updatePerson,
    deletePerson,
    addBill,
    updateBill,
    deleteBill,
    archiveBill,
    unarchiveBill,
    updateBillSplits,
    addLoan,
    updateLoan,
    archiveLoan,
    unarchiveLoan,
    deleteLoan,
    addFundingGoal,
    updateFundingGoal,
    deleteFundingGoal,
    setFundingGoals,
    toggleAutoCloudBackup,
    toggleSyncOnChange: toggleAutoCloudBackup,
    toggleSyncOnLoad,
    setLastCloudSyncTime,
    // calculations
    getMonthlyNetIncome,
    getMonthlyGrossIncome,
    getTotalMonthlyNetIncome,
    getTotalMonthlyGrossIncome,
    getBillMonthlyCost,
    getTotalMonthlyExpenses,
    getAccountMonthlyExpenses,
    getBillPersonMonthlyPortion,
    getPersonMonthlyTotal,
    getPersonPerPaycheckTotal,
    getUpcomingBills,
    getTotalCashOnHand,
    isPersonDepositDay,
    getPersonDepositAmountForAccount,
    getPersonExtraSavingsDepositAmountForAccount,
    getPersonBillMonthlyPortionForAccount,
    getPersonBillPerPaycheckPortionForAccount,
    getAnnualAmount,
    getMonthlyAmount,
    getAmountPerPaycheck,
    calculateDashboardTotalsForContributor,
    generatePaycheckTransactions
  }), [
    setTheme,
    toggleHideDashboardHeader,
    updateDashboardWidgets,
    toggleDashboardWidgetVisibility,
    setDashboardWidgetWidth,
    setDashboardWidgetCustomSize,
    reorderDashboardWidgets,
    resetDashboardWidgets,
    addAccount,
    updateAccount,
    deleteAccount,
    addPerson,
    updatePerson,
    deletePerson,
    addBill,
    updateBill,
    deleteBill,
    archiveBill,
    unarchiveBill,
    updateBillSplits,
    addLoan,
    updateLoan,
    archiveLoan,
    unarchiveLoan,
    deleteLoan,
    addFundingGoal,
    updateFundingGoal,
    deleteFundingGoal,
    setFundingGoals,
    toggleAutoCloudBackup,
    toggleSyncOnLoad,
    setDebugMode,
    toggleCategory,
    enableAllCategories,
    disableAllCategories,
    resetCategories,
    clearDebugLogs,
    addDebugLog,
    getMonthlyNetIncome,
    getMonthlyGrossIncome,
    getTotalMonthlyNetIncome,
    getTotalMonthlyGrossIncome,
    getBillMonthlyCost,
    getTotalMonthlyExpenses,
    getAccountMonthlyExpenses,
    getBillPersonMonthlyPortion,
    getPersonMonthlyTotal,
    getPersonPerPaycheckTotal,
    getUpcomingBills,
    getTotalCashOnHand
  ]);

  const contextValue = useMemo(() => ({
    ...stateValue,
    ...actionsValue
  }), [stateValue, actionsValue]);

  return (
    <BudgetMetadataDispatchContext.Provider value={actionsValue}>
      <BudgetMetadataStateContext.Provider value={stateValue}>
        <BudgetMetadataContext.Provider value={contextValue}>
          {children}
        </BudgetMetadataContext.Provider>
      </BudgetMetadataStateContext.Provider>
    </BudgetMetadataDispatchContext.Provider>
  );
}

export function useBudgetMetadata() {
  const ctx = useContext(BudgetMetadataContext);
  if (!ctx) {
    throw new Error('useBudgetMetadata must be used within a BudgetMetadataProvider');
  }
  return ctx;
}

export function useBudgetMetadataState() {
  const ctx = useContext(BudgetMetadataStateContext);
  if (!ctx) {
    throw new Error('useBudgetMetadataState must be used within a BudgetMetadataProvider');
  }
  return ctx;
}

export function useBudgetMetadataDispatch() {
  const ctx = useContext(BudgetMetadataDispatchContext);
  if (!ctx) {
    throw new Error('useBudgetMetadataDispatch must be used within a BudgetMetadataProvider');
  }
  return ctx;
}

