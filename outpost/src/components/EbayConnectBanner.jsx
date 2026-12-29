import React, { useState, useEffect, useCallback } from 'react';
import {
  ShoppingBag, CheckCircle2, AlertTriangle, ExternalLink,
  RefreshCw, Search, Loader2, Unlink, GitCompare, ShieldAlert, Clock, X, Info
} from 'lucide-react';
import { getEbayOAuthStatus, findEbayListings, getGatewayBase } from '../utils/auctionApi';
import { formatEasternDate, formatEasternDateTime } from '../utils/dateFormat';
import { ConfirmModal } from './ui/ConfirmModal';
import { ReconcileQueueModal } from './sync/ReconcileQueueModal';

const GATEWAY_BASE = getGatewayBase();

const FEATURE_LABELS = [
  { key: 'offers', label: 'Buyer offers', detail: 'view and respond to offers' },
  { key: 'shipping', label: 'Shipping prep', detail: 'quotes, labels, and tracking' },
  { key: 'traffic', label: 'Listing traffic', detail: 'views and click activity' },
  { key: 'promotions', label: 'Promotions', detail: 'review and adjust ad rates (asks before spending)' },
  { key: 'webhooks', label: 'Instant updates', detail: 'automatic store updates with an off switch' },
  { key: 'inbox', label: 'Buyer requests', detail: 'returns, cancellations, questions, and disputes' },
  { key: 'catalog_mapping', label: 'Catalog matching', detail: 'product details and item matching' },
  { key: 'listing_extras', label: 'Listing checks', detail: 'extra checks before publishing' }
];

export const OAUTH_REDIRECT_PARAM_KEYS = ['ebay', 'error', 'reason', 'state'];

export function parseEbayOAuthRedirect(search) {
  const params = new URLSearchParams(search || '');
  const hasOAuthParams = OAUTH_REDIRECT_PARAM_KEYS.some(key => params.has(key));
  const ebay = (params.get('ebay') || '').trim().toLowerCase();
  const reason = (params.get('reason') || '').trim().toLowerCase();
  const error = (params.get('error') || '').trim().toLowerCase();

  let notice = null;
  if (ebay === 'connected') {
    notice = 'connected';
  } else if (ebay === 'declined') {
    notice = 'declined';
  } else if (ebay === 'error') {
    notice = (reason === 'access_denied' || error === 'access_denied') ? 'declined' : 'error';
  }

  return { notice, hasOAuthParams };
}

export function stripEbayOAuthRedirectParams(pathname, search, hash = '') {
  const params = new URLSearchParams(search || '');
  for (const key of OAUTH_REDIRECT_PARAM_KEYS) {
    params.delete(key);
  }
  const nextSearch = params.toString();
  return `${pathname || ''}${nextSearch ? `?${nextSearch}` : ''}${hash || ''}`;
}

export function resolveEbayRedirectBanner({ redirectNotice, connState = 'loading', loading = false, status = null }) {
  if (!redirectNotice) return null;

  if (redirectNotice === 'declined') {
    return {
      kind: 'declined',
      tone: 'slate',
      role: 'status',
      ariaLive: 'polite',
      testId: 'ebay-oauth-redirect-banner',
      message: 'Permission update cancelled. Your existing eBay connection was not changed.'
    };
  }

  if (redirectNotice === 'connected') {
    if (loading || connState === 'loading') {
      return {
        kind: 'pending',
        tone: 'pending',
        role: 'status',
        ariaLive: 'polite',
        testId: 'ebay-oauth-redirect-banner',
        message: 'Checking your updated eBay connection...'
      };
    }

    const capabilityFlags = status?.capability_flags || null;
    const missingCapability = Boolean(capabilityFlags && Object.values(capabilityFlags).some(v => !v));
    const verifiedReady = (
      connState === 'connected' &&
      status?.connected === true &&
      status?.reconsent_needed === false &&
      !missingCapability
    );

    if (verifiedReady) {
      return {
        kind: 'success',
        tone: 'emerald',
        role: 'status',
        ariaLive: 'polite',
        testId: 'ebay-oauth-redirect-banner',
        message: 'eBay permissions updated. Your store connection is ready.'
      };
    }

    return {
      kind: 'incomplete',
      tone: 'amber',
      role: 'alert',
      ariaLive: 'polite',
      testId: 'ebay-oauth-redirect-banner',
      message: 'eBay redirected back, but updated permissions were not saved yet. Wait a moment and refresh, or try again later.'
    };
  }

  return {
    kind: 'error',
    tone: 'amber',
    role: 'alert',
    ariaLive: 'polite',
    testId: 'ebay-oauth-redirect-banner',
    message: 'Could not update eBay permissions right now. Your existing connection was not changed.'
  };
}

