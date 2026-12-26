import React from 'react';
import { Package, Tag, Music, Copy, Check, Eye, FileCode, Sparkles, RotateCcw } from 'lucide-react';
import { computeUtf16Length } from '../../utils/platformListingRules';
import { sanitizeListingHtml } from '../../utils/ebayTemplate';

export function PlatformQuickCopyPanels({
  platform,
  curWhatnot,
  curMercari,
  curReverb,
  format,
  setFormat,
  copiedField,
  onCopy,
  onOpenAiTitleSuggestions,
  customChannelTitles = {},
  onResetCustomTitle
}) {
  if (platform === 'whatnot') {
    return (
      <div className="space-y-4">
        <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-amber-300 font-semibold">
            <Package className="w-4 h-4 text-amber-400" />
            <span>
              {curWhatnot.payload?.listing_format_recommendation || 'Live Auction / BIN'} |{' '}
              Weight Tier: {curWhatnot.payload?.shipping_profile?.estimated_packed_weight || '1-2 lbs'}
            </span>
          </div>
          <span className="text-[11px] font-mono text-slate-300">
            {curWhatnot.payload?.whatnot_category || 'Sports Memorabilia > Autographed Memorabilia'}
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Live-Show Scannable Title ({computeUtf16Length(curWhatnot.title || '')}/80 UTF-16)
            </label>
            <div className="flex items-center gap-2">
              {onOpenAiTitleSuggestions && (
                <button
                  type="button"
                  onClick={onOpenAiTitleSuggestions}
                  className="text-[11px] text-amber-300 hover:text-amber-200 flex items-center gap-1 font-semibold bg-amber-500/15 hover:bg-amber-500/25 px-2 py-0.5 rounded border border-amber-500/30 cursor-pointer"
                  title="Open Regenerate with AI (Title suggestions)"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>AI Title Ideas</span>
                </button>
              )}
              {customChannelTitles.whatnot && onResetCustomTitle && (
                <button
                  type="button"
                  onClick={() => onResetCustomTitle('whatnot')}
                  className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1 font-semibold cursor-pointer"
                  title="Reset to default Whatnot title"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onCopy(curWhatnot.title, 'wn_title')}
                className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
              >
                {copiedField === 'wn_title' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedField === 'wn_title' ? 'Copied!' : 'Copy Title'}</span>
              </button>
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-slate-200 select-all">
            {curWhatnot.title}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Plain-Text Show Notes &amp; Packaging Guarantee
            </label>
            <button
              type="button"
              onClick={() => onCopy(curWhatnot.notes, 'wn_notes')}
              className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
            >
              {copiedField === 'wn_notes' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedField === 'wn_notes' ? 'Copied!' : 'Copy Stream Notes'}</span>
            </button>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-slate-300 whitespace-pre-wrap select-all max-h-64 overflow-y-auto leading-relaxed">
            {curWhatnot.notes}
          </div>
        </div>
      </div>
    );
  }

  if (platform === 'mercari') {
    return (
      <div className="space-y-4">
        <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-amber-300 font-semibold">
            <Tag className="w-4 h-4 text-amber-400" />
            <span>
              Brand Field: {curMercari.payload?.brand || 'No Brand'} | Condition: {curMercari.payload?.condition || 'New'}
            </span>
          </div>
          <span className={`text-[11px] font-mono tabular-nums ${(curMercari.description || '').length > 1000 ? 'text-rose-400 font-bold' : 'text-emerald-300'}`}>
            Plain Text Length: {(curMercari.description || '').length}/1000 chars | Zero URLs
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Mercari Title ({computeUtf16Length(curMercari.title || '')}/80 UTF-16)
            </label>
            <div className="flex items-center gap-2">
              {onOpenAiTitleSuggestions && (
                <button
                  type="button"
                  onClick={onOpenAiTitleSuggestions}
                  className="text-[11px] text-amber-300 hover:text-amber-200 flex items-center gap-1 font-semibold bg-amber-500/15 hover:bg-amber-500/25 px-2 py-0.5 rounded border border-amber-500/30 cursor-pointer"
                  title="Open Regenerate with AI (Title suggestions)"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>AI Title Ideas</span>
                </button>
              )}
              {customChannelTitles.mercari && onResetCustomTitle && (
                <button
                  type="button"
                  onClick={() => onResetCustomTitle('mercari')}
                  className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1 font-semibold cursor-pointer"
                  title="Reset to default Mercari title"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onCopy(curMercari.title, 'mercari_title')}
                className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
              >
                {copiedField === 'mercari_title' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedField === 'mercari_title' ? 'Copied!' : 'Copy Title'}</span>
              </button>
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-slate-200 select-all">
            {curMercari.title}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Plain-Text Description + {curMercari.payload?.hashtags?.length || 0} Hashtags (Max 1000 Chars)
            </label>
            <button
              type="button"
              onClick={() => onCopy(curMercari.description, 'mercari_desc')}
              className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
            >
              {copiedField === 'mercari_desc' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedField === 'mercari_desc' ? 'Copied!' : 'Copy Description'}</span>
            </button>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-slate-300 whitespace-pre-wrap select-all max-h-64 overflow-y-auto leading-relaxed">
            {curMercari.description}
          </div>
        </div>
      </div>
    );
  }

  if (platform === 'reverb') {
    return (
      <div className="space-y-4">
        <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-amber-300 font-semibold">
            <Music className="w-4 h-4 text-amber-400" />
            <span>
              Brand: {curReverb.payload?.brand || 'Unbranded'} | Model: {curReverb.payload?.model || 'Custom Display Acoustic Guitar'}
            </span>
          </div>
          <span className="text-[11px] font-mono text-slate-300">
            Condition: {curReverb.payload?.condition || 'Mint'} | Handling: {curReverb.payload?.shipping_profile?.handling_days || 3} business days
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Reverb SEO Title ({computeUtf16Length(curReverb.title || '')}/80 UTF-16)
            </label>
            <div className="flex items-center gap-2">
              {onOpenAiTitleSuggestions && (
                <button
                  type="button"
                  onClick={onOpenAiTitleSuggestions}
                  className="text-[11px] text-amber-300 hover:text-amber-200 flex items-center gap-1 font-semibold bg-amber-500/15 hover:bg-amber-500/25 px-2 py-0.5 rounded border border-amber-500/30 cursor-pointer"
                  title="Open Regenerate with AI (Title suggestions)"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>AI Title Ideas</span>
                </button>
              )}
              {customChannelTitles.reverb && onResetCustomTitle && (
                <button
                  type="button"
                  onClick={() => onResetCustomTitle('reverb')}
                  className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1 font-semibold cursor-pointer"
                  title="Reset to default Reverb title"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onCopy(curReverb.title, 'reverb_title')}
                className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
              >
                {copiedField === 'reverb_title' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedField === 'reverb_title' ? 'Copied!' : 'Copy Title'}</span>
              </button>
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-slate-200 select-all">
            {curReverb.title}
          </div>
        </div>

        <div className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 text-[11px] text-slate-300">
          <span className="text-amber-400 font-bold uppercase tracking-wider mr-2">Shipping Profile:</span>
          {curReverb.payload?.shipping_profile?.box_dimensions_note}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-1 bg-slate-900 p-1 rounded-xl border border-slate-800">
            <button
              type="button"
              onClick={() => setFormat('html_preview')}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-all flex items-center gap-1 cursor-pointer ${
                format !== 'html_code' ? 'bg-amber-500/20 text-amber-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Eye className="w-3 h-3" /> HTML Preview
            </button>
            <button
              type="button"
              onClick={() => setFormat('html_code')}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-all flex items-center gap-1 cursor-pointer ${
                format === 'html_code' ? 'bg-amber-500/20 text-amber-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <FileCode className="w-3 h-3" /> Raw HTML
            </button>
          </div>
          <button
            type="button"
            onClick={() => onCopy(curReverb.htmlBody || '', 'reverb_html')}
            className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 transition-all flex items-center gap-1 cursor-pointer"
          >
            {copiedField === 'reverb_html' ? <Check className="w-3.5 h-3.5 text-slate-950" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copiedField === 'reverb_html' ? 'Copied!' : 'Copy Reverb HTML'}</span>
          </button>
        </div>

        {format === 'html_code' ? (
          <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-mono text-amber-300/80 whitespace-pre-wrap select-all max-h-80 overflow-y-auto">
            {curReverb.htmlBody}
          </div>
        ) : (
          <div
            className="p-4 rounded-xl bg-white text-slate-900 border border-slate-800 max-h-80 overflow-y-auto shadow-inner"
            dangerouslySetInnerHTML={{ __html: sanitizeListingHtml(curReverb.htmlBody || '') }}
          />
        )}
      </div>
    );
  }

  return null;
}
