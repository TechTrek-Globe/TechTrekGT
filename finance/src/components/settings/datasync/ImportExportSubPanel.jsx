// @ts-nocheck
import React, { useState, useRef } from 'react';
import { useBudgetMetadata, useLedgerDataDispatch } from '../../../context/BudgetContext';
import { 
  Download, 
  Upload, 
  FileSpreadsheet, 
  CheckCircle2, 
  AlertTriangle,
  FileText,
  FileCode,
  Sparkles,
  Lock,
  KeyRound
} from 'lucide-react';
import { ALLOWED_BUDGET_KEYS } from '../../../utils/budgetSchema.js';
import { SpreadsheetImporter } from '../../SpreadsheetImporter';
import { ConfirmDialog } from '../../ConfirmDialog';
import { formatErrorMessage } from '../../../utils/formatters';
import { sanitizeFormulaCell } from '../../../utils/importerHelpers';
import { decryptBackupJson, isEncryptedBackupEnvelope } from '../../../utils/encryptedBackup';

export function ImportExportSubPanel() {
  const { budget } = useBudgetMetadata();
  const {
    exportBackupJson,
    exportBackupJsonEncrypted,
    restoreFromBackup,
  } = useLedgerDataDispatch();

  const fileInputRef = useRef(null);
  const [backupStatus, setBackupStatus] = useState(null);
  const [jsonStatus, setJsonStatus] = useState(null);
  const [encryptedStatus, setEncryptedStatus] = useState(null);
  const [pendingRestore, setPendingRestore] = useState(null);
  const [pendingEncryptedRestore, setPendingEncryptedRestore] = useState(null);
  const [encryptedPassphrase, setEncryptedPassphrase] = useState('');
  const [encryptedConfirm, setEncryptedConfirm] = useState('');
  const [restorePassphrase, setRestorePassphrase] = useState('');

  const handleExportDataClick = () => {
    setBackupStatus(null);
    const ok = exportBackupJson();
    if (ok) {
      setBackupStatus({ type: 'success', message: 'Exported JSON backup file successfully!' });
    } else {
      setBackupStatus({ type: 'error', message: 'Failed to generate JSON export backup file.' });
    }
  };

  const handleLoadBackupFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setBackupStatus(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid JSON backup file.');
      }
      // FIN-SEC-04: route encrypted envelopes through the passphrase decrypt path.
      if (isEncryptedBackupEnvelope(parsed)) {
        setPendingEncryptedRestore({ envelope: parsed, fileName: file.name });
        setRestorePassphrase('');
        return;
      }
      const keys = Object.keys(parsed);
      const invalidKeys = keys.filter(k => !ALLOWED_BUDGET_KEYS.has(k));
      const validKeyCount = keys.filter(k => ALLOWED_BUDGET_KEYS.has(k)).length;
      if (validKeyCount === 0) {
        throw new Error('File contains no recognized budget configuration keys.');
      }
      const confirmMsg = invalidKeys.length > 0
        ? `This backup file contains unrecognized properties (${invalidKeys.slice(0, 3).join(', ')}${invalidKeys.length > 3 ? '...' : ''}). Are you sure you want to restore it and overwrite current budget data?`
        : 'Are you sure you want to restore this backup? This will replace your active local budget data with the backup contents.';
      setPendingRestore({ parsed, fileName: file.name, message: confirmMsg });
    } catch (err) {
      setBackupStatus({ type: 'error', message: `Restore failed: ${formatErrorMessage(err, 'Invalid backup file.')}` });
    } finally {
      e.target.value = '';
    }
  };

  const confirmRestoreBackup = async () => {
    if (!pendingRestore) return;
    const target = pendingRestore;
    setPendingRestore(null);
    try {
      await restoreFromBackup(target.parsed);
      setBackupStatus({ type: 'success', message: `Successfully restored backup from ${target.fileName}! UI state updated.` });
    } catch (err) {
      setBackupStatus({ type: 'error', message: `Restore failed: ${formatErrorMessage(err, 'Restore failed.')}` });
    }
  };

  const handleExportEncryptedClick = async () => {
    setEncryptedStatus(null);
    if (!encryptedPassphrase || encryptedPassphrase.length < 8) {
      setEncryptedStatus({ type: 'error', message: 'Passphrase must be at least 8 characters.' });
      return;
    }
    if (encryptedPassphrase !== encryptedConfirm) {
      setEncryptedStatus({ type: 'error', message: 'Passphrases do not match.' });
      return;
    }
    try {
      const ok = await exportBackupJsonEncrypted(encryptedPassphrase);
      if (ok) {
        setEncryptedStatus({ type: 'success', message: 'Exported encrypted JSON backup successfully!' });
        setEncryptedPassphrase('');
        setEncryptedConfirm('');
      } else {
        setEncryptedStatus({ type: 'error', message: 'Failed to generate encrypted JSON export.' });
      }
    } catch (err) {
      setEncryptedStatus({ type: 'error', message: `Encrypted export failed: ${formatErrorMessage(err, 'Encryption failed.')}` });
    }
  };

  const confirmEncryptedRestore = async () => {
    if (!pendingEncryptedRestore) return;
    const target = pendingEncryptedRestore;
    setPendingEncryptedRestore(null);
    try {
      const decrypted = await decryptBackupJson(target.envelope, restorePassphrase);
      await restoreFromBackup(decrypted);
      setRestorePassphrase('');
      setBackupStatus({ type: 'success', message: `Successfully decrypted and restored backup from ${target.fileName}! UI state updated.` });
    } catch (err) {
      setBackupStatus({ type: 'error', message: `Restore failed: ${formatErrorMessage(err, 'Decryption failed.')}` });
    }
  };

  const handleExportExcel = async () => {
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.utils.book_new();
      // FIN-SEC-12: sanitize formula-leading string cells so spreadsheet engines
      // treat them as text instead of formulas.
      const clean = (v) => (typeof v === 'string' ? sanitizeFormulaCell(v) : v);

      // Sheet 1: Accounts
      const accountsData = (budget.accounts || []).map(a => ({
        AccountName: clean(a.name),
        Type: clean(a.type),
        StartingBalance: a.startingBalance || 0,
        SaveExtraMonthly: a.saveExtraMonthly || 0,
        Color: clean(a.color || 'blue')
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(accountsData), 'Accounts');

      // Sheet 2: People
      const peopleData = (budget.people || []).map(p => ({
        Name: clean(p.name),
        Role: clean(p.role),
        PayFrequency: clean(p.payFrequency),
        GrossPerPay: p.grossPerPay,
        NetPerPay: p.netPerPay
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(peopleData), 'Earners');

      // Sheet 3: Bills
      const billsData = (budget.bills || []).map(b => ({
        Name: clean(b.name),
        Amount: b.amount,
        Period: clean(b.period || 'Monthly'),
        DueDay: b.dueDay,
        PaymentSource: clean(b.paymentSource)
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(billsData), 'Bills');

      XLSX.writeFile(wb, `Personal_Budget_Export_${new Date().toISOString().split('T')[0]}.xlsx`);
      setJsonStatus({ type: 'success', message: 'Exported Excel workbook successfully!' });
    } catch (err) {
      setJsonStatus({ type: 'error', message: `Excel export failed: ${err.message}` });
    }
  };

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Top Section Header */}
      <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-lg bg-blue-600/20 text-blue-400 border border-blue-500/30">
            <FileCode className="w-5 h-5" />
          </div>
          <div>
            <h4 className="text-sm font-bold text-slate-100">Local Snapshots and File Backups</h4>
            <p className="text-xs text-slate-400">Export offline JSON snapshots or generate Microsoft Excel workbooks.</p>
          </div>
        </div>
      </div>

      {/* Status Feedback Banners */}
      {backupStatus && (
        <div className={`p-4 rounded-xl text-xs flex items-center justify-between animate-fade-in ${
          backupStatus.type === 'success'
            ? 'bg-emerald-950/80 border border-emerald-800 text-emerald-300'
            : 'bg-rose-950/80 border border-rose-800 text-rose-300'
        }`}>
          <div className="flex items-center gap-2.5">
            {backupStatus.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0" />
            )}
            <span className="font-medium">{backupStatus.message}</span>
          </div>
          <button
            onClick={() => setBackupStatus(null)}
            className="text-slate-400 hover:text-slate-200 text-xs cursor-pointer ml-4 font-bold"
          >
            Dismiss
          </button>
        </div>
      )}

      {jsonStatus && (
        <div className={`p-4 rounded-xl text-xs flex items-center justify-between animate-fade-in ${
          jsonStatus.type === 'success'
            ? 'bg-emerald-950/80 border border-emerald-800 text-emerald-300'
            : 'bg-rose-950/80 border border-rose-800 text-rose-300'
        }`}>
          <span>{jsonStatus.message}</span>
          <button onClick={() => setJsonStatus(null)} className="text-slate-400 hover:text-white font-bold ml-4 text-xs cursor-pointer">✕</button>
        </div>
      )}

      {encryptedStatus && (
        <div className={`p-4 rounded-xl text-xs flex items-center justify-between animate-fade-in ${
          encryptedStatus.type === 'success'
            ? 'bg-emerald-950/80 border border-emerald-800 text-emerald-300'
            : 'bg-rose-950/80 border border-rose-800 text-rose-300'
        }`}>
          <span>{encryptedStatus.message}</span>
          <button onClick={() => setEncryptedStatus(null)} className="text-slate-400 hover:text-white font-bold ml-4 text-xs cursor-pointer">✕</button>
        </div>
      )}

      {/* File Action Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Export JSON Card */}
        <div className="p-5 rounded-2xl glass-card border border-blue-800/60 bg-blue-950/10 flex flex-col justify-between space-y-4 hover:border-blue-700/80 transition-colors">
          <div className="space-y-2">
            <div className="flex items-center gap-2.5">
              <span className="p-2 rounded-xl bg-blue-600/20 text-blue-400 border border-blue-500/30">
                <Download className="w-5 h-5" />
              </span>
              <h4 className="text-sm font-bold text-slate-100">Export JSON</h4>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Download a complete JSON backup snapshot file to store securely on your local device.
            </p>
            <p className="text-[11px] text-amber-300 leading-relaxed flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>Warning: this export is unencrypted plaintext JSON. Anyone with the file can read your financial data.</span>
            </p>
          </div>

          <button
            type="button"
            onClick={handleExportDataClick}
            className="w-full py-3 px-4 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer active:scale-[0.99]"
          >
            <Download className="w-4 h-4" />
            <span>Export Data (.json)</span>
          </button>
        </div>

        {/* Export Encrypted JSON Card */}
        <div className="p-5 rounded-2xl glass-card border border-cyan-800/60 bg-cyan-950/10 flex flex-col justify-between space-y-4 hover:border-cyan-700/80 transition-colors">
          <div className="space-y-2">
            <div className="flex items-center gap-2.5">
              <span className="p-2 rounded-xl bg-cyan-600/20 text-cyan-400 border border-cyan-500/30">
                <Lock className="w-5 h-5" />
              </span>
              <h4 className="text-sm font-bold text-slate-100">Export Encrypted JSON</h4>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Protect your backup with a passphrase using AES-256-GCM encryption (PBKDF2 key derivation). The passphrase is never stored or logged.
            </p>
            <div className="space-y-2 pt-1">
              <input
                type="password"
                value={encryptedPassphrase}
                onChange={(e) => setEncryptedPassphrase(e.target.value)}
                placeholder="Passphrase (min 8 characters)"
                autoComplete="new-password"
                className="w-full px-3 py-2 bg-slate-950/70 border border-slate-700 rounded-lg text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
              />
              <input
                type="password"
                value={encryptedConfirm}
                onChange={(e) => setEncryptedConfirm(e.target.value)}
                placeholder="Confirm passphrase"
                autoComplete="new-password"
                className="w-full px-3 py-2 bg-slate-950/70 border border-slate-700 rounded-lg text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
              />
            </div>
          </div>

          <button
            type="button"
            onClick={handleExportEncryptedClick}
            className="w-full py-3 px-4 bg-cyan-600 hover:bg-cyan-500 text-white rounded-xl text-xs font-bold transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer active:scale-[0.99]"
          >
            <Lock className="w-4 h-4" />
            <span>Export Encrypted (.json)</span>
          </button>
        </div>

        {/* Export Excel Card */}
        <div className="p-5 rounded-2xl glass-card border border-indigo-800/60 bg-indigo-950/10 flex flex-col justify-between space-y-4 hover:border-indigo-700/80 transition-colors">
          <div className="space-y-2">
            <div className="flex items-center gap-2.5">
              <span className="p-2 rounded-xl bg-indigo-600/20 text-indigo-400 border border-indigo-500/30">
                <FileSpreadsheet className="w-5 h-5" />
              </span>
              <h4 className="text-sm font-bold text-slate-100">Export Excel</h4>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Generate a multi-sheet Microsoft Excel workbook containing all accounts, earners, and bills.
            </p>
            <p className="text-[11px] text-amber-300 leading-relaxed flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>Warning: Excel exports are unencrypted plaintext files.</span>
            </p>
          </div>

          <button
            type="button"
            onClick={handleExportExcel}
            className="w-full py-3 px-4 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-bold transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer active:scale-[0.99]"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>Export Excel (.xlsx)</span>
          </button>
        </div>

        {/* Load Backup Card */}
        <div className="p-5 rounded-2xl glass-card border border-emerald-800/60 bg-emerald-950/10 flex flex-col justify-between space-y-4 hover:border-emerald-700/80 transition-colors">
          <div className="space-y-2">
            <div className="flex items-center gap-2.5">
              <span className="p-2 rounded-xl bg-emerald-600/20 text-emerald-400 border border-emerald-500/30">
                <Upload className="w-5 h-5" />
              </span>
              <h4 className="text-sm font-bold text-slate-100">Load Backup</h4>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Upload a previously exported JSON backup snapshot to refresh the application UI immediately.
            </p>
          </div>

          <input
            type="file"
            ref={fileInputRef}
            onChange={handleLoadBackupFile}
            accept=".json"
            className="hidden"
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="w-full py-3 px-4 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-bold transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer active:scale-[0.99]"
          >
            <Upload className="w-4 h-4" />
            <span>Load Backup (.json)</span>
          </button>
        </div>
      </div>

      {/* Smart Statement Importer Section */}
      <div className="space-y-4 pt-4 border-t border-slate-800">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-emerald-600/20 text-emerald-400 border border-emerald-500/30">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-200">Bank and Credit Card Statement Importer</h3>
              <p className="text-xs text-slate-400">Reconcile external statement CSV, Excel, or PDF reports directly into ledgers.</p>
            </div>
          </div>
        </div>

        {/* Embedded Full-Width Importer */}
        <SpreadsheetImporter />
      </div>

      {pendingEncryptedRestore && (
        <div className="p-5 rounded-2xl glass-card border border-cyan-800/60 bg-cyan-950/10 space-y-3">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-5 h-5 text-cyan-400" />
            <h4 className="text-sm font-bold text-slate-100">Decrypt Encrypted Backup</h4>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed">
            {pendingEncryptedRestore.fileName} is passphrase-protected. Enter the passphrase used to encrypt it to restore its contents.
          </p>
          <input
            type="password"
            value={restorePassphrase}
            onChange={(e) => setRestorePassphrase(e.target.value)}
            placeholder="Backup passphrase"
            autoComplete="current-password"
            className="w-full px-3 py-2 bg-slate-950/70 border border-slate-700 rounded-lg text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={confirmEncryptedRestore}
              className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white rounded-xl text-xs font-bold transition-all cursor-pointer"
            >
              Decrypt & Restore
            </button>
            <button
              type="button"
              onClick={() => setPendingEncryptedRestore(null)}
              className="px-4 py-2 bg-slate-800 text-slate-300 hover:bg-slate-700 rounded-xl text-xs font-medium cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        isOpen={Boolean(pendingRestore)}
        title="Restore Backup File?"
        itemName={pendingRestore?.fileName || ''}
        message={pendingRestore?.message || ''}
        confirmLabel="Restore Backup"
        variant="warning"
        onCancel={() => setPendingRestore(null)}
        onConfirm={confirmRestoreBackup}
      />
    </div>
  );
}
