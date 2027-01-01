import React, { useState, useMemo } from 'react';
import { Code, Eye, Image as ImageIcon, ChevronDown, ChevronRight } from 'lucide-react';
import {
  summarizeDescriptionDiff,
  buildSandboxedDescriptionSrcDoc,
  extractClientImageIdentity
} from '../../utils/auditDisplay';
import {
  normalizeAspectKeyAlias,
  normalizeAuthenticatorForSnapshot
} from '../../../functions/utils/syncSnapshot.js';

function normalizeHttps(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'https://');
  return trimmed;
}

/** Expandable text cell for long scalar values and aspect values. */
export function ExpandableText({ text, limit = 140, className = '' }) {
  const [expanded, setExpanded] = useState(false);
  const str = text === null || text === undefined || text === '' ? '(empty)' : String(text);
  const needsToggle = str.length > limit;
  const shown = needsToggle && !expanded ? `${str.slice(0, limit)}...` : str;

  return (
    <span className={className}>
      <span className="break-words whitespace-pre-wrap">{shown}</span>
      {needsToggle && (
        <button
          type="button"
          onClick={() => setExpanded(v => !v)}
          className="ml-1.5 text-[10px] font-bold text-amber-300 hover:text-amber-200 underline cursor-pointer"
        >
          {expanded ? 'Show less' : 'Expand'}
        </button>
      )}
    </span>
  );
}

