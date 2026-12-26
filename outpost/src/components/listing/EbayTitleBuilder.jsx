import React, { useMemo } from 'react';
import { Copy, Check, RotateCcw, ShieldCheck, ShieldAlert, Sparkles, Plus } from 'lucide-react';
import {
  buildEbayTitleVariations,
  extractTitleTokenChips,
  lintEbayTitle
} from '../../utils/ebayTitleBuilder';

export function EbayTitleBuilder({
  item,
  options,
  activeTitle,
  defaultTitle,
  customTitle,
  onChangeCustomTitle,
  onCopyTitle,
  copied,
  onOpenAiTitleSuggestions
}) {
  const effectiveTitle = (customTitle !== undefined && customTitle !== null && customTitle !== '')
    ? customTitle
    : (activeTitle || defaultTitle || '');

  const variations = useMemo(() => buildEbayTitleVariations(item, options), [item, options]);
  const tokenChips = useMemo(() => extractTitleTokenChips(item, options), [item, options]);
  const lint = useMemo(() => lintEbayTitle(effectiveTitle, item, options), [effectiveTitle, item, options]);

  const budgetTone = lint.status === 'over'
    ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
    : lint.status === 'tight'
      ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
      : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';

  const handleAppendChip = (token) => {
    const cur = effectiveTitle.trim();
    if (!token) return;
    if (cur.toLowerCase().includes(token.toLowerCase())) return;
    const emojiMatch = cur.match(/^(.*?)(\s*[\u{1F300}-\u{1FAFF}\u2600-\u27BF]\uFE0F?)$/u);
    const next = emojiMatch
      ? `${emojiMatch[1].trim()} ${token}${emojiMatch[2]}`.replace(/\s+/g, ' ').trim()
      : `${cur} ${token}`.replace(/\s+/g, ' ').trim();
    onChangeCustomTitle(next);
  };

  return (
    <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            eBay SEO Title Builder
          </label>
          <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold tabular-nums border ${budgetTone}`}>
            {lint.utf16Length} / {lint.maxUtf16} UTF-16
          </span>
          <span className={`px-2 py-0.5 rounded text-[10px] font-bold flex items-center gap-1 border ${
            lint.passed
              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
              : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
          }`}>
            {lint.passed ? <ShieldCheck className="w-3 h-3" /> : <ShieldAlert className="w-3 h-3" />}
            <span>{lint.passed ? 'SEO Policy Clean' : `${lint.errors.length} Issue(s)`}</span>
          </span>
        </div>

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
          {customTitle && (
            <button
              type="button"
              onClick={() => onChangeCustomTitle('')}
              className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1 font-semibold cursor-pointer"
              title="Reset to rule-generated SEO title"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => onCopyTitle(effectiveTitle)}
            className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-emerald-400">Copied!</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Title</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Editable Live Title Input */}
      <input
        type="text"
        value={effectiveTitle}
        onChange={e => onChangeCustomTitle(e.target.value)}
        aria-label="eBay SEO title"
        className={`w-full px-3 py-2 rounded-xl bg-slate-950 border text-xs font-mono text-slate-100 focus:outline-none ${
          lint.status === 'over'
            ? 'border-rose-500/70 focus:border-rose-400'
            : 'border-slate-700 focus:border-amber-500'
        }`}
      />

      {/* Keyword Order Variation Presets */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mr-1 flex items-center gap-1">
          <Sparkles className="w-3 h-3 text-amber-400" />
          Presets:
        </span>
        {variations.map(preset => (
          <button
            key={preset.id}
            type="button"
            onClick={() => onChangeCustomTitle(preset.title)}
            title={`${preset.description} (${preset.utf16Length}/80)`}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
              effectiveTitle === preset.title
                ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700 hover:text-white'
            }`}
          >
            {preset.label} <span className="font-mono text-[10px] text-slate-400">({preset.utf16Length})</span>
          </button>
        ))}
      </div>

      {/* Clickable Keyword Token Chips */}
      {tokenChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mr-1">
            Add Token:
          </span>
          {tokenChips.map(chip => {
            const alreadyInTitle = effectiveTitle.toLowerCase().includes(chip.token.toLowerCase());
            return (
              <button
                key={`${chip.label}-${chip.token}`}
                type="button"
                disabled={alreadyInTitle}
                onClick={() => handleAppendChip(chip.token)}
                className={`px-2 py-0.5 rounded text-[10px] font-mono border inline-flex items-center gap-1 transition-colors ${
                  alreadyInTitle
                    ? 'bg-emerald-950/30 text-emerald-400/80 border-emerald-800/40 cursor-default'
                    : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-amber-500/50 hover:text-amber-300 cursor-pointer'
                }`}
              >
                {!alreadyInTitle && <Plus className="w-2.5 h-2.5 text-amber-400" />}
                <span className="text-slate-500">{chip.label}:</span>
                <span>{chip.token}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Linter Errors & Warnings */}
      {(lint.errors.length > 0 || lint.warnings.length > 0) && (
        <div className="space-y-1">
          {lint.errors.map(errMsg => (
            <div key={errMsg} className="text-[11px] text-rose-300 bg-rose-950/50 border border-rose-500/40 px-2.5 py-1 rounded-lg">
              {errMsg}
            </div>
          ))}
          {lint.warnings.map(warnMsg => (
            <div key={warnMsg} className="text-[11px] text-amber-300 bg-amber-950/40 border border-amber-500/30 px-2.5 py-1 rounded-lg">
              {warnMsg}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
