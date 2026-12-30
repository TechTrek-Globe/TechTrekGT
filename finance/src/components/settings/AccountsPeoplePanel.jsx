// @ts-nocheck
import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { useBudgetMetadata, useLedgerDataDispatch, useLedgerDataState } from '../../context/BudgetContext';
import { 
  Plus, 
  Trash2, 
  RotateCcw, 
  CreditCard, 
  Users, 
  CheckCircle2, 
  AlertTriangle, 
  Upload, 
  FileSpreadsheet, 
  Loader2, 
  X,
  Target,
  PiggyBank,
  Sparkles,
  Check,
  Percent,
  Calendar
} from 'lucide-react';
import { parseSpreadsheetAsync, parseGenericFlatAsync, inspectWorkbookAsync } from '../../utils/spreadsheetWorkerClient';
import { detectFileType, autoMatchColumns, applyTransactionMapping, MAX_SPREADSHEET_FILE_SIZE } from '../../utils/importer';
import { fmtMoney, fmtSignedMoney, parseMoney, round2 } from '../../utils/formatters';
import { buildAccountStartingBalancePatch, calculateRunningBalanceAsOf } from '../../utils/ledgerEngine';
import {
  getPersonBillMonthlyPortionForAccount,
  getPersonBillPerPaycheckPortionForAccount,
  getPersonDepositAmountForAccount,
  getPersonDepositDatesForMonth,
  getPersonExtraSavingsDepositAmountForAccount,
  getPersonNextOccurrences,
  describeEarnerSchedule,
  normalizeEarnerSchedule,
  resolveEarnerScheduleDates,
  goalPerPay,
  goalMonthlyDisplay,
  calculateDashboardTotalsForContributor,
  generatePaycheckTransactions
} from '../../utils/paydayUtils';
import {
  resolveAccountInterestConfig,
  getDefaultInterestSettingsForAccount,
  describeInterestSchedule,
  getNextInterestCreditDate
} from '../../utils/interestEngine';
import { estimateAccountInterestForCreditDate } from '../../utils/ledgerRows';
import { formatLocalIso } from '../../utils/businessDays';
import { logTransaction } from '../../utils/logger';
import { ConfirmDialog } from '../ConfirmDialog';

function shiftIsoDays(isoStr, deltaDays) {
  const parts = String(isoStr || '').split('-').map(Number);
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return isoStr;
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  d.setDate(d.getDate() + deltaDays);
  return formatLocalIso(d);
}

export function findActiveCreditMatrixOverrides(person, accounts, dailyMatrix, refIso) {
  if (!person || !person.id || !dailyMatrix || typeof dailyMatrix !== 'object') return [];
  const windowStartIso = shiftIsoDays(refIso, -14);
  const windowEndIso = shiftIsoDays(refIso, 45);
  const suffix = `_credit_${person.id}`;
  const results = [];
  const keys = Object.keys(dailyMatrix);

  for (const acc of (accounts || [])) {
    if (!acc || !acc.id) continue;
    if (Array.isArray(acc.enabledEarners) && acc.enabledEarners.length > 0 && !acc.enabledEarners.includes(person.id)) {
      continue;
    }
    const prefix = `${acc.id}_`;
    for (const key of keys) {
      if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
      const middle = key.slice(prefix.length, key.length - suffix.length);
      const match = /^(\d{4})-(\d{2})_(\d{1,2})$/.exec(middle);
      if (!match) continue;
      const numVal = round2(parseMoney(dailyMatrix[key], 0));
      if (numVal <= 0) continue;
      const year = parseInt(match[1], 10);
      const month = parseInt(match[2], 10) - 1;
      const day = parseInt(match[3], 10);
      const overrideIso = `${match[1]}-${match[2]}-${String(day).padStart(2, '0')}`;
      if (overrideIso < windowStartIso || overrideIso > windowEndIso) continue;

      const scheduledDates = getPersonDepositDatesForMonth(person, year, month) || [];
      const scheduledDays = new Set(scheduledDates.map(dObj => dObj.getDate()));
      if (scheduledDays.has(day)) continue;

      const candidateDates = [];
      for (const offset of [-1, 0, 1]) {
        const ref = new Date(year, month + offset, 1);
        const list = getPersonDepositDatesForMonth(person, ref.getFullYear(), ref.getMonth()) || [];
        for (const dObj of list) candidateDates.push(dObj);
      }
      const overrideTime = new Date(year, month, day).getTime();
      let closestIso = null;
      let closestDiff = Infinity;
      for (const dObj of candidateDates) {
        const diff = Math.abs(dObj.getTime() - overrideTime);
        if (diff < closestDiff) {
          closestDiff = diff;
          closestIso = formatLocalIso(dObj);
        }
      }

      results.push({
        accountId: acc.id,
        accountName: acc.name || acc.id,
        overrideIso,
        scheduledIso: closestIso,
        amount: numVal
      });
    }
  }

  results.sort((a, b) => a.overrideIso.localeCompare(b.overrideIso));
  return results;
}