export function EbayOAuthRedirectBanner({ banner, onDismiss }) {
  if (!banner) return null;

  const toneStyles = {
    emerald: 'bg-emerald-950/60 border-emerald-500/40 text-emerald-100',
    amber: 'bg-amber-950/60 border-amber-500/40 text-amber-100',
    slate: 'bg-slate-900 border-slate-600 text-slate-100',
    pending: 'bg-slate-900 border-blue-500/35 text-slate-100'
  };

  const IconEl = banner.tone === 'emerald'
    ? <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
    : banner.tone === 'amber'
      ? <AlertTriangle className="w-4 h-4 text-amber-300 flex-shrink-0 mt-0.5" />
      : banner.tone === 'pending'
        ? <Loader2 className="w-4 h-4 text-blue-300 animate-spin flex-shrink-0 mt-0.5" />
        : <Info className="w-4 h-4 text-slate-300 flex-shrink-0 mt-0.5" />;

  return (
    <div
      data-testid={banner.testId}
      data-banner-kind={banner.kind}
      role={banner.role}
      aria-live={banner.ariaLive}
      className={`p-3 rounded-xl border text-xs flex items-start justify-between gap-3 ${toneStyles[banner.tone] || toneStyles.slate}`}
    >
      <div className="flex items-start gap-2 min-w-0">
        {IconEl}
        <span className="leading-relaxed">{banner.message}</span>
      </div>
      {typeof onDismiss === 'function' && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss eBay notice"
          className="p-1 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800/80 transition-colors flex-shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

/**
 * EbayConnectBanner - Single source of truth for eBay connection status from /api/ebay/oauth-status.
 * States are strictly mutually exclusive: 'loading' | 'connected' | 'disconnected' | 'error'.
 * Owner-facing copy uses plain English only (zero raw scope names, API names, or error codes).
 */
export function EbayConnectBanner({
  onFindListings,
  syncSettings = null,
  isEbayReconsentReady = false,
  redirectNotice,
  onDismissRedirectNotice
}) {
  const isRedirectControlled = redirectNotice !== undefined || typeof onDismissRedirectNotice === 'function';
  const [localRedirectNotice, setLocalRedirectNotice] = useState(null);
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

  const activeRedirectNotice = isRedirectControlled ? (redirectNotice || null) : localRedirectNotice;
  const handleDismissRedirect = useCallback(() => {
    if (isRedirectControlled) {
      if (typeof onDismissRedirectNotice === 'function') onDismissRedirectNotice();
    } else {
      setLocalRedirectNotice(null);
    }
  }, [isRedirectControlled, onDismissRedirectNotice]);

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
  }, [fetchStatus]);

  useEffect(() => {
    if (isRedirectControlled || typeof window === 'undefined') return;
    const { notice, hasOAuthParams } = parseEbayOAuthRedirect(window.location.search);
    if (notice) {
      setLocalRedirectNotice(notice);
    }
    if (hasOAuthParams) {
      const cleanedUrl = stripEbayOAuthRedirectParams(
        window.location.pathname,
        window.location.search,
        window.location.hash
      );
      if (cleanedUrl !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
        window.history.replaceState({}, '', cleanedUrl);
      }
    }
  }, [isRedirectControlled]);

  const redirectBanner = resolveEbayRedirectBanner({
    redirectNotice: activeRedirectNotice,
    connState,
    loading,
    status
  });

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
      if (!res.ok) throw new Error('Could not disconnect right now. Please try again.');
      await fetchStatus();
    } catch (e) {
      setError(`Could not disconnect right now. Please try again.`);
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
        setError('Listing discovery needs updated eBay permissions before it can run.');
      } else if (msg.includes('not connected') || msg.includes('expired') || msg.includes('reconnect')) {
        setError('Your eBay account needs to be reconnected before checking listings.');
        await fetchStatus();
      } else if (msg.includes('Endpoint not found') || msg.includes('gateway')) {
        setError('Could not reach eBay right now. Please try again shortly.');
      } else {
        setError('Could not check your eBay listings right now. Please try again.');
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
      <div className="space-y-3">
        <EbayOAuthRedirectBanner banner={redirectBanner} onDismiss={handleDismissRedirect} />
        <div className="p-4 rounded-xl bg-slate-900 border border-slate-700 flex items-center gap-2 text-slate-200 text-xs">
          <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
          <span>Checking eBay connection status...</span>
        </div>
      </div>
    );
  }

  if (connState === 'error') {
    return (
      <div className="space-y-3">
        <EbayOAuthRedirectBanner banner={redirectBanner} onDismiss={handleDismissRedirect} />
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
      </div>
    );
  }

  if (connState === 'disconnected' || !status?.connected) {
    return (
      <div className="space-y-3">
        <EbayOAuthRedirectBanner banner={redirectBanner} onDismiss={handleDismissRedirect} />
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
            What this is: connect your eBay store so Outpost can track orders, fees, and listings in one place. What happens if clicked: you sign in on eBay and return here automatically. What it costs: $0.00.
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
      </div>
    );
  }

  const daysLeft = status.days_until_expiry ?? 0;
  const hasWriteAccess = Boolean(status.scope_flags?.has_sell_inventory_write);
  const reconsentReady = Boolean(isEbayReconsentReady || status.reconsent_ready);
  const capabilityFlags = status.capability_flags || null;
  const reconsentNeeded = Boolean(status.reconsent_needed || (capabilityFlags && Object.values(capabilityFlags).some(v => !v)));
  const missingFeatureLabels = Array.isArray(status.missing_feature_labels) && status.missing_feature_labels.length > 0
    ? status.missing_feature_labels
    : FEATURE_LABELS.filter(f => capabilityFlags && !capabilityFlags[f.key]).map(f => `${f.label}: ${f.detail}`);
  const enabledCount = capabilityFlags
    ? FEATURE_LABELS.filter(f => Boolean(capabilityFlags[f.key])).length
    : (hasWriteAccess ? 1 : 0);

  return (
    <div className="space-y-3">
      <EbayOAuthRedirectBanner banner={redirectBanner} onDismiss={handleDismissRedirect} />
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

      {/* Plain-English Store Feature Permissions & Re-Consent */}
      <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="text-slate-200 font-semibold">
            {reconsentNeeded
              ? `Connected: permission update available (${enabledCount} of ${FEATURE_LABELS.length} ready)`
              : 'Connected: all store features enabled'}
          </span>
          <span className={`px-2 py-0.5 rounded font-bold border text-[10px] ${
            hasWriteAccess
              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
              : 'bg-amber-500/15 text-amber-200 border-amber-500/35'
          }`}>
            {hasWriteAccess ? 'Listing updates: Ready' : 'Listing updates: Needs update'}
          </span>
        </div>

        <p className="text-[11px] leading-relaxed text-slate-300">
          What this is: updating permissions lets Outpost manage offers, shipping prep, traffic, promotions, instant updates, buyer requests, and listing checks in one place. What happens if clicked: you review and confirm on eBay, then return here with your listings, prices, and sales unchanged. What it costs: $0.00.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
          {FEATURE_LABELS.map(feature => {
            const enabled = capabilityFlags ? Boolean(capabilityFlags[feature.key]) : false;
            return (
              <div
                key={feature.key}
                className={`px-2 py-1.5 rounded border flex items-center gap-1.5 ${
                  enabled
                    ? 'bg-emerald-500/10 text-emerald-200 border-emerald-500/30'
                    : 'bg-slate-900 text-slate-300 border-slate-700'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${enabled ? 'bg-emerald-400' : 'bg-amber-400'}`} />
                <span className="font-semibold text-white">{feature.label}:</span>
                <span className="truncate text-slate-300">{feature.detail}</span>
              </div>
            );
          })}
        </div>

        {reconsentNeeded && missingFeatureLabels.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/80 text-[11px]">
            <span className="text-amber-200">
              {reconsentReady
                ? 'Update permissions anytime on eBay. Nothing changes or spends money until you confirm.'
                : 'Permission update will unlock once the sign-in update is live. Your current connection keeps working.'}
            </span>
            <button
              type="button"
              id="ebay-update-permissions-btn"
              onClick={handleConnect}
              disabled={!reconsentReady}
              className={`px-3 py-1.5 rounded-lg font-bold text-[11px] flex items-center gap-1.5 flex-shrink-0 transition-all ${
                reconsentReady
                  ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer'
                  : 'bg-slate-800 text-slate-400 border border-slate-700 cursor-not-allowed'
              }`}
            >
              <span>Update Permissions</span>
              {reconsentReady && <ExternalLink className="w-3 h-3" />}
            </button>
          </div>
        )}
      </div>

      {daysLeft < 30 && (
        <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-amber-500/15 border border-amber-500/35 text-xs text-amber-100">
          <span className="flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 text-amber-300" />
            Your eBay sign-in expires in {daysLeft} days. Reconnect before then to keep updates running.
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
          <span>Listing discovery needs updated eBay permissions before it can run.</span>
        </div>
      )}

      {status.scope_flags && !hasWriteAccess && (
        <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-amber-500/15 border border-amber-500/35 text-xs text-amber-100 flex-wrap">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-300 flex-shrink-0" />
            <span>Reconnect eBay to turn on creating and updating listings from Outpost.</span>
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
            <span>Listing views and click activity need updated eBay permissions.</span>
          </div>
          <button
            type="button"
            onClick={handleConnect}
            disabled={!reconsentReady}
            className={`px-2.5 py-1 rounded font-bold text-[11px] transition-all flex items-center gap-1 flex-shrink-0 ${
              reconsentReady
                ? 'bg-purple-500 hover:bg-purple-400 text-slate-950 cursor-pointer'
                : 'bg-slate-800 text-slate-400 border border-slate-700 cursor-not-allowed'
            }`}
          >
            <span>Update Permissions</span>
            {reconsentReady && <ExternalLink className="w-3 h-3" />}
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
