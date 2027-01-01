import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Camera, CheckCircle2, AlertTriangle, XCircle, ShieldAlert,
  RefreshCw, Loader2, ExternalLink, ImageOff, Save, Info
} from 'lucide-react';
import {
  getPhotoVerificationSummary,
  verifyItemPhotos,
  saveItemPhotoReview
} from '../../utils/auctionApi';
import { formatEasternDateTime } from '../../utils/dateFormat';
import { getCertVerificationUrl } from '../../utils/certLookup';
import { buildEbayImageFallbackUrls } from '../../utils/imageFallback';
import { useInventory } from '../../context/InventoryContext';

const CHECKLIST_ITEMS = [
  { key: 'front_shot', label: 'Primary front shot clear' },
  { key: 'back_or_alt_shot', label: 'Back / alternate angle included' },
  { key: 'autograph_closeup', label: 'Autograph close-up legible' },
  { key: 'hologram_coa_closeup', label: 'COA / hologram close-up legible' },
  { key: 'cert_matches_record', label: 'Hologram cert matches record' }
];

const HEALTH_BADGES = {
  ok: { label: 'Healthy', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35', icon: CheckCircle2 },
  warning: { label: 'Low Res Warning', cls: 'bg-amber-500/15 text-amber-200 border-amber-500/35', icon: AlertTriangle },
  broken: { label: 'Broken URL', cls: 'bg-red-500/15 text-red-200 border-red-500/35', icon: XCircle },
  blocked: { label: 'CDN Blocked', cls: 'bg-purple-500/15 text-purple-200 border-purple-500/35', icon: ShieldAlert },
  error: { label: 'Probe Error', cls: 'bg-red-500/15 text-red-200 border-red-500/35', icon: XCircle },
  unchecked: { label: 'Unchecked', cls: 'bg-slate-800 text-slate-300 border-slate-700', icon: Info }
};

const PARITY_LABELS = {
  matched: { label: 'Matched eBay', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  cover_mismatch: { label: 'Cover Mismatch', cls: 'bg-amber-500/15 text-amber-200 border-amber-500/35' },
  count_mismatch: { label: 'Count Mismatch', cls: 'bg-amber-500/15 text-amber-200 border-amber-500/35' },
  set_mismatch: { label: 'Set Mismatch', cls: 'bg-amber-500/15 text-amber-200 border-amber-500/35' },
  outpost_primary_only: { label: 'Primary Only Locally', cls: 'bg-slate-800 text-slate-300 border-slate-700' },
  unknown: { label: 'No eBay Baseline', cls: 'bg-slate-800 text-slate-400 border-slate-700' }
};

const PROBE_STATUS_LABELS = {
  ok: { label: 'OK', cls: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30' },
  broken_http: { label: 'Broken HTTP', cls: 'text-red-300 bg-red-500/10 border-red-500/30' },
  invalid_content_type: { label: 'Invalid MIME', cls: 'text-red-300 bg-red-500/10 border-red-500/30' },
  tiny_file: { label: 'Tiny File (<5KB)', cls: 'text-amber-200 bg-amber-500/10 border-amber-500/30' },
  blocked_by_cdn: { label: 'CDN Blocked', cls: 'text-purple-200 bg-purple-500/10 border-purple-500/30' },
  timeout: { label: 'Timed Out', cls: 'text-purple-200 bg-purple-500/10 border-purple-500/30' },
  disallowed_host: { label: 'Disallowed Host', cls: 'text-red-300 bg-red-500/10 border-red-500/30' },
  invalid_url: { label: 'Invalid URL', cls: 'text-red-300 bg-red-500/10 border-red-500/30' },
  network_error: { label: 'Network Error', cls: 'text-amber-200 bg-amber-500/10 border-amber-500/30' }
};

const VISUAL_BUTTONS = [
  { id: 'verified', label: 'Verified', activeCls: 'bg-emerald-500/20 text-emerald-200 border-emerald-400' },
  { id: 'mismatch_flagged', label: 'Flag Mismatch', activeCls: 'bg-red-500/20 text-red-200 border-red-400' },
  { id: 'unverified', label: 'Unverified', activeCls: 'bg-slate-700 text-slate-100 border-slate-400' },
  { id: 'not_applicable', label: 'N/A', activeCls: 'bg-cyan-500/20 text-cyan-200 border-cyan-400' }
];

function ThumbTile({ url, label, badge }) {
  const candidates = useMemo(() => buildEbayImageFallbackUrls(url), [url]);
  const [candidateIdx, setCandidateIdx] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setCandidateIdx(0);
    setFailed(false);
  }, [url]);

  const activeUrl = candidates[candidateIdx] || null;

  const advanceFallback = () => {
    if (candidateIdx + 1 < candidates.length) {
      setCandidateIdx(prev => prev + 1);
    } else {
      setFailed(true);
    }
  };

  return (
    <div className="relative rounded-lg overflow-hidden bg-slate-950 border border-slate-700/80 aspect-square min-w-0">
      {activeUrl && !failed ? (
        <img
          src={activeUrl}
          alt={label || 'Listing photo'}
          loading="lazy"
          onError={advanceFallback}
          onLoad={(e) => {
            if (e.currentTarget.naturalWidth === 0) advanceFallback();
          }}
          className="w-full h-full object-cover"
        />
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center p-1 text-center text-slate-500">
          <ImageOff className="w-4 h-4 mb-0.5" />
          <span className="text-[9px] break-all leading-tight">{label || 'Unavailable'}</span>
        </div>
      )}
      {badge && (
        <span className="absolute bottom-0.5 left-0.5 right-0.5 text-center px-1 py-0.5 rounded bg-slate-950/85 text-[9px] font-bold text-slate-200 truncate">
          {badge}
        </span>
      )}
    </div>
  );
}

export function PhotoVerificationPanel({ item, form, onStatusChange, onMakeCover }) {
  const itemId = item?.id;
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [savingReview, setSavingReview] = useState(false);
  const [banner, setBanner] = useState(null);

  const [visualStatus, setVisualStatus] = useState('unverified');
  const [checklist, setChecklist] = useState({});
  const [observedCert, setObservedCert] = useState('');
  const [reviewNotes, setReviewNotes] = useState('');

  const reqIdRef = useRef(0);
  let invCtx = null;
  try { invCtx = useInventory(); } catch (_) {}
  const refreshPhotoSummary = invCtx?.refreshPhotoSummary;
  const refreshAttentionSummary = invCtx?.refreshAttentionSummary;

  const hydrateReview = useCallback((verif) => {
    setVisualStatus(verif?.visual_status || 'unverified');
    setChecklist(verif?.checklist && typeof verif.checklist === 'object' ? verif.checklist : {});
    setObservedCert(verif?.observed_cert_number || '');
    setReviewNotes(verif?.review_notes || '');
  }, []);

  const loadDetail = useCallback(async () => {
    if (!itemId) return;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const res = await getPhotoVerificationSummary({ item_id: itemId });
      if (reqId !== reqIdRef.current) return;
      setDetail(res);
      hydrateReview(res?.verification || null);
      if (onStatusChange) {
        const verifRow = res?.verification || null;
        onStatusChange({
          health_status: verifRow?.health_status || 'unchecked',
          parity_status: verifRow?.parity_status || res?.live_parity?.parity_status || 'unknown',
          outpost_photo_count: Array.isArray(res?.outpost_photos) ? res.outpost_photos.length : 0,
          ebay_photo_count: Array.isArray(res?.ebay_photos) ? res.ebay_photos.length : 0,
          visual_status: verifRow?.visual_status || 'unverified'
        });
      }
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      setBanner({ type: 'error', text: e?.message || 'Failed to load photo verification status.' });
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [itemId, hydrateReview]);

  useEffect(() => {
    setBanner(null);
    loadDetail();
  }, [loadDetail]);

  if (!itemId) return null;

  const handleCheckHealth = async () => {
    setProbing(true);
    setBanner(null);
    try {
      const res = await verifyItemPhotos(itemId);
      setBanner({
        type: 'success',
        text: `Checked ${res?.verification?.total_urls_checked ?? 0} photo URL(s) (${res?.subrequest_count ?? 0}/${res?.subrequest_ceiling ?? 16} subrequests).`
      });
      await loadDetail();
      refreshPhotoSummary?.();
      refreshAttentionSummary?.();
    } catch (e) {
      setBanner({ type: 'error', text: e?.message || 'Photo health check failed.' });
    } finally {
      setProbing(false);
    }
  };

  const handleSaveReview = async () => {
    if (visualStatus === 'mismatch_flagged' && reviewNotes.trim().length < 3) {
      setBanner({ type: 'error', text: 'Please add review notes (at least 3 characters) when flagging a mismatch.' });
      return;
    }
    setSavingReview(true);
    setBanner(null);
    try {
      await saveItemPhotoReview(itemId, {
        visual_status: visualStatus,
        checklist,
        observed_cert_number: observedCert.trim() || null,
        review_notes: reviewNotes.trim() || null
      });
      setBanner({
        type: 'success',
        text: 'Visual review saved. Item cert number and eBay listing were not modified.'
      });
      await loadDetail();
      refreshPhotoSummary?.();
      refreshAttentionSummary?.();
    } catch (e) {
      setBanner({ type: 'error', text: e?.message || 'Failed to save visual review.' });
    } finally {
      setSavingReview(false);
    }
  };

  const toggleCheck = (key) => {
    setChecklist(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const verif = detail?.verification || null;
  const healthMeta = HEALTH_BADGES[verif?.health_status || 'unchecked'] || HEALTH_BADGES.unchecked;
  const HealthIcon = healthMeta.icon;
  // Live parity is computed from current Outpost photos vs the eBay snapshot, so a stored
  // cover_mismatch clears as soon as the cover fix is saved instead of staying stale.
  const liveParityStatus = detail?.live_parity?.parity_status || null;
  const storedParityStatus = verif?.parity_status || 'unknown';
  const parityStatus = liveParityStatus && liveParityStatus !== 'unknown' ? liveParityStatus : storedParityStatus;
  const parityMeta = PARITY_LABELS[parityStatus] || PARITY_LABELS.unknown;
  const outpostPhotos = Array.isArray(detail?.outpost_photos) ? detail.outpost_photos : [];
  const ebayPhotos = Array.isArray(detail?.ebay_photos) ? detail.ebay_photos : [];
  const urlResults = Array.isArray(verif?.url_results) ? verif.url_results : [];
  const recordCert = form?.cert_number || item?.cert_number || '';
  const recordAuth = form?.authenticator || item?.authenticator || '';
  const certLookupUrl = getCertVerificationUrl(recordAuth, recordCert);

  return (
    <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-3.5 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Camera className="w-4 h-4 text-amber-400 shrink-0" />
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-200">
            Photo Verification &amp; Hologram Review
          </h4>
          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${healthMeta.cls}`}>
            <HealthIcon className="w-3 h-3" />
            {healthMeta.label}
          </span>
          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${parityMeta.cls}`}>
            {parityMeta.label}
          </span>
        </div>
        <button
          type="button"
          onClick={handleCheckHealth}
          disabled={probing || loading}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 disabled:opacity-50 cursor-pointer shrink-0"
        >
          {probing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          <span>{probing ? 'Checking...' : 'Check Photo Health'}</span>
        </button>
      </div>

      {banner && (
        <div
          className={`px-3 py-2 rounded-lg text-xs border break-words ${
            banner.type === 'error'
              ? 'bg-red-500/10 border-red-500/35 text-red-200'
              : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
          }`}
        >
          {banner.text}
        </div>
      )}

      {verif?.health_checked_at && (
        <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>Last checked: <strong className="text-slate-200">{formatEasternDateTime(verif.health_checked_at)}</strong></span>
          <span>URLs: <strong className="text-slate-200">{verif.healthy_url_count}/{verif.total_urls_checked} healthy</strong></span>
          {verif.low_res_url_count > 0 && <span className="text-amber-300">{verif.low_res_url_count} low-res</span>}
          {verif.broken_url_count > 0 && <span className="text-red-300">{verif.broken_url_count} broken</span>}
          <span>Subrequests: <strong className="font-mono text-slate-200">{verif.health_subrequest_count}</strong></span>
        </div>
      )}

      {/* Cover Mismatch explanation + one-click fix (photo diff with cover identity and order) */}
      {parityStatus === 'cover_mismatch' && (() => {
        const parityDetail = detail?.live_parity?.detail || verif?.parity_detail || {};
        const outpostOrder = Array.isArray(parityDetail.outpost_identities) ? parityDetail.outpost_identities : [];
        const ebayOrder = Array.isArray(parityDetail.ebay_identities) ? parityDetail.ebay_identities : [];
        const outpostCover = outpostOrder[0] || null;
        const ebayCover = ebayOrder[0] || null;
        const matchingLocal = outpostPhotos.find(p => p.identity && ebayCover && p.identity === ebayCover) || null;
        return (
          <div
            className="rounded-lg bg-amber-500/10 border border-amber-500/35 p-2.5 space-y-1.5 text-[11px] text-amber-100"
            data-testid="photo-cover-mismatch"
          >
            <div className="font-bold text-amber-200 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-300" /> Cover Mismatch: photo order differs from eBay
            </div>
            <div className="space-y-0.5 font-mono text-[10.5px] text-amber-100/90 break-all">
              <div>{`Outpost cover: ${outpostCover || '(none)'}`}</div>
              <div>{`eBay cover: ${ebayCover || '(none)'}`}</div>
              <div>{`Order: Outpost ${outpostOrder.length} photo(s) vs eBay ${ebayOrder.length} photo(s)`}</div>
            </div>
            {matchingLocal ? (
              <button
                type="button"
                onClick={() => onMakeCover?.(matchingLocal.url)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" /> Fix: make the eBay cover photo the Outpost cover
              </button>
            ) : (
              <div className="text-[10.5px] text-amber-200/90">
                No local photo matches the eBay cover yet. Pull the eBay photos first, then reorder.
              </div>
            )}
          </div>
        );
      })()}

      {/* Side-by-side Outpost vs eBay photo strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="rounded-lg bg-slate-950/60 border border-slate-800 p-2.5 space-y-2 min-w-0">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-300">
            Outpost Photos ({outpostPhotos.length})
          </div>
          {outpostPhotos.length === 0 ? (
            <div className="text-[11px] text-slate-500">No local photo URLs saved.</div>
          ) : (
            <div className="grid grid-cols-4 gap-1.5">
              {outpostPhotos.slice(0, 8).map((p, idx) => (
                <ThumbTile key={`op-${idx}`} url={p.url} label={`Photo ${idx + 1}`} badge={p.is_primary ? 'Cover' : `#${idx + 1}`} />
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg bg-slate-950/60 border border-slate-800 p-2.5 space-y-2 min-w-0">
          <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-200">
            eBay Snapshot Photos ({ebayPhotos.length})
          </div>
          {ebayPhotos.length === 0 ? (
            <div className="text-[11px] text-slate-500">No eBay snapshot baseline available.</div>
          ) : (
            <div className="grid grid-cols-4 gap-1.5">
              {ebayPhotos.slice(0, 8).map((p, idx) => (
                <ThumbTile
                  key={`eb-${idx}`}
                  url={p.display_url}
                  label={p.display_url ? `eBay ${idx + 1}` : p.identity.slice(0, 14)}
                  badge={idx === 0 ? 'Cover' : `#${idx + 1}`}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Per-URL probe breakdown */}
      {urlResults.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            URL Probe Results ({urlResults.length})
          </div>
          <div className="space-y-1 max-h-40 overflow-y-auto pr-0.5">
            {urlResults.map((r, idx) => {
              const st = PROBE_STATUS_LABELS[r.status] || { label: r.status || 'unknown', cls: 'text-slate-300 bg-slate-800 border-slate-700' };
              return (
                <div key={`${r.url}-${idx}`} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-slate-950/70 border border-slate-800 text-[11px]">
                  <span className="min-w-0 flex-1 truncate font-mono text-slate-300" title={r.url}>{r.url}</span>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {r.width_hint ? (
                      <span className={`text-[10px] font-mono ${r.low_res ? 'text-amber-300' : 'text-slate-400'}`}>
                        {r.width_hint}px
                      </span>
                    ) : null}
                    {r.content_type ? <span className="text-[10px] text-slate-400">{r.content_type}</span> : null}
                    <span className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${st.cls}`}>{st.label}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Memorabilia / Hologram Visual Review */}
      <div className="pt-2 border-t border-slate-800 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-300">
            Memorabilia &amp; Hologram Visual Checklist
          </div>
          {recordCert && (
            <div className="flex items-center gap-1.5 text-[11px] text-slate-300">
              <span>Record cert: <strong className="font-mono text-amber-300">{recordCert}</strong></span>
              {certLookupUrl && (
                <a
                  href={certLookupUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-0.5"
                >
                  Verify <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
          {CHECKLIST_ITEMS.map(({ key, label }) => (
            <label
              key={key}
              className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/60 border border-slate-800 text-xs text-slate-200 cursor-pointer hover:border-slate-700"
            >
              <input
                type="checkbox"
                checked={Boolean(checklist[key])}
                onChange={() => toggleCheck(key)}
                className="rounded border-slate-600 bg-slate-900 text-amber-500 focus:ring-amber-500/40"
              />
              <span className="min-w-0 break-words">{label}</span>
            </label>
          ))}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
          {VISUAL_BUTTONS.map(btn => {
            const active = visualStatus === btn.id;
            return (
              <button
                key={btn.id}
                type="button"
                onClick={() => setVisualStatus(btn.id)}
                className={`px-2 py-1.5 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer ${
                  active
                    ? btn.activeCls
                    : 'bg-slate-950/60 text-slate-400 border-slate-800 hover:text-slate-200'
                }`}
              >
                {btn.label}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
              Observed Cert # (From Photo)
            </label>
            <input
              type="text"
              value={observedCert}
              onChange={(e) => setObservedCert(e.target.value)}
              placeholder={recordCert || 'e.g. WB833190'}
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100 placeholder-slate-600 focus:border-amber-500 outline-none"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
              Review Notes {visualStatus === 'mismatch_flagged' ? <span className="text-red-300">(required)</span> : null}
            </label>
            <input
              type="text"
              value={reviewNotes}
              onChange={(e) => setReviewNotes(e.target.value)}
              placeholder="Note glare, hologram mismatch, or shot angle"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100 placeholder-slate-600 focus:border-amber-500 outline-none"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-slate-400 break-words">
            Saving a review never edits the item cert number, cert_verified flag, or eBay listing.
            {verif?.visual_reviewed_at ? ` Last reviewed: ${formatEasternDateTime(verif.visual_reviewed_at)}.` : ''}
          </span>
          <button
            type="button"
            onClick={handleSaveReview}
            disabled={savingReview || loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-500/40 disabled:opacity-50 cursor-pointer shrink-0"
          >
            {savingReview ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            <span>{savingReview ? 'Saving...' : 'Save Visual Review'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
