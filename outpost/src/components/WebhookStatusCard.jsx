import React, { useState, useEffect, useCallback } from 'react';
import {
  Webhook,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  Copy,
  Check,
  PauseCircle,
  PlayCircle,
  Lock,
  Loader2
} from 'lucide-react';
import {
  getWebhookStatus,
  setWebhooksPaused,
  getWebhookSubscriptions,
  previewWebhookSubscription,
  applyWebhookSubscription
} from '../utils/auctionApi';
import { formatEasternDateTime } from '../utils/dateFormat';

function formatWebhookTopicLabel(topic) {
  const raw = String(topic || '').trim().toUpperCase().replace(/\./g, '_');
  if (!raw || raw === 'UNKNOWN') return 'Store update';
  if (raw === 'MARKETPLACE_ACCOUNT_DELETION') return 'Account Deletion Notice';
  if (raw === 'ITEM_SOLD') return 'Item sold notices';
  if (raw === 'ORDER_PAYMENT_STATUS') return 'Payment received updates';
  return raw
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function formatOutcomeBadge(ev) {
  const vStatus = String(ev?.verification_status || '').toLowerCase();
  const outcome = String(ev?.processing_outcome || '').toLowerCase();
  if (vStatus.startsWith('rejected')) {
    return { label: 'Blocked', tone: 'rose' };
  }
  if (outcome === 'failed' || outcome === 'parked') {
    return { label: 'Needs review', tone: 'rose' };
  }
  if (outcome === 'skipped_paused') {
    return { label: 'Skipped (paused)', tone: 'amber' };
  }
  if (outcome === 'test_notification_ok') {
    return { label: 'Test passed', tone: 'emerald' };
  }
  if (outcome === 'logged_only') {
    return { label: 'Logged', tone: 'slate' };
  }
  return { label: 'Applied', tone: 'emerald' };
}

function makeIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `whk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function WebhookStatusCard() {
  const [statusData, setStatusData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const [togglingPause, setTogglingPause] = useState(false);
  const [resumeBanner, setResumeBanner] = useState(false);
  const [actionNotice, setActionNotice] = useState('');

  const [subState, setSubState] = useState(null);
  const [loadingSubs, setLoadingSubs] = useState(false);
  const [subError, setSubError] = useState('');

  const [previewData, setPreviewData] = useState(null);
  const [previewingKey, setPreviewingKey] = useState('');
  const [applying, setApplying] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await getWebhookStatus();
      setStatusData(data);
    } catch (_) {
      setError('Could not load update status right now. Please try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const handleTogglePause = useCallback(async () => {
    if (!statusData || togglingPause) return;
    const currentlyPaused = Boolean(statusData?.pause_state?.paused);
    const nextPaused = !currentlyPaused;
    setTogglingPause(true);
    setError('');
    setActionNotice('');
    try {
      const res = await setWebhooksPaused(nextPaused);
      setStatusData(prev => {
        if (!prev) return prev;
        const nextPauseState = res?.pause_state || { ...prev.pause_state, paused: nextPaused };
        return {
          ...prev,
          pause_state: nextPauseState,
          freshness: {
            ...(prev.freshness || {}),
            state: nextPaused ? 'paused' : (prev.freshness?.state === 'paused' ? 'healthy' : prev.freshness?.state),
            summary_text: nextPaused
              ? 'Paused. Automatic item updates are on hold.'
              : 'Updates are active again.'
          }
        };
      });
      if (currentlyPaused && !nextPaused) {
        setResumeBanner(true);
      } else {
        setResumeBanner(false);
      }
      await loadStatus();
    } catch (_) {
      setError('Could not change the pause setting right now. Please try again.');
    } finally {
      setTogglingPause(false);
    }
  }, [statusData, togglingPause, loadStatus]);

  const handleCheckTopics = useCallback(async () => {
    setLoadingSubs(true);
    setSubError('');
    setActionNotice('');
    setPreviewData(null);
    try {
      const data = await getWebhookSubscriptions();
      setSubState(data);
    } catch (_) {
      setSubError('Could not check update topics right now. Please try again.');
    } finally {
      setLoadingSubs(false);
    }
  }, []);

  const handleStartPreview = useCallback(async (topic, action) => {
    setPreviewingKey(topic.topic_key);
    setSubError('');
    setActionNotice('');
    try {
      const preview = await previewWebhookSubscription({
        action,
        topic_key: topic.topic_key,
        ...(topic.subscription_id ? { subscription_id: topic.subscription_id } : {})
      });
      setPreviewData(preview);
    } catch (e) {
      setSubError(e?.message || 'Could not prepare that change right now.');
    } finally {
      setPreviewingKey('');
    }
  }, []);

  const handleConfirmApply = useCallback(async () => {
    if (!previewData?.preview_token || applying) return;
    setApplying(true);
    setSubError('');
    setActionNotice('');
    try {
      await applyWebhookSubscription({
        preview_token: previewData.preview_token,
        confirmed: true,
        idempotency_key: makeIdempotencyKey()
      });
      const label = previewData.topic_label || 'update topic';
      setPreviewData(null);
      setActionNotice(`Saved change for ${label}.`);
      await handleCheckTopics();
    } catch (e) {
      setSubError(e?.message || 'Could not save that change right now. Nothing was changed.');
    } finally {
      setApplying(false);
    }
  }, [previewData, applying, handleCheckTopics]);

  const handleCopyUrl = useCallback(async () => {
    const endpoint = statusData?.config?.endpoints?.v1 || '/outpost/api/v1/ebay/webhook';
    const fullUrl = typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}${endpoint}`
      : endpoint;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(fullUrl);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch (_) {
      // Clipboard unavailable in restricted contexts
    }
  }, [statusData]);

  const counts = statusData?.counts_7d || {};
  const deliveries = statusData?.deliveries || [];
  const config = statusData?.config || {};
  const pauseState = statusData?.pause_state || { paused: false };
  const freshness = statusData?.freshness || {};
  const canManageTopics = Boolean(statusData?.capabilities?.webhooks);
  const verificationReady = Boolean(config.webhook_secret_configured && config.ebay_app_creds_configured);
  const needsReviewCount =
    Number(counts.parked || 0) +
    Number(counts.failed || 0) +
    Number(counts.rejected_signature || 0) +
    Number(counts.rejected_replay || 0) +
    Number(counts.rejected_payload || 0);

  const freshnessTone = pauseState.paused
    ? 'bg-amber-500/10 border-amber-500/30 text-amber-100'
    : freshness.state === 'attention'
      ? 'bg-rose-500/10 border-rose-500/30 text-rose-100'
      : freshness.state === 'stale'
        ? 'bg-amber-500/10 border-amber-500/30 text-amber-100'
        : 'bg-emerald-500/10 border-emerald-500/25 text-emerald-100';

  const statusLine = (() => {
    if (pauseState.paused) {
      return freshness.summary_text || 'Paused. Automatic item updates are on hold.';
    }
    if (freshness.summary_text) return freshness.summary_text;
    if (freshness.last_verified_received_at) {
      return `Last checked: ${formatEasternDateTime(freshness.last_verified_received_at)}, everything up to date`;
    }
    return 'Waiting for your first store update.';
  })();

  return (
    <div className="glass-card rounded-2xl p-6 border border-slate-700/60 space-y-4">
      <div className="border-b border-slate-800/60 pb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
            <Webhook className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <span>Automatic Store Updates</span>
          </h3>
          <p className="text-xs text-slate-300">
            Instant updates let eBay tell Outpost right away when items sell or orders change.
          </p>
          <p className="text-[11px] text-slate-400">
            What happens: Outpost checks each notice, updates matching items when active, and keeps a short history. Cost: $0.00 (included with your eBay account).
          </p>
        </div>
        <button
          type="button"
          onClick={loadStatus}
          disabled={loading}
          className="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 flex items-center gap-2" role="alert">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {resumeBanner && (
        <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/30 text-xs text-blue-100 flex items-center justify-between gap-2">
          <span>Automatic updates are back on. If anything sold while paused, run Pull from eBay above to catch up.</span>
          <button
            type="button"
            onClick={() => setResumeBanner(false)}
            className="text-[11px] font-semibold text-blue-200 hover:text-white flex-shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {!error && statusData && (
        <>
          <div className={`p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${freshnessTone}`}>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                {pauseState.paused ? (
                  <PauseCircle className="w-4 h-4 text-amber-300 flex-shrink-0" />
                ) : freshness.state === 'attention' ? (
                  <AlertTriangle className="w-4 h-4 text-rose-300 flex-shrink-0" />
                ) : (
                  <PlayCircle className="w-4 h-4 text-emerald-300 flex-shrink-0" />
                )}
                <span>{pauseState.paused ? 'Paused' : 'Active'}</span>
              </div>
              <p className="text-xs break-words">{statusLine}</p>
              <p className="text-[11px] opacity-80">
                {pauseState.paused
                  ? 'Privacy notices stay active so your eBay account remains in good standing.'
                  : 'Scheduled checks are controlled in the card above.'}
              </p>
              {freshness.state === 'attention' && (
                <a
                  href="/outpost/attention?rule=webhook_delivery_errors"
                  onClick={(e) => {
                    e.preventDefault();
                    window.history.pushState({}, '', '/outpost/attention?rule=webhook_delivery_errors');
                    window.dispatchEvent(new PopStateEvent('popstate'));
                  }}
                  className="inline-block text-[11px] font-semibold underline hover:text-white"
                >
                  Open Attention Queue
                </a>
              )}
            </div>

            <div className="flex items-center gap-2.5 flex-shrink-0">
              <label htmlFor="toggle-webhooks-paused" className="text-xs font-semibold cursor-pointer">
                Pause automatic updates
              </label>
              <button
                type="button"
                id="toggle-webhooks-paused"
                role="switch"
                aria-checked={Boolean(pauseState.paused)}
                disabled={togglingPause}
                onClick={handleTogglePause}
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
                  pauseState.paused ? 'bg-amber-500' : 'bg-slate-700'
                }`}
              >
                <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  pauseState.paused ? 'translate-x-6' : 'translate-x-1'
                }`} />
              </button>
            </div>
          </div>

          {statusData.anomaly_alert?.active && (
            <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-xs text-amber-100 flex items-start gap-2" role="alert">
              <AlertTriangle className="w-4 h-4 text-amber-300 flex-shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-0.5">
                <div className="font-bold text-amber-200">
                  Unusually high volume of privacy notices ({statusData.anomaly_alert.count_15m} in 15 min, {statusData.anomaly_alert.count_60m} in 60 min)
                </div>
                <div className="text-[11px] text-amber-100/90 break-words">
                  Check your eBay account notification settings if this keeps climbing.
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-semibold ${
              verificationReady
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
            }`}>
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Update verification: {verificationReady ? 'Ready' : 'Needs setup'}</span>
            </span>

            {statusData.schema_ready === false && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border bg-amber-500/10 border-amber-500/30 text-amber-300 font-semibold">
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>Running in basic history mode</span>
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
              <div className="text-[11px] text-slate-400">Last 7 days</div>
              <div className="text-lg font-bold text-slate-100 tabular-nums">{counts.total ?? 0}</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
              <div className="text-[11px] text-slate-400">Verified</div>
              <div className="text-lg font-bold text-emerald-400 tabular-nums">{counts.verified ?? 0}</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
              <div className="text-[11px] text-slate-400">Skipped (paused)</div>
              <div className="text-lg font-bold text-amber-400 tabular-nums">{counts.skipped_paused ?? 0}</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
              <div className="text-[11px] text-slate-400">Needs review</div>
              <div className={`text-lg font-bold tabular-nums ${needsReviewCount > 0 ? 'text-rose-400' : 'text-slate-200'}`}>
                {needsReviewCount}
              </div>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-200">Update Topics</h4>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Choose which store updates eBay sends to Outpost. Always asks before making a change ($0.00).
                </p>
              </div>
              {canManageTopics && (
                <button
                  type="button"
                  onClick={handleCheckTopics}
                  disabled={loadingSubs}
                  className="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 flex items-center gap-1.5 disabled:opacity-50"
                >
                  {loadingSubs ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  <span>{loadingSubs ? 'Checking...' : 'Check update topics'}</span>
                </button>
              )}
            </div>

            {!canManageTopics ? (
              <div className="p-3 rounded-lg bg-slate-950/60 border border-slate-800 text-xs text-slate-300 flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                  <span>Available after updating eBay permissions</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                  className="text-xs font-semibold text-amber-300 hover:text-amber-200 underline"
                >
                  Go to eBay connection above
                </button>
              </div>
            ) : (
              <>
                {actionNotice && (
                  <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-200 flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0" />
                    <span>{actionNotice}</span>
                  </div>
                )}
                {subError && (
                  <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 flex items-center gap-2" role="alert">
                    <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
                    <span>{subError}</span>
                  </div>
                )}

                {subState && subState.available === false && (
                  <p className="text-xs text-slate-300">Available after updating eBay permissions</p>
                )}

                {subState && subState.available === true && (
                  <div className="space-y-2">
                    {!subState.destination_ready && (
                      <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200">
                        Your eBay update address is not active yet. Enable it in your eBay account before turning on new topics.
                      </div>
                    )}
                    {(subState.subscriptions || []).map(topic => {
                      const isEnabled = topic.status === 'ENABLED';
                      const isMissing = topic.status === 'NOT_CREATED';
                      const nextAction = isMissing ? 'create' : (isEnabled ? 'disable' : 'enable');
                      const buttonLabel = isMissing ? 'Set up' : (isEnabled ? 'Turn off' : 'Turn on');
                      return (
                        <div
                          key={topic.topic_key}
                          className="p-2.5 rounded-lg bg-slate-950/50 border border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-slate-100">{topic.label}</span>
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                topic.required
                                  ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                  : isEnabled
                                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                    : 'bg-slate-800 text-slate-300 border border-slate-700'
                              }`}>
                                {topic.required ? 'Always on' : (isEnabled ? 'On' : 'Off')}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-400">{topic.effect_summary}</p>
                          </div>
                          {topic.editable && (
                            <button
                              type="button"
                              disabled={previewingKey === topic.topic_key || (isMissing && !subState.destination_ready)}
                              onClick={() => handleStartPreview(topic, nextAction)}
                              className="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 disabled:opacity-50 flex-shrink-0"
                            >
                              {previewingKey === topic.topic_key ? 'Preparing...' : buttonLabel}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {previewData && (
                  <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/35 space-y-2.5 text-xs">
                    <div className="font-bold text-amber-200">
                      Confirm change: {previewData.topic_label}
                    </div>
                    <p className="text-slate-200">{previewData.impact_summary}</p>
                    <p className="text-[11px] font-semibold text-emerald-300">Cost: $0.00</p>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={applying}
                        onClick={handleConfirmApply}
                        className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 disabled:opacity-50"
                      >
                        {applying ? 'Saving...' : 'Confirm change'}
                      </button>
                      <button
                        type="button"
                        disabled={applying}
                        onClick={() => setPreviewData(null)}
                        className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">Update address</div>
              <code className="text-xs text-amber-300 font-mono break-all">
                {config.endpoints?.v1 || '/outpost/api/v1/ebay/webhook'}
              </code>
            </div>
            <button
              type="button"
              onClick={handleCopyUrl}
              className="min-h-[40px] px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 flex-shrink-0"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Copied' : 'Copy URL'}</span>
            </button>
          </div>

          {deliveries.length === 0 ? (
            <p className="text-xs text-slate-400 py-2">No store updates recorded yet.</p>
          ) : (
            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {deliveries.slice(0, 10).map(ev => {
                const badge = formatOutcomeBadge(ev);
                const badgeClasses = badge.tone === 'rose'
                  ? 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                  : badge.tone === 'amber'
                    ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                    : badge.tone === 'slate'
                      ? 'bg-slate-800 text-slate-300 border border-slate-700'
                      : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30';
                return (
                  <div
                    key={ev.id}
                    className="p-2.5 rounded-xl bg-slate-900/50 border border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-semibold text-slate-200 break-words">
                        {formatWebhookTopicLabel(ev.topic)}
                      </div>
                      <div className="text-[11px] text-slate-400 break-all">
                        {formatEasternDateTime(ev.received_at)}
                        {ev.ebay_item_id ? ` | Item ${ev.ebay_item_id}` : ''}
                        {ev.ebay_order_id ? ` | Order ${ev.ebay_order_id}` : ''}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold flex-shrink-0 ${badgeClasses}`}>
                      {badge.label}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
