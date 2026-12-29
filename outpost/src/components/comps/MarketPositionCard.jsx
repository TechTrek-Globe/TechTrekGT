import React, { useState } from 'react';
import {
  TrendingUp, RefreshCw, ExternalLink, ShieldAlert, Lock,
  AlertCircle, CheckCircle2, Eye, EyeOff, Loader2
} from 'lucide-react';
import { formatEasternDateTime } from '../../utils/dateFormat';
import { updateMarketComp } from '../../utils/auctionApi';
import { evaluateApplyPriceGuard } from '../../../functions/utils/pricingComps.js';
import { getItemFloorMetrics } from '../../utils/pricingMetrics';
import { resolveSingleSuggestedPrice, extractMarketPriceContext } from '../../utils/listingPrice';
import { ReviewPriceChangeModal } from './ReviewPriceChangeModal';

function fmtMoney(val) {
  if (val == null || Number.isNaN(Number(val))) return '-';
  return `$${Number(val).toFixed(2)}`;
}

const POSITION_STYLES = {
  above_market: { label: 'Above Market', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  below_market: { label: 'Below Market', cls: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30' },
  competitive: { label: 'Competitive', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  insufficient_data: { label: 'Not enough comps', cls: 'bg-slate-800 text-slate-400 border-slate-700' }
};

const CONFIDENCE_STYLES = {
  high: 'text-emerald-300',
  medium: 'text-cyan-300',
  low: 'text-amber-300',
  none: 'text-slate-500'
};

export function MarketPositionCard({
  item,
  snapshotData,
  loading,
  refreshing,
  error,
  onRefreshComps,
  onEntryToggled,
  onPriceApplied,
  onViewTimeline
}) {
  const [reviewOpen, setReviewOpen] = useState(false);
  const [togglingId, setTogglingId] = useState(null);
  const [toggleError, setToggleError] = useState('');
  const [showEntries, setShowEntries] = useState(false);

  const g = snapshotData?.guidance || null;
  const latestSnap = snapshotData?.latest_snapshot || null;
  const entries = Array.isArray(snapshotData?.entries) ? snapshotData.entries : [];
  const soldComps = Array.isArray(snapshotData?.sold_comps) ? snapshotData.sold_comps : [];
  const posMeta = POSITION_STYLES[g?.position || 'insufficient_data'] || POSITION_STYLES.insufficient_data;
  const floorMetrics = getItemFloorMetrics(item);
  const effectiveFloor = floorMetrics.breakEvenFloor > 0 ? floorMetrics.breakEvenFloor : g?.floor_price;
  const marketPriceCtx = extractMarketPriceContext({ snapshotData });
  const singleSuggested = resolveSingleSuggestedPrice({
    compsRecommended: marketPriceCtx.compsRecommended,
    storedSuggestedPrice: item?.suggested_list_price,
    soldCount: marketPriceCtx.soldCount,
    activeCount: marketPriceCtx.activeCount,
    landedMedian: marketPriceCtx.landedMedian
  });
  const guardTargetPrice = singleSuggested.price > 0 ? singleSuggested.price : g?.suggested_price;
  const suggestedGuard = guardTargetPrice != null
    ? evaluateApplyPriceGuard({ targetPrice: guardTargetPrice, item, minSellPrice: effectiveFloor })
    : null;

  const handleToggleValidity = async (entry) => {
    if (!entry?.id || togglingId) return;
    setTogglingId(entry.id);
    setToggleError('');
    try {
      const nextValid = Number(entry.is_valid) === 1 ? 0 : 1;
      await updateMarketComp(entry.id, {
        is_valid: nextValid,
        notes: nextValid ? 'included:manual_override' : 'excluded:manual_override'
      });
      onEntryToggled?.();
    } catch (e) {
      setToggleError(e?.message || 'Failed to update comp validity.');
    } finally {
      setTogglingId(null);
    }
  };

  return (
    <div className="rounded-xl bg-slate-900/90 border border-slate-700/70 p-3.5 sm:p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <TrendingUp className="w-4 h-4 text-amber-400 shrink-0" />
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-200 truncate">
            Market Position &amp; Guidance
          </h4>
          {g && (
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${posMeta.cls}`}>
              {posMeta.label}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onViewTimeline && (
            <button
              type="button"
              data-testid="comps-jump-to-timeline"
              onClick={onViewTimeline}
              className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-purple-500/15 hover:bg-purple-500/25 text-purple-200 border border-purple-500/35 flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              View Price/Comp History
            </button>
          )}
          <button
            type="button"
            disabled={refreshing || loading}
            onClick={() => onRefreshComps?.(true)}
            className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 disabled:opacity-50 flex items-center gap-1.5 transition-colors"
          >
            {refreshing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            <span>Refresh Market Comps</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 p-2.5 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-xs">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {latestSnap?.status === 'failed' && !error && (
        <div className="flex items-start gap-2 p-2.5 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-[11px]">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>
            Last market check did not finish. Please try again in a moment.
          </span>
        </div>
      )}

      {toggleError && (
        <div className="flex items-start gap-2 p-2 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-[11px]">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{toggleError}</span>
        </div>
      )}

      {g ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
              <div className="text-[10px] text-slate-400 uppercase">Benchmark</div>
              <div className="text-sm font-mono font-bold text-slate-100 mt-0.5">{fmtMoney(g.benchmark)}</div>
              <div className="text-[10px] text-slate-400 truncate mt-0.5">{g.benchmark_label}</div>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
              <div className="text-[10px] text-slate-400 uppercase">Your Landed</div>
              <div className="text-sm font-mono font-bold text-slate-100 mt-0.5">{fmtMoney(floorMetrics.landedCost)}</div>
              <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                List: {fmtMoney(floorMetrics.listPrice)}{g.delta_pct != null ? ` (${g.delta_pct > 0 ? '+' : ''}${g.delta_pct}% vs med)` : ''}
              </div>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
              <div className="text-[10px] text-slate-400 uppercase">Market range (landed, p25 / p75)</div>
              <div className="text-xs font-mono font-semibold text-slate-200 mt-1">
                {fmtMoney(g.p25_landed)} / {fmtMoney(g.p75_landed)}
              </div>
              <div className={`text-[10px] font-semibold mt-0.5 ${CONFIDENCE_STYLES[g.confidence] || 'text-slate-400'}`}>
                {g.valid_count} valid ({g.confidence})
              </div>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
              <div className="text-[10px] text-slate-400 uppercase">Suggested Price</div>
              <div className="text-sm font-mono font-bold text-amber-300 mt-0.5">{singleSuggested.price > 0 ? fmtMoney(singleSuggested.price) : '-'}</div>
              <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                Floor: {fmtMoney(effectiveFloor)}
              </div>
            </div>
          </div>

          {singleSuggested.price > 0 && (
            <div className="text-[10.5px] text-slate-400 px-1" data-testid="market-position-suggested-basis">
              {singleSuggested.basis}
            </div>
          )}

          {g.net_profit_now != null && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-300 px-1">
              <span>
                Est. profit now: <strong className="font-mono text-slate-100">{fmtMoney(g.net_profit_now)}</strong>
              </span>
              {g.net_profit_at_suggested != null && (
                <span>
                  At target: <strong className="font-mono text-emerald-300">{fmtMoney(g.net_profit_at_suggested)}</strong>
                </span>
              )}
              {g.fetched_at && (
                <span className="text-slate-400">
                  Snapshot: {formatEasternDateTime(g.fetched_at)} ({g.freshness})
                </span>
              )}
              {snapshotData?.latest_successful_snapshot?.subrequest_count != null && (
                <span className="text-slate-400">
                  {snapshotData.latest_successful_snapshot.subrequest_count} eBay {Number(snapshotData.latest_successful_snapshot.subrequest_count) === 1 ? 'lookup' : 'lookups'}
                </span>
              )}
            </div>
          )}

          {g.floor_limited && g.floor_limited_message && (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-200 text-[11px]">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{g.floor_limited_message}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {g.reprice_locked ? (
              <span className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 text-slate-400 border border-slate-700 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5" />
                Reprice locked on this item
              </span>
            ) : g.can_reprice && !suggestedGuard?.blocked ? (
              <button
                type="button"
                onClick={() => setReviewOpen(true)}
                className="px-3 py-1.5 rounded-lg text-[11px] font-bold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 flex items-center gap-1.5 transition-colors"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Review price change
              </button>
            ) : suggestedGuard?.blocked ? (
              <span className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-rose-950/50 text-rose-200 border border-rose-500/40 flex items-center gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                {suggestedGuard.warningMessage}
              </span>
            ) : null}

            {snapshotData?.ebay_search_url && (
              <a
                href={snapshotData.ebay_search_url}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 transition-colors"
              >
                <ExternalLink className="w-3 h-3" />
                Open eBay Sold Search
              </a>
            )}
            {snapshotData?.terapeak_url && (
              <a
                href={snapshotData.terapeak_url}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 transition-colors"
              >
                <ExternalLink className="w-3 h-3" />
                Open Terapeak Sold Research
              </a>
            )}

            {(entries.length > 0 || soldComps.length > 0) && (
              <button
                type="button"
                onClick={() => setShowEntries(prev => !prev)}
                className="ml-auto px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-slate-300 hover:text-slate-100 bg-slate-800/70 hover:bg-slate-800 border border-slate-700/70 transition-colors"
              >
                {showEntries ? 'Hide' : 'Inspect'} {entries.length} active / {soldComps.length} sold comps
              </button>
            )}
          </div>

          {showEntries && (
            <div className="max-h-60 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/60 divide-y divide-slate-800/80">
              {[...soldComps, ...entries].map((e) => {
                const isValid = Number(e.is_valid) === 1;
                return (
                  <div key={e.id} className={`flex items-center justify-between gap-2 px-3 py-2 text-[11px] ${isValid ? '' : 'opacity-60'}`}>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${e.source === 'ebay_sold' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-cyan-500/20 text-cyan-300'}`}>
                          {e.source === 'ebay_sold' ? 'Sold' : 'Active'}
                        </span>
                        {e.comp_url ? (
                          <a href={e.comp_url} target="_blank" rel="noopener noreferrer" className="text-slate-200 hover:text-amber-300 truncate">
                            {e.comp_title || e.ebay_item_id || 'Comp'}
                          </a>
                        ) : (
                          <span className="text-slate-200 truncate">{e.comp_title || 'Comp'}</span>
                        )}
                      </div>
                      {!isValid && e.notes && (
                        <div className="text-[10px] text-amber-400 mt-0.5">{e.notes}</div>
                      )}
                    </div>
                    <div className="font-mono font-semibold text-slate-200 shrink-0">
                      {fmtMoney(e.landed_cost)}
                    </div>
                    <button
                      type="button"
                      disabled={togglingId === e.id}
                      onClick={() => handleToggleValidity(e)}
                      title={isValid ? 'Exclude from benchmark' : 'Include in benchmark'}
                      className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100 shrink-0"
                    >
                      {togglingId === e.id
                        ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        : isValid ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5 text-amber-400" />}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="text-xs text-slate-400 py-2">
          {loading
            ? 'Loading saved market check...'
            : 'No market check yet. Click Refresh Market Comps to check current asking prices (not sold prices) plus any sales recorded in Outpost.'}
        </div>
      )}

      <ReviewPriceChangeModal
        isOpen={reviewOpen}
        itemId={item?.id}
        itemName={item?.item_name}
        sku={item?.sku}
        suggestedPrice={g?.suggested_price}
        onClose={() => setReviewOpen(false)}
        onApplied={(row) => {
          onPriceApplied?.(row);
        }}
      />
    </div>
  );
}
