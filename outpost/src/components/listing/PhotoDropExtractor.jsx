import React, { useState, useRef, useEffect } from 'react';
import {
  Camera, Upload, Sparkles, X, Loader2, CheckCircle2, AlertCircle, Check,
  Link, ExternalLink, ClipboardPaste, ChevronDown, ChevronUp
} from 'lucide-react';
import { MAX_VISION_PHOTOS, preparePhotoForVision } from '../../utils/imageResize';
import { interpretListingPhotosApi } from '../../utils/auctionApi';
import {
  isPristineAuctionUrl,
  parsePristineAuctionUrl,
  parsePristineAuctionHtmlOrText
} from '../../utils/pristineParser';

export function PhotoDropExtractor({
  itemId,
  title,
  productType,
  itemCategory,
  onApplyExtracted
}) {
  const [photos, setPhotos] = useState([]);
  const [isDragging, setIsDragging] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [msg, setMsg] = useState(null);
  const [extracted, setExtracted] = useState(null);
  const [pristineUrl, setPristineUrl] = useState('');
  const [showPristinePaste, setShowPristinePaste] = useState(false);
  const [pristinePasteText, setPristinePasteText] = useState('');

  const fileInputRef = useRef(null);
  const visionReqIdRef = useRef(0);

  useEffect(() => {
    setPhotos([]);
    setExtracted(null);
    setMsg(null);
    setAnalyzing(false);
    setPreparing(false);
    setPristineUrl('');
    setShowPristinePaste(false);
    setPristinePasteText('');
  }, [itemId]);

  const ingestFiles = async (fileList) => {
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return;

    const remainingSlots = Math.max(0, MAX_VISION_PHOTOS - photos.length);
    if (remainingSlots === 0) {
      setMsg({ type: 'warning', text: `Maximum of ${MAX_VISION_PHOTOS} photos reached. Remove one to add another.` });
      return;
    }

    const toProcess = files.slice(0, remainingSlots);
    setPreparing(true);
    setMsg(null);
    try {
      const processed = [];
      for (const file of toProcess) {
        const prepared = await preparePhotoForVision(file);
        processed.push(prepared);
      }
      setPhotos(prev => [...prev, ...processed].slice(0, MAX_VISION_PHOTOS));
      setExtracted(null);
      if (files.length > remainingSlots) {
        setMsg({ type: 'warning', text: `Added ${processed.length} photo(s); max ${MAX_VISION_PHOTOS} photos per analysis.` });
      }
    } catch (e) {
      setMsg({ type: 'error', text: e?.message || 'Could not process one or more photos.' });
    } finally {
      setPreparing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleParsePristineUrl = (overrideUrl) => {
    const candidate = String(overrideUrl !== undefined ? overrideUrl : pristineUrl).trim();
    if (!candidate) {
      setMsg({
        type: 'warning',
        text: 'Paste a Pristine Auction URL (e.g. https://www.pristineauction.com/a13638692-...) first.'
      });
      return;
    }
    const parsed = parsePristineAuctionUrl(candidate);
    if (!parsed.ok) {
      setMsg({ type: 'error', text: parsed.error || 'Could not parse Pristine Auction URL.' });
      return;
    }
    setExtracted(parsed.extracted);
    setMsg({
      type: 'success',
      text: `Parsed Pristine${parsed.lotRef ? ` Lot #${parsed.lotRef}` : ''} (${parsed.extracted.item_type_label}). Review & click Fill Missing Fields or Overwrite & Apply All.`
    });
  };

  const handleExtractPristinePaste = () => {
    const parsed = parsePristineAuctionHtmlOrText(pristinePasteText, pristineUrl);
    if (!parsed.ok) {
      setMsg({
        type: parsed.isChallengePage ? 'warning' : 'error',
        text: parsed.error || 'Could not extract Pristine Auction details from pasted text.'
      });
      return;
    }
    setExtracted(parsed.extracted);
    const imgNote = parsed.extracted.image_urls?.length
      ? ` and ${parsed.extracted.image_urls.length} image URL(s)`
      : '';
    setMsg({
      type: 'success',
      text: `Extracted Pristine details${parsed.lotRef ? ` (Lot #${parsed.lotRef})` : ''}${imgNote}. Review & apply below.`
    });
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer?.files?.length) {
      void ingestFiles(e.dataTransfer.files);
      return;
    }
    const droppedUrl = (e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '').trim();
    if (droppedUrl && isPristineAuctionUrl(droppedUrl)) {
      setPristineUrl(droppedUrl);
      handleParsePristineUrl(droppedUrl);
    }
  };

  const handlePaste = (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void ingestFiles(imageFiles);
      return;
    }
    const tag = String(e.target?.tagName || '').toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') {
      const pastedText = e.clipboardData?.getData('text/plain')?.trim() || '';
      if (pastedText && isPristineAuctionUrl(pastedText)) {
        e.preventDefault();
        setPristineUrl(pastedText);
        handleParsePristineUrl(pastedText);
      }
    }
  };

  const handleRemovePhoto = (id) => {
    setPhotos(prev => prev.filter(p => p.id !== id));
    setExtracted(null);
    setMsg(null);
  };

  const handleAnalyzePhotos = async () => {
    if (photos.length === 0) return;
    const reqId = ++visionReqIdRef.current;
    setAnalyzing(true);
    setMsg(null);

    try {
      const res = await interpretListingPhotosApi(photos, {
        existingTitle: title || '',
        existingCategory: productType || itemCategory || ''
      });
      if (reqId !== visionReqIdRef.current) return;
      if (!res?.extracted) {
        throw new Error('No item details could be extracted from the photo(s).');
      }
      setExtracted(res.extracted);
      setMsg({
        type: 'success',
        text: `Interpreted ${res.images_analyzed || photos.length} photo(s) as "${res.extracted.item_type_label}". Review and apply below.`
      });
    } catch (e) {
      if (reqId !== visionReqIdRef.current) return;
      setMsg({ type: 'error', text: e?.message || 'Failed to analyze item photos.' });
    } finally {
      if (reqId === visionReqIdRef.current) {
        setAnalyzing(false);
      }
    }
  };

  const handleApply = (overwrite) => {
    if (!extracted || !onApplyExtracted) return;
    onApplyExtracted(extracted, overwrite);
    setMsg({
      type: 'success',
      text: overwrite
        ? 'Applied all extracted details. Click Save Item to persist.'
        : 'Filled empty listing fields. Click Save Item to persist.'
    });
  };

  return (
    <div
      onPaste={handlePaste}
      className="rounded-xl border border-amber-500/30 bg-slate-950/60 p-3 space-y-2.5"
    >
      {/* Drag-and-Drop / Tap-to-Upload Surface */}
      <div
        onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        onClick={() => fileInputRef.current?.click()}
        className={`rounded-xl border-2 border-dashed p-3 transition-all cursor-pointer flex flex-col sm:flex-row items-center justify-between gap-2.5 ${
          isDragging
            ? 'border-amber-400 bg-amber-500/15'
            : 'border-slate-700 hover:border-amber-500/50 bg-slate-900/60'
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          onChange={e => ingestFiles(e.target.files)}
          className="hidden"
          aria-label="Upload item photos"
        />
        <div className="flex items-center gap-2.5 min-w-0 text-center sm:text-left">
          <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
            {preparing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Camera className="w-4 h-4" />}
          </div>
          <div className="min-w-0">
            <div className="text-xs font-bold text-slate-200">
              Drop 1-2 Item Photos to Auto-Interpret Details
            </div>
            <div className="text-[10px] text-slate-400">
              Drag &amp; drop, tap to choose from phone/desktop, or Ctrl+V paste (front, COA sticker, label, or UPC)
            </div>
          </div>
        </div>

        <span className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-slate-800 text-amber-300 border border-slate-700 flex items-center gap-1 shrink-0">
          <Upload className="w-3 h-3" />
          <span>{photos.length > 0 ? `Add Photo (${photos.length}/${MAX_VISION_PHOTOS})` : 'Choose Photos'}</span>
        </span>
      </div>

      {/* Thumbnails + Analyze Button */}
      {photos.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            {photos.map((p, idx) => (
              <div
                key={p.id}
                className="relative w-14 h-14 rounded-lg overflow-hidden border border-slate-700 bg-slate-900 group shrink-0"
                title={`${p.name}${p.width ? ` (${p.width}x${p.height})` : ''}`}
              >
                <img
                  src={p.previewUrl}
                  alt={`Uploaded item ${idx + 1}`}
                  className="w-full h-full object-cover"
                />
                <button
                  type="button"
                  onClick={e => { e.stopPropagation(); handleRemovePhoto(p.id); }}
                  className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-slate-950/85 text-slate-200 hover:bg-rose-600 hover:text-white flex items-center justify-center cursor-pointer"
                  aria-label={`Remove photo ${idx + 1}`}
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => { setPhotos([]); setExtracted(null); setMsg(null); }}
              disabled={analyzing}
              className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 cursor-pointer"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={handleAnalyzePhotos}
              disabled={analyzing || preparing}
              className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-950 bg-gradient-to-r from-amber-400 to-amber-300 hover:from-amber-300 hover:to-amber-200 disabled:opacity-50 flex items-center gap-1.5 shadow-md shadow-amber-500/15 cursor-pointer"
            >
              {analyzing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-950" />
                  <span>Interpreting {photos.length} Photo{photos.length === 1 ? '' : 's'}...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-3.5 h-3.5 text-slate-950" />
                  <span>Interpret {photos.length} Photo{photos.length === 1 ? '' : 's'} with AI</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Pristine Auction URL & Smart Paste Extractor */}
      <div className="pt-2 border-t border-slate-800/80 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-300">
            <Link className="w-3.5 h-3.5 text-amber-400" />
            <span>Import from Pristine Auction Link or Page Text</span>
          </div>
          <div className="flex items-center gap-2">
            {isPristineAuctionUrl(pristineUrl) && (
              <a
                href={/^https?:\/\//i.test(pristineUrl.trim()) ? pristineUrl.trim() : `https://${pristineUrl.trim()}`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] font-semibold text-amber-300 hover:text-amber-200 inline-flex items-center gap-1"
              >
                <span>Open on Pristine</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
            <button
              type="button"
              onClick={() => setShowPristinePaste(v => !v)}
              className="text-[11px] font-semibold text-sky-300 hover:text-sky-200 inline-flex items-center gap-1 cursor-pointer"
            >
              <ClipboardPaste className="w-3 h-3" />
              <span>Smart Paste Page</span>
              {showPristinePaste ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-1.5">
          <input
            type="url"
            value={pristineUrl}
            onChange={e => {
              const val = e.target.value;
              setPristineUrl(val);
              if (/^https?:\/\/(?:www\.)?pristineauction\.com\/a\d{5,}-[^\s]+/i.test(val.trim())) {
                handleParsePristineUrl(val);
              }
            }}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleParsePristineUrl();
              }
            }}
            placeholder="Drop or paste https://www.pristineauction.com/a13638692-..."
            aria-label="Pristine Auction item URL"
            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500"
          />
          <button
            type="button"
            onClick={() => handleParsePristineUrl()}
            className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 shrink-0 cursor-pointer"
          >
            Parse Link
          </button>
        </div>

        {showPristinePaste && (
          <div className="p-2.5 rounded-lg bg-slate-900/80 border border-sky-500/25 space-y-2">
            <p className="text-[10px] text-slate-400 leading-relaxed">
              Copy the lot text or page HTML (Ctrl+A / View Source) from your open Pristine Auction tab and paste below to also pull Cert #, description, and photo URLs.
            </p>
            <textarea
              rows={3}
              value={pristinePasteText}
              onChange={e => setPristinePasteText(e.target.value)}
              placeholder="Paste Pristine Auction page text or HTML here..."
              aria-label="Pristine Auction Smart Paste text or HTML"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-200 placeholder-slate-600 focus:outline-none focus:border-sky-500 resize-y"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setPristinePasteText('')}
                className="px-2 py-1 rounded text-[11px] font-semibold text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                Clear Text
              </button>
              <button
                type="button"
                onClick={handleExtractPristinePaste}
                className="px-3 py-1 rounded-lg text-[11px] font-bold bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 border border-sky-500/40 flex items-center gap-1 cursor-pointer"
              >
                <ClipboardPaste className="w-3 h-3" />
                <span>Extract Page Info</span>
              </button>
            </div>
          </div>
        )}

        <p className="text-[10px] text-slate-500 leading-relaxed">
          Pristine uses browser verification, so links parse the lot details right away; use Smart Paste (or drop 1-2 photos above) for Cert # and full lot photos.
        </p>
      </div>

      {/* Non-blocking status message */}
      {msg && (
        <div className={`p-2 rounded-lg text-xs flex items-center gap-2 border ${
          msg.type === 'success'
            ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800'
            : msg.type === 'warning'
              ? 'bg-amber-950/40 text-amber-300 border-amber-800'
              : 'bg-rose-950/40 text-rose-300 border-rose-800'
        }`}>
          {msg.type === 'success'
            ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
            : <AlertCircle className="w-3.5 h-3.5 shrink-0" />}
          <span className="flex-1">{msg.text}</span>
        </div>
      )}

      {/* Extracted Details Review & Selective Apply Card */}
      {extracted && (
        <div className="p-3 rounded-xl bg-slate-900/90 border border-emerald-500/35 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold text-emerald-300">Extracted Item Interpretation</span>
              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                {extracted.item_type_label}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => handleApply(false)}
                className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-emerald-200 bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 flex items-center gap-1 cursor-pointer"
              >
                <Check className="w-3 h-3" />
                <span>Fill Missing Fields</span>
              </button>
              <button
                type="button"
                onClick={() => handleApply(true)}
                className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 flex items-center gap-1 cursor-pointer"
              >
                <Sparkles className="w-3 h-3" />
                <span>Overwrite &amp; Apply All</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px] text-slate-300">
            {extracted.title && (
              <div className="sm:col-span-2 truncate">
                <span className="text-slate-500 font-bold">Title: </span>{extracted.title}
              </div>
            )}
            {extracted.brand && (
              <div><span className="text-slate-500 font-bold">Brand: </span>{extracted.brand}</div>
            )}
            {extracted.condition && (
              <div><span className="text-slate-500 font-bold">Condition: </span>{extracted.condition}</div>
            )}
            {extracted.athlete && (
              <div><span className="text-slate-500 font-bold">Signer: </span>{extracted.athlete}</div>
            )}
            {extracted.team_or_band && (
              <div><span className="text-slate-500 font-bold">Team / Band: </span>{extracted.team_or_band}</div>
            )}
            {(extracted.authenticator || extracted.cert_number) && (
              <div>
                <span className="text-slate-500 font-bold">COA: </span>
                {[extracted.authenticator, extracted.cert_number ? `#${extracted.cert_number}` : ''].filter(Boolean).join(' ')}
              </div>
            )}
            {(extracted.source_vendor || extracted.source_lot_ref) && (
              <div>
                <span className="text-slate-500 font-bold">Source: </span>
                {[extracted.source_vendor, extracted.source_lot_ref ? `Lot #${extracted.source_lot_ref}` : ''].filter(Boolean).join(' ')}
              </div>
            )}
            {extracted.upc && (
              <div><span className="text-slate-500 font-bold">UPC: </span>{extracted.upc}</div>
            )}
            {extracted.image_urls?.length > 0 && (
              <div className="sm:col-span-2 flex items-center gap-2 pt-1 overflow-x-auto">
                <span className="text-slate-500 font-bold shrink-0">Extracted Photos ({extracted.image_urls.length}):</span>
                {extracted.image_urls.slice(0, 4).map((imgSrc, i) => (
                  <img
                    key={`${imgSrc}-${i}`}
                    src={imgSrc}
                    alt={`Pristine extracted ${i + 1}`}
                    className="w-9 h-9 rounded object-cover border border-slate-700 shrink-0"
                  />
                ))}
              </div>
            )}
            {extracted.specs && Object.keys(extracted.specs).length > 0 && (
              <div className="sm:col-span-2 text-slate-400">
                <span className="text-slate-500 font-bold">Specs: </span>
                {Object.entries(extracted.specs).slice(0, 5).map(([k, v]) => `${k}: ${v}`).join(' | ')}
              </div>
            )}
            {extracted.confidence_notes && (
              <div className="sm:col-span-2 text-[10px] text-slate-400 italic">
                AI Note: {extracted.confidence_notes}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
