import React, { useState, useEffect, useMemo } from 'react';
import { useBudget } from '../context/BudgetContext';
import { useAuth } from '../context/AuthContext';
import { fmtSignedMoney, formatErrorMessage } from '../utils/formatters';
import { getPendingSync } from '../utils/api';
import { deriveSyncStatus } from '../utils/syncStatus';
import { ConfirmDialog } from './ConfirmDialog';
import { BUILD_INFO } from '../generated/buildInfo.js';
import {
  LayoutDashboard,
  ReceiptText,
  TrendingUp,
  Calculator,
  Settings,
  Download,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  DollarSign,
  Menu,
  X,
  Sun,
  Moon,
  Globe,
  Shield,
  LogOut,
  Mail,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Cloud,
  Users,
  Lock
} from 'lucide-react';

import headerLogoDark from '../assets/header-logo-dark.png';
import headerLogoLight from '../assets/header-logo-light.png';

const NAV_ITEMS = [
  { id: 'dashboard',   label: 'Dashboard',            icon: LayoutDashboard, color: 'text-blue-400' },
  { id: 'ledger',      label: 'Transactions',         icon: TrendingUp,      color: 'text-emerald-400' },
  { id: 'main_budget', label: 'Bills',                icon: ReceiptText,     color: 'text-violet-400' },
  { id: 'amortization',label: 'Loan Amortization',     icon: Calculator,      color: 'text-rose-400' },
  { id: 'sync',        label: 'Backup & Sync',        icon: Cloud,           color: 'text-cyan-400' },
  { id: 'settings',    label: 'Settings & Setup',     icon: Settings,        color: 'text-amber-400' },
];

const SIDEBAR_KEY = 'trekledger_sidebar_collapsed';

