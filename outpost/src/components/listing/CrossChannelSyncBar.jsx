import React, { useState, useEffect } from 'react';
import {
  Share2, CheckCircle2, AlertCircle, ExternalLink, Loader2, Trash2, Check, Bookmark
} from 'lucide-react';

export const TAB_TO_PLATFORM_NAME = Object.freeze({
  ebay: 'eBay',
  facebook: 'Facebook',
  mercari: 'Mercari',
  whatnot: 'Whatnot',
  reverb: 'Reverb'
});

function statusBadgeClass(status) {
  switch (status) {
    case 'Listed':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
    case 'Draft':
      return 'bg-blue-500/15 text-blue-300 border-blue-500/35';
    case 'Needs Delist':
      return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
    case 'Sold':
      return 'bg-purple-500/15 text-purple-300 border-purple-500/35';
    default:
      return 'bg-slate-800 text-slate-300 border-slate-700';
  }
}

export function CrossChannelSyncBar({
  item,
  platform,
  activePlatformData,
  platformListings = [],
  loadingListings = false,
  channelMeta = {},
  onUpsertChannel,
  onDeleteChannel
}) {
  const canonicalName = TAB_TO_PLATFORM_NAME[platform] || 'Facebook';
  const existingRow = platformListings.find(
    r => String(r.platform_name || '').toLowerCase() === canonicalName.toLowerCase()
  ) || null;
  const savedMeta = channelMeta?.[platform] || null;

  const [urlOrIdInput, setUrlOrIdInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null);

  useEffect(() => {
    const prefill = existingRow?.listing_url
      || (existingRow?.external_listing_id && !existingRow.external_listing_id.startsWith('manual-')
        ? existingRow.external_listing_id
        : '')
      || (platform === 'ebay' && item?.ebay_listing_id ? String(item.ebay_listing_id) : '');
    setUrlOrIdInput(prefill);
    setFeedback(null);
  }, [item?.id, platform, existingRow?.listing_url, existingRow?.external_listing_id, item?.ebay_listing_id]);

  const parseInputTarget = () => {
    const trimmed = urlOrIdInput.trim();
    if (!trimmed) return { externalId: '', listingUrl: undefined };
    if (/^https?:\/\//i.test(trimmed)) {
      const idMatch = trimmed.match(/(?:itm\/|item\/|items\/|listing\/)(\d+|[a-z0-9_-]+)/i);
      return {
        externalId: idMatch ? idMatch[1] : `${canonicalName.toLowerCase()}-url`,
        listingUrl: trimmed
      };
    }
    return {
      externalId: trimmed,
      listingUrl: (platform === 'ebay' && /^\d{12}$/.test(trimmed))
        ? `https://www.ebay.com/itm/${trimmed}`
        : undefined
    };
  };

  const handleTrackStatus = async (status) => {
    if (!item?.id || !onUpsertChannel) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const { externalId, listingUrl } = parseInputTarget();
      const suggestedPrice = String(activePlatformData?.price || '').replace(/[^0-9.]/g, '');
      await onUpsertChannel({
        platformKey: platform,
        platformName: canonicalName,
        externalListingId: externalId || undefined,
        listingUrl,
        status,
        metaPatch: {
          status,
          price: suggestedPrice ? Number(suggestedPrice) : undefined,
          updated_at: new Date().toISOString()
        }
      });
      setFeedback({
        type: 'success',
        text: `${canonicalName} channel status saved as "${status}" in cross-channel tracking.`
      });
    } catch (e) {
      setFeedback({
        type: 'error',
        text: e?.message || `Failed to update ${canonicalName} channel status.`
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemove = async () => {
    if (!item?.id || !onDeleteChannel) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      await onDeleteChannel({ platformKey: platform, platformName: canonicalName });
      setUrlOrIdInput('');
      setFeedback({
        type: 'info',
        text: `Removed ${canonicalName} tracking from this item.`
      });
    } catch (e) {
      setFeedback({
        type: 'error',
        text: e?.message || `Failed to remove ${canonicalName} channel tracking.`
      });
    } finally {
      setSubmitting(false);
    }
  };

  const effectiveStatus = existingRow?.status
    || (platform === 'ebay' && item?.ebay_listing_id ? 'Listed' : null);

  return (
    <div className="p-3 sm:p-3.5 rounded-xl bg-slate-900/75 border border-slate-800 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Share2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="text-xs font-bold text-slate-200">
            {canonicalName} Cross-Channel Status
          </span>
          {loadingListings ? (
            <span className="text-[10px] text-slate-400 flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" /> Loading...
            </span>
          ) : effectiveStatus ? (
            <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${statusBadgeClass(effectiveStatus)}`}>
              {effectiveStatus}
            </span>
          ) : (
            <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-slate-950 text-slate-400 border border-slate-800">
              Not Cross-Listed
            </span>
          )}
          {savedMeta?.price != null && Number(savedMeta.price) > 0 && (
            <span className="text-[10px] font-mono text-slate-400">
              Saved Ask: ${Number(savedMeta.price).toFixed(2)}
            </span>
          )}
          {existingRow?.listing_url && (
            <a
              href={existingRow.listing_url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[11px] font-semibold text-cyan-400 hover:text-cyan-300 flex items-center gap-1"
            >
              <span>View Post</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>

        <span className="text-[10px] text-slate-500">
          Saved to your Outpost cross-listing tracker
        </span>
      </div>

      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          value={urlOrIdInput}
          onChange={e => setUrlOrIdInput(e.target.value)}
          placeholder={`Optional ${canonicalName} listing URL or external ID`}
          className="flex-1 px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
        />
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={submitting}
            onClick={() => handleTrackStatus('Listed')}
            className="px-3 py-1.5 rounded-xl text-[11px] font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 disabled:opacity-50 flex items-center gap-1 cursor-pointer"
          >
            {submitting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
            <span>Mark Listed</span>
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => handleTrackStatus('Draft')}
            className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 flex items-center gap-1 cursor-pointer"
          >
            <Bookmark className="w-3 h-3 text-blue-300" />
            <span>Save Draft</span>
          </button>
          {existingRow && (
            <>
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleTrackStatus('Ended')}
                className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold text-amber-200 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 disabled:opacity-50 cursor-pointer"
              >
                Mark Ended
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={handleRemove}
                className="p-1.5 rounded-xl text-slate-400 hover:text-rose-400 hover:bg-slate-800 border border-slate-800 disabled:opacity-50 cursor-pointer"
                title={`Remove ${canonicalName} tracking`}
                aria-label={`Remove ${canonicalName} tracking`}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </>
          )}
        </div>
      </div>

      {feedback && (
        <div className={`p-2 rounded-lg text-xs flex items-center gap-2 border ${
          feedback.type === 'success'
            ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800'
            : feedback.type === 'info'
              ? 'bg-blue-950/40 text-blue-300 border-blue-800'
              : 'bg-rose-950/40 text-rose-300 border-rose-800'
        }`}>
          {feedback.type === 'success'
            ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
            : <AlertCircle className="w-3.5 h-3.5 shrink-0" />}
          <span className="flex-1">{feedback.text}</span>
        </div>
      )}
    </div>
  );
}
