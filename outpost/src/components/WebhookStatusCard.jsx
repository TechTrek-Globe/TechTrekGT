import React, { useState, useEffect, useCallback } from 'react';
import { Webhook, RefreshCw, CheckCircle2, AlertTriangle, ShieldCheck, Copy, Check } from 'lucide-react';
import { getWebhookStatus } from '../utils/auctionApi';
import { formatEasternDateTime } from '../utils/dateFormat';

function formatWebhookTopicLabel(topic) {
  const raw = String(topic || '').trim();
  if (!raw) return 'Store Event';
  if (raw === 'MARKETPLACE_ACCOUNT_DELETION') return 'Account Deletion Notice';
  return raw
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function formatWebhookAlertMessage(message) {
  return String(message || '').replace(/MARKETPLACE_ACCOUNT_DELETION/g, 'account deletion notice');
}

export function WebhookStatusCard() {
  const [statusData, setStatusData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await getWebhookStatus();
      setStatusData(data);
    } catch (err) {
      setError(err?.message || 'Failed to load webhook status');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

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
      // Clipboard unavailable in headless or restricted contexts
    }
  }, [statusData]);

  const counts = statusData?.counts_7d || {};
  const deliveries = statusData?.deliveries || [];
  const config = statusData?.config || {};

  return (
    <div className="glass-card rounded-2xl p-6 border border-slate-700/60 space-y-4">
      <div className="border-b border-slate-800/60 pb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
            <Webhook className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <span>eBay Webhooks &amp; Event Ingestion</span>
          </h3>
          <p className="text-xs text-slate-300 mt-0.5">
            Read-only delivery health, replay protection, and signature verification status (v1 endpoint).
          </p>
        </div>
        <button
          type="button"
          onClick={loadStatus}
          disabled={loading}
          className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {!error && statusData && (
        <>
          {statusData.anomaly_alert?.active && (
            <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-xs text-amber-100 flex items-start gap-2" role="alert">
              <AlertTriangle className="w-4 h-4 text-amber-300 flex-shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-0.5">
                <div className="font-bold text-amber-200">
                  High {formatWebhookTopicLabel(statusData.anomaly_alert.topic)} Volume ({statusData.anomaly_alert.count_15m}/15m, {statusData.anomaly_alert.count_60m}/60m)
                </div>
                <div className="text-[11px] text-amber-100/90 break-words">
                  {formatWebhookAlertMessage(statusData.anomaly_alert.message)}
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-semibold ${
              config.webhook_secret_configured
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
            }`}>
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>HMAC Secret: {config.webhook_secret_configured ? 'Configured' : 'Missing'}</span>
            </span>

            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-semibold ${
              config.ebay_app_creds_configured
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
            }`}>
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>eBay ECDSA Public Key: {config.ebay_app_creds_configured ? 'Ready' : 'App Creds Missing'}</span>
            </span>

            {statusData.schema_ready === false && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border bg-amber-500/10 border-amber-500/30 text-amber-300 font-semibold">
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>Legacy Fallback (Migration 0029 Pending)</span>
              </span>
            )}
          </div>

          <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">Canonical v1 Endpoint</div>
              <code className="text-xs text-amber-300 font-mono break-all">
                {config.endpoints?.v1 || '/outpost/api/v1/ebay/webhook'}
              </code>
            </div>
            <button
              type="button"
              onClick={handleCopyUrl}
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 flex-shrink-0"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Copied' : 'Copy URL'}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
              <div className="text-[11px] text-slate-400">7d Total</div>
              <div className="text-lg font-bold text-slate-100 tabular-nums">{counts.total ?? 0}</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
              <div className="text-[11px] text-slate-400">Verified</div>
              <div className="text-lg font-bold text-emerald-400 tabular-nums">{counts.verified ?? 0}</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
              <div className="text-[11px] text-slate-400">Rejected (Sig/Replay)</div>
              <div className="text-lg font-bold text-amber-400 tabular-nums">
                {Number(counts.rejected_signature || 0) + Number(counts.rejected_replay || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
              <div className="text-[11px] text-slate-400">Parked / Failed</div>
              <div className="text-lg font-bold text-rose-400 tabular-nums">
                {Number(counts.parked || 0) + Number(counts.failed || 0)}
              </div>
            </div>
          </div>

          {deliveries.length === 0 ? (
            <p className="text-xs text-slate-400 py-2">No webhook deliveries recorded yet.</p>
          ) : (
            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {deliveries.slice(0, 10).map(ev => {
                const isRejected = String(ev.verification_status || '').startsWith('rejected');
                const isFailed = ev.processing_outcome === 'failed';
                return (
                  <div
                    key={ev.id}
                    className="p-2.5 rounded-xl bg-slate-900/50 border border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-slate-200 break-all">{formatWebhookTopicLabel(ev.topic)}</span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] font-mono">
                          {ev.signature_scheme}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] font-mono">
                          {ev.api_version}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 break-all">
                        {formatEasternDateTime(ev.received_at)}
                        {ev.ebay_item_id ? ` | Item ${ev.ebay_item_id}` : ''}
                        {ev.ebay_order_id ? ` | Order ${ev.ebay_order_id}` : ''}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold flex-shrink-0 ${
                      isRejected || isFailed
                        ? 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                        : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    }`}>
                      {isRejected ? ev.verification_status : ev.processing_outcome}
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
