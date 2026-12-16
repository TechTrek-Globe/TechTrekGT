import React, { useState, useEffect } from 'react';
import { Link2, Unlink, Search, Loader2, Layers, AlertCircle } from 'lucide-react';
import { getEnrichedItems, updateItem } from '../../utils/auctionApi';
import { fmtCurrency } from '../../utils/formulaPreview';

/**
 * Non-destructive parent-child bundle manager for tying multiple inventory items
 * (e.g. a bat + ball, or trunks + glove) into a single eBay listing while keeping
 * each item's original invoice record and enabling 1-click splitting anytime.
 */
export function BundleTieCard({ item, onBundleUpdated }) {
  const [searchQuery, setSearchQuery] = useState('');
  const [candidates, setCandidates] = useState([]);
  const [searching, setSearching] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');

  const bundleChildren = Array.isArray(item?.bundle_children) ? item.bundle_children : [];
  const bundleParent = item?.bundle_parent || null;
  const isSold = item?.status === 'Sold';

  useEffect(() => {
    const q = searchQuery.trim();
    if (!q || !item?.id || bundleParent || isSold) {
      setCandidates([]);
      return;
    }
    let active = true;
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await getEnrichedItems({ q, limit: 10 });
        if (!active) return;
        const rows = (res?.items || []).filter(r =>
          r.id !== item.id &&
          r.status !== 'Sold' &&
          !r.bundle_parent_id &&
          (!Array.isArray(r.bundle_children) || r.bundle_children.length === 0)
        );
        setCandidates(rows);
      } catch (_) {
        if (active) setCandidates([]);
      } finally {
        if (active) setSearching(false);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [searchQuery, item?.id, bundleParent, isSold]);

  const handleTieItem = async (childItem) => {
    if (!item?.id || !childItem?.id) return;
    setBusyId(childItem.id);
    setError('');
    try {
      await updateItem(childItem.id, { bundle_parent_id: item.id });
      setSearchQuery('');
      setCandidates([]);
      if (onBundleUpdated) await onBundleUpdated();
    } catch (err) {
      setError(err?.message || 'Failed to tie item to this listing.');
    } finally {
      setBusyId(null);
    }
  };

  const handleSplitItem = async (targetId) => {
    if (!targetId) return;
    setBusyId(targetId);
    setError('');
    try {
      await updateItem(targetId, { bundle_parent_id: null });
      if (onBundleUpdated) await onBundleUpdated();
    } catch (err) {
      setError(err?.message || 'Failed to split bundled item.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2 pb-2 border-b border-slate-800">
        <div className="flex items-center gap-2">
          <Layers className="w-4 h-4 text-cyan-400" />
          <span className="text-xs font-bold text-white uppercase tracking-wider">
            Bundled / Tied Inventory Items
          </span>
        </div>
        {bundleChildren.length > 0 && (
          <span className="text-[11px] font-mono font-bold text-cyan-300 bg-cyan-500/10 border border-cyan-500/30 px-2 py-0.5 rounded-full">
            {bundleChildren.length + 1} items | Combined Landed {fmtCurrency(item.bundle_landed_cost ?? item.true_total_cost)}
            {item.bundle_floor_price ? ` | Floor ${fmtCurrency(item.bundle_floor_price)}` : ''}
          </span>
        )}
      </div>

      {error && (
        <div role="alert" className="p-2.5 rounded-lg bg-rose-950/60 border border-rose-500/40 text-rose-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 flex-shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {bundleParent ? (
        <div className="p-3 rounded-xl bg-cyan-950/25 border border-cyan-500/30 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <p className="text-xs font-bold text-cyan-200">
              Tied to Lead Listing: {bundleParent.item_name}
            </p>
            <p className="text-[11px] text-slate-400 font-mono mt-0.5">
              Status mirrors lead ({bundleParent.status}){bundleParent.ebay_listing_id ? ` | eBay #${bundleParent.ebay_listing_id}` : ''}
            </p>
          </div>
          {!isSold && (
            <button
              type="button"
              disabled={busyId === item.id}
              onClick={() => handleSplitItem(item.id)}
              className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-amber-300 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {busyId === item.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Unlink className="w-3.5 h-3.5" />}
              <span>Split / Unlink</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {bundleChildren.length > 0 ? (
            <div className="space-y-2">
              {bundleChildren.map(child => (
                <div
                  key={child.id}
                  className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-slate-100 truncate">{child.item_name}</p>
                    <p className="text-[10px] text-slate-400 font-mono truncate">
                      {child.category || 'Item'} | Landed {fmtCurrency(child.true_total_cost || 0)}
                      {child.authenticator ? ` | ${child.authenticator}${child.cert_number ? ` #${child.cert_number}` : ''}` : ''}
                    </p>
                  </div>
                  {!isSold && (
                    <button
                      type="button"
                      disabled={busyId === child.id}
                      onClick={() => handleSplitItem(child.id)}
                      className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] font-semibold text-amber-300 flex items-center gap-1 flex-shrink-0 disabled:opacity-50 cursor-pointer"
                    >
                      {busyId === child.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Unlink className="w-3 h-3" />}
                      <span>Split</span>
                    </button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-slate-400">
              Tie another item from your inventory (for example, a bat and ball or trunks and glove) to sell them together under one eBay listing while keeping separate invoice records.
            </p>
          )}

          {!isSold && (
            <div className="space-y-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  placeholder="Search available item by name, SKU, or cert # to tie into this bundle..."
                  className="w-full pl-8 pr-8 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                />
                {searching && (
                  <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin absolute right-3 top-1/2 -translate-y-1/2" />
                )}
              </div>

              {candidates.length > 0 && (
                <div className="max-h-40 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 divide-y divide-slate-800/70">
                  {candidates.map(cand => (
                    <div key={cand.id} className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-slate-900/70">
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-semibold text-slate-200 truncate">{cand.item_name}</p>
                        <p className="text-[10px] text-slate-400 font-mono">
                          {cand.category} | Landed {fmtCurrency(cand.true_total_cost || 0)} | {cand.status}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busyId === cand.id}
                        onClick={() => handleTieItem(cand)}
                        className="px-2.5 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 text-[11px] font-bold text-cyan-300 flex items-center gap-1 flex-shrink-0 disabled:opacity-50 cursor-pointer"
                      >
                        {busyId === cand.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Link2 className="w-3 h-3" />}
                        <span>Tie Item</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
