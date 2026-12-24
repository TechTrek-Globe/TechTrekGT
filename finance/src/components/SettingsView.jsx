// @ts-nocheck
import React, { useEffect } from 'react';
import { useBudgetMetadata, useLedgerDataState } from '../context/BudgetContext';
import { useAuth } from '../context/AuthContext';
import { getPendingSync } from '../utils/api';
import { deriveLocalSaveLabel } from '../utils/syncStatus';
import { 
  Users, 
  Receipt, 
  LayoutDashboard, 
  ShieldCheck, 
  Bug, 
  CheckCircle2, 
  Settings, 
  ArrowLeft 
} from 'lucide-react';
import { AccountsPeoplePanel } from './settings/AccountsPeoplePanel';
import { BillsSplitsPanel } from './settings/BillsSplitsPanel';
import { DashboardSettingsPanel } from './settings/DashboardSettingsPanel';
import { SecuritySettingsPanel } from './settings/SecuritySettingsPanel';
import { DebugConsolePanel } from './settings/DebugConsolePanel';

export function SettingsView({ onNavigateView }) {
  const { 
    budget, 
    settingsTab, 
    setSettingsTab, 
    isDebugMode,
    saveError
  } = useBudgetMetadata();
  const { isCloudSyncing, cloudSyncError, isAutoPushPending } = useLedgerDataState();
  const { isAuthenticated, currentUserId, user } = useAuth();
  const isAdmin = user?.role === 'admin' || Boolean(user?.isAdmin);
  const saveLabelInfo = deriveLocalSaveLabel({
    saveError,
    isSyncing: isCloudSyncing,
    hasPendingQueue: Boolean(isAuthenticated && (isAutoPushPending || getPendingSync(currentUserId))),
    syncError: cloudSyncError
  });

  useEffect(() => {
    if (!isAdmin && settingsTab === 'debug') {
      setSettingsTab('accounts');
    }
  }, [isAdmin, settingsTab, setSettingsTab]);

  const SETUP_TABS = ['accounts', 'people', 'splits', 'bills'];
  const activeSection = SETUP_TABS.includes(settingsTab)
    ? 'setup'
    : (!isAdmin && settingsTab === 'debug' ? 'setup' : settingsTab);

  const sidebarNav = [
    {
      id: 'setup',
      label: 'Setup',
      icon: Users,
      desc: 'Accounts, Earners & Bills',
      badge: (budget.accounts?.length || 0) + (budget.people?.length || 0) + (budget.bills?.filter(b => !b.isArchived).length || 0)
    },
    {
      id: 'dashboard',
      label: 'Dashboard',
      icon: LayoutDashboard,
      desc: 'Widgets & Theme',
      badge: null
    },
    {
      id: 'security',
      label: 'Security',
      icon: ShieldCheck,
      desc: 'Profile & Password',
      badge: null
    },
    ...(isAdmin ? [{
      id: 'debug',
      label: 'Debugging',
      icon: Bug,
      desc: 'Real-time Logs & Tracing',
      badge: isDebugMode ? 'ACTIVE' : null
    }] : []),
  ];

  const setupSubNavItems = [
    { id: 'accounts', label: 'Accounts & Earners', icon: Users, count: (budget.accounts?.length || 0) + (budget.people?.length || 0) },
    { id: 'bills', label: 'Bills & Splits', icon: Receipt, count: (budget.bills?.filter(b => !b.isArchived).length || 0) },
  ];

  const handleSidebarNav = (sectionId) => {
    if (sectionId === 'setup') {
      setSettingsTab(SETUP_TABS.includes(settingsTab) ? settingsTab : 'accounts');
    } else {
      setSettingsTab(sectionId);
    }
  };

  return (
    <div className="space-y-3 animate-fade-in text-slate-100 pt-3">
      
      {/* Sleek Compact Header */}
      <div className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl bg-slate-900/90 border border-slate-800 shadow-md backdrop-blur-md">
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-lg bg-gradient-to-tr from-amber-500 to-orange-600 text-slate-950 shadow-sm">
            <Settings className="w-3.5 h-3.5" />
          </div>
          <div>
            <h2 className="text-xs font-bold text-slate-100">
              Settings &amp; Setup
            </h2>
            <p className="text-[10px] text-slate-400">
              Accounts, earners, bills, split rules, and preferences.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            if (onNavigateView) {
              onNavigateView('dashboard');
            } else {
              window.history.pushState({}, '', '/finance/dashboard');
              window.dispatchEvent(new PopStateEvent('popstate'));
            }
          }}
          className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-[11px] font-semibold border border-slate-700 transition-all flex items-center gap-1.5 cursor-pointer shadow-sm"
        >
          <ArrowLeft className="w-3.5 h-3.5 text-blue-400" />
          <span>Dashboard</span>
        </button>
      </div>

      {/* Main View Layout: Top Horizontal Nav Bar + Content Panel */}
      <div className="flex flex-col gap-3">

        {/* Top Section Navigation */}
        <aside className="w-full bg-slate-900/50 backdrop-blur-xl border border-slate-800/80 rounded-xl p-1 flex flex-col gap-0.5 shadow-md">
          <div className="flex items-center justify-between px-2 py-0.5">
            <p className="text-[9px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <span>Sections</span>
              <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse block" />
            </p>
            <div className={`text-[9px] flex items-center gap-1 ${
              saveLabelInfo.tone === 'rose'
                ? 'text-rose-400'
                : saveLabelInfo.tone === 'amber'
                ? 'text-amber-400'
                : saveLabelInfo.tone === 'blue'
                ? 'text-blue-400'
                : 'text-slate-500'
            }`}>
              <span>{saveLabelInfo.label}</span>
              <CheckCircle2 className={`w-2.5 h-2.5 ${
                saveLabelInfo.tone === 'rose'
                  ? 'text-rose-400'
                  : saveLabelInfo.tone === 'amber'
                  ? 'text-amber-400'
                  : saveLabelInfo.tone === 'blue'
                  ? 'text-blue-400'
                  : 'text-emerald-500/70'
              }`} />
            </div>
          </div>
          
          <div className="flex items-stretch gap-1 overflow-x-auto pb-0.5 scrollbar-hide px-0.5">
            {sidebarNav.map(section => {
              const Icon = section.icon;
              const isActive = activeSection === section.id;
              return (
                <button
                  key={section.id}
                  type="button"
                  onClick={() => handleSidebarNav(section.id)}
                  className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] transition-all cursor-pointer font-medium whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'bg-blue-600 text-white font-bold shadow-sm'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                  }`}
                >
                  <Icon className="w-3 h-3" />
                  <span>{section.label}</span>
                  {section.badge !== null && (
                    <span className={`text-[9px] font-mono font-bold px-1 py-0.2 rounded ${
                      isActive ? 'bg-blue-800 text-blue-100' : 'bg-slate-800 text-slate-400'
                    }`}>
                      {section.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Setup Sub-Items */}
          {activeSection === 'setup' && (
            <div className="flex items-center gap-1.5 pt-0.5 px-1 border-t border-slate-800/60 overflow-x-auto">
              {setupSubNavItems.map(sub => {
                const SubIcon = sub.icon;
                const isSubActive = (sub.id === 'accounts' && (settingsTab === 'accounts' || settingsTab === 'people')) ||
                                    (sub.id === 'bills' && (settingsTab === 'bills' || settingsTab === 'splits'));
                return (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => setSettingsTab(sub.id)}
                    className={`flex items-center gap-1.5 px-2 py-0.5 rounded-lg text-[11px] transition-all cursor-pointer font-medium ${
                      isSubActive
                        ? 'bg-blue-600/30 text-blue-200 border border-blue-500/40 font-bold shadow-sm'
                        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                    }`}
                  >
                    <SubIcon className="w-3 h-3 text-blue-400" />
                    <span>{sub.label}</span>
                    {sub.count !== null && (
                      <span className={`ml-1 text-[9px] font-mono font-bold px-1 py-0.2 rounded ${isSubActive ? 'bg-blue-800/80 text-blue-100' : 'text-slate-500 bg-slate-900'}`}>
                        {sub.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </aside>

        {/* Content Panel Area */}
        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-3 sm:p-4 shadow-md">
          {activeSection === 'setup' && (settingsTab === 'accounts' || settingsTab === 'people') && (
            <AccountsPeoplePanel />
          )}

          {activeSection === 'setup' && (settingsTab === 'bills' || settingsTab === 'splits') && (
            <BillsSplitsPanel />
          )}

          {activeSection === 'dashboard' && (
            <DashboardSettingsPanel />
          )}

          {activeSection === 'security' && (
            <SecuritySettingsPanel />
          )}

          {isAdmin && activeSection === 'debug' && (
            <DebugConsolePanel />
          )}
        </div>

      </div>
    </div>
  );
}