const SidebarContent = ({ collapsed, activeView = 'dashboard', cashOnHand, netIncome, netFlow, onNavigateView, setIsSettingsOpen, onClose, isLight = false, isAdmin = false, user, onLogout }) => {
  const logoSrc = isLight ? headerLogoLight : headerLogoDark;
  const handleViewClick = (viewId) => {
    if (onNavigateView) {
      onNavigateView(viewId);
    }
  };

  const visibleNavItems = isAdmin
    ? [...NAV_ITEMS, { id: 'admin', label: 'Admin', icon: Shield, color: 'text-amber-400' }]
    : NAV_ITEMS;
  return (
    <div className="flex flex-col h-full">
      {/* Logo */}
      <div className={`flex items-center border-b border-slate-800/60 ${collapsed ? 'justify-center p-2' : 'p-1'}`}>
        {collapsed ? (
          <div className="w-10 h-10 overflow-hidden flex items-center justify-center rounded-xl" title="TechTrek Finance">
            <img src={logoSrc} alt="TechTrek Finance" className="h-12 w-12 object-cover object-left" />
          </div>
        ) : (
          <div className="animate-fade-in flex items-center w-full overflow-hidden">
            <img src={logoSrc} alt="TechTrek Finance Logo" className="w-full h-auto object-contain filter drop-shadow-md" />
          </div>
        )}
        {onClose && (
          <button onClick={onClose} aria-label="Close navigation menu" className="absolute top-3 right-3 p-1 text-slate-400 hover:text-slate-200 rounded-lg">
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

    {/* Nav Items */}
    <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto sidebar-scroll">
      {!collapsed && (
        <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-widest px-2 mb-2">
          Views
        </p>
      )}
      {visibleNavItems.map((item) => {
        const Icon = item.icon;
        const isActive = activeView === item.id;
        return (
          <button
            key={item.id}
            onClick={() => handleViewClick(item.id)}
            title={collapsed ? item.label : undefined}
            aria-label={item.label}
            className={`sidebar-nav-item w-full text-left ${isActive ? 'active' : 'text-slate-400'} ${collapsed ? 'justify-center px-2' : ''}`}
          >
            <Icon className={`w-4 h-4 flex-shrink-0 ${isActive ? item.color : 'text-slate-500'}`} />
            {!collapsed && <span>{item.label}</span>}
            {!collapsed && isActive && (
              <span className="ml-auto w-1.5 h-1.5 rounded-full bg-blue-400" />
            )}
          </button>
        );
      })}
    </nav>


    {/* Sign Out Button */}
    {user && onLogout && (
      <div className={`mx-3 mb-1.5 pt-2 border-t ${isLight ? 'border-slate-200' : 'border-slate-800/60'}`}>
        <button
          type="button"
          onClick={onLogout}
          className={`w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium text-rose-400 hover:bg-rose-500/10 hover:text-rose-300 transition-all ${collapsed ? 'justify-center px-2' : ''}`}
          title="Sign Out"
        >
          <LogOut className="w-4 h-4 flex-shrink-0" />
          {!collapsed && <span className="font-semibold truncate">Sign Out</span>}
        </button>
      </div>
    )}

    {/* Launch Pad Navigation Link */}
    <div className={`mx-3 mb-3 ${user && onLogout ? 'pt-1' : 'pt-2 border-t'} ${isLight ? 'border-slate-200' : 'border-slate-800/60'}`}>
      <a
        href="https://techtrekgt.com"
        className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium transition-all ${
          isLight
            ? 'bg-slate-100 hover:bg-slate-200 text-slate-700'
            : 'bg-slate-900/80 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-800/60'
        } ${collapsed ? 'justify-center px-2' : ''}`}
        title="Return to TechTrekGT Main Launch Pad"
      >
        <Globe className="w-4 h-4 text-blue-400 flex-shrink-0" />
        {!collapsed && <span className="font-semibold">Launch Pad</span>}
        {!collapsed && <span className="ml-auto text-[10px] text-slate-500">↗</span>}
      </a>
      {!collapsed && (
        <div
          className="mt-1.5 px-2 text-[10px] font-mono text-slate-500 truncate text-center"
          title={`Build ${BUILD_INFO.buildId} (${BUILD_INFO.buildTime})`}
          data-sidebar-build-id={BUILD_INFO.buildId}
        >
          v{BUILD_INFO.appVersion} - {BUILD_INFO.gitSha} - V{BUILD_INFO.clientSchemaVersion}
        </div>
      )}
    </div>
  </div>
  );
};

export function AppLayout({ children, onNavigateHome, onNavigateView, activeView = 'dashboard' }) {
  const {
    budget,
    isDbLoaded,
    dbLoadError,
    retryDbLoad,
    pullCloudRestore,
    clearAllData,
    saveError,
    isDebugMode,
    isCloudSyncing,
    cloudSyncError,
    lastSyncedAt,
    lastCloudSyncTime,
    isAutoPushPending,
    retryCloudSync,
    theme,
    setTheme,
    setIsSettingsOpen,
    getTotalMonthlyNetIncome,
    getTotalMonthlyExpenses,
    getTotalActualExpenses,
    getTotalCashOnHand,
    getTotalMonthEndCashOnHand,
    getCalculatedBalanceAsOf,
    activeLedgerId,
    ledgerRole,
    ledgerPermissions,
    availableLedgers,
    switchLedger,
    setIsShareModalOpen,
  } = useBudget();

  const { user, isAuthenticated, currentUserId, logout, verifyEmail, resendVerification } = useAuth();
  const isAdmin = user?.role === 'admin' || Boolean(user?.isAdmin);

  const syncChip = useMemo(() => deriveSyncStatus({
    isAuthenticated,
    isSyncing: isCloudSyncing,
    syncError: cloudSyncError,
    lastSyncedAt: lastSyncedAt || lastCloudSyncTime || null,
    hasPendingQueue: Boolean(isAuthenticated && (isAutoPushPending || getPendingSync(currentUserId)))
  }), [isAuthenticated, isCloudSyncing, cloudSyncError, lastSyncedAt, lastCloudSyncTime, isAutoPushPending, currentUserId]);

  const handleExportDiagnostics = () => {
    try {
      const storageKeys = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k) storageKeys.push(k);
        }
      } catch {}
      const payload = {
        timestamp: new Date().toISOString(),
        buildInfo: BUILD_INFO,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
        dbLoadError: dbLoadError || null,
        saveError: saveError || null,
        isDbLoaded: Boolean(isDbLoaded),
        syncState: syncChip.state,
        hasIndexedDB: typeof window !== 'undefined' && Boolean(window.indexedDB),
        localStorageKeyNames: storageKeys
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `finance-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:]/g, '-')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {}
  };

  const [showVerifyModal, setShowVerifyModal] = useState(false);
  const [showResetDbConfirm, setShowResetDbConfirm] = useState(false);
  const [verifyCode, setVerifyCode] = useState('');
  const [verifyError, setVerifyError] = useState('');
  const [verifySuccess, setVerifySuccess] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const interval = setInterval(() => {
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(interval);
  }, [resendCooldown]);

  const handleResend = async () => {
    setIsResending(true);
    try {
      setVerifyError('');
      await resendVerification();
      setResendCooldown(60);
      setVerifySuccess('A new 8-digit verification code has been sent to your email.');
    } catch (err) {
      setVerifyError(err.message || 'Failed to resend code.');
    } finally {
      setIsResending(false);
    }
  };

  const handleVerify = async (e) => {
    e.preventDefault();
    if (!verifyCode.trim()) return;
    setIsVerifying(true);
    setVerifyError('');
    setVerifySuccess('');
    try {
      await verifyEmail(verifyCode.trim());
      setVerifySuccess('Email verified successfully!');
      setTimeout(() => {
        setShowVerifyModal(false);
        setVerifyCode('');
      }, 1500);
    } catch (err) {
      setVerifyError(err.message || 'Invalid or expired verification code.');
    } finally {
      setIsVerifying(false);
    }
  };

  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(SIDEBAR_KEY) === 'true'; }
    catch { return false; }
  });
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    try { localStorage.setItem(SIDEBAR_KEY, String(collapsed)); }
    catch { /* ignore */ }
  }, [collapsed]);

  // Close mobile drawer on view change
  useEffect(() => { setMobileOpen(false); }, [activeView]);

  const today = useMemo(() => new Date(), []);
  const endOfMonthDate = useMemo(() => new Date(today.getFullYear(), today.getMonth() + 1, 0), [today]);
  const monthKey = useMemo(() => `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`, [today]);

  const netIncome = useMemo(() => getTotalMonthlyNetIncome(budget?.people), [budget?.people, getTotalMonthlyNetIncome]);
  
  const expenses = useMemo(() => {
    if (typeof getTotalActualExpenses === 'function') {
      return getTotalActualExpenses(monthKey, budget?.bills);
    }
    return getTotalMonthlyExpenses(budget?.bills);
  }, [budget?.bills, monthKey, getTotalActualExpenses, getTotalMonthlyExpenses]);

  const cashOnHand = useMemo(() => {
    if (typeof getTotalMonthEndCashOnHand === 'function') {
      return getTotalMonthEndCashOnHand(budget?.accounts, today);
    }
    if (typeof getCalculatedBalanceAsOf === 'function') {
      return (budget?.accounts || []).reduce((sum, acc) => {
        const balObj = getCalculatedBalanceAsOf(acc.id, endOfMonthDate);
        return sum + (balObj?.totalEnd ?? (parseFloat(acc.startingBalance) || 0));
      }, 0);
    }
    if (typeof getTotalCashOnHand === 'function') {
      return getTotalCashOnHand(budget?.accounts, endOfMonthDate);
    }
    return 0;
  }, [budget?.accounts, today, endOfMonthDate, getTotalMonthEndCashOnHand, getCalculatedBalanceAsOf, getTotalCashOnHand]);

  const netFlow = useMemo(() => netIncome - expenses, [netIncome, expenses]);

  const isLight = theme === 'light';

  return (
    <div
      data-build-id={BUILD_INFO.buildId}
      data-build-sha={BUILD_INFO.gitSha}
      className={`h-screen overflow-hidden font-sans selection:bg-blue-500 selection:text-white flex transition-colors duration-200 ${
      isLight ? 'bg-slate-100 text-slate-900 light' : 'bg-slate-950 text-slate-100 dark'
    }`}>

      {/* Desktop Sidebar */}
      <aside
        className={`hidden lg:flex flex-col fixed top-0 left-0 h-full z-40 border-r transition-all duration-300 ease-in-out ${
          isLight ? 'bg-white/95 border-slate-200 text-slate-900 shadow-sm' : 'bg-slate-950/95 border-slate-800/60 text-slate-100'
        } ${collapsed ? 'w-16' : 'w-64'}`}
      >
        <SidebarContent
          collapsed={collapsed}
          activeView={activeView}
          cashOnHand={cashOnHand}
          netIncome={netIncome}
          netFlow={netFlow}
          isLight={isLight}
          isAdmin={isAdmin}
          user={user}
          onLogout={logout}
          onNavigateView={onNavigateView}
          setIsSettingsOpen={setIsSettingsOpen}
        />

        {/* Collapse Toggle */}
        <button
          onClick={() => setCollapsed(c => !c)}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          className={`absolute -right-3 top-20 w-6 h-6 rounded-full border flex items-center justify-center transition-colors z-50 shadow-lg ${
            isLight ? 'bg-white border-slate-300 text-slate-600 hover:bg-slate-100' : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-200 hover:bg-slate-700'
          }`}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronLeft className="w-3 h-3" />}
        </button>
      </aside>

      {/* Mobile Overlay Drawer */}
      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex">
          <div
            className="absolute inset-0 bg-black/60 cursor-pointer"
            onClick={() => setMobileOpen(false)}
            role="button"
            tabIndex={0}
            aria-label="Close navigation menu"
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setMobileOpen(false);
              }
            }}
          />
          <aside className={`relative w-64 h-full border-r flex flex-col animate-slide-in-left ${
            isLight ? 'bg-white border-slate-200 text-slate-900' : 'bg-slate-950 border-slate-800/60 text-slate-100'
          }`}>
            <SidebarContent
              collapsed={false}
              activeView={activeView}
              cashOnHand={cashOnHand}
              netIncome={netIncome}
              netFlow={netFlow}
              isLight={isLight}
              isAdmin={isAdmin}
              user={user}
              onLogout={logout}
              onNavigateView={onNavigateView}
              setIsSettingsOpen={setIsSettingsOpen}
              onClose={() => setMobileOpen(false)}
            />
          </aside>
        </div>
      )}

      {/* Main Area */}
      <div className={`flex-1 flex flex-col min-w-0 transition-all duration-300 ease-in-out ${collapsed ? 'lg:ml-16' : 'lg:ml-64'}`}>

        {/* Top Bar */}
        <header className={`sticky top-0 z-30 h-14 flex items-center gap-4 px-4 sm:px-6 border-b backdrop-blur-md ${
          isLight ? 'bg-white/90 border-slate-200 text-slate-900' : 'bg-slate-950/90 border-slate-800/60 text-slate-100'
        }`}>
          {/* Mobile hamburger */}
          <button
            aria-label="Open navigation menu"
            className={`lg:hidden p-2 rounded-lg transition-colors ${
              isLight ? 'text-slate-600 hover:bg-slate-100' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/70'
            }`}
            onClick={() => setMobileOpen(true)}
          >
            <Menu className="w-5 h-5" />
          </button>

          {/* Ledger Switcher dropdown if collaborator has multiple ledgers */}
          {availableLedgers && availableLedgers.length > 1 && (
            <div className="flex items-center gap-1.5 ml-2">
              <select
                value={activeLedgerId || user?.id || ''}
                onChange={(e) => switchLedger && switchLedger(e.target.value)}
                className={`text-xs px-2.5 py-1.5 rounded-xl border font-medium focus:outline-none cursor-pointer ${
                  isLight ? 'bg-slate-100 border-slate-300 text-slate-800' : 'bg-slate-900 border-slate-700 text-slate-200'
                }`}
                title="Switch active budget ledger"
              >
                {availableLedgers.map((l) => (
                  <option key={l.id} value={l.id} className="bg-slate-900 text-white">
                    {l.name} {l.isOwner ? '(My Ledger)' : `(${l.role})`}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Read-Only Viewer Status Badge */}
          {ledgerRole === 'viewer' && (
            <span className="hidden sm:inline-flex items-center gap-1 ml-2 px-2.5 py-1 rounded-full bg-slate-800 border border-slate-700 text-amber-300 text-[11px] font-medium">
              <Lock className="w-3 h-3 text-amber-400" /> Read-Only
            </span>
          )}

          {/* Spacer */}
          <div className="flex-1" />

          {/* Persistent Sync Status Chip (visible until first backup, or while syncing/queued/failed) */}
          {syncChip.showPersistentChip && (
            <button
              type="button"
              onClick={() => {
                if (syncChip.state === 'failed' && retryCloudSync) {
                  retryCloudSync();
                } else if (onNavigateView) {
                  onNavigateView('sync');
                }
              }}
              title={syncChip.label}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-semibold transition-colors cursor-pointer shrink-0 ${
                syncChip.tone === 'rose'
                  ? 'bg-rose-950/80 border-rose-700/80 text-rose-200 hover:bg-rose-900/70'
                  : syncChip.tone === 'blue'
                  ? 'bg-blue-950/80 border-blue-700/80 text-blue-200'
                  : 'bg-amber-950/80 border-amber-700/80 text-amber-200 hover:bg-amber-900/60'
              }`}
            >
              {syncChip.state === 'syncing' ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : syncChip.state === 'failed' ? (
                <AlertCircle className="w-3 h-3" />
              ) : (
                <Cloud className="w-3 h-3" />
              )}
              <span>{syncChip.state === 'failed' ? 'Sync failed - Retry' : syncChip.shortLabel}</span>
            </button>
          )}

          {/* Share Ledger Button (Owner / Share Admin) */}
          {ledgerPermissions?.manageShares && (
            <button
              type="button"
              onClick={() => setIsShareModalOpen && setIsShareModalOpen(true)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer ${
                isLight
                  ? 'bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100 shadow-sm'
                  : 'bg-blue-600/20 border-blue-500/40 text-blue-300 hover:bg-blue-600/30 shadow-sm shadow-blue-900/20'
              }`}
              title="Share this budget ledger with collaborators"
            >
              <Users className="w-3.5 h-3.5" />
              <span>Share</span>
            </button>
          )}

          {/* Top-right: KPI pill (hidden while DB is loading or errored so zero balances never look real) */}
          {isDbLoaded && !dbLoadError && (
            <div className={`hidden md:flex items-center gap-3 px-4 py-1.5 rounded-full border text-xs ${
              isLight ? 'bg-slate-100 border-slate-200 text-slate-800' : 'bg-slate-900/80 border-slate-800 text-slate-100'
            }`}>
              <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>Net Income:</span>
              <span className={`font-semibold font-mono ${isLight ? 'text-emerald-600' : 'text-emerald-400'}`}>
                ${netIncome.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
              <div className={`h-3 w-px ${isLight ? 'bg-slate-300' : 'bg-slate-700'}`} />
              <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>Expenses:</span>
              <span className={`font-semibold font-mono ${isLight ? 'text-rose-600' : 'text-rose-400'}`}>
                ${expenses.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
              <div className={`h-3 w-px ${isLight ? 'bg-slate-300' : 'bg-slate-700'}`} />
              <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>Net Flow:</span>
              <span className={`font-semibold font-mono ${netFlow >= 0 ? (isLight ? 'text-blue-600' : 'text-blue-400') : (isLight ? 'text-rose-600' : 'text-rose-400')}`}>
                {fmtSignedMoney(netFlow, { showPlus: true, zeroText: '$0.00' })}
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
            aria-label={theme === 'light' ? 'Switch to Dark Theme' : 'Switch to Light Theme'}
            className={`p-2 rounded-xl border transition-colors flex items-center justify-center ${
              isLight ? 'bg-slate-100 hover:bg-slate-200 text-slate-800 border-slate-300' : 'bg-slate-800/80 hover:bg-slate-700/80 text-slate-200 border-slate-700'
            }`}
            title={theme === 'light' ? 'Switch to Dark Theme (Black Background)' : 'Switch to Light Theme (White Background)'}
          >
            {theme === 'light' ? <Sun className="w-4 h-4 text-amber-500" /> : <Moon className="w-4 h-4 text-blue-400" />}
          </button>

        </header>

        {/* Persistent banner when admin telemetry debugging is enabled */}
        {isAdmin && isDebugMode && (
          <div className="bg-indigo-950/60 border-b border-indigo-700/50 px-4 py-1.5 text-[11px] flex items-center justify-between gap-2 text-indigo-200">
            <span>Debug logging is active for this session.</span>
            <button
              type="button"
              onClick={() => onNavigateView && onNavigateView('settings')}
              className="underline hover:text-white cursor-pointer"
            >
              Open Settings
            </button>
          </div>
        )}

        {/* Email Verification Banner */}
        {user && user.emailVerified === false && (
          <div className="bg-amber-500/10 border-b border-amber-500/20 px-4 py-2 text-xs flex flex-wrap items-center justify-between gap-2 text-amber-200">
            <div className="flex items-center gap-2">
              <Mail className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                Your email address (<strong className="font-semibold text-amber-100">{user.email}</strong>) is not verified. Check your inbox for your 8-digit verification code.
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => { setShowVerifyModal(true); setVerifyError(''); setVerifySuccess(''); }}
                className="px-2.5 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 rounded-lg font-medium transition-colors cursor-pointer"
              >
                Enter Code
              </button>
              <button
                type="button"
                disabled={resendCooldown > 0}
                onClick={handleResend}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 border border-slate-700 rounded-lg font-medium transition-colors cursor-pointer"
              >
                {resendCooldown > 0 ? `Resend (${resendCooldown}s)` : 'Resend Code'}
              </button>
            </div>
          </div>
        )}

        {/* Page Content */}
        <main className={`flex-1 min-h-0 flex flex-col matrix-scrollbar ${activeView === 'ledger' ? 'p-2 sm:p-3 overflow-hidden' : 'overflow-auto px-3 sm:px-4 pt-0 pb-4'}`}>
          {!isDbLoaded ? (
            dbLoadError ? (
              <div role="alert" className="flex flex-col items-center justify-center gap-4 text-slate-300 max-w-lg mx-auto text-center p-6 bg-slate-900/80 border border-rose-800/50 rounded-2xl shadow-xl my-auto">
                <AlertCircle className="w-10 h-10 text-rose-400" />
                <div className="space-y-1">
                  <h3 className="text-base font-semibold text-white">Local Database Error</h3>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    {dbLoadError || 'Could not load your local budget database. Your balances are hidden so empty defaults are not mistaken for your real data.'}
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => retryDbLoad && retryDbLoad()}
                    className="px-3.5 py-1.5 bg-slate-700 hover:bg-slate-600 text-white rounded-lg text-xs font-semibold shadow transition-colors flex items-center gap-1.5 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Retry
                  </button>
                  <button
                    type="button"
                    onClick={() => pullCloudRestore && pullCloudRestore()}
                    className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-semibold shadow transition-colors flex items-center gap-1.5 cursor-pointer"
                  >
                    <Cloud className="w-3.5 h-3.5" />
                    Restore from Cloud
                  </button>
                  <button
                    type="button"
                    onClick={handleExportDiagnostics}
                    className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Export Diagnostics
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setShowResetDbConfirm(true)}
                  className="text-[11px] text-rose-400 hover:text-rose-300 underline cursor-pointer pt-1"
                >
                  Reset Local Database
                </button>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center h-64 gap-3 text-slate-400">
                <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
                <span className="text-xs font-semibold">Loading budget database...</span>
              </div>
            )
          ) : (
            children
          )}
        </main>

        {/* Save error toast alert */}
        {saveError && (
          <div role="alert" className="fixed bottom-4 right-4 z-50 p-3 rounded-xl bg-rose-950 border border-rose-700 text-rose-200 text-xs font-semibold shadow-2xl flex items-center gap-2">
            <span>⚠️</span>
            <span>{saveError}</span>
          </div>
        )}

        {/* Verification Modal */}
        {showVerifyModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fadeIn">
            <div className="relative w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 text-slate-100 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div className="flex items-center space-x-2">
                  <Mail className="w-5 h-5 text-amber-400" />
                  <h3 className="text-base font-semibold text-slate-100">Verify Your Email</h3>
                </div>
                <button
                  type="button"
                  onClick={() => setShowVerifyModal(false)}
                  className="p-1 text-slate-400 hover:text-slate-200 rounded-lg"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <p className="text-xs text-slate-400">
                Please enter the 8-digit verification code sent to <span className="font-semibold text-slate-200">{user?.email}</span>.
              </p>

              {verifyError && (
                <div className="p-2.5 bg-red-950/70 border border-red-800/80 rounded-xl text-red-300 text-xs flex items-center space-x-2">
                  <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
                  <span>{verifyError}</span>
                </div>
              )}

              {verifySuccess && (
                <div className="p-2.5 bg-emerald-950/70 border border-emerald-800/80 rounded-xl text-emerald-300 text-xs flex items-center space-x-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                  <span>{verifySuccess}</span>
                </div>
              )}

              <form onSubmit={handleVerify} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">8-Digit Verification Code</label>
                  <input
                    type="text"
                    required
                    maxLength={8}
                    autoFocus
                    value={verifyCode}
                    onChange={(e) => setVerifyCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="e.g. 12345678"
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-center text-lg text-slate-100 font-mono tracking-widest focus:outline-none focus:border-amber-500"
                  />
                </div>

                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    disabled={resendCooldown > 0 || isVerifying || isResending}
                    onClick={handleResend}
                    className="text-xs text-amber-400 hover:text-amber-300 disabled:text-slate-500 disabled:cursor-not-allowed transition-colors"
                  >
                    {isResending ? 'Sending...' : (resendCooldown > 0 ? `Resend (${resendCooldown}s)` : 'Resend Code')}
                  </button>

                  <div className="flex items-center space-x-2">
                    <button
                      type="button"
                      onClick={() => setShowVerifyModal(false)}
                      className="px-3 py-1.5 text-xs text-slate-400 hover:text-slate-200 transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isVerifying || verifyCode.length !== 8}
                      className="px-4 py-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 font-semibold text-xs rounded-xl shadow-md transition-all flex items-center space-x-1.5 cursor-pointer"
                    >
                      {isVerifying ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Verifying...</span>
                        </>
                      ) : (
                        <span>Verify Email</span>
                      )}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        )}

        <ConfirmDialog
          isOpen={showResetDbConfirm}
          title="Reset Local Database?"
          itemName="Local IndexedDB Cache"
          message="This will wipe your local browser budget data and start from a clean workspace. Your cloud backups in Cloudflare D1 are not deleted."
          confirmLabel="Reset Local Database"
          onCancel={() => setShowResetDbConfirm(false)}
          onConfirm={() => {
            setShowResetDbConfirm(false);
            if (clearAllData) clearAllData();
          }}
        />
      </div>
    </div>
  );
}

export { NAV_ITEMS };