export function AccountsPeoplePanel() {
  const {
    budget,
    addAccount,
    updateAccount,
    deleteAccount,
    addPerson,
    updatePerson,
    deletePerson,
    updateBill,
    addFundingGoal,
    updateFundingGoal,
    deleteFundingGoal,
    setFundingGoals
  } = useBudgetMetadata();

  const {
    transactions,
    lineItems
  } = useLedgerDataState();

  const {
    importSpreadsheetSelective,
    clearAccountTransactions,
    getDailyMatrix
  } = useLedgerDataDispatch();

  // Modals & form state
  const [isAddAccountModalOpen, setIsAddAccountModalOpen] = useState(false);
  const [isAddPersonModalOpen, setIsAddPersonModalOpen] = useState(false);
  const [allocEditingPerson, setAllocEditingPerson] = useState(null);
  const [scheduleEditingPerson, setScheduleEditingPerson] = useState(null);
  const [scheduleDraft, setScheduleDraft] = useState(null);
  const [interestEditingAccount, setInterestEditingAccount] = useState(null);
  const [interestDraft, setInterestDraft] = useState(null);
  const [clearAccId, setClearAccId] = useState('');
  const [isClearAccConfirmOpen, setIsClearAccConfirmOpen] = useState(false);
  const [clearAccStatus, setClearAccStatus] = useState(null);
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const todayIso = useMemo(() => formatLocalIso(new Date()), []);

  const personMatrixOverrides = useMemo(() => {
    const map = new Map();
    const dm = getDailyMatrix ? getDailyMatrix() : {};
    const accounts = budget.accounts || [];
    for (const p of (budget.people || [])) {
      if (!p || !p.id) continue;
      map.set(p.id, findActiveCreditMatrixOverrides(p, accounts, dm, todayIso));
    }
    return map;
  }, [budget.people, budget.accounts, getDailyMatrix, todayIso]);

  useEffect(() => {
    if (!interestEditingAccount) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setInterestEditingAccount(null);
        setInterestDraft(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [interestEditingAccount]);

  const accountInterestPreviews = useMemo(() => {
    const map = new Map();
    const accounts = budget.accounts || [];
    const dm = getDailyMatrix ? getDailyMatrix() : {};
    const txns = transactions || budget.transactions || [];
    const items = lineItems || budget.lineItems || [];
    for (const acc of accounts) {
      if (!acc || !acc.id) continue;
      const cfg = resolveAccountInterestConfig(acc);
      if (!cfg.enabled) {
        map.set(acc.id, { cfg, nextIso: null, nextEst: 0 });
        continue;
      }
      const nextIso = getNextInterestCreditDate(cfg, todayIso);
      const nextEst = (nextIso && Number(cfg.apyPercent) > 0)
        ? estimateAccountInterestForCreditDate({
            accountId: acc.id,
            creditIso: nextIso,
            todayStr: todayIso,
            budget: {
              ...budget,
              transactions: txns,
              lineItems: items
            },
            dailyMatrix: dm
          }).amount
        : 0;
      map.set(acc.id, { cfg, nextIso, nextEst });
    }
    return map;
  }, [budget, transactions, lineItems, getDailyMatrix, todayIso]);

  const interestPreviewEst = useMemo(() => {
    if (!interestEditingAccount || !interestDraft || !interestDraft.enabled || Number(interestDraft.apyPercent) <= 0) {
      return 0;
    }
    const nextCreditIso = getNextInterestCreditDate(interestDraft, todayIso);
    if (!nextCreditIso) return 0;
    const parsedWin = parseInt(interestDraft.actualMatchWindowDays, 10);
    const actualMatchWindowDays = Number.isFinite(parsedWin) ? Math.min(20, Math.max(0, parsedWin)) : 10;
    const estRes = estimateAccountInterestForCreditDate({
      accountId: interestEditingAccount.id,
      creditIso: nextCreditIso,
      todayStr: todayIso,
      budget: {
        ...budget,
        transactions: transactions || budget.transactions || [],
        lineItems: lineItems || budget.lineItems || []
      },
      dailyMatrix: getDailyMatrix ? getDailyMatrix() : {},
      interestConfigOverride: {
        ...interestDraft,
        enabled: true,
        apyPercent: Math.max(0, Number(interestDraft.apyPercent) || 0),
        scheduleType: interestDraft.scheduleType,
        nominalDay: interestDraft.scheduleType === 'last_business_day' ? 'last' : (parseInt(interestDraft.nominalDay, 10) || 15),
        businessDayAdjustment: interestDraft.businessDayAdjustment || 'preceding_friday',
        rateBasis: interestDraft.rateBasis === 'apr_linear' ? 'apr_linear' : 'apy_daily_compound',
        accrualResetMode: interestDraft.accrualResetMode === 'scheduled' ? 'scheduled' : 'actual_or_scheduled',
        balanceBasis: 'ledger_total_end',
        roundingMode: 'half_up',
        actualMatchWindowDays
      }
    });
    return estRes.amount;
  }, [interestEditingAccount, interestDraft, todayIso, budget, transactions, lineItems, getDailyMatrix]);

  const [newAccForm, setNewAccForm] = useState({
    name: '',
    type: 'checking',
    startingBalance: 0,
    startDate: '2026-01-01',
    saveExtraMonthly: 0,
    enableExtraSavings: true,
    color: 'blue',
    notes: ''
  });

  const getAccountEffectiveStartDate = useCallback((acc) => {
    if (acc.startDate) return acc.startDate;
    if (acc.balanceAsOfDate) return acc.balanceAsOfDate;
    if (acc.importedLedgerRows && typeof acc.importedLedgerRows === 'object') {
      const dates = Object.keys(acc.importedLedgerRows).sort();
      if (dates.length > 0) return dates[0];
    }
    return '2026-01-01';
  }, []);

  const handleAccountDateChange = useCallback((accId, newDate) => {
    if (!newDate) return;
    const targetAcc = budget.accounts.find(a => a.id === accId);
    if (!targetAcc) return;

    updateAccount(accId, {
      startDate: newDate,
      balanceAsOfDate: newDate
    });
  }, [budget.accounts, updateAccount]);

  const handleAccountTotalBalanceChange = useCallback((accId, newTotalVal) => {
    const targetAcc = budget.accounts.find(a => a.id === accId);
    if (!targetAcc) return;
    const newTotal = parseMoney(newTotalVal, 0);
    const extraBal = targetAcc.enableExtraSavings !== false ? parseMoney(targetAcc.extraStartingBalance, 0) : 0;
    const newStartingBalance = extraBal > 0 ? round2(newTotal - extraBal) : round2(newTotal);
    const patches = buildAccountStartingBalancePatch(targetAcc, { startingBalance: newStartingBalance });

    updateAccount(accId, patches);
  }, [budget.accounts, updateAccount]);

  const [newPersonForm, setNewPersonForm] = useState({
    name: '',
    role: 'Member',
    payFrequency: 'bi-weekly',
    grossPerPay: 0,
    netPerPay: 0,
    payDay1: 15,
    payDay2: 'last',
    payOffsetDays: 0
  });

  // Account creation spreadsheet import state
  const [accImportPayload, setAccImportPayload] = useState(null);
  const [accImportStatus, setAccImportStatus] = useState(null);
  const [accImportError, setAccImportError] = useState('');
  const [isAccImporting, setIsAccImporting] = useState(false);
  const accFileInputRef = useRef(null);
  const addAccountModalRef = useRef(null);
  const addPersonModalRef = useRef(null);

  useEffect(() => {
    if (!clearAccId && budget.accounts?.length > 0) {
      setClearAccId(budget.accounts[0].id);
    }
  }, [budget.accounts, clearAccId]);

  const handleAccFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_SPREADSHEET_FILE_SIZE) {
      setAccImportError(`File size (${Math.round(file.size / (1024 * 1024))}MB) exceeds maximum allowed limit of 15MB.`);
      return;
    }
    setAccImportError('');
    setIsAccImporting(true);
    try {
      const arrayBuffer = await file.arrayBuffer();
      const inspection = await inspectWorkbookAsync(arrayBuffer, file.name);
      const firstSheetInfo = inspection.sheetsInfo?.[0];
      const previewRows = firstSheetInfo?.previewRows || [];
      const firstHeaderRow = previewRows.find(r => r && r.some(c => String(c).toLowerCase().includes('date'))) || [];
      const sampleHeaders = firstHeaderRow.map(c => String(c).trim());

      const detected = detectFileType(file.name, inspection.sheetNames || [], sampleHeaders);
      if (detected === 'emory_parc') {
        const res = await parseSpreadsheetAsync(arrayBuffer, file.name, budget.bills || []);
        if (!res.success) throw new Error(res.error || 'Failed to parse workbook.');
        const matchingAcc = res.budget?.accounts?.[0];
        const txns = res.budget?.transactions || [];
        setAccImportPayload({
          records: txns,
          importedLedgerRows: matchingAcc?.importedLedgerRows || {},
        });
        setNewAccForm(prev => ({
          ...prev,
          name: prev.name || matchingAcc?.name || file.name.replace(/\.[^/.]+$/, ''),
        }));
        logTransaction('PARSE_ACC_TXNS', `Parsed ${txns.length} transactions from "${file.name}" for account setup`, {
          fileName: file.name,
          txnCount: txns.length,
          type: 'emory_parc'
        });
        setAccImportStatus({
          fileName: file.name,
          count: txns.length,
        });
      } else {
        const { headers, rows } = await parseGenericFlatAsync(arrayBuffer);
        if (headers.length === 0) throw new Error('No valid columns found.');
        const { mapping } = autoMatchColumns(headers, 'transactions');
        const { records, importedLedgerRows } = applyTransactionMapping(rows, mapping);
        setAccImportPayload({
          records,
          importedLedgerRows,
        });
        setNewAccForm(prev => ({
          ...prev,
          name: prev.name || file.name.replace(/\.[^/.]+$/, ''),
        }));
        logTransaction('PARSE_ACC_TXNS', `Parsed ${records.length} transactions from flat file "${file.name}"`, {
          fileName: file.name,
          txnCount: records.length,
          type: 'generic_flat'
        });
        setAccImportStatus({
          fileName: file.name,
          count: records.length,
        });
      }
    } catch (err) {
      setAccImportError(err.message || 'Failed to parse file.');
    } finally {
      setIsAccImporting(false);
      e.target.value = '';
    }
  };

  const handleClearAccountData = (accId) => {
    if (!accId) return;
    logTransaction('USER_INITIATE_CLEAR_ACCOUNT', `User confirmed transaction purge for account ${accId}`, { accountId: accId });
    const ok = clearAccountTransactions(accId);
    if (ok) {
      setClearAccStatus({ type: 'success', message: 'Transactions cleared and account reset to initial starting balance.' });
    } else {
      setClearAccStatus({ type: 'error', message: 'Failed to clear transactions.' });
    }
    setIsClearAccConfirmOpen(false);
  };

  return (
    <div className="space-y-8 animate-fade-in">
      {/* Clear Account Confirm Alert Modal */}
      {isClearAccConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md p-6 shadow-2xl space-y-4">
            <div className="flex items-center gap-3 text-amber-400">
              <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center">
                <RotateCcw className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-100">Clear Account History?</h3>
                <p className="text-xs text-slate-400">This will wipe transactions &amp; imported history for this account.</p>
              </div>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed bg-slate-950 p-3 rounded-xl border border-slate-800">
              Account: <strong className="text-slate-100">{budget.accounts.find(a => a.id === clearAccId)?.name || clearAccId}</strong>
              <br />
              Starting balance will remain preserved. All imported rows and ledger entries will be erased.
            </p>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setIsClearAccConfirmOpen(false)}
                className="px-4 py-2 bg-slate-800 text-slate-300 hover:bg-slate-700 rounded-xl text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleClearAccountData(clearAccId)}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-white rounded-xl text-xs font-bold shadow-md cursor-pointer"
              >
                Clear History
              </button>
            </div>
          </div>
        </div>
      )}

      {clearAccStatus && (
        <div className={`p-3.5 rounded-xl text-xs flex items-center justify-between ${
          clearAccStatus.type === 'success' ? 'bg-emerald-950/80 border border-emerald-800 text-emerald-300' : 'bg-rose-950/80 border border-rose-800 text-rose-300'
        }`}>
          <span>{clearAccStatus.message}</span>
          <button onClick={() => setClearAccStatus(null)} className="text-slate-400 hover:text-white font-bold text-xs ml-3">✕</button>
        </div>
      )}

      {/* Accounts Header & Action Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-blue-500/10 text-blue-400 flex items-center justify-center">
              <CreditCard className="w-4 h-4" />
            </div>
            <h3 className="text-base font-semibold text-slate-100 tracking-tight">
              Active Household Accounts ({budget.accounts.length})
            </h3>
          </div>
          <p className="text-xs text-slate-400 pl-10">
            Set up starting balances, initial dates, and extra savings goals.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setIsAddAccountModalOpen(true)}
          className="self-start sm:self-center flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-semibold shadow-sm hover:shadow transition-all cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>Add Account</span>
        </button>
      </div>

      {/* Pop-up Modal: Add New Account */}
      {isAddAccountModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in overflow-y-auto">
          <div
            ref={addAccountModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-account-modal-title"
            className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg p-6 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto my-auto"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 id="add-account-modal-title" className="text-base font-bold text-slate-100 flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-blue-600/20 flex items-center justify-center text-blue-400">
                  <Plus className="w-4 h-4" />
                </div>
                Add New Account
              </h3>
              <button
                type="button"
                onClick={() => setIsAddAccountModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => {
              e.preventDefault();
              if (!newAccForm.name) return;
              const newAccId = `acc-${Date.now()}`;
              const impRows = accImportPayload?.importedLedgerRows || {};
              const hasImpRows = Object.keys(impRows).length > 0;

              addAccount({
                ...newAccForm,
                id: newAccId,
                importedLedgerRows: impRows,
                ledgerMode: hasImpRows ? 'import' : 'manual'
              });

              if (accImportPayload?.records && accImportPayload.records.length > 0) {
                importSpreadsheetSelective({
                  namespaces: { transactions: true },
                  strategies: { transactions: 'merge' },
                  data: {
                    targetAccountId: newAccId,
                    transactions: accImportPayload.records,
                    importedLedgerRows: impRows,
                  }
                });
              }

              setNewAccForm({ name: '', type: 'checking', startingBalance: 0, startDate: '2026-01-01', saveExtraMonthly: 0, enableExtraSavings: true, color: 'blue', notes: '' });
              setAccImportPayload(null);
              setAccImportStatus(null);
              setAccImportError('');
              setIsAddAccountModalOpen(false);
            }} className="space-y-4">
              {/* Initial Spreadsheet / CSV Upload Dropzone */}
              <div className="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                    <FileSpreadsheet className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Initial Spreadsheet / Bank CSV (Optional)</span>
                  </label>
                  {accImportStatus && (
                    <button
                      type="button"
                      onClick={() => {
                        setAccImportPayload(null);
                        setAccImportStatus(null);
                        setAccImportError('');
                      }}
                      className="text-[10px] text-slate-400 hover:text-rose-400 font-semibold cursor-pointer"
                    >
                      Remove file
                    </button>
                  )}
                </div>

                <input
                  ref={accFileInputRef}
                  type="file"
                  accept=".csv,.xlsx"
                  onChange={handleAccFileUpload}
                  className="hidden"
                />

                {accImportStatus ? (
                  <div className="flex items-center gap-2 p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-800 text-emerald-300 text-xs">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <span className="font-bold text-white block truncate">{accImportStatus.fileName}</span>
                      <span className="text-[11px] text-emerald-400/90">
                        {accImportStatus.count} transactions parsed &bull; auto-bound to this new account
                      </span>
                    </div>
                  </div>
                ) : (
                  <div
                    onClick={() => accFileInputRef.current?.click()}
                    className="flex items-center justify-center gap-2 py-3 px-4 rounded-xl border border-dashed border-slate-700 hover:border-indigo-500 bg-slate-900/50 hover:bg-slate-900 cursor-pointer transition-all text-xs text-slate-400 hover:text-slate-200"
                  >
                    {isAccImporting ? (
                      <div className="flex items-center gap-2 text-indigo-300">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Analyzing spreadsheet...</span>
                      </div>
                    ) : (
                      <>
                        <Upload className="w-4 h-4 text-indigo-400" />
                        <span>Click to upload <strong className="text-slate-300">.csv</strong> or <strong className="text-slate-300">.xlsx</strong> to auto-fill</span>
                      </>
                    )}
                  </div>
                )}

                {accImportError && (
                  <p className="text-[11px] text-rose-400 flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3" />
                    <span>{accImportError}</span>
                  </p>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Account Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Primary Checking"
                  value={newAccForm.name}
                  onChange={e => setNewAccForm({ ...newAccForm, name: e.target.value })}
                  className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-slate-100 focus:outline-none focus:border-blue-500"
                  autoFocus
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Account Type</label>
                  <select
                    value={newAccForm.type}
                    onChange={e => setNewAccForm({ ...newAccForm, type: e.target.value })}
                    className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-slate-100 focus:outline-none focus:border-blue-500"
                  >
                    <option value="checking">Checking Account</option>
                    <option value="savings">Savings Account</option>
                    <option value="credit">Credit Card Account</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Initial Start Date</label>
                  <input
                    type="date"
                    value={newAccForm.startDate || '2026-01-01'}
                    onChange={e => setNewAccForm({ ...newAccForm, startDate: e.target.value })}
                    className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-slate-100 focus:outline-none focus:border-blue-500 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Total Starting Bal ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    value={newAccForm.startingBalance || ''}
                    onChange={e => setNewAccForm({ ...newAccForm, startingBalance: parseFloat(e.target.value) || 0 })}
                    className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-slate-100 focus:outline-none focus:border-blue-500 font-mono"
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-slate-800 space-y-3">
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="chk-new-extra"
                    checked={newAccForm.enableExtraSavings !== false}
                    onChange={e => setNewAccForm({ ...newAccForm, enableExtraSavings: e.target.checked })}
                    className="rounded bg-slate-950 border-slate-700 text-indigo-500 focus:ring-0 cursor-pointer"
                  />
                  <label htmlFor="chk-new-extra" className="text-xs font-medium text-slate-300 cursor-pointer">
                    Track Extra Savings Bucket
                  </label>
                </div>

                {newAccForm.enableExtraSavings !== false && (
                  <div className="grid grid-cols-2 gap-3 p-3 bg-slate-950/60 border border-slate-800 rounded-xl">
                    <div>
                      <label className="block text-xs font-medium text-indigo-300 mb-1">Save Extra Target ($/mo)</label>
                      <input
                        type="number"
                        step="10"
                        placeholder="0"
                        value={newAccForm.saveExtraMonthly || 0}
                        onChange={e => setNewAccForm({ ...newAccForm, saveExtraMonthly: parseFloat(e.target.value) || 0 })}
                        className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-emerald-400 font-mono font-bold focus:outline-none focus:border-blue-500"
                      />
                      <p className="text-[10px] text-slate-500 mt-1">If Funding Goals exist for this account, goal overflow automates savings.</p>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-400 mb-1">Extra Current Balance ($)</label>
                      <p className="text-xs text-slate-500 italic">Derived from transaction history</p>
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setAccImportPayload(null);
                    setAccImportStatus(null);
                    setAccImportError('');
                    setIsAddAccountModalOpen(false);
                  }}
                  className="px-4 py-2 rounded-xl text-xs font-medium text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-md shadow-blue-600/20 transition-all cursor-pointer"
                >
                  Create Account
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* High-Density Accounts Table */}
      <div className="rounded-xl border border-slate-800 bg-slate-950/60 shadow-md">
        <table className="w-full min-w-[1040px] text-left text-xs text-slate-300 border-separate border-spacing-0">
          <thead className="sticky top-0 z-30 bg-slate-900 text-slate-200 uppercase font-medium text-[9px] shadow-md">
            <tr>
              <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[240px] w-[26%] border-t-2 border-b-2 border-l-2 border-amber-400 rounded-l-lg">Account Name</th>
              <th className="sticky top-0 z-20 bg-slate-900 px-2 py-2 min-w-[95px] w-[9%] border-t-2 border-b-2 border-amber-400">Type</th>
              <th className="sticky top-0 z-20 bg-slate-900 px-2 py-2 min-w-[115px] w-[11%] border-t-2 border-b-2 border-amber-400">Start Date</th>
              <th className="sticky top-0 z-20 bg-slate-900 px-2 py-2 min-w-[130px] w-[13%] border-t-2 border-b-2 border-amber-400">Total Starting Bal</th>
              <th className="sticky top-0 z-20 bg-slate-900 px-2 py-2 min-w-[145px] w-[15%] border-t-2 border-b-2 border-amber-400">Extra Savings Goal</th>
              <th className="sticky top-0 z-20 bg-slate-900 px-2 py-2 min-w-[125px] w-[12%] border-t-2 border-b-2 border-amber-400">Auto Interest</th>
              <th className="sticky top-0 z-20 bg-slate-900 px-2 py-2 min-w-[230px] w-[20%] border-t-2 border-b-2 border-amber-400">Active Earners &amp; Overflow Split</th>
              <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[50px] w-[4%] text-right border-t-2 border-b-2 border-r-2 border-amber-400 rounded-r-lg">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/80">
            {budget.accounts.length === 0 ? (
              <tr>
                <td colSpan={8} className="p-4 text-center text-slate-500 italic text-xs">No accounts found.</td>
              </tr>
            ) : (
              budget.accounts.map(acc => {
                const enabledList = (acc.enabledEarners && Array.isArray(acc.enabledEarners))
                  ? acc.enabledEarners
                  : budget.people.map(person => person.id);

                return (
                  <tr key={acc.id} className="hover:bg-slate-900/50 transition-colors">
                    <td className="px-3 py-1.5 font-bold text-slate-200 min-w-[240px]">
                      <input
                        type="text"
                        value={acc.name}
                        onChange={e => updateAccount(acc.id, { name: e.target.value })}
                        className="bg-transparent border-b border-transparent hover:border-slate-700 focus:border-blue-500 focus:outline-none w-full min-w-[220px] text-xs font-bold text-slate-100"
                        placeholder="Account Name"
                        title={acc.name}
                      />
                    </td>
                    <td className="px-2 py-1.5">
                      <select
                        value={acc.type}
                        onChange={e => updateAccount(acc.id, { type: e.target.value })}
                        className="bg-slate-900 border border-slate-800 rounded-lg px-1.5 py-0.5 text-slate-300 text-xs font-medium focus:border-blue-500 focus:outline-none cursor-pointer w-full"
                      >
                        <option value="checking">Checking</option>
                        <option value="savings">Savings</option>
                        <option value="credit">Credit Card</option>
                      </select>
                    </td>
                    <td className="px-2 py-1.5">
                      <div className="flex items-center bg-slate-900/90 border border-slate-800 rounded-lg px-2 py-0.5 text-xs">
                        <input
                          type="date"
                          value={getAccountEffectiveStartDate(acc)}
                          onChange={e => handleAccountDateChange(acc.id, e.target.value)}
                          className="w-full bg-transparent text-slate-200 font-mono text-[11px] focus:outline-none cursor-pointer"
                          title="Initial Setup Start Date"
                        />
                      </div>
                    </td>
                    <td className="px-2 py-1.5">
                      <div className="flex items-center gap-0.5 bg-slate-900/90 border border-slate-800 rounded-lg px-1.5 py-0.5 text-xs">
                        <span className="text-[10px] text-slate-500 font-mono">$</span>
                        <input
                          type="number"
                          step="0.01"
                          value={Math.round(((parseFloat(acc.startingBalance) || 0) + (acc.enableExtraSavings !== false ? (parseFloat(acc.extraStartingBalance) || 0) : 0)) * 100) / 100}
                          onChange={e => handleAccountTotalBalanceChange(acc.id, e.target.value)}
                          className="w-20 bg-transparent text-blue-300 font-mono font-bold text-xs focus:outline-none text-right"
                          title={
                            acc.enableExtraSavings !== false && (parseFloat(acc.extraStartingBalance) || 0) > 0
                              ? `Total Starting Balance: $${(((parseFloat(acc.startingBalance) || 0) + (parseFloat(acc.extraStartingBalance) || 0))).toFixed(2)} (Reg: $${(parseFloat(acc.startingBalance) || 0).toFixed(2)} + Extra: $${(parseFloat(acc.extraStartingBalance) || 0).toFixed(2)})`
                              : "Total Starting Balance"
                          }
                        />
                      </div>
                    </td>
                    <td className="px-2 py-1.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={acc.enableExtraSavings !== false}
                          onClick={() => updateAccount(acc.id, { enableExtraSavings: acc.enableExtraSavings === false })}
                          className={`relative inline-flex h-3.5 w-6 shrink-0 cursor-pointer rounded-full border border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${acc.enableExtraSavings !== false ? 'bg-emerald-600' : 'bg-slate-700'}`}
                          title="Toggle Extra Savings Goal"
                        >
                          <span
                            className={`pointer-events-none inline-block h-2.5 w-2.5 transform rounded-full bg-white shadow transition duration-200 ease-in-out ${acc.enableExtraSavings !== false ? 'translate-x-2.5' : 'translate-x-0.5'} mt-0.5`}
                          />
                        </button>
                        {acc.enableExtraSavings !== false ? (
                          <div className="flex items-center gap-0.5 bg-slate-900/90 border border-slate-800 rounded-lg px-1.5 py-0.5 text-xs">
                            <span className="text-[10px] text-slate-500 font-mono">$</span>
                            <input
                              type="number"
                              step="10"
                              value={acc.saveExtraMonthly || 0}
                              onChange={e => updateAccount(acc.id, { saveExtraMonthly: parseFloat(e.target.value) || 0 })}
                              className="w-14 bg-transparent text-emerald-400 font-mono font-bold text-xs focus:outline-none text-right"
                            />
                            <span className="text-[9px] text-slate-500">/mo</span>
                          </div>
                        ) : (
                          <span className="text-[10px] text-slate-500 italic">Off</span>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-1.5">
                      {(() => {
                        const preview = accountInterestPreviews.get(acc.id);
                        const cfg = preview?.cfg || resolveAccountInterestConfig(acc);
                        const nextIso = preview?.nextIso || null;
                        const nextEst = preview?.nextEst ?? 0;
                        const nextEstText = fmtSignedMoney(nextEst, { showPlus: true, zeroText: '$0.00' });
                        const interestLabel = cfg.enabled
                          ? `${Number(cfg.apyPercent).toFixed(2)}% APY - ${describeInterestSchedule(cfg)}${nextIso ? ` - Next: ${nextIso} (${nextEstText})` : ''}`
                          : 'Click to configure automatic interest';
                        return (
                          <button
                            type="button"
                            onClick={() => {
                              const initial = acc.interestSettings
                                ? resolveAccountInterestConfig(acc)
                                : getDefaultInterestSettingsForAccount(acc);
                              setInterestEditingAccount(acc);
                              setInterestDraft({ ...initial });
                            }}
                            className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px] font-medium border transition-all cursor-pointer whitespace-nowrap ${
                              cfg.enabled
                                ? 'bg-emerald-950/50 border-emerald-800/60 text-emerald-300 hover:bg-emerald-900/50'
                                : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                            }`}
                            title={interestLabel}
                            aria-label={`Auto interest for ${acc.name}: ${interestLabel}`}
                          >
                            <Percent className="w-3 h-3 shrink-0" />
                            <span className="font-mono">
                              {cfg.enabled ? `${Number(cfg.apyPercent).toFixed(2)}%` : 'Off'}
                            </span>
                            {nextIso && (
                              <>
                                <span className="text-[9.5px] text-emerald-400/80 font-mono">
                                  {nextIso.slice(5)}
                                </span>
                                <span className="text-[9.5px] text-amber-300 font-mono font-semibold">
                                  {nextEstText}
                                </span>
                              </>
                            )}
                          </button>
                        );
                      })()}
                    </td>
                    <td className="px-2 py-1.5">
                      <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto py-0.5">
                        {budget.people.map(p => {
                          const isChecked = enabledList.includes(p.id);
                          const isCredit = p.name.toLowerCase() === 'credit' || p.role === 'Credit';
                          const activeNonCredits = budget.people.filter(pe => enabledList.includes(pe.id) && pe.name.toLowerCase() !== 'credit' && pe.role !== 'Credit');
                          const defaultSplit = isCredit ? 0 : (100 / Math.max(1, activeNonCredits.length));
                          const currentVal = (acc.overflowSplits?.[p.id] !== undefined)
                            ? parseFloat(acc.overflowSplits[p.id])
                            : (acc.saveExtraSplits?.[p.id] !== undefined
                                ? parseFloat(acc.saveExtraSplits[p.id])
                                : Math.round(defaultSplit * 10) / 10);
                          const showSplitInput = isChecked && activeNonCredits.length > 0;

                          return (
                            <div
                              key={p.id}
                              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg text-xs font-bold border transition-all shrink-0 ${
                                isChecked
                                  ? 'bg-purple-950/70 border-purple-600/60 text-purple-200'
                                  : 'bg-slate-900/60 border-slate-800 text-slate-500 opacity-50 hover:opacity-90'
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  let updated;
                                  if (isChecked) {
                                    if (enabledList.length <= 1) return;
                                    updated = enabledList.filter(id => id !== p.id);
                                  } else {
                                    updated = [...enabledList, p.id];
                                  }
                                  updateAccount(acc.id, { enabledEarners: updated });

                                  // Propagate earner change to all bills assigned to this account
                                  const activePeopleIds = updated.filter(id => {
                                    const person = budget.people.find(pe => pe.id === id);
                                    return person && person.name.toLowerCase() !== 'credit' && person.role !== 'Credit';
                                  });
                                  const billsForAccount = budget.bills.filter(b => b.accountId === acc.id && !b.isArchived);
                                  billsForAccount.forEach(b => {
                                    const count = activePeopleIds.length;
                                    if (count === 0) return;
                                    const evenSplit = Math.round((100 / count) * 100) / 100;
                                    const newSplits = {};
                                    budget.people.forEach(pe => { newSplits[pe.id] = 0; });
                                    activePeopleIds.forEach((id, idx) => {
                                      if (idx === count - 1) {
                                        const soFar = activePeopleIds.slice(0, -1).reduce((s, pid) => s + (newSplits[pid] || 0), 0);
                                        newSplits[id] = Math.round((100 - soFar) * 100) / 100;
                                      } else {
                                        newSplits[id] = evenSplit;
                                      }
                                    });
                                    updateBill(b.id, { splits: newSplits });
                                  });
                                }}
                                className="flex items-center gap-1 cursor-pointer hover:text-white"
                                title={isChecked ? `Click to exclude ${p.name}` : `Click to include ${p.name}`}
                              >
                                <span className={`w-1.5 h-1.5 rounded-full ${isChecked ? 'bg-purple-400' : 'bg-slate-600'}`} />
                                <span>{p.name.split(' ')[0]}</span>
                                {!showSplitInput && <span className="text-[10px]">{isChecked ? '✓' : '-'}</span>}
                              </button>

                              {showSplitInput && (
                                <div className="inline-flex items-center gap-0.5 pl-1.5 border-l border-purple-800/60">
                                  <input
                                    type="text"
                                    inputMode="numeric"
                                    value={currentVal}
                                    onChange={e => {
                                      const val = e.target.value.replace(/[^0-9.]/g, '');
                                      const num = Math.max(0, Math.min(100, parseFloat(val) || 0));
                                      const activeEarners = budget.people.filter(pe => enabledList.includes(pe.id));
                                      let nextSplits = { ...(acc.overflowSplits || acc.saveExtraSplits || {}) };
                                      if (activeEarners.length === 2) {
                                        const other = activeEarners.find(pe => pe.id !== p.id);
                                        nextSplits[p.id] = num;
                                        if (other) nextSplits[other.id] = Math.max(0, 100 - num);
                                      } else {
                                        nextSplits[p.id] = num;
                                      }
                                      updateAccount(acc.id, { overflowSplits: nextSplits, saveExtraSplits: nextSplits });
                                    }}
                                    className="w-8 text-center font-mono font-bold text-emerald-400 bg-slate-900/90 rounded px-1 py-0 border border-purple-500/40 focus:border-emerald-400 focus:outline-none text-xs"
                                  />
                                  <span className="text-purple-300 text-[10px] font-bold">%</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setClearAccId(acc.id);
                            setIsClearAccConfirmOpen(true);
                          }}
                          className="p-1 text-slate-400 hover:text-amber-400 hover:bg-amber-950/40 rounded transition-colors cursor-pointer"
                          title={`Clear all transactions and reset balance for ${acc.name}`}
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteConfirm({
                            kind: 'account',
                            id: acc.id,
                            name: acc.name || 'Unnamed Account',
                            title: 'Delete Account?',
                            message: 'Permanently delete this account and remove its linked funding goals, loans, and split allocations? This cannot be undone.'
                          })}
                          className="p-1 text-slate-500 hover:text-rose-400 hover:bg-rose-950/40 rounded transition-colors cursor-pointer"
                          title="Delete Account"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* SETUP: EARNERS */}
      <div className="space-y-3 pt-3">
        {/* Earners Header & Action Bar */}
        <div className="flex items-center justify-between gap-3 pb-2 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Users className="w-4 h-4 text-purple-400" />
            <h3 className="text-xs font-bold text-slate-100">
              Household Earners ({budget.people.length})
            </h3>
            <span className="text-[11px] text-slate-400 hidden sm:inline">&bull; Configure incomes and pay frequency schedules</span>
          </div>
          <button
            type="button"
            onClick={() => setIsAddPersonModalOpen(true)}
            className="flex items-center gap-1.5 px-3 py-1 bg-purple-600 hover:bg-purple-500 text-white rounded-lg text-xs font-semibold shadow-sm transition-all cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Member</span>
          </button>
        </div>

        {/* Pop-up Modal: Add New Person */}
        {isAddPersonModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in">
            <div
              ref={addPersonModalRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="add-person-modal-title"
              className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md p-6 shadow-2xl space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <h3 id="add-person-modal-title" className="text-base font-bold text-slate-100 flex items-center gap-2">
                  <div className="w-8 h-8 rounded-lg bg-purple-600/20 flex items-center justify-center text-purple-400">
                    <Plus className="w-4 h-4" />
                  </div>
                  Add Household Earner
                </h3>
                <button
                  type="button"
                  onClick={() => setIsAddPersonModalOpen(false)}
                  className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <form onSubmit={(e) => {
                e.preventDefault();
                if (!newPersonForm.name) return;
                addPerson(newPersonForm);
                setNewPersonForm({ name: '', role: 'Member', payFrequency: 'bi-weekly', grossPerPay: 0, netPerPay: 0, payDay1: 15, payDay2: 'last', payOffsetDays: 0 });
                setIsAddPersonModalOpen(false);
              }} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Full Name / Display Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Taylor Swift"
                    value={newPersonForm.name}
                    onChange={e => setNewPersonForm({ ...newPersonForm, name: e.target.value })}
                    className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-slate-100 focus:outline-none focus:border-purple-500"
                    autoFocus
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Role / Description</label>
                    <input
                      type="text"
                      placeholder="Primary / Secondary"
                      value={newPersonForm.role}
                      onChange={e => setNewPersonForm({ ...newPersonForm, role: e.target.value })}
                      className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-slate-100 focus:outline-none focus:border-purple-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Pay Frequency</label>
                    <select
                      value={newPersonForm.payFrequency}
                      onChange={e => setNewPersonForm({ ...newPersonForm, payFrequency: e.target.value })}
                      className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-slate-100 focus:outline-none focus:border-purple-500"
                    >
                      <option value="bi-weekly">Bi-weekly (26/yr)</option>
                      <option value="semi-monthly">Semi-Monthly (24/yr)</option>
                      <option value="monthly">Monthly (12/yr)</option>
                      <option value="weekly">Weekly (52/yr)</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Gross Per Pay ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      placeholder="0.00"
                      value={newPersonForm.grossPerPay}
                      onChange={e => setNewPersonForm({ ...newPersonForm, grossPerPay: parseFloat(e.target.value) || 0 })}
                      className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-slate-100 font-mono focus:outline-none focus:border-purple-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Net Per Pay ($) *</label>
                    <input
                      type="number"
                      step="0.01"
                      required
                      placeholder="0.00"
                      value={newPersonForm.netPerPay}
                      onChange={e => setNewPersonForm({ ...newPersonForm, netPerPay: parseFloat(e.target.value) || 0 })}
                      className="w-full px-3 py-2 text-sm bg-slate-950 border border-slate-700 rounded-xl text-emerald-400 font-mono font-bold focus:outline-none focus:border-purple-500"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => setIsAddPersonModalOpen(false)}
                    className="px-4 py-2 rounded-xl text-xs font-medium text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-5 py-2 rounded-xl text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white shadow-md shadow-purple-600/20 transition-all cursor-pointer"
                  >
                    Add Earner
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* High-Density Earners Table */}
        <div className="rounded-xl border border-slate-800 bg-slate-950/60 shadow-md">
          <table className="w-full min-w-[880px] text-left text-xs text-slate-300 border-separate border-spacing-0">
            <thead className="sticky top-0 z-30 bg-slate-900 text-slate-200 uppercase font-medium text-[9px] shadow-md">
              <tr>
                <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[200px] w-[20%] border-t-2 border-b-2 border-l-2 border-amber-400 rounded-l-lg">Member Name</th>
                <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[160px] w-[16%] border-t-2 border-b-2 border-amber-400">Pay Frequency</th>
                <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[180px] w-[18%] border-t-2 border-b-2 border-amber-400">Schedule &amp; Next Date</th>
                <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[110px] w-[11%] border-t-2 border-b-2 border-amber-400">Gross / Pay ($)</th>
                <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[110px] w-[11%] border-t-2 border-b-2 border-amber-400">Net / Pay ($)</th>
                <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[180px] w-[18%] border-t-2 border-b-2 border-amber-400">Account Goals / Allocations</th>
                <th className="sticky top-0 z-20 bg-slate-900 px-3 py-2 min-w-[50px] w-[6%] text-right border-t-2 border-b-2 border-r-2 border-amber-400 rounded-r-lg">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {budget.people.length === 0 ? (
                <tr>
                  <td colSpan={7} className="p-4 text-center text-slate-500 italic text-xs">No earners found.</td>
                </tr>
              ) : (
                budget.people.map(person => {
                  const goalsCount = (budget.fundingGoals || []).filter(g => g.contributorId === person.id).length;
                  const personTotals = calculateDashboardTotalsForContributor(person.id, budget.fundingGoals || [], budget);

                  return (
                    <tr key={person.id} className="hover:bg-slate-900/50 transition-colors">
                      <td className="px-3 py-1.5 font-bold text-slate-200 min-w-[200px]">
                        <input
                          type="text"
                          value={person.name}
                          onChange={e => updatePerson(person.id, { name: e.target.value })}
                          className="bg-transparent border-b border-transparent hover:border-slate-700 focus:border-purple-500 focus:outline-none w-full min-w-[180px] text-xs font-bold text-slate-100"
                          placeholder="Member Name"
                          title={person.name}
                        />
                      </td>
                      <td className="px-3 py-1.5">
                        <select
                          value={person.payFrequency}
                          onChange={e => updatePerson(person.id, { payFrequency: e.target.value })}
                          className="w-full bg-slate-900 border border-slate-800 rounded px-2 py-1 text-slate-200 text-xs focus:border-purple-500 focus:outline-none cursor-pointer capitalize"
                        >
                          <option value="bi-weekly">Bi-weekly (26/yr)</option>
                          <option value="semi-monthly">Semi-Monthly (24/yr)</option>
                          <option value="monthly">Monthly (12/yr)</option>
                          <option value="weekly">Weekly (52/yr)</option>
                        </select>
                      </td>
                      <td className="px-3 py-1.5">
                        {(() => {
                          const resolved = resolveEarnerScheduleDates(person, { refIso: todayIso, count: 1 });
                          const nextIso = resolved.nextDate;
                          const overrides = personMatrixOverrides.get(person.id) || [];
                          const firstOv = overrides[0] || null;
                          const ovTooltip = overrides.length > 0
                            ? overrides.map(o => `${o.accountName}: ${o.overrideIso} (${fmtMoney(o.amount)}) overrides scheduled ${o.scheduledIso || 'date'}`).join('\n')
                            : undefined;
                          return (
                            <div className="space-y-1">
                              <button
                                type="button"
                                onClick={() => {
                                  const norm = normalizeEarnerSchedule(person);
                                  setScheduleEditingPerson(person);
                                  setScheduleDraft({
                                    ...norm,
                                    postingOffsetBusinessDaysRaw: String(norm.postingOffsetBusinessDays),
                                    payOffsetDaysRaw: String(norm.payOffsetDays)
                                  });
                                }}
                                className="w-full text-left px-2 py-1 rounded-lg bg-slate-900/80 hover:bg-slate-800 border border-slate-800 hover:border-purple-600/60 transition-colors cursor-pointer"
                                title={resolved.description}
                              >
                                <span className="flex items-center gap-1 text-[10.5px] text-purple-300 font-medium truncate">
                                  <Calendar className="w-3 h-3 shrink-0" />
                                  <span className="truncate">{nextIso ? `Next: ${nextIso}` : 'Configure'}</span>
                                </span>
                                <span className="block text-[9.5px] text-slate-500 truncate mt-0.5">
                                  {resolved.description}
                                </span>
                              </button>
                              {firstOv && (
                                <span
                                  data-testid="person-matrix-override-badge"
                                  title={ovTooltip}
                                  className="inline-flex items-center gap-1 max-w-full px-1.5 py-0.5 rounded bg-sky-950/60 border border-sky-700/60 text-sky-200 text-[9.5px] font-mono truncate"
                                >
                                  <span className="truncate">
                                    Override: {firstOv.accountName.split(' ')[0]} {firstOv.overrideIso.slice(5)} (sched {firstOv.scheduledIso ? firstOv.scheduledIso.slice(5) : 'other'}){overrides.length > 1 ? ` +${overrides.length - 1}` : ''}
                                  </span>
                                </span>
                              )}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="px-3 py-1.5 font-mono">
                        <div className="flex items-center gap-1">
                          <span className="text-[11px] text-slate-500">$</span>
                          <input
                            type="number"
                            step="0.01"
                            value={person.grossPerPay}
                            onChange={e => updatePerson(person.id, { grossPerPay: parseFloat(e.target.value) || 0 })}
                            className="w-20 bg-slate-900 border border-slate-800 rounded px-2 py-1 text-slate-200 font-mono text-xs focus:border-purple-500 focus:outline-none"
                          />
                        </div>
                      </td>
                      <td className="px-3 py-1.5 font-mono">
                        <div className="flex items-center gap-1">
                          <span className="text-[11px] text-emerald-500 font-bold">$</span>
                          <input
                            type="number"
                            step="0.01"
                            value={person.netPerPay}
                            onChange={e => updatePerson(person.id, { netPerPay: parseFloat(e.target.value) || 0 })}
                            className="w-20 bg-slate-900 border border-slate-800 rounded px-2 py-1 text-emerald-400 font-bold font-mono text-xs focus:border-purple-500 focus:outline-none"
                          />
                        </div>
                      </td>
                      <td className="px-3 py-1.5">
                        <button
                          type="button"
                          onClick={() => setAllocEditingPerson(person)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-purple-950/40 hover:bg-purple-900/60 text-purple-300 border border-purple-800/50 hover:border-purple-700 transition-all cursor-pointer"
                          title="Configure Direct Deposit Allocations & Funding Goals"
                        >
                          <Target className="w-3.5 h-3.5 text-purple-400" />
                          <span>
                            {goalsCount > 0 
                              ? `${goalsCount} Goal${goalsCount > 1 ? 's' : ''} (${fmtMoney(personTotals.monthlyTotal)}/mo)` 
                              : 'Set Goals / Allocations'}
                          </span>
                        </button>
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        <button
                          type="button"
                          onClick={() => setDeleteConfirm({
                            kind: 'person',
                            id: person.id,
                            name: person.name || 'Unnamed Member',
                            title: 'Delete Household Earner?',
                            message: 'Permanently delete this household earner and remove their funding goals and bill split allocations? This cannot be undone.'
                          })}
                          className="p-1 text-slate-500 hover:text-rose-400 rounded transition-colors cursor-pointer"
                          title="Delete Member"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Direct Deposit & Goal Allocation Modal */}
        {allocEditingPerson && (() => {
          const personTotals = calculateDashboardTotalsForContributor(
            allocEditingPerson.id,
            budget.fundingGoals || [],
            budget
          );
          const payFreq = allocEditingPerson.payFrequency || 'semi-monthly';
          const goalsForPerson = (budget.fundingGoals || []).filter(g => g.contributorId === allocEditingPerson.id);

          // Generic goals-versus-bills coverage indicator
          const totalBillsMonthlyForPerson = (budget.accounts || []).reduce((sum, acc) => {
            return sum + getPersonBillMonthlyPortionForAccount(allocEditingPerson, acc.id, budget);
          }, 0);
          const totalGoalsMonthly = personTotals.monthlyTotal || 0;
          const isCoverageAdequate = totalBillsMonthlyForPerson > 0 && totalGoalsMonthly >= totalBillsMonthlyForPerson;
          const coveragePct = totalBillsMonthlyForPerson > 0
            ? Math.round((totalGoalsMonthly / totalBillsMonthlyForPerson) * 100)
            : 100;

          return (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 overflow-y-auto">
              <div className="bg-slate-900 border border-slate-700/80 rounded-2xl w-full max-w-2xl shadow-2xl p-5 space-y-4 max-h-[90vh] flex flex-col">
                <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-xl bg-purple-600/20 flex items-center justify-center text-purple-400">
                      <Target className="w-4 h-4" />
                    </div>
                    <div>
                      <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
                        <span>Account Funding Goals &amp; Allocations</span>
                        <span className="text-xs px-2 py-0.5 rounded-full bg-purple-950 border border-purple-800 text-purple-300 font-normal font-mono capitalize">
                          {allocEditingPerson.name} ({allocEditingPerson.payFrequency})
                        </span>
                      </h3>
                      <p className="text-xs text-slate-400 mt-0.5">
                        Set target deposit goals per account. Projected bills are covered first, and surplus automatically overflows to Extra Savings.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAllocEditingPerson(null)}
                    className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {/* Net Pay & Goals Overview Bar */}
                <div className="grid grid-cols-3 gap-2 p-3 rounded-xl bg-slate-950/80 border border-slate-800 font-mono text-xs">
                  <div>
                    <span className="text-slate-400 block text-[10px] font-sans uppercase">Net Pay / Paycheck</span>
                    <span className="text-emerald-400 font-bold text-sm">{fmtMoney(allocEditingPerson.netPerPay)}</span>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[10px] font-sans uppercase">Total Monthly Goals</span>
                    <span className="text-purple-300 font-bold text-sm">
                      {fmtMoney(personTotals.monthlyTotal)}
                      <span className="text-[10px] text-slate-400 font-normal"> / mo</span>
                    </span>
                  </div>
                  <div className="text-right">
                    <span className="text-slate-400 block text-[10px] font-sans uppercase">Deposit / Paycheck</span>
                    <span className="text-slate-200 font-bold text-sm">
                      {fmtMoney(personTotals.perPaycheckTotal)}
                      <span className="text-[10px] text-slate-400 font-normal"> / pay</span>
                    </span>
                  </div>
                </div>

                {/* Generic Goals-versus-Bills Coverage Indicator */}
                {totalBillsMonthlyForPerson > 0 && (
                  <div className={`p-2.5 rounded-xl border flex items-center justify-between text-xs font-mono ${
                    isCoverageAdequate
                      ? 'bg-emerald-950/50 border-emerald-800/60 text-emerald-200'
                      : 'bg-amber-950/50 border-amber-800/60 text-amber-200'
                  }`}>
                    <span className="flex items-center gap-1.5 font-sans font-semibold">
                      {isCoverageAdequate ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                      ) : (
                        <AlertTriangle className="w-4 h-4 text-amber-400" />
                      )}
                      Goals vs. Bills Coverage ({coveragePct}%):
                    </span>
                    <span className={`font-bold ${isCoverageAdequate ? 'text-emerald-300' : 'text-amber-300'}`}>
                      {fmtMoney(totalGoalsMonthly)} / mo goals vs. {fmtMoney(totalBillsMonthlyForPerson)} / mo bills
                    </span>
                  </div>
                )}

                {/* Account Funding Goals List */}
                <div className="space-y-3 overflow-y-auto pr-1 flex-1">
                  {(budget.accounts || []).map(acc => {
                    const accGoals = (budget.fundingGoals || []).filter(
                      g => g.contributorId === allocEditingPerson.id && g.accountId === acc.id
                    );
                    const billPortionMonthly = getPersonBillMonthlyPortionForAccount(allocEditingPerson, acc.id, budget);
                    const billPortionPerPay = getPersonBillPerPaycheckPortionForAccount(allocEditingPerson, acc.id, budget);
                    const depositAmt = getPersonDepositAmountForAccount(allocEditingPerson, acc.id, budget);
                    const extraBufferAmt = getPersonExtraSavingsDepositAmountForAccount(allocEditingPerson, acc.id, budget);

                    return (
                      <div key={acc.id} className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 hover:border-slate-700/80 transition-all space-y-2.5">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <div className={`w-3 h-3 rounded-full bg-${acc.color || 'blue'}-500`} />
                            <span className="font-bold text-slate-100 text-xs">{acc.name}</span>
                            <span className="text-[10px] px-1.5 py-0.2 bg-slate-800 text-slate-400 rounded uppercase">{acc.type}</span>
                          </div>
                          <div className="text-right font-mono text-[11px]">
                            <span className="text-slate-400">Projected Bills: </span>
                            <span className="text-slate-200 font-semibold">{fmtMoney(billPortionPerPay)}</span>
                            <span className="text-[10px] text-slate-500"> / pay ({fmtMoney(billPortionMonthly)}/mo)</span>
                          </div>
                        </div>

                        {/* Existing Goals for this Account */}
                        <div className="space-y-2 pt-1 border-t border-slate-800">
                          {accGoals.length === 0 ? (
                            <div className="text-[11px] text-slate-500 italic py-1 flex items-center justify-between">
                              <span>No custom funding goals set (dynamically pays exact bills: {fmtMoney(billPortionPerPay)}/pay).</span>
                              <button
                                type="button"
                                onClick={() => {
                                  addFundingGoal({
                                    contributorId: allocEditingPerson.id,
                                    accountId: acc.id,
                                    name: `${acc.name.split(' ')[0]} Goal`,
                                    amountPerPay: billPortionPerPay > 0 ? billPortionPerPay : 50
                                  });
                                }}
                                className="px-2 py-0.5 rounded text-[10px] font-semibold bg-purple-950 hover:bg-purple-900 text-purple-300 border border-purple-800/60 transition-colors cursor-pointer"
                              >
                                + Add Goal
                              </button>
                            </div>
                          ) : (
                            accGoals.map(goal => {
                              const monthly = goalMonthlyDisplay(goal, payFreq);
                              const perPay = goalPerPay(goal);

                              return (
                                <div key={goal.id} className="flex flex-wrap items-center gap-2 p-2 rounded-lg bg-slate-900 border border-slate-800 text-xs">
                                  <input
                                    type="text"
                                    value={goal.name}
                                    onChange={e => updateFundingGoal(goal.id, { name: e.target.value })}
                                    placeholder="Goal Name"
                                    className="flex-1 min-w-[130px] bg-slate-950 border border-slate-700/60 rounded px-2 py-1 text-slate-200 text-xs focus:outline-none focus:border-purple-500"
                                  />
                                  <div className="flex items-center gap-1">
                                    <span className="text-slate-500 font-mono">$</span>
                                    <input
                                      type="number"
                                      step="0.01"
                                      value={goal.amountPerPay || 0}
                                      onChange={e => updateFundingGoal(goal.id, { amountPerPay: parseFloat(e.target.value) || 0 })}
                                      className="w-24 bg-slate-950 border border-slate-700/60 rounded px-2 py-1 text-slate-100 font-mono font-bold text-xs focus:outline-none focus:border-purple-500"
                                    />
                                    <span className="text-[10px] text-slate-500">/ pay</span>
                                  </div>
                                  <div className="text-right font-mono text-[10px] text-slate-400 min-w-[110px]">
                                    <span className="text-purple-300 font-bold">{fmtMoney(monthly)}</span>
                                    <span className="block text-[9px] text-slate-500">/ mo baseline</span>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => setDeleteConfirm({
                                      kind: 'goal',
                                      id: goal.id,
                                      name: goal.name || 'Unnamed Goal',
                                      title: 'Delete Funding Goal?',
                                      message: 'Permanently delete this funding goal? This cannot be undone.'
                                    })}
                                    className="p-1 text-slate-500 hover:text-rose-400 transition-colors cursor-pointer"
                                    title="Delete Goal"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              );
                            })
                          )}

                          {accGoals.length > 0 && (
                            <div className="flex items-center justify-between pt-1">
                              <button
                                type="button"
                                onClick={() => {
                                  addFundingGoal({
                                    contributorId: allocEditingPerson.id,
                                    accountId: acc.id,
                                    name: 'Additional Goal',
                                    amountPerPay: 25
                                  });
                                }}
                                className="text-[10px] text-purple-400 hover:text-purple-300 font-semibold cursor-pointer"
                              >
                                + Add another goal to this account
                              </button>
                              <div className="text-right font-mono text-[11px]">
                                <span className="text-slate-400 text-[10px]">Account Deposit: </span>
                                <span className="text-emerald-400 font-bold">{fmtMoney(depositAmt)}</span>
                                <span className="text-[10px] text-slate-500"> / pay ({fmtMoney(accGoals.reduce((s, g) => s + goalMonthlyDisplay(g, payFreq), 0))}/mo)</span>
                              </div>
                            </div>
                          )}
                        </div>

                        {/* Live Auto-Buffer Savings Badge */}
                        <div className="flex items-center justify-between text-[11px] font-mono pt-1">
                          <div className="flex items-center gap-1.5">
                            {extraBufferAmt > 0 ? (
                              <span className="inline-flex items-center gap-1 text-emerald-400 bg-emerald-950/60 border border-emerald-800/50 px-2 py-0.5 rounded-md text-[10px] font-semibold">
                                <PiggyBank className="w-3 h-3 text-emerald-400" />
                                <span>+{fmtMoney(extraBufferAmt)} / pay ({fmtMoney(payFreq === 'semi-monthly' ? extraBufferAmt * 2 : (extraBufferAmt * 26) / 12)}/mo) → Extra Savings Overflow</span>
                              </span>
                            ) : depositAmt < billPortionPerPay && accGoals.length > 0 ? (
                              <span className="inline-flex items-center gap-1 text-amber-400 bg-amber-950/50 border border-amber-800/40 px-2 py-0.5 rounded-md text-[10px]">
                                <AlertTriangle className="w-3 h-3 text-amber-400" />
                                <span>Funding Shortfall: -{fmtMoney(billPortionPerPay - depositAmt)} / pay</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-slate-400 text-[10px]">
                                <Check className="w-3 h-3 text-slate-500" />
                                <span>100% covers projected bills</span>
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Modal Footer */}
                <div className="flex items-center justify-between pt-3 border-t border-slate-800">
                  <p className="text-[11px] text-slate-400">
                    Changes save automatically and synchronize with Dashboard and Transactions.
                  </p>
                  <button
                    type="button"
                    onClick={() => setAllocEditingPerson(null)}
                    className="px-5 py-2 rounded-xl text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white shadow-md shadow-purple-600/20 transition-all cursor-pointer"
                  >
                    Done
                  </button>
                </div>
              </div>
            </div>
          );
        })()}
      </div>

      {/* Earner Schedule Editor Modal */}
      {scheduleEditingPerson && scheduleDraft && (() => {
        const previewSchedule = normalizeEarnerSchedule({
          ...scheduleDraft,
          postingOffsetBusinessDays: scheduleDraft.postingOffsetBusinessDaysRaw ?? scheduleDraft.postingOffsetBusinessDays,
          payOffsetDays: scheduleDraft.payOffsetDaysRaw ?? scheduleDraft.payOffsetDays
        });
        const previewResolved = resolveEarnerScheduleDates(
          { ...scheduleEditingPerson, ...previewSchedule },
          { refIso: todayIso, count: 6 }
        );
        const next6 = previewResolved.nextOccurrences;
        const monthlyIncomePreview = previewSchedule.payFrequency === 'semi-monthly'
          ? round2((parseMoney(scheduleEditingPerson.netPerPay, 0)) * 2)
          : previewSchedule.payFrequency === 'bi-weekly'
            ? round2((parseMoney(scheduleEditingPerson.netPerPay, 0) * 26) / 12)
            : previewSchedule.payFrequency === 'weekly'
              ? round2((parseMoney(scheduleEditingPerson.netPerPay, 0) * 52) / 12)
              : round2(parseMoney(scheduleEditingPerson.netPerPay, 0));

        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 overflow-y-auto"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setScheduleEditingPerson(null);
                setScheduleDraft(null);
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="earner-schedule-modal-title"
              className="bg-slate-900 border border-slate-700/80 rounded-2xl w-full max-w-lg shadow-2xl p-5 space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div>
                  <h3 id="earner-schedule-modal-title" className="text-base font-bold text-slate-100 flex items-center gap-2">
                    <Calendar className="w-4 h-4 text-purple-400" />
                    <span>Schedule: {scheduleEditingPerson.name}</span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Configure nominal pay dates, bank holiday adjustment, and posting offset.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setScheduleEditingPerson(null);
                    setScheduleDraft(null);
                  }}
                  className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg cursor-pointer"
                  aria-label="Close schedule editor"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-slate-300 font-medium mb-1">Frequency</label>
                  <select
                    value={scheduleDraft.payFrequency}
                    onChange={e => setScheduleDraft({ ...scheduleDraft, payFrequency: e.target.value })}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 focus:outline-none focus:border-purple-500"
                  >
                    <option value="weekly">Weekly</option>
                    <option value="bi-weekly">Bi-Weekly</option>
                    <option value="semi-monthly">Semi-Monthly</option>
                    <option value="monthly">Monthly</option>
                  </select>
                </div>

                <div className="flex items-end pb-1">
                  <label className="inline-flex items-center gap-2 text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={scheduleDraft.isActive !== false}
                      onChange={e => setScheduleDraft({ ...scheduleDraft, isActive: e.target.checked })}
                      className="rounded bg-slate-950 border-slate-700 text-purple-500 focus:ring-0"
                    />
                    <span>Active schedule</span>
                  </label>
                </div>

                {(scheduleDraft.payFrequency === 'bi-weekly' || scheduleDraft.payFrequency === 'weekly') && (
                  <div className="col-span-2">
                    <label className="block text-slate-300 font-medium mb-1">Anchor Date (known pay date)</label>
                    <input
                      type="date"
                      value={scheduleDraft.anchorDate || ''}
                      onChange={e => setScheduleDraft({ ...scheduleDraft, anchorDate: e.target.value })}
                      className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 font-mono focus:outline-none focus:border-purple-500"
                    />
                  </div>
                )}

                {(scheduleDraft.payFrequency === 'semi-monthly' || scheduleDraft.payFrequency === 'monthly' || (scheduleDraft.payFrequency === 'bi-weekly' && !scheduleDraft.anchorDate)) && (
                  <div>
                    <label className="block text-slate-300 font-medium mb-1">
                      {scheduleDraft.payFrequency === 'bi-weekly' ? 'Fallback Nominal Day 1' : 'Nominal Day 1'}
                    </label>
                    <input
                      type="text"
                      value={scheduleDraft.payDay1}
                      onChange={e => setScheduleDraft({ ...scheduleDraft, payDay1: e.target.value })}
                      placeholder="15 or last"
                      className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 font-mono focus:outline-none focus:border-purple-500"
                    />
                  </div>
                )}

                {(scheduleDraft.payFrequency === 'semi-monthly' || (scheduleDraft.payFrequency === 'bi-weekly' && !scheduleDraft.anchorDate)) && (
                  <div>
                    <label className="block text-slate-300 font-medium mb-1">
                      {scheduleDraft.payFrequency === 'bi-weekly' ? 'Fallback Nominal Day 2' : 'Nominal Day 2'}
                    </label>
                    <input
                      type="text"
                      value={scheduleDraft.payDay2}
                      onChange={e => setScheduleDraft({ ...scheduleDraft, payDay2: e.target.value })}
                      placeholder="last"
                      className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 font-mono focus:outline-none focus:border-purple-500"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-slate-300 font-medium mb-1">Business-Day Adjustment</label>
                  <select
                    value={scheduleDraft.businessDayAdjustment}
                    onChange={e => setScheduleDraft({ ...scheduleDraft, businessDayAdjustment: e.target.value })}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 focus:outline-none focus:border-purple-500"
                  >
                    <option value="none">None</option>
                    <option value="prior">Prior Business Day</option>
                    <option value="next">Next Business Day</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-300 font-medium mb-1">Posting Offset (biz days)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={scheduleDraft.postingOffsetBusinessDaysRaw ?? String(scheduleDraft.postingOffsetBusinessDays ?? 0)}
                    onChange={e => {
                      const raw = e.target.value;
                      if (/^-?\d*$/.test(raw)) {
                        setScheduleDraft({ ...scheduleDraft, postingOffsetBusinessDaysRaw: raw });
                      }
                    }}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 font-mono focus:outline-none focus:border-purple-500"
                  />
                  <span className="text-[10px] text-slate-500 block mt-0.5">-1 = 1 business day prior (overrides calendar offset)</span>
                </div>

                <div className="col-span-2">
                  <div className="flex items-center justify-between mb-1">
                    <label htmlFor="schedule-calendar-day-offset" className="block text-slate-300 font-medium">Calendar Day Offset (legacy)</label>
                    <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                      previewResolved.offsetMode === 'business'
                        ? 'bg-purple-950/60 border-purple-700/60 text-purple-300'
                        : previewResolved.offsetMode === 'calendar'
                          ? 'bg-amber-950/60 border-amber-700/60 text-amber-300'
                          : 'bg-slate-900 border-slate-700 text-slate-400'
                    }`}>
                      {previewResolved.offsetMode === 'business'
                        ? `Active: Business Day (${previewSchedule.postingOffsetBusinessDays} biz day${Math.abs(previewSchedule.postingOffsetBusinessDays) === 1 ? '' : 's'})`
                        : previewResolved.offsetMode === 'calendar'
                          ? `Active: Calendar Day (${previewSchedule.payOffsetDays} day${Math.abs(previewSchedule.payOffsetDays) === 1 ? '' : 's'})`
                          : 'Active: No Offset'}
                    </span>
                  </div>
                  <input
                    id="schedule-calendar-day-offset"
                    type="text"
                    inputMode="numeric"
                    value={scheduleDraft.payOffsetDaysRaw ?? String(scheduleDraft.payOffsetDays ?? 0)}
                    onChange={e => {
                      const raw = e.target.value;
                      if (/^-?\d*$/.test(raw)) {
                        setScheduleDraft({ ...scheduleDraft, payOffsetDaysRaw: raw });
                      }
                    }}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 font-mono focus:outline-none focus:border-purple-500"
                  />
                  <span className="text-[10px] text-slate-500 block mt-0.5">
                    -2 = 2 calendar days earlier. Used only when Posting Offset (biz days) is 0.
                  </span>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2 text-xs">
                <div className="flex items-center justify-between font-mono">
                  <span className="text-slate-400 font-sans">Net / Pay: <strong className="text-emerald-400 font-mono">{fmtMoney(scheduleEditingPerson.netPerPay || 0)}</strong></span>
                  <span className="text-slate-400 font-sans">Monthly Income: <strong className="text-emerald-400 font-mono">{fmtMoney(monthlyIncomePreview)}</strong></span>
                </div>
                <div className="pt-2 border-t border-slate-800/80">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block mb-1.5">Preview: Next 6 Occurrence Dates (US Federal Holidays)</span>
                  {next6.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {next6.map(iso => (
                        <span key={iso} className="px-2 py-0.5 rounded bg-purple-950/60 border border-purple-800/60 text-purple-200 font-mono text-[11px]">
                          {iso}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-[11px] text-slate-500 italic">No future dates (schedule inactive).</span>
                  )}
                </div>
                {(() => {
                  const modalOverrides = personMatrixOverrides.get(scheduleEditingPerson.id) || [];
                  if (modalOverrides.length === 0) return null;
                  return (
                    <div data-testid="schedule-modal-matrix-overrides" className="pt-2 border-t border-slate-800/80 space-y-1">
                      <span className="text-[10px] uppercase font-bold text-sky-300 block">Active Account Matrix Overrides</span>
                      {modalOverrides.map(ov => (
                        <div key={`${ov.accountId}-${ov.overrideIso}`} className="text-[11px] font-mono text-sky-200 bg-sky-950/40 border border-sky-800/50 rounded px-2 py-1">
                          {ov.accountName}: {ov.overrideIso} ({fmtMoney(ov.amount)}) overrides scheduled {ov.scheduledIso || 'date'}
                        </div>
                      ))}
                    </div>
                  );
                })()}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setScheduleEditingPerson(null);
                    setScheduleDraft(null);
                  }}
                  className="px-4 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const saved = normalizeEarnerSchedule({
                      ...scheduleDraft,
                      postingOffsetBusinessDays: scheduleDraft.postingOffsetBusinessDaysRaw ?? scheduleDraft.postingOffsetBusinessDays,
                      payOffsetDays: scheduleDraft.payOffsetDaysRaw ?? scheduleDraft.payOffsetDays
                    });
                    updatePerson(scheduleEditingPerson.id, saved);
                    setScheduleEditingPerson(null);
                    setScheduleDraft(null);
                  }}
                  className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white cursor-pointer"
                >
                  Save Schedule
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Account Auto-Interest Settings Modal */}
      {interestEditingAccount && interestDraft && (() => {
        const nextCreditIso = interestDraft.enabled ? getNextInterestCreditDate(interestDraft, todayIso) : null;
        const previewEst = interestPreviewEst;

        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 overflow-y-auto"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setInterestEditingAccount(null);
                setInterestDraft(null);
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="interest-settings-modal-title"
              tabIndex={-1}
              className="bg-slate-900 border border-slate-700/80 rounded-2xl w-full max-w-lg shadow-2xl p-5 space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div>
                  <h3 id="interest-settings-modal-title" className="text-base font-bold text-slate-100 flex items-center gap-2">
                    <Percent className="w-4 h-4 text-emerald-400" />
                    <span>Auto-Interest: {interestEditingAccount.name}</span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Interest routes to Reg. Balance basis is Total End (Reg + Extra). Past locked actuals are never overwritten.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInterestEditingAccount(null);
                    setInterestDraft(null);
                  }}
                  className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg cursor-pointer"
                  aria-label="Close interest settings"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="col-span-2 flex items-center justify-between p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                  <label htmlFor="chk-interest-enabled" className="text-slate-200 font-medium cursor-pointer">
                    Enable Automatic Interest Projection
                  </label>
                  <input
                    id="chk-interest-enabled"
                    type="checkbox"
                    checked={Boolean(interestDraft.enabled)}
                    onChange={e => setInterestDraft({ ...interestDraft, enabled: e.target.checked })}
                    className="rounded bg-slate-900 border-slate-700 text-emerald-500 focus:ring-0 cursor-pointer"
                  />
                </div>

                <div>
                  <label className="block text-slate-300 font-medium mb-1">APY Percent (%)</label>
                  <input
                    type="number"
                    step="0.001"
                    min="0"
                    value={interestDraft.apyPercent}
                    onChange={e => setInterestDraft({ ...interestDraft, apyPercent: parseFloat(e.target.value) || 0 })}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-emerald-400 font-mono font-bold focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-300 font-medium mb-1">Schedule Rule</label>
                  <select
                    value={interestDraft.scheduleType}
                    onChange={e => setInterestDraft({
                      ...interestDraft,
                      scheduleType: e.target.value,
                      nominalDay: e.target.value === 'last_business_day' ? 'last' : (interestDraft.nominalDay === 'last' ? 15 : interestDraft.nominalDay)
                    })}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="monthly_day">Monthly Nominal Day</option>
                    <option value="last_business_day">Last Business Day of Month</option>
                  </select>
                </div>

                {interestDraft.scheduleType === 'monthly_day' && (
                  <div>
                    <label className="block text-slate-300 font-medium mb-1">Nominal Day (1-31)</label>
                    <input
                      type="number"
                      min="1"
                      max="31"
                      value={interestDraft.nominalDay === 'last' ? 15 : interestDraft.nominalDay}
                      onChange={e => setInterestDraft({ ...interestDraft, nominalDay: Math.min(31, Math.max(1, parseInt(e.target.value, 10) || 15)) })}
                      className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-slate-300 font-medium mb-1">Business-Day Adjustment</label>
                  <select
                    value={interestDraft.businessDayAdjustment}
                    onChange={e => setInterestDraft({ ...interestDraft, businessDayAdjustment: e.target.value })}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="preceding_friday">Preceding Friday (Weekend Roll Only)</option>
                    <option value="prior">Prior Business Day</option>
                    <option value="next">Next Business Day</option>
                    <option value="none">None</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-300 font-medium mb-1">Actual Match Window (days)</label>
                  <input
                    type="number"
                    min="0"
                    max="20"
                    value={interestDraft.actualMatchWindowDays ?? 10}
                    onChange={e => {
                      const raw = e.target.value;
                      if (raw === '') {
                        setInterestDraft({ ...interestDraft, actualMatchWindowDays: 0 });
                        return;
                      }
                      const parsed = parseInt(raw, 10);
                      setInterestDraft({
                        ...interestDraft,
                        actualMatchWindowDays: Number.isFinite(parsed) ? Math.min(20, Math.max(0, parsed)) : 10
                      });
                    }}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div className="col-span-2 p-2.5 rounded-lg bg-slate-950/60 border border-slate-800 text-[10.5px] text-slate-400 space-y-1">
                  <div><strong className="text-slate-300">Schedule Note:</strong> Month-end uses the last calendar day of the month (28/29 in Feb, 30, or 31). Preceding Friday rolls Sat/Sun back to Friday while keeping weekday bank holidays on their nominal date; Prior Business Day also rolls back before US Federal Reserve holidays.</div>
                  <div><strong className="text-slate-300">Balance Basis:</strong> Ledger Total End (Reg + Extra, pre-interest on credit date)</div>
                  <div><strong className="text-slate-300">Accrual Period:</strong> Day after prior actual or scheduled credit date through current credit date (actual/365, {interestDraft.rateBasis === 'apr_linear' ? 'APR linear' : 'APY daily compound'})</div>
                  <div><strong className="text-slate-300">Rounding:</strong> Nearest cent, half up</div>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 flex items-center justify-between text-xs font-mono">
                <div>
                  <span className="text-[10px] text-slate-400 font-sans uppercase block">Next Credit Date</span>
                  <span className="text-slate-100 font-bold">{nextCreditIso || 'Disabled'}</span>
                </div>
                <div className="text-right">
                  <span className="text-[10px] text-slate-400 font-sans uppercase block">Estimated Amount</span>
                  <span className={interestDraft.enabled ? 'text-amber-300 font-bold' : 'text-slate-500'}>
                    {interestDraft.enabled ? fmtSignedMoney(previewEst, { showPlus: true, zeroText: '$0.00' }) : '$0.00'}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setInterestEditingAccount(null);
                    setInterestDraft(null);
                  }}
                  className="px-4 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    updateAccount(interestEditingAccount.id, {
                      interestSettings: {
                        enabled: Boolean(interestDraft.enabled),
                        apyPercent: Math.max(0, Number(interestDraft.apyPercent) || 0),
                        scheduleType: interestDraft.scheduleType,
                        nominalDay: interestDraft.scheduleType === 'last_business_day' ? 'last' : (parseInt(interestDraft.nominalDay, 10) || 15),
                        businessDayAdjustment: interestDraft.businessDayAdjustment || 'preceding_friday',
                        rateBasis: interestDraft.rateBasis === 'apr_linear' ? 'apr_linear' : 'apy_daily_compound',
                        accrualResetMode: interestDraft.accrualResetMode === 'scheduled' ? 'scheduled' : 'actual_or_scheduled',
                        balanceBasis: 'ledger_total_end',
                        roundingMode: 'half_up',
                        actualMatchWindowDays: (() => {
                          const parsed = parseInt(interestDraft.actualMatchWindowDays, 10);
                          return Number.isFinite(parsed) ? Math.min(20, Math.max(0, parsed)) : 10;
                        })()
                      }
                    });
                    setInterestEditingAccount(null);
                    setInterestDraft(null);
                  }}
                  className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer"
                >
                  Save Interest Settings
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      <ConfirmDialog
        isOpen={Boolean(deleteConfirm)}
        title={deleteConfirm?.title || 'Confirm Delete'}
        itemName={deleteConfirm?.name || ''}
        message={deleteConfirm?.message || ''}
        confirmLabel="Delete"
        onCancel={() => setDeleteConfirm(null)}
        onConfirm={() => {
          if (!deleteConfirm) return;
          if (deleteConfirm.kind === 'account') deleteAccount(deleteConfirm.id);
          else if (deleteConfirm.kind === 'person') deletePerson(deleteConfirm.id);
          else if (deleteConfirm.kind === 'goal') deleteFundingGoal(deleteConfirm.id);
          setDeleteConfirm(null);
        }}
      />
    </div>
  );
}
