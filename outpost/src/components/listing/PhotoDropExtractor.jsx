import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  Camera, Upload, Sparkles, X, Loader2, CheckCircle2, AlertCircle, Check,
  Link, ExternalLink, ClipboardPaste, ChevronDown, ChevronUp, Lock, ShieldAlert
} from 'lucide-react';
import { MAX_VISION_PHOTOS, isHeicFile, preparePhotoForVision } from '../../utils/imageResize';
import { interpretListingPhotosApi, fetchPristineMetadataApi } from '../../utils/auctionApi';
import {
  isPristineAuctionUrl,
  parsePristineAuctionUrl,
  parsePristineAuctionHtmlOrText
} from '../../utils/pristineParser';
import { mergeExtractionSources } from '../../utils/extractionMerge';
import { evaluateExtractionConflicts, prioritizeGalleryPhotos } from '../../utils/aiGuardrails';
import { computeFillBlankPlan } from '../../utils/itemFormMapper';

const PREVIEW_GROUPS = [
  {
    id: 'identity',
    label: 'Identity & Routing',
    fields: [
      { key: 'title', formKey: 'item_name', label: 'Title' },
      { key: 'category', formKey: 'category', label: 'Category' },
      { key: 'item_subtype', formKey: 'item_subtype', label: 'Subtype' },
      { key: 'sport_genre', formKey: 'sport_genre', label: 'Sport / Genre' }
    ]
  },
  {
    id: 'visual',
    label: 'Visual & Memorabilia',
    fields: [
      { key: 'athlete_person', formKey: 'athlete_person', label: 'Signer' },
      { key: 'team_or_band', formKey: 'team_or_band', label: 'Team / Band' },
      { key: 'inscription', formKey: 'inscription', label: 'Inscription' },
      { key: 'ink_color', formKey: 'ink_color', label: 'Ink Color' },
      { key: 'signature_location', formKey: 'signature_location', label: 'Sig Location' },
      { key: 'color', formKey: 'color', label: 'Color' },
      { key: 'brand', formKey: 'brand', label: 'Brand' },
      { key: 'size', formKey: 'size', label: 'Size' },
      { key: 'jersey_style', formKey: 'jersey_style', label: 'Jersey Style' },
      { key: 'dimensions', formKey: 'dimensions', label: 'Dimensions' },
      { key: 'photo_finish', formKey: 'photo_finish', label: 'Finish' },
      { key: 'guitar_type', formKey: 'guitar_type', label: 'Instrument' },
      { key: 'framing_status', formKey: 'framing_status', label: 'Framing' },
      { key: 'frame_dimensions', formKey: 'frame_dimensions', label: 'Frame Size' }
    ]
  },
  {
    id: 'auth',
    label: 'Authentication & Source',
    fields: [
      { key: 'authenticator', formKey: 'authenticator', label: 'Authenticator' },
      { key: 'auth_type', formKey: 'auth_type', label: 'Auth Type' },
      { key: 'cert_number', formKey: 'cert_number', label: 'Cert #' },
      { key: 'source_vendor', formKey: 'source_vendor', label: 'Vendor' },
      { key: 'source_lot_ref', formKey: 'source_lot_ref', label: 'Lot #' }
    ]
  },
  {
    id: 'ebay',
    label: 'eBay Listing Readiness',
    fields: [
      { key: 'item_condition', formKey: 'item_condition', label: 'Condition' },
      { key: 'upc', formKey: 'upc', label: 'UPC' },
      { key: 'included_in_sale', formKey: 'included_in_sale', label: 'Included' },
      { key: 'best_listing_window', formKey: 'best_listing_window', label: 'Listing Window' },
      { key: 'compatibility', formKey: 'compatibility', label: 'Fitment' }
    ]
  }
];