/** Rendered HTML preview inside a sandboxed iframe + plain summary + raw HTML toggle. */
function DescriptionDiffView({ outpostValue, ebayValue, omittedByEbayApi = false, ebayDisplayLabel = null }) {
  const [showRaw, setShowRaw] = useState(false);
  const summary = useMemo(() => summarizeDescriptionDiff(outpostValue, ebayValue), [outpostValue, ebayValue]);
  const outpostDoc = useMemo(() => buildSandboxedDescriptionSrcDoc(outpostValue), [outpostValue]);
  const ebayDoc = useMemo(() => buildSandboxedDescriptionSrcDoc(ebayValue), [ebayValue]);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-200">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
          <span>Outpost: <strong className="font-mono text-white">{summary.outpostChars}</strong> chars</span>
          {omittedByEbayApi ? (
            <span className="text-amber-300 font-semibold">{ebayDisplayLabel || 'Not returned by eBay API'}</span>
          ) : (
            <>
              <span>eBay: <strong className="font-mono text-cyan-200">{summary.ebayChars}</strong> chars</span>
              <span>Delta: <strong className="font-mono text-amber-300">{summary.charDelta >= 0 ? `+${summary.charDelta}` : summary.charDelta}</strong></span>
              <span>Text sections changed: <strong className="font-mono text-white">{summary.changedLineCount}</strong></span>
            </>
          )}
        </div>
        <button
          type="button"
          onClick={() => setShowRaw(v => !v)}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[10px] font-bold text-slate-100 cursor-pointer"
        >
          {showRaw ? <Eye className="w-3 h-3 text-emerald-300" /> : <Code className="w-3 h-3 text-amber-300" />}
          <span>{showRaw ? 'Rendered Preview' : 'Raw HTML'}</span>
        </button>
      </div>

      {!omittedByEbayApi && (summary.onlyOutpostLines.length > 0 || summary.onlyEbayLines.length > 0) && !showRaw && (
        <div className="p-2 rounded-lg bg-slate-950/90 border border-slate-800 text-[11px] space-y-1">
          <div className="text-[10px] uppercase tracking-wider font-bold text-slate-300">Changed text lines summary</div>
          {summary.onlyOutpostLines.slice(0, 4).map((line, idx) => (
            <div key={`o-${idx}`} className="text-amber-200 break-words">- Outpost only: {line.slice(0, 140)}</div>
          ))}
          {summary.onlyEbayLines.slice(0, 4).map((line, idx) => (
            <div key={`e-${idx}`} className="text-cyan-200 break-words">+ eBay only: {line.slice(0, 140)}</div>
          ))}
        </div>
      )}

      {showRaw ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 min-w-0">
            <div className="text-[10px] font-semibold text-slate-300 uppercase mb-1">Outpost (Raw HTML)</div>
            <div className="max-h-56 overflow-y-auto font-mono text-[11px] text-slate-200">
              <ExpandableText text={outpostValue} limit={400} />
            </div>
          </div>
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 min-w-0">
            <div className="text-[10px] font-semibold text-slate-300 uppercase mb-1">eBay (Raw HTML)</div>
            <div className="max-h-56 overflow-y-auto font-mono text-[11px] text-cyan-200">
              {omittedByEbayApi ? (
                <span className="text-amber-300">{ebayDisplayLabel || 'Not returned by eBay API'}</span>
              ) : (
                <ExpandableText text={ebayValue} limit={400} />
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="rounded-lg bg-slate-950 border border-slate-800 overflow-hidden min-w-0">
            <div className="px-2 py-1 text-[10px] font-semibold text-slate-300 uppercase bg-slate-900/90 border-b border-slate-800">
              Outpost (Sandboxed Preview)
            </div>
            <iframe
              sandbox=""
              title="Outpost description preview"
              srcDoc={outpostDoc}
              className="w-full h-56 border-0 bg-slate-950"
            />
          </div>
          <div className="rounded-lg bg-slate-950 border border-slate-800 overflow-hidden min-w-0">
            <div className="px-2 py-1 text-[10px] font-semibold text-cyan-200 uppercase bg-slate-900/90 border-b border-slate-800">
              {ebayDisplayLabel ? `eBay (${ebayDisplayLabel})` : 'eBay Live (Sandboxed Preview)'}
            </div>
            {omittedByEbayApi ? (
              <div className="w-full h-56 flex items-center justify-center p-4 text-center text-xs text-amber-200 bg-slate-950">
                {ebayDisplayLabel || 'Not returned by eBay API'}. Outpost keeps your saved description untouched until you confirm a replacement preview.
              </div>
            ) : (
              <iframe
                sandbox=""
                title="eBay description preview"
                srcDoc={ebayDoc}
                className="w-full h-56 border-0 bg-slate-950"
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function PhotoThumb({ url, badge, badgeClass }) {
  const [failed, setFailed] = useState(false);
  const src = normalizeHttps(url);
  return (
    <div className="relative rounded-lg overflow-hidden bg-slate-900 border border-slate-700 aspect-square min-w-0">
      {src && !failed ? (
        <img
          src={src}
          alt={badge || 'Listing photo'}
          loading="lazy"
          onError={() => setFailed(true)}
          className="w-full h-full object-cover"
        />
      ) : (
        <div className="w-full h-full flex items-center justify-center text-slate-400">
          <ImageIcon className="w-4 h-4" />
        </div>
      )}
      {badge && (
        <span className={`absolute bottom-0.5 left-0.5 right-0.5 text-center px-1 py-0.5 rounded text-[9px] font-bold leading-none ${badgeClass}`}>
          {badge}
        </span>
      )}
    </div>
  );
}

/** Thumbnail grids with added, removed, cover-change, and reorder badges + counts. */
function PhotosDiffView({ outpostValue, ebayValue, direction = 'pull', onFixCover = null, coverSelected = false }) {
  const [showRaw, setShowRaw] = useState(false);
  const oUrls = useMemo(() => (Array.isArray(outpostValue) ? outpostValue.filter(Boolean) : []), [outpostValue]);
  const eUrls = useMemo(() => (Array.isArray(ebayValue) ? ebayValue.filter(Boolean) : []), [ebayValue]);

  const analysis = useMemo(() => {
    const oIds = oUrls.map(extractClientImageIdentity);
    const eIds = eUrls.map(extractClientImageIdentity);
    const oSet = new Set(oIds.filter(Boolean));
    const eSet = new Set(eIds.filter(Boolean));
    const addedCount = eIds.filter(id => id && !oSet.has(id)).length;
    const removedCount = oIds.filter(id => id && !eSet.has(id)).length;
    const coverChanged = (oIds[0] || null) !== (eIds[0] || null);
    const reordered = addedCount === 0 && removedCount === 0 && oIds.length === eIds.length && oIds.some((id, idx) => id !== eIds[idx]);
    return { oIds, eIds, oSet, eSet, addedCount, removedCount, coverChanged, reordered };
  }, [oUrls, eUrls]);

  const isPush = direction === 'push';
  const coverActionLabel = isPush
    ? 'Fix: push the Outpost cover to eBay'
    : 'Fix: pull the eBay cover into Outpost';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-200">
        <div className="flex flex-wrap items-center gap-1.5">
          <span>Outpost: <strong className="font-mono text-white">{oUrls.length}</strong></span>
          <span className="text-slate-400">|</span>
          <span>eBay: <strong className="font-mono text-cyan-200">{eUrls.length}</strong></span>
          {analysis.addedCount > 0 && (
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
              +{analysis.addedCount} Added
            </span>
          )}
          {analysis.removedCount > 0 && (
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-red-500/20 text-red-300 border border-red-500/30">
              -{analysis.removedCount} Removed
            </span>
          )}
          {analysis.coverChanged && (
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/30">
              Cover changed
            </span>
          )}
          {analysis.reordered && (
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-500/20 text-purple-200 border border-purple-500/30">
              Reordered only
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setShowRaw(v => !v)}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[10px] font-bold text-slate-100 cursor-pointer"
        >
          <Code className="w-3 h-3 text-amber-300" />
          <span>{showRaw ? 'Thumbnails' : 'Raw URLs'}</span>
        </button>
      </div>

      {/* Cover Mismatch resolution path inside the preview */}
      {analysis.coverChanged ? (
        <div
          className="rounded-lg bg-amber-500/10 border border-amber-500/35 p-2.5 space-y-1.5 text-[11px] text-amber-100"
          data-testid="photo-preview-cover-mismatch"
        >
          <div className="font-bold text-amber-200">Cover Mismatch: the Outpost cover differs from the live eBay cover</div>
          <div className="space-y-0.5 font-mono text-[10.5px] text-amber-100/90 break-all">
            <div>{`Outpost cover: ${analysis.oIds[0] || '(none)'}`}</div>
            <div>{`eBay cover: ${analysis.eIds[0] || '(none)'}`}</div>
            <div>{`Order: Outpost ${oUrls.length} photo(s) vs eBay ${eUrls.length} photo(s)`}</div>
          </div>
          {onFixCover ? (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onFixCover(); }}
              data-testid="photo-preview-cover-fix"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
            >
              {coverActionLabel}
            </button>
          ) : null}
          <div className="text-[10.5px] text-amber-200/90">
            {coverSelected
              ? (isPush
                ? 'Photos are selected. Applying this push makes the Outpost cover the eBay cover and clears the Cover Mismatch.'
                : 'Photos are selected. Applying this pull makes the eBay cover the Outpost cover and clears the Cover Mismatch.')
              : (isPush
                ? 'Select Photos to push the Outpost cover to eBay and clear the Cover Mismatch.'
                : 'Select Photos to pull the eBay cover into Outpost and clear the Cover Mismatch.')}
          </div>
        </div>
      ) : (analysis.oIds[0] && analysis.eIds[0]) ? (
        <div
          className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 px-2.5 py-1.5 text-[11px] text-emerald-200"
          data-testid="photo-preview-cover-matched"
        >
          Cover matches live eBay. Cover Mismatch cleared.
        </div>
      ) : null}

      {showRaw ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 font-mono text-[11px]">
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 min-w-0 space-y-1">
            <div className="text-[10px] text-slate-300 uppercase">Outpost URLs ({oUrls.length})</div>
            {oUrls.length === 0 ? <span className="text-slate-300">(none)</span> : oUrls.map((u, i) => (
              <div key={i} className="text-slate-200 break-all">{i + 1}. {u}</div>
            ))}
          </div>
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 min-w-0 space-y-1">
            <div className="text-[10px] text-cyan-200 uppercase">eBay URLs ({eUrls.length})</div>
            {eUrls.length === 0 ? <span className="text-slate-300">(none)</span> : eUrls.map((u, i) => (
              <div key={i} className="text-cyan-200 break-all">{i + 1}. {u}</div>
            ))}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 min-w-0 space-y-1.5">
            <div className="text-[10px] font-semibold text-slate-300 uppercase">Outpost ({oUrls.length})</div>
            {oUrls.length === 0 ? (
              <div className="text-[11px] text-slate-300 py-3 text-center">No photos stored</div>
            ) : (
              <div className="grid grid-cols-4 gap-1.5">
                {oUrls.map((url, idx) => {
                  const id = analysis.oIds[idx];
                  const isRemoved = id && !analysis.eSet.has(id);
                  const isCover = idx === 0;
                  const badge = isRemoved ? 'Removed' : (isCover ? (analysis.coverChanged ? 'Old Cover' : 'Cover') : null);
                  const badgeClass = isRemoved
                    ? 'bg-red-950/90 text-red-200'
                    : (analysis.coverChanged && isCover ? 'bg-amber-950/90 text-amber-200' : 'bg-slate-950/85 text-slate-200');
                  return <PhotoThumb key={`${url}-${idx}`} url={url} badge={badge} badgeClass={badgeClass} />;
                })}
              </div>
            )}
          </div>
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 min-w-0 space-y-1.5">
            <div className="text-[10px] font-semibold text-cyan-200 uppercase">eBay Live ({eUrls.length})</div>
            {eUrls.length === 0 ? (
              <div className="text-[11px] text-slate-300 py-3 text-center">No photos on eBay</div>
            ) : (
              <div className="grid grid-cols-4 gap-1.5">
                {eUrls.map((url, idx) => {
                  const id = analysis.eIds[idx];
                  const isAdded = id && !analysis.oSet.has(id);
                  const isCover = idx === 0;
                  const badge = isAdded ? 'Added' : (isCover ? (analysis.coverChanged ? 'New Cover' : 'Cover') : null);
                  const badgeClass = isAdded
                    ? 'bg-emerald-950/90 text-emerald-200'
                    : (analysis.coverChanged && isCover ? 'bg-amber-950/90 text-amber-200' : 'bg-slate-950/85 text-cyan-200');
                  return <PhotoThumb key={`${url}-${idx}`} url={url} badge={badge} badgeClass={badgeClass} />;
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Name/value aspects comparison table highlighting changed rows. */
function AspectsDiffView({ outpostValue, ebayValue, direction = 'pull', synthesizedAspects = [] }) {
  const [showAll, setShowAll] = useState(false);
  const rows = useMemo(() => {
    const oObj = outpostValue && typeof outpostValue === 'object' && !Array.isArray(outpostValue) ? outpostValue : {};
    const eObj = ebayValue && typeof ebayValue === 'object' && !Array.isArray(ebayValue) ? ebayValue : {};
    const normalizeList = (aliasKey, raw) => {
      const list = Array.isArray(raw) ? raw : [raw];
      const set = new Set();
      for (const x of list) {
        if (x === null || x === undefined) continue;
        let clean = String(x).replace(/\s+/g, ' ').trim();
        if (!clean) continue;
        if (aliasKey === 'autograph authentication') {
          clean = normalizeAuthenticatorForSnapshot(clean) || clean;
        }
        set.add(clean);
      }
      return Array.from(set).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));
    };
    const map = new Map();
    for (const [k, v] of Object.entries(oObj)) {
      const lk = normalizeAspectKeyAlias(k);
      if (!lk) continue;
      if (!map.has(lk)) map.set(lk, { label: k, outpostRaw: [], outpostNorm: new Set(), ebayRaw: [], ebayNorm: new Set() });
      const entry = map.get(lk);
      for (const item of (Array.isArray(v) ? v : [v])) {
        const clean = item == null ? '' : String(item).replace(/\s+/g, ' ').trim();
        if (clean && !entry.outpostRaw.includes(clean)) entry.outpostRaw.push(clean);
      }
      for (const n of normalizeList(lk, v)) entry.outpostNorm.add(n);
    }
    for (const [k, v] of Object.entries(eObj)) {
      const lk = normalizeAspectKeyAlias(k);
      if (!lk) continue;
      if (!map.has(lk)) map.set(lk, { label: k, outpostRaw: [], outpostNorm: new Set(), ebayRaw: [], ebayNorm: new Set() });
      const entry = map.get(lk);
      if (!entry.label || entry.label === entry.label.toLowerCase()) entry.label = k;
      for (const item of (Array.isArray(v) ? v : [v])) {
        const clean = item == null ? '' : String(item).replace(/\s+/g, ' ').trim();
        if (clean && !entry.ebayRaw.includes(clean)) entry.ebayRaw.push(clean);
      }
      for (const n of normalizeList(lk, v)) entry.ebayNorm.add(n);
    }
    return Array.from(map.values())
      .map(r => {
        const sortNorm = (s) => Array.from(s).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));
        const oNorm = sortNorm(r.outpostNorm);
        const eNorm = sortNorm(r.ebayNorm);
        return {
          label: r.label,
          outpostStr: r.outpostRaw.join(', '),
          ebayStr: r.ebayRaw.join(', '),
          changed: JSON.stringify(oNorm) !== JSON.stringify(eNorm)
        };
      })
      .sort((a, b) => (a.changed === b.changed ? a.label.localeCompare(b.label) : (a.changed ? -1 : 1)));
  }, [outpostValue, ebayValue]);

  const synthByName = useMemo(() => {
    const map = new Map();
    for (const s of (Array.isArray(synthesizedAspects) ? synthesizedAspects : [])) {
      const key = String(s?.name || '').trim().toLowerCase();
      if (key) map.set(key, s);
    }
    return map;
  }, [synthesizedAspects]);

  const countContext = useMemo(() => {
    let outpostKeys = 0;
    let ebayKeys = 0;
    let compared = 0;
    for (const r of rows) {
      const hasOutpost = Boolean(r.outpostStr);
      const hasEbay = Boolean(r.ebayStr);
      if (hasOutpost) outpostKeys += 1;
      if (hasEbay) ebayKeys += 1;
      if (hasOutpost && hasEbay) compared += 1;
    }
    return { outpostKeys, ebayKeys, compared, ebayOnly: Math.max(0, ebayKeys - compared) };
  }, [rows]);

  const synthLabelFor = (label) => {
    const synth = synthByName.get(String(label || '').trim().toLowerCase());
    if (!synth) return null;
    if (synth.treatment === 'generated_on_push') return 'Generated on push';
    if (synth.treatment === 'auto_fillable_on_pull') return 'Auto-fillable on pull';
    return direction === 'push' ? 'Generated on push' : 'Auto-fillable on pull';
  };

  const changedCount = rows.filter(r => r.changed).length;
  const visibleRows = showAll ? rows : rows.filter(r => r.changed || changedCount === 0);

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-200">
        <span>
          <strong className="text-white">{rows.length}</strong> total aspect(s),{' '}
          <strong className={changedCount > 0 ? 'text-amber-300' : 'text-emerald-300'}>{changedCount} changed</strong>
        </span>
        {rows.length > visibleRows.length || showAll ? (
          <button
            type="button"
            onClick={() => setShowAll(v => !v)}
            className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-300 hover:text-amber-200 cursor-pointer"
          >
            {showAll ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            <span>{showAll ? 'Show changed only' : `Show all ${rows.length} aspects`}</span>
          </button>
        ) : null}
      </div>
      <div
        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-200"
        data-testid="aspects-count-context"
      >
        <span>
          Outpost <strong className="font-mono text-white">{countContext.outpostKeys}</strong> vs eBay{' '}
          <strong className="font-mono text-cyan-200">{countContext.ebayKeys}</strong> aspect(s),{' '}
          <strong className="font-mono text-white">{countContext.compared} compared</strong>
        </span>
        {countContext.ebayOnly > 0 && (
          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-cyan-500/15 text-cyan-200 border border-cyan-500/30">
            {`eBay holds ${countContext.ebayOnly} extra key${countContext.ebayOnly === 1 ? '' : 's'} Outpost does not store`}
          </span>
        )}
      </div>
      <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950">
        <table className="w-full text-left text-[11px] border-collapse">
          <thead className="bg-slate-900 text-slate-200 border-b border-slate-800">
            <tr>
              <th className="py-1.5 px-2 font-semibold">Aspect</th>
              <th className="py-1.5 px-2 font-semibold">Outpost</th>
              <th className="py-1.5 px-2 font-semibold">eBay (Live)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={3} className="py-3 px-2 text-center text-slate-300">No aspects</td>
              </tr>
            ) : visibleRows.map(r => {
              const synthLabel = synthLabelFor(r.label);
              return (
              <tr key={r.label} className={r.changed ? 'bg-amber-500/10' : ''}>
                <td className="py-1.5 px-2 font-semibold text-white align-top whitespace-nowrap">
                  {r.label}
                  {r.changed && (
                    <span className="ml-1.5 px-1 py-0.5 rounded text-[9px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/30">
                      diff
                    </span>
                  )}
                  {synthLabel && (
                    <span
                      data-testid="aspect-synthesized-label"
                      className="ml-1.5 px-1 py-0.5 rounded text-[9px] font-bold bg-emerald-500/15 text-emerald-200 border border-emerald-500/30"
                    >
                      {synthLabel}
                    </span>
                  )}
                </td>
                <td className="py-1.5 px-2 text-slate-200 align-top min-w-[90px]">
                  <ExpandableText text={r.outpostStr} limit={80} />
                </td>
                <td className="py-1.5 px-2 text-cyan-200 align-top min-w-[90px]">
                  <ExpandableText text={r.ebayStr} limit={80} />
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Dispatches to the appropriate human-readable diff view for each field type. */
export function DiffFieldView({ field, outpostValue, ebayValue, omittedByEbayApi = false, ebayDisplayLabel = null, direction = 'pull', synthesizedAspects = [], onFixCover = null, coverSelected = false }) {
  if (field === 'description') {
    return (
      <DescriptionDiffView
        outpostValue={outpostValue}
        ebayValue={ebayValue}
        omittedByEbayApi={omittedByEbayApi}
        ebayDisplayLabel={ebayDisplayLabel}
      />
    );
  }
  if (field === 'image_urls') {
    return (
      <PhotosDiffView
        outpostValue={outpostValue}
        ebayValue={ebayValue}
        direction={direction}
        onFixCover={onFixCover}
        coverSelected={coverSelected}
      />
    );
  }
  if (field === 'aspects') {
    return (
      <AspectsDiffView
        outpostValue={outpostValue}
        ebayValue={ebayValue}
        direction={direction}
        synthesizedAspects={synthesizedAspects}
      />
    );
  }
  const formatScalar = (v) => {
    if (v === null || v === undefined || v === '') return '(empty)';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (field === 'current_list_price' || field === 'buyer_shipping_cost') {
      const n = Number(v);
      return Number.isFinite(n) ? `$${n.toFixed(2)}` : String(v);
    }
    if (typeof v === 'object') {
      try { return JSON.stringify(v, null, 2); } catch (_) { return String(v); }
    }
    return String(v);
  };
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
      <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 min-w-0">
        <div className="text-[10px] font-semibold text-slate-300 uppercase mb-0.5">Outpost</div>
        <div className="text-[11px] text-slate-100 font-mono">
          <ExpandableText text={formatScalar(outpostValue)} limit={160} />
        </div>
      </div>
      <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 min-w-0">
        <div className="text-[10px] font-semibold text-cyan-200 uppercase mb-0.5">eBay (Live)</div>
        <div className="text-[11px] text-cyan-200 font-mono">
          <ExpandableText text={formatScalar(ebayValue)} limit={160} />
        </div>
      </div>
    </div>
  );
}
