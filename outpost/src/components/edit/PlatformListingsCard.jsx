import React, { useState, useEffect, useCallback } from 'react';
import { Globe, Plus, Trash2, ExternalLink, Loader2, AlertTriangle } from 'lucide-react';
import { getItemPlatformListings, upsertItemPlatformListing, deleteItemPlatformListing, getFacebookChannelListing } from '../../utils/auctionApi';

const CROSS_PLATFORMS = ['Facebook', 'Mercari', 'Whatnot', 'Reverb', 'OfferUp', 'COMC', 'MySlabs', 'Poshmark', 'Depop', 'eBay'];
const LISTING_STATUSES = ['Listed', 'Ended', 'Needs Delist', 'Sold'];

export function PlatformListingsCard({ itemId, onOpenFacebookPanel }) {
  const [listings, setListings] = useState([]);
  const [fbSummary, setFbSummary] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [platformName, setPlatformName] = useState('Facebook');
  const [externalId, setExternalId] = useState('');
  const [listingUrl, setListingUrl] = useState('');

  const load = useCallback(async () => {
    if (!itemId) return;
    setLoading(true);
    try {
      const [res, fbRes] = await Promise.all([
        getItemPlatformListings(itemId),
        getFacebookChannelListing(itemId).catch(() => null)
      ]);
      setListings(res?.listings || []);
      setFbSummary(fbRes?.channel_listing || null);
    } catch (_) {
      setListings([]);
    } finally {
      setLoading(false);
    }
  }, [itemId]);

  useEffect(() => {
    load();
  }, [load]);

  const handleAdd = async (e) => {
    e.preventDefault();
    if (!externalId.trim()) return;
    setSaving(true);
    setError('');
    try {
      const res = await upsertItemPlatformListing(itemId, {
        platform_name: platformName,
        external_listing_id: externalId.trim(),
        listing_url: listingUrl.trim() || undefined,
        status: 'Listed'
      });
      setListings(res?.listings || []);
      setExternalId('');
      setListingUrl('');
    } catch (err) {
      setError(err?.message || 'Failed to save platform listing');
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (row, nextStatus) => {
    setError('');
    try {
      const res = await upsertItemPlatformListing(itemId, {
        platform_name: row.platform_name,
        external_listing_id: row.external_listing_id,
        listing_url: row.listing_url || undefined,
        status: nextStatus
      });
      setListings(res?.listings || []);
    } catch (err) {
      setError(err?.message || 'Failed to update status');
    }
  };

  const handleDelete = async (pName) => {
    setError('');
    try {
      const res = await deleteItemPlatformListing(itemId, pName);
      setListings(res?.listings || []);
    } catch (err) {
      setError(err?.message || 'Failed to remove listing');
    }
  };

  return (
    <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-3">
      <div className="flex items-center justify-between pb-2 border-b border-slate-800">
        <div className="flex items-center gap-2">
          <Globe className="w-4 h-4 text-emerald-400" />
          <span className="text-xs font-bold text-white uppercase tracking-wider">Cross-Platform Listings</span>
        </div>
        <span className="text-[11px] text-slate-400">{listings.length} channel{listings.length === 1 ? '' : 's'}</span>
      </div>

      {error && (
        <div className="p-2 rounded-lg bg-red-950/60 border border-red-500/40 text-xs text-red-300">{error}</div>
      )}

      {fbSummary && (
        <div className="px-3 py-2 rounded-xl bg-sky-950/40 border border-sky-500/30 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="font-bold text-sky-300">Facebook Marketplace</span>
            <span className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-[10px] font-bold text-sky-200 uppercase">
              {String(fbSummary.channel_status || 'draft').replace(/_/g, ' ')}
            </span>
            {fbSummary.list_price != null && Number(fbSummary.list_price) > 0 && (
              <span className="font-mono text-slate-200">${Number(fbSummary.list_price).toFixed(2)}</span>
            )}
            <span className="text-[11px] text-slate-400">
              {fbSummary.delivery_mode === 'local_pickup' ? 'Local (0%)' : fbSummary.delivery_mode === 'shipping' ? 'Shipped (5%)' : 'Local + Ship'}
            </span>
          </div>
          {onOpenFacebookPanel && (
            <button
              type="button"
              onClick={onOpenFacebookPanel}
              className="text-[11px] font-bold text-sky-300 hover:text-sky-200 underline cursor-pointer"
            >
              Manage in FB Builder
            </button>
          )}
        </div>
      )}

      <form onSubmit={handleAdd} className="grid grid-cols-1 sm:grid-cols-4 gap-2">
        <select
          value={platformName}
          onChange={(e) => setPlatformName(e.target.value)}
          className="w-full max-w-full min-w-0 truncate pr-8 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
        >
          {CROSS_PLATFORMS.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
        <input
          type="text"
          placeholder="Listing ID / Handle"
          value={externalId}
          onChange={(e) => setExternalId(e.target.value)}
          className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
        />
        <input
          type="url"
          placeholder="Optional https:// listing URL"
          value={listingUrl}
          onChange={(e) => setListingUrl(e.target.value)}
          className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
        />
        <button
          type="submit"
          disabled={saving || !externalId.trim()}
          className="bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-lg px-3 py-1.5 flex items-center justify-center gap-1 disabled:opacity-50"
        >
          {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
          Track Channel
        </button>
      </form>

      {loading ? (
        <div className="text-xs text-slate-400 flex items-center gap-2 py-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading channels...</div>
      ) : listings.length > 0 && (
        <div className="divide-y divide-slate-800/80 border border-slate-800 rounded-xl overflow-hidden">
          {listings.map(row => (
            <div key={row.platform_name} className="px-3 py-2 flex items-center justify-between gap-2 bg-slate-950/60 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-bold text-slate-200">{row.platform_name}</span>
                <span className="font-mono text-slate-400 truncate">#{row.external_listing_id}</span>
                {row.listing_url && (
                  <a href={row.listing_url} target="_blank" rel="noreferrer" className="text-cyan-400 hover:text-cyan-300">
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
                {row.status === 'Needs Delist' && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[10px] font-bold">
                    <AlertTriangle className="w-3 h-3" /> Needs Delist
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <select
                  value={row.status}
                  onChange={(e) => handleStatusChange(row, e.target.value)}
                  className="max-w-full min-w-0 truncate pr-7 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-slate-200"
                >
                  {LISTING_STATUSES.map(st => <option key={st} value={st}>{st}</option>)}
                </select>
                <button
                  type="button"
                  onClick={() => handleDelete(row.platform_name)}
                  className="p-1 text-slate-500 hover:text-red-400"
                  title="Remove cross-platform listing"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