export function PhotoDropExtractor({
  itemId,
  title,
  productType,
  itemCategory,
  currentForm = null,
  attachedImageUrls = [],
  onApplyExtracted
}) {
  const [photos, setPhotos] = useState([]);
  const [isDragging, setIsDragging] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [convertingHeic, setConvertingHeic] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [msg, setMsg] = useState(null);
  const [pristineExtracted, setPristineExtracted] = useState(null);
  const [visionExtracted, setVisionExtracted] = useState(null);
  const [pristineUrl, setPristineUrl] = useState('');
  const [showPristinePaste, setShowPristinePaste] = useState(false);
  const [pristinePasteText, setPristinePasteText] = useState('');
  const [pristinePasteHtml, setPristinePasteHtml] = useState('');
  const [fetchingPristine, setFetchingPristine] = useState(false);
  const [selectedOverrides, setSelectedOverrides] = useState(() => new Set());

  const fileInputRef = useRef(null);
  const visionReqIdRef = useRef(0);
  const pristineReqIdRef = useRef(0);

  const allRemoteUrls = useMemo(() => {
    const raw = [
      ...(Array.isArray(pristineExtracted?.image_urls) ? pristineExtracted.image_urls : []),
      ...(Array.isArray(attachedImageUrls) ? attachedImageUrls : [])
    ];
    return Array.from(new Set(
      raw.map(u => String(u || '').trim()).filter(u => /^https:\/\//i.test(u))
    ));
  }, [pristineExtracted, attachedImageUrls]);

  const candidateRemoteUrls = useMemo(
    () => prioritizeGalleryPhotos(allRemoteUrls, MAX_VISION_PHOTOS).selected,
    [allRemoteUrls]
  );

  const { merged: extracted, fieldSources } = useMemo(
    () => mergeExtractionSources(pristineExtracted, visionExtracted),
    [pristineExtracted, visionExtracted]
  );

  const conflictReport = useMemo(() => {
    if (!extracted) return { entries: {}, conflicts: [], blockedFields: [], blankFills: [], lowConfidence: [], unmeasuredFields: [], semanticFlaggedConflicts: [] };
    return evaluateExtractionConflicts({
      record: currentForm || {},
      extracted,
      fieldConfidence: extracted.field_confidence || {},
      authPhotoInspected: extracted.coverage?.auth_photo_inspected ?? (extracted.cert_fill_blocked ? false : true),
      certVerified: Boolean(currentForm?.cert_verified),
      photoEvidence: extracted.photo_evidence || {},
      inspectedPhotoTypes: extracted.coverage?.inspected_photo_types || []
    });
  }, [extracted, currentForm]);

  const fillBlankPlan = useMemo(() => {
    if (!extracted) return null;
    return computeFillBlankPlan(currentForm || {}, extracted, {
      authPhotoInspected: extracted.coverage?.auth_photo_inspected ?? (extracted.cert_fill_blocked ? false : true),
      fieldConfidence: extracted.field_confidence || {},
      certVerified: Boolean(currentForm?.cert_verified)
    });
  }, [extracted, currentForm]);

  const previewSummary = useMemo(() => {
    if (!extracted) return { groups: [], blankCount: 0, totalCount: 0, conflictCount: 0, blockedCount: 0 };
    let blankCount = 0;
    let totalCount = 0;
    let conflictCount = 0;
    let blockedCount = 0;
    const groups = PREVIEW_GROUPS.map(g => {
      const items = g.fields
        .map(f => {
          const val = String(extracted[f.key] || '').trim();
          if (!val) return null;
          totalCount++;
          const cur = currentForm ? String(currentForm[f.formKey] || '').trim() : '';
          const guardEntry = conflictReport.entries[f.formKey] || null;
          let status = !cur ? 'new' : (cur.toLowerCase() === val.toLowerCase() ? 'same' : 'replace');
          if (guardEntry?.status === 'blocked_verified_cert' || guardEntry?.status === 'blocked_ocr' || guardEntry?.status === 'blocked_uninspected_auth') {
            status = 'blocked';
            blockedCount++;
          } else if (guardEntry?.status === 'low_confidence') {
            status = 'low_confidence';
          } else if (status === 'new') {
            blankCount++;
          } else if (status === 'replace') {
            conflictCount++;
          }
          return {
            ...f,
            value: val,
            recordValue: cur,
            status,
            guardEntry,
            source: fieldSources[f.key] || (pristineExtracted ? 'pristine' : 'vision')
          };
        })
        .filter(Boolean);
      return { ...g, items };
    }).filter(g => g.items.length > 0);
    return { groups, blankCount: fillBlankPlan ? fillBlankPlan.appliedKeys.length : blankCount, totalCount, conflictCount, blockedCount };
  }, [extracted, currentForm, fieldSources, pristineExtracted, conflictReport, fillBlankPlan]);

  useEffect(() => {
    setPhotos([]);
    setPristineExtracted(null);
    setVisionExtracted(null);
    setMsg(null);
    setAnalyzing(false);
    setFetchingPristine(false);
    setPreparing(false);
    setConvertingHeic(false);
    setPristineUrl('');
    setShowPristinePaste(false);
    setPristinePasteText('');
    setPristinePasteHtml('');
    setSelectedOverrides(new Set());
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
    setConvertingHeic(false);
    setMsg(null);
    try {
      const processed = [];
      for (const file of toProcess) {
        if (isHeicFile(file)) {
          setConvertingHeic(true);
        }
        const prepared = await preparePhotoForVision(file, {
          onStatus: (status) => {
            setConvertingHeic(status === 'converting_heic');
          }
        });
        setConvertingHeic(false);
        processed.push(prepared);
      }
      setPhotos(prev => [...prev, ...processed].slice(0, MAX_VISION_PHOTOS));
      setVisionExtracted(null);
      if (files.length > remainingSlots) {
        setMsg({ type: 'warning', text: `Added ${processed.length} photo(s); max ${MAX_VISION_PHOTOS} photos per analysis.` });
      }
    } catch (e) {
      setMsg({ type: 'error', text: e?.message || 'Could not process one or more photos.' });
    } finally {
      setConvertingHeic(false);
      setPreparing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const analyzeRemoteUrls = async (urlList, existingTitleHint = '', existingCatHint = '', sourceLabel = 'Pristine') => {
    const cleanUrls = (Array.isArray(urlList) ? urlList : [])
      .map(u => String(u || '').trim())
      .filter(u => /^https:\/\//i.test(u))
      .slice(0, MAX_VISION_PHOTOS);
    if (cleanUrls.length === 0) return;

    const reqId = ++visionReqIdRef.current;
    setAnalyzing(true);
    setMsg({
      type: 'info',
      text: `Found ${cleanUrls.length} ${sourceLabel} photo(s). Interpreting ink color, shell color, signature location & inscription with AI...`
    });
    try {
      const res = await interpretListingPhotosApi([], {
        imageUrls: cleanUrls,
        totalAvailableImages: Math.max(allRemoteUrls.length, cleanUrls.length),
        existingTitle: existingTitleHint || title || '',
        existingCategory: existingCatHint || productType || itemCategory || '',
        existingRecord: currentForm || undefined,
        certVerified: Boolean(currentForm?.cert_verified)
      });
      if (reqId !== visionReqIdRef.current) return;
      if (res?.extracted) {
        setVisionExtracted(res.extracted);
        setSelectedOverrides(new Set());
        const covLabel = res.coverage?.summary_label
          ? `${res.coverage.summary_label}`
          : `${res.images_analyzed || cleanUrls.length} photo(s)`;
        setMsg({
          type: res.cert_fill_blocked ? 'warning' : 'success',
          text: `Combined ${sourceLabel} details + AI Vision (${covLabel}).${res.cert_fill_blocked ? ' Auth sticker photo not inspected: cert fill blocked.' : ''} Review conflicts before applying.`
        });
      }
    } catch (e) {
      if (reqId !== visionReqIdRef.current) return;
      setMsg({
        type: 'warning',
        text: `${sourceLabel} metadata & photo URL(s) extracted, but Photo AI could not read the image bytes (${e?.message || 'CDN restricted'}). Click Fill Blank Fields for details/photos or drop a local photo above.`
      });
    } finally {
      if (reqId === visionReqIdRef.current) {
        setAnalyzing(false);
      }
    }
  };

  const handleParsePristineUrl = async (overrideUrl) => {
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
    setPristineExtracted(parsed.extracted);

    const pReqId = ++pristineReqIdRef.current;
    setFetchingPristine(true);
    setMsg({
      type: 'info',
      text: `Parsed Lot #${parsed.lotRef || 'URL'} slug. Checking Pristine lot page for Cert # & photos...`
    });

    try {
      const meta = await fetchPristineMetadataApi(parsed.url || candidate);
      if (pReqId !== pristineReqIdRef.current) return;

      if (!meta?.blocked && meta?.html) {
        const htmlParsed = parsePristineAuctionHtmlOrText(meta.html, parsed.url || candidate);
        if (htmlParsed.ok && htmlParsed.extracted) {
          setPristineExtracted(htmlParsed.extracted);
          if (htmlParsed.extracted.image_urls?.length > 0) {
            setFetchingPristine(false);
            await analyzeRemoteUrls(
              htmlParsed.extracted.image_urls,
              htmlParsed.extracted.title,
              htmlParsed.extracted.category,
              'Pristine'
            );
            return;
          }
          setMsg({
            type: 'success',
            text: `Loaded Pristine Lot #${parsed.lotRef || ''} details. Review & apply below.`
          });
          return;
        }
      }

      // Pristine requested human verification or challenge HTML: fail closed & open Smart Paste
      setShowPristinePaste(true);
      setMsg({
        type: 'warning',
        text: `Parsed Lot #${parsed.lotRef || ''} title & team from URL. Pristine requested browser verification, so click "Open on Pristine" -> Ctrl+A -> Ctrl+C -> Ctrl+V into Smart Paste below to pull photos, Cert # & run Photo AI.`
      });
    } catch (_) {
      if (pReqId !== pristineReqIdRef.current) return;
      setShowPristinePaste(true);
      setMsg({
        type: 'warning',
        text: `Parsed Lot #${parsed.lotRef || ''} from URL. Open Smart Paste below (Ctrl+A, Ctrl+C, Ctrl+V from your Pristine tab) to import photos & Cert #.`
      });
    } finally {
      if (pReqId === pristineReqIdRef.current) {
        setFetchingPristine(false);
      }
    }
  };

  const handleExtractPristinePaste = (overrideInput) => {
    const payloadInput = overrideInput !== undefined
      ? overrideInput
      : (pristinePasteHtml || pristinePasteText);
    const parsed = parsePristineAuctionHtmlOrText(payloadInput, pristineUrl);
    if (!parsed.ok) {
      setMsg({
        type: parsed.isChallengePage ? 'warning' : 'error',
        text: parsed.error || 'Could not extract Pristine Auction details from pasted text.'
      });
      return;
    }
    setPristineExtracted(parsed.extracted);
    if (parsed.extracted.image_urls?.length > 0) {
      void analyzeRemoteUrls(
        parsed.extracted.image_urls,
        parsed.extracted.title,
        parsed.extracted.category,
        'Pristine'
      );
      return;
    }
    setMsg({
      type: 'success',
      text: `Extracted Pristine details${parsed.lotRef ? ` (Lot #${parsed.lotRef})` : ''} (no <img> tags found in paste - use Ctrl+A & Ctrl+C inside the open Pristine tab or View Source)${visionExtracted ? ' (merged with Photo AI)' : ''}. Review & apply below.`
    });
  };

  const handleSmartAreaPaste = (e) => {
    const html = e.clipboardData?.getData('text/html') || '';
    const plain = e.clipboardData?.getData('text/plain') || '';
    if (html && /<img\b|cloudfront\.net|pristineauction\.com/i.test(html)) {
      e.preventDefault();
      setPristinePasteHtml(html);
      setPristinePasteText(plain || html);
      handleExtractPristinePaste(html);
    } else if (plain) {
      setPristinePasteHtml('');
    }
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
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f && (item.type.startsWith('image/') || isHeicFile(f))) {
          imageFiles.push(f);
        }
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
    setVisionExtracted(null);
    setMsg(null);
  };

  const handleAnalyzePhotos = async () => {
    if (photos.length === 0) return;
    const reqId = ++visionReqIdRef.current;
    setAnalyzing(true);
    setMsg(null);

    try {
      const res = await interpretListingPhotosApi(photos, {
        totalAvailableImages: Math.max(allRemoteUrls.length, photos.length),
        existingTitle: title || '',
        existingCategory: productType || itemCategory || '',
        existingRecord: currentForm || undefined,
        certVerified: Boolean(currentForm?.cert_verified)
      });
      if (reqId !== visionReqIdRef.current) return;
      if (!res?.extracted) {
        throw new Error('No item details could be extracted from the photo(s).');
      }
      setVisionExtracted(res.extracted);
      setSelectedOverrides(new Set());
      const covLabel = res.coverage?.summary_label || `${res.images_analyzed || photos.length} photo(s)`;
      setMsg({
        type: res.cert_fill_blocked ? 'warning' : 'success',
        text: `Interpreted ${covLabel} as "${res.extracted.item_type_label}"${pristineExtracted ? ' and merged with Pristine metadata' : ''}.${res.cert_fill_blocked ? ' Auth photo not inspected: cert fill blocked.' : ''} Review conflicts before applying.`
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

  const toggleOverrideField = (formKey) => {
    setSelectedOverrides(prev => {
      const next = new Set(prev);
      if (next.has(formKey)) next.delete(formKey);
      else next.add(formKey);
      return next;
    });
  };

  const handleApply = (overwrite) => {
    if (!extracted || !onApplyExtracted) return;
    if (overwrite && selectedOverrides.size === 0) {
      setMsg({
        type: 'warning',
        text: 'Select specific conflict fields to override first. Verified cert numbers and OCR near-misses cannot be overwritten by AI.'
      });
      return;
    }
    const applyOpts = {
      overwrite,
      allowedOverrideFields: overwrite ? Array.from(selectedOverrides) : [],
      authPhotoInspected: extracted.coverage?.auth_photo_inspected ?? (extracted.cert_fill_blocked ? false : true),
      fieldConfidence: extracted.field_confidence || {},
      certVerified: Boolean(currentForm?.cert_verified),
      modelOutputHash: extracted.model_output_hash || '',
      coverage: extracted.coverage || null
    };
    onApplyExtracted(extracted, overwrite, applyOpts);
    setSelectedOverrides(new Set());
    setMsg({
      type: 'success',
      text: overwrite
        ? `Applied blank fills + ${applyOpts.allowedOverrideFields.length} explicitly selected override(s). Click Save Item to persist.`
        : 'Filled blank fields safely (record conflicts retained). Click Save Item to persist.'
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
          accept="image/*,.heic,.heif"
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
              Add Item Photos
            </div>
            <div className="text-[10px] text-slate-400">
              {convertingHeic
                ? 'Converting HEIC photo to JPEG...'
                : 'Drag & drop, choose files (JPG, PNG, WebP, HEIC), or Ctrl+V paste'}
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
              onClick={() => { setPhotos([]); setVisionExtracted(null); setMsg(null); }}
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
            disabled={fetchingPristine || analyzing}
            onClick={() => handleParsePristineUrl()}
            className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500/20 hover:bg-amber-500/30 disabled:opacity-50 text-amber-300 border border-amber-500/40 shrink-0 inline-flex items-center gap-1 cursor-pointer"
          >
            {fetchingPristine ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
            <span>{fetchingPristine ? 'Loading...' : 'Parse Link'}</span>
          </button>
        </div>

        {photos.length === 0 && candidateRemoteUrls.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[11px] text-slate-400">
              {candidateRemoteUrls.length} item photo URL(s) available for AI visual inspection (ink, color, signature location &amp; inscription).
            </span>
            <button
              type="button"
              disabled={analyzing || fetchingPristine}
              onClick={() => analyzeRemoteUrls(candidateRemoteUrls, extracted?.title, extracted?.category, pristineExtracted ? 'Pristine' : 'Attached')}
              className="px-3 py-1 rounded-lg text-[11px] font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 inline-flex items-center gap-1 cursor-pointer"
            >
              {analyzing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
              <span>{analyzing ? 'Reading Photos...' : `Interpret ${candidateRemoteUrls.length} Photo(s) with AI`}</span>
            </button>
          </div>
        )}

        {showPristinePaste && (
          <div className="p-2.5 rounded-lg bg-slate-900/80 border border-sky-500/25 space-y-2">
            <p className="text-[10px] text-slate-400 leading-relaxed">
              Open the Pristine lot page, press <strong className="text-slate-200">Ctrl+A, Ctrl+C</strong>, and paste below: Outpost reads the rich clipboard HTML to pull photos, Cert #, inscription, ink color, and description automatically.
            </p>
            <textarea
              rows={3}
              value={pristinePasteText}
              onPaste={handleSmartAreaPaste}
              onChange={e => {
                setPristinePasteText(e.target.value);
                setPristinePasteHtml('');
              }}
              placeholder="Paste copied Pristine Auction page (Ctrl+A, Ctrl+C) or HTML source here..."
              aria-label="Pristine Auction Smart Paste text or HTML"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-200 placeholder-slate-600 focus:outline-none focus:border-sky-500 resize-y"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => { setPristinePasteText(''); setPristinePasteHtml(''); }}
                className="px-2 py-1 rounded text-[11px] font-semibold text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                Clear Text
              </button>
              <button
                type="button"
                onClick={() => handleExtractPristinePaste()}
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
            : msg.type === 'info'
              ? 'bg-sky-950/40 text-sky-300 border-sky-800'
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
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-bold text-emerald-300">Extracted Item Interpretation</span>
              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                {extracted.item_type_label}
              </span>
              {extracted.coverage && (
                <span
                  data-testid="photo-coverage-badge"
                  className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-sky-500/15 text-sky-300 border border-sky-500/30"
                >
                  {extracted.coverage.summary_label}
                </span>
              )}
              {pristineExtracted && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                  Pristine
                </span>
              )}
              {visionExtracted && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-violet-500/15 text-violet-300 border border-violet-500/30">
                  Photo AI
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => handleApply(false)}
                className="min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded-lg text-[11px] font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 flex items-center gap-1 cursor-pointer"
              >
                <Check className="w-3 h-3" />
                <span>Fill Blank Fields{currentForm ? ` (${previewSummary.blankCount})` : ''}</span>
              </button>
              {previewSummary.conflictCount > 0 && (
                <button
                  type="button"
                  disabled={selectedOverrides.size === 0}
                  onClick={() => handleApply(true)}
                  className="min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded-lg text-[11px] font-bold text-amber-200 bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 disabled:opacity-45 flex items-center gap-1 cursor-pointer"
                >
                  <ShieldAlert className="w-3 h-3" />
                  <span>Apply Selected Overrides ({selectedOverrides.size})</span>
                </button>
              )}
            </div>
          </div>

          {extracted.coverage?.inspected_photo_types?.length > 0 && (
            <div className="text-[10px] text-slate-400">
              Inspected types: {extracted.coverage.inspected_photo_types.join(', ')}
              {extracted.coverage.auth_photo_inspected === false && (
                <span className="ml-2 text-amber-300 font-semibold">Auth sticker not inspected (cert fill blocked).</span>
              )}
            </div>
          )}

          {(conflictReport.blockedFields.length > 0 || conflictReport.conflicts.length > 0 || (conflictReport.unmeasuredFields || []).length > 0 || (fillBlankPlan?.quarantinedFields || []).length > 0) && (
            <div className="p-2 rounded-lg bg-rose-950/40 border border-rose-500/35 text-[10px] text-rose-200 space-y-1">
              <div className="font-bold flex items-center gap-1">
                <Lock className="w-3 h-3 text-rose-300 shrink-0" />
                <span>
                  {conflictReport.blockedFields.length} blocked / {conflictReport.conflicts.length} conflict(s) detected: record values win by default.
                </span>
              </div>
              {conflictReport.blockedFields.map(b => (
                <div key={`blk-${b.field}`} className="text-rose-100/90">
                  <strong>{b.field}:</strong> {b.reason}
                </div>
              ))}
              {(conflictReport.semanticFlaggedConflicts || []).map(sc => (
                <div key={`sem-${sc.field}`} className="text-amber-200">
                  <strong>{sc.field}:</strong> {(sc.semantic_flags || []).map(sf => sf.message).join(' ')}
                </div>
              ))}
              {(fillBlankPlan?.quarantinedFields || []).length > 0 && (
                <div className="space-y-0.5" data-testid="extractor-quarantined-fields">
                  <div className="font-semibold text-rose-200">
                    Quarantined for review ({fillBlankPlan.quarantinedFields.length}):
                  </div>
                  {fillBlankPlan.quarantinedFields.slice(0, 6).map((qf, idx) => (
                    <div key={`ex-qf-${qf.field}-${idx}`} className="text-rose-100/85">
                      <strong>{qf.field}</strong> [{qf.reason_code}]: {qf.message}
                    </div>
                  ))}
                </div>
              )}
              {(conflictReport.unmeasuredFields || []).map(uf => (
                <div key={`unm-${uf.field}`} className="text-slate-300">
                  <strong>Unmeasured (not saved) {uf.field}:</strong> {uf.reason}
                </div>
              ))}
            </div>
          )}

          <div className="space-y-2 text-[11px] text-slate-300">
            {previewSummary.groups.map(group => (
              <div key={group.id} className="space-y-1">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  {group.label}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {group.items.map(item => {
                    const isOverridableConflict = item.status === 'replace' && item.guardEntry?.can_override !== false;
                    const isSelectedOverride = selectedOverrides.has(item.formKey);
                    return (
                      <label
                        key={item.key}
                        title={item.guardEntry?.reason || (item.recordValue ? `Record: ${item.recordValue} vs AI: ${item.value}` : undefined)}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] max-w-full ${
                          item.status === 'blocked'
                            ? 'bg-rose-500/15 border-rose-500/45 text-rose-200'
                            : item.status === 'low_confidence'
                              ? 'bg-slate-900 border-slate-600 text-slate-400 italic'
                              : item.status === 'new'
                                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                                : item.status === 'replace'
                                  ? 'bg-amber-500/10 border-amber-500/35 text-amber-200 cursor-pointer'
                                  : 'bg-slate-800/80 border-slate-700 text-slate-400'
                        }`}
                      >
                        {isOverridableConflict && (
                          <input
                            type="checkbox"
                            checked={isSelectedOverride}
                            onChange={() => toggleOverrideField(item.formKey)}
                            className="rounded border-amber-500/60 bg-slate-950 text-amber-400 cursor-pointer"
                            aria-label={`Override ${item.label} with AI value ${item.value}`}
                          />
                        )}
                        {item.status === 'blocked' && <Lock className="w-2.5 h-2.5 text-rose-300 shrink-0" />}
                        <span className="text-slate-400 font-semibold shrink-0">{item.label}:</span>
                        <span className="truncate max-w-[180px] sm:max-w-[260px]">
                          {item.status === 'replace' || item.status === 'blocked'
                            ? `${item.recordValue || '(empty)'} -> ${item.value}`
                            : item.value}
                        </span>
                        {currentForm && item.status === 'new' && (
                          <span className="text-[9px] font-bold uppercase text-emerald-400 shrink-0">New</span>
                        )}
                        {currentForm && item.status === 'replace' && (
                          <span className="text-[9px] font-bold uppercase text-amber-400 shrink-0">Conflict</span>
                        )}
                        {item.guardEntry?.semantic_flags?.length > 0 && (
                          <span
                            data-testid={`conflict-semantic-flag-${item.formKey}`}
                            className="text-[9px] font-bold text-rose-300 bg-rose-950/70 border border-rose-500/40 rounded px-1 shrink-0"
                          >
                            {item.guardEntry.semantic_flags.map(sf => sf.code).join(', ')}
                          </span>
                        )}
                        {currentForm && item.status === 'blocked' && (
                          <span className="text-[9px] font-bold uppercase text-rose-300 shrink-0">Blocked</span>
                        )}
                        {item.status === 'low_confidence' && (
                          <span className="text-[9px] font-bold uppercase text-slate-400 shrink-0">Suggestion</span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>
            ))}

            {extracted.image_urls?.length > 0 && (
              <div className="flex items-center gap-2 pt-1 overflow-x-auto">
                <span className="text-slate-500 font-bold shrink-0">Extracted Photos ({extracted.image_urls.length}):</span>
                {extracted.image_urls.slice(0, 4).map((imgSrc, i) => (
                  <img
                    key={`${imgSrc}-${i}`}
                    src={imgSrc}
                    alt={`Extracted ${i + 1}`}
                    className="w-9 h-9 rounded object-cover border border-slate-700 shrink-0"
                  />
                ))}
              </div>
            )}
            {extracted.specs && Object.keys(extracted.specs).length > 0 && (
              <div className="text-slate-400">
                <span className="text-slate-500 font-bold">Specs: </span>
                {Object.entries(extracted.specs).slice(0, 6).map(([k, v]) => `${k}: ${v}`).join(' | ')}
              </div>
            )}
            {extracted.confidence_notes && (
              <div className="text-[10px] text-slate-400 italic">
                Note: {extracted.confidence_notes}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
