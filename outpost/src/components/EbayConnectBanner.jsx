import React, { useState, useEffect, useCallback } from 'react';
import {
  ShoppingBag, CheckCircle2, AlertTriangle, ExternalLink,
  RefreshCw, Search, Loader2, Unlink, GitCompare, ShieldAlert, Clock
} from 'lucide-react';
import { getEbayOAuthStatus, findEbayListings, getGatewayBase } from '../utils/auctionApi';
import { formatEasternDate, formatEasternDateTime } from '../utils/dateFormat';
import { ConfirmModal } from './ui/ConfirmModal';
import { ReconcileQueueModal } from './sync/ReconcileQueueModal';

const GATEWAY_BASE = getGatewayBase();

function formatScopeLabel(scope) {
  const clean = String(scope || '').trim().replace(/^https:\/\/api\.ebay\.com\/oauth\/api_scope\/?/, '');
  return clean || 'api_scope';
}

/**
 * EbayConnectBanner - Single source of truth for eBay connection status from /api/ebay/oauth-status.
 * States are strictly mutually exclusive: 'loading' | 'connected' | 'disconnected' | 'error'.
 * Never renders Connected and Not connected simultaneously, and never treats fetch errors as Not connected.
 */
export function EbayConnectBanner({ onFindListings, syncSettings = null }) {
  const [status, setStatus] = useState(null);
  const [connState, setConnState] = useState('loading'); // 'loading' | 'connected' | 'disconnected' | 'error'
  const [loading, setLoading] = useState(true);
  const [finding, setFinding] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [actionMsg, setActionMsg] = useState('');
  const [error, setError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [disconnecting, setDisconnecting] = useState(false);
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    setStatusError('');
    try {
      const data = await getEbayOAuthStatus();
      setStatus(data);
      setConnState(data?.connected ? 'connected' : 'disconnected');
    } catch (e) {
      const msg = e?.message || 'Unable to reach eBay status endpoint.';
      setStatus(null);
      setConnState('error');
      setStatusError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    const params = new URLSearchParams(window.location.search);
    if (params.get('ebay') === 'connected') {
      fetchStatus();
      window.history.replaceState({}, '', window.location.pathname);
    } else if (params.get('ebay') === 'error') {
      const reason = params.get('reason') || '';
      const detail = params.get('detail') || '';
      const httpStatus = params.get('status') || '';
      const reasonMap = {
        token_exchange: `eBay token exchange failed${httpStatus ? ` (HTTP ${httpStatus})` : ''}. Please verify that your eBay developer credentials are active.`,
        invalid_state: 'The OAuth state parameter expired or was invalid. Please try connecting again.',
        access_denied: 'eBay authorization was cancelled or denied.',
        server_config: 'Server configuration error: missing required environment secrets or bindings.',
        missing_params: 'Missing required OAuth response parameters from eBay.',
        invalid_scope: 'One or more requested permissions are not approved on your eBay developer account.'
      };
      const baseMsg = reasonMap[reason] || `eBay connection failed (${reason}). Please try again.`;
      setError(detail ? `${baseMsg} (${detail})` : baseMsg);
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [fetchStatus]);

  const handleConnect = (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    window.location.href = `${GATEWAY_BASE}/api/ebay/oauth/start`;
  };

  const executeDisconnect = async () => {
    setConfirmDisconnectOpen(false);
    setDisconnecting(true);
    setError('');
    setActionMsg('');
    try {
      const res = await fetch(`${GATEWAY_BASE}/api/ebay/oauth/disconnect`, {
        method: 'DELETE',
        credentials: 'include',
        signal: globalThis.AbortSignal ? globalThis.AbortSignal.timeout(15000) : undefined
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await fetchStatus();
    } catch (e) {
      setError(`Disconnect failed: ${e.message}`);
      fetchStatus();
    } finally {
      setDisconnecting(false);
    }
  };

  const handleFindListings = async () => {
    setFinding(true);
    setError('');
    try {
      const data = await findEbayListings();
      if (data && data.success === false && data.error) {
        throw new Error(data.error);
      }
      if (onFindListings) onFindListings(data.matches || [], data);
      setStatus(prev => prev ? { ...prev, last_refreshed_at: new Date().toISOString() } : prev);
    } catch (e) {
      const msg = e.message || '';
      if (msg.includes('sell.inventory') || msg.includes('scope approval')) {
        setError('eBay Sell Inventory scope not approved. Apply for sell.inventory at developer.ebay.com.');
      } else if (msg.includes('not connected') || msg.includes('expired') || msg.includes('reconnect')) {
        setError('eBay account not connected or token expired. Please reconnect your eBay account.');
        await fetchStatus();
      } else if (msg.includes('Endpoint not found') || msg.includes('gateway')) {
        setError('Backend routing error. Please contact support.');
      } else {
        setError(`Listing discovery failed: ${msg}`);
      }
    } finally {
      setFinding(false);
    }
  };

  const scheduledPullEnabled = Boolean(syncSettings?.ebay_auto_sync);
  const scheduledPullInterval = syncSettings?.ebay_sync_interval_m ?? 30;
  const scheduledPullLine = (
    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-950/70 border border-slate-800 text-xs">
      <span className="flex items-center gap-1.5 text-slate-300 font-semibold">
        <Clock className="w-3.5 h-3.5 text-blue-400" />
        Scheduled Pull
      </span>
      <span className={`font-bold font-mono text-[11px] px-2 py-0.5 rounded border ${
        scheduledPullEnabled
          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
          : 'bg-slate-800 text-slate-200 border-slate-600'
      }`}>
        {syncSettings == null
          ? 'Loading...'
          : (scheduledPullEnabled ? `ON (every ${scheduledPullInterval} min)` : 'OFF')}
      </span>
    </div>
  );

  if (loading || connState === 'loading') {
    return (
      <div className="p-4 rounded-xl bg-slate-900 border border-slate-700 flex items-center gap-2 text-slate-200 text-xs">
        <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
        <span>Checking eBay connection status...</span>
      </div>
    );
  }

  if (connState === 'error') {
    return (
      <div className="p-4 rounded-xl bg-slate-900 border border-amber-500/40 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-300" />
            <span className="text-sm font-bold text-white">eBay Integration</span>
            <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-200 border border-amber-500/35">
              STATUS UNKNOWN
            </span>
          </div>
          <button
            type="button"
            onClick={fetchStatus}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-600 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
        <div className="p-2.5 rounded-lg bg-red-950/40 border border-red-500/35 text-xs text-red-100 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-red-300 flex-shrink-0 mt-0.5" />
          <span className="break-words">Could not verify eBay connection status: {statusError}</span>
        </div>
        {scheduledPullLine}
      </div>
    );
  }

  if (connState === 'disconnected' || !status?.connected) {
    return (
      <div className="p-4 rounded-xl bg-slate-900 border border-slate-700 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <ShoppingBag className="w-4 h-4 text-amber-400" />
            <span className="text-sm font-bold text-white">eBay Integration</span>
            <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-200 border border-slate-600">
              NOT CONNECTED
            </span>
          </div>
          <button
            type="button"
            onClick={fetchStatus}
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-all cursor-pointer"
            title="Refresh connection status"
            aria-label="Refresh connection status"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
        <p className="text-xs text-slate-200">
          Connect your eBay seller account to enable webhooks, fee reconciliation via the Finances API, and listing discovery.
        </p>
        {scheduledPullLine}
        {error && (
          <div className="flex items-center gap-1.5 text-xs text-red-200">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 text-red-300" /> {error}
          </div>
        )}
        <button
          type="button"
          id="ebay-connect-btn"
          onClick={handleConnect}
          className="flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 transition-all shadow-sm cursor-pointer"
        >
          <ShoppingBag className="w-3.5 h-3.5" />
          Connect eBay Account
        </button>
      </div>
    );
  }

  const daysLeft = status.days_until_expiry ?? 0;
  const scopeList = String(status.scopes || '').split(/\s+/).filter(Boolean);
  const hasWriteScope = Boolean(status.scope_flags?.has_sell_inventory_write);

  return (
    <div className="p-4 rounded-xl bg-slate-900 border border-slate-700 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <ShoppingBag className="w-4 h-4 text-emerald-400" />
          <span className="text-sm font-bold text-white">eBay Integration</span>
          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
            CONNECTED
          </span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            id="ebay-view-latest-reconcile-btn"
            onClick={() => setReconcileOpen(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border border-emerald-500/35 transition-all cursor-pointer"
            title="Open the latest saved Reconcile queue without starting a scan"
          >
            <GitCompare className="w-3.5 h-3.5" />
            View latest Reconcile run
          </button>
          <button
            type="button"
            id="ebay-find-listings-btn"
            onClick={handleFindListings}
            disabled={finding}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-500/15 hover:bg-blue-500/25 text-blue-200 border border-blue-500/35 transition-all disabled:opacity-50 cursor-pointer"
          >
            {finding ? <Loader2 className="w-3 h-3 animate-spin" /> : <Search className="w-3 h-3" />}
            {finding ? 'Searching...' : 'Find Listings'}
          </button>
          <button
            type="button"
            id="ebay-refresh-status-btn"
            onClick={fetchStatus}
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-all cursor-pointer"
            title="Refresh status"
            aria-label="Refresh status"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            id="ebay-disconnect-btn"
            onClick={() => setConfirmDisconnectOpen(true)}
            disabled={disconnecting}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold text-red-200 bg-red-500/15 hover:bg-red-500/25 border border-red-500/35 transition-all disabled:opacity-50 cursor-pointer"
          >
            {disconnecting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Unlink className="w-3 h-3" />}
            {disconnecting ? 'Disconnecting...' : 'Disconnect'}
          </button>
        </div>
      </div>

      {actionMsg && (
        <div className="flex items-center gap-2 p-2.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-xs text-emerald-200">
          <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0" />
          {actionMsg}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
        <InfoCell
          label="eBay Account"
          value={status.ebay_username || status.ebay_user_id || 'Connected'}
          subtext={status.ebay_username && status.ebay_user_id ? status.ebay_user_id : null}
          icon={<CheckCircle2 className="w-3 h-3 text-emerald-400" />}
        />
        <InfoCell
          label="Refresh Token Expiry"
          value={status.refresh_token_exp ? formatEasternDate(status.refresh_token_exp) : `${daysLeft}d`}
          subtext={`${daysLeft} day(s) remaining`}
          icon={daysLeft < 30 ? <AlertTriangle className="w-3 h-3 text-amber-400" /> : <CheckCircle2 className="w-3 h-3 text-emerald-400" />}
        />
        <InfoCell
          label="Connected"
          value={status.connected_at ? formatEasternDateTime(status.connected_at) : '-'}
        />
        <InfoCell
          label="Last Refresh"
          value={status.last_refreshed_at ? formatEasternDateTime(status.last_refreshed_at) : 'Never'}
        />
      </div>

      {/* Scheduled Pull as its own clear line */}
      {scheduledPullLine}

      {/* Granted Scopes including explicit sell.inventory write check */}
      <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="text-slate-300 font-semibold uppercase tracking-wide">
            Granted Scopes ({scopeList.length})
          </span>
          <span className={`px-2 py-0.5 rounded font-bold border text-[10px] ${
            hasWriteScope
              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
              : 'bg-amber-500/15 text-amber-200 border-amber-500/35'
          }`}>
            {hasWriteScope ? 'sell.inventory write: GRANTED' : 'sell.inventory write: MISSING'}
          </span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {scopeList.map(scope => {
            const label = formatScopeLabel(scope);
            const isWrite = label === 'sell.inventory';
            return (
              <span
                key={scope}
                className={`px-1.5 py-0.5 rounded font-mono text-[10px] border ${
                  isWrite
                    ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35 font-bold'
                    : 'bg-slate-900 text-slate-200 border-slate-700'
                }`}
              >
                {label}
              </span>
            );
          })}
        </div>
      </div>

      {daysLeft < 30 && (
        <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-amber-500/15 border border-amber-500/35 text-xs text-amber-100">
          <span className="flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 text-amber-300" />
            Refresh token expires in {daysLeft} days. Disconnect and reconnect before it expires to maintain webhook access.
          </span>
          <a
            href="/outpost/attention?rule=ebay_refresh_token_expiring"
            onClick={(e) => {
              e.preventDefault();
              window.history.pushState({}, '', '/outpost/attention?rule=ebay_refresh_token_expiring');
              window.dispatchEvent(new PopStateEvent('popstate'));
            }}
            className="text-amber-200 underline hover:text-white font-semibold"
          >
            View in Attention
          </a>
        </div>
      )}

      {status.scope_flags && !status.scope_flags.has_sell_inventory && (
        <div className="flex items-center gap-2 p-2.5 rounded-lg bg-blue-500/15 border border-blue-500/35 text-xs text-blue-100">
          <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 text-blue-300" />
          Listing discovery requires <strong>sell.inventory</strong> scope approval at
          {' '}<a href="https://developer.ebay.com" target="_blank" rel="noopener noreferrer" className="underline">developer.ebay.com</a>.
        </div>
      )}

      {status.scope_flags && !hasWriteScope && (
        <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-amber-500/15 border border-amber-500/35 text-xs text-amber-100 flex-wrap">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-300 flex-shrink-0" />
            <span>Reconnect eBay to enable creating and revising listings with the Inventory API.</span>
          </div>
          <button
            type="button"
            id="ebay-reconnect-write-scope-btn"
            onClick={handleConnect}
            className="px-2.5 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-[11px] transition-all flex items-center gap-1 flex-shrink-0 cursor-pointer"
          >
            <span>Reconnect eBay</span>
            <ExternalLink className="w-3 h-3" />
          </button>
        </div>
      )}

      {status.scope_flags && !status.scope_flags.has_sell_analytics && (
        <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-purple-500/15 border border-purple-500/35 text-xs text-purple-100 flex-wrap">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-purple-300 flex-shrink-0" />
            <span>Listing traffic and conversion analytics requires the <strong>sell.analytics.readonly</strong> permission.</span>
          </div>
          <button
            type="button"
            onClick={handleConnect}
            className="px-2.5 py-1 rounded bg-purple-500 hover:bg-purple-400 text-slate-950 font-bold text-[11px] transition-all flex items-center gap-1 flex-shrink-0 cursor-pointer"
          >
            <span>Upgrade Permissions</span>
            <ExternalLink className="w-3 h-3" />
          </button>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-1.5 text-xs text-red-200">
          <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 text-red-300" /> {error}
        </div>
      )}

      <ConfirmModal
        isOpen={confirmDisconnectOpen}
        title="Disconnect eBay Account"
        message="Are you sure you want to disconnect your eBay account? Webhooks, scheduled pulls, and fee reconciliation will stop working."
        confirmLabel="Disconnect eBay"
        variant="danger"
        loading={disconnecting}
        onConfirm={executeDisconnect}
        onCancel={() => setConfirmDisconnectOpen(false)}
      />
      <ReconcileQueueModal
        isOpen={reconcileOpen}
        onClose={() => setReconcileOpen(false)}
        onAnyApplied={() => {
          setActionMsg('Applied selected items from Reconcile queue.');
          setStatus(prev => prev ? { ...prev, last_refreshed_at: new Date().toISOString() } : prev);
          setTimeout(() => setActionMsg(''), 5000);
        }}
      />
    </div>
  );
}

function InfoCell({ label, value, subtext, icon }) {
  return (
    <div className="space-y-0.5 min-w-0">
      <div className="text-slate-300 text-[10px] font-semibold uppercase tracking-wide">{label}</div>
      <div className="flex items-center gap-1 min-w-0 text-white font-semibold">
        {icon && <span className="flex-shrink-0">{icon}</span>}
        <span className="min-w-0 break-words">{value}</span>
      </div>
      {subtext && (
        <div className="min-w-0 break-words text-[10px] font-medium text-slate-300">{subtext}</div>
      )}
    </div>
  );
}
