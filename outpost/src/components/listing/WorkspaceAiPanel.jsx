import React, { useState, useEffect } from 'react';
import {
  Sparkles, Loader2, AlertCircle, CheckCircle2, X, ShieldCheck, Check, Eye
} from 'lucide-react';
import {
  AI_SCOPE_ORDER,
  AI_SCOPES,
  AI_SCOPE_IDS,
  getAiScopeConfig,
  getScopeEditableFieldLabels
} from '../../utils/aiScopes';
import {
  SUPPORTED_PLATFORMS,
  PLATFORM_RULES_REGISTRY,
  getPlatformRules,
  computeUtf16Length
} from '../../utils/platformListingRules';

function stripHtmlForPreview(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeOwnerAiCopy(rawMessage) {
  const msg = String(rawMessage || '').trim();
  if (!msg) return 'Could not complete the AI request. Your current listing was kept unchanged.';
  return msg
    .replace(/\(\s*HTTP\s*\d{3}\s*\)/gi, '')
    .replace(/\bHTTP\s*\d{3}:?\s*/gi, '')
    .replace(/\b(?:TITLE_VERIFIED_TOKEN_MISSING|TITLE_INVENTED_SIZE|TITLE_GENERIC_COA_FORBIDDEN|SEALED_CLAIM_WITHOUT_EVIDENCE|AUTH_TIER_IMMUTABLE)\b:?\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim() || 'Could not complete the AI request. Your current listing was kept unchanged.';
}

export function WorkspaceAiPanel({
  isOpen,
  onClose,
  selectedScope,
  onSelectScope,
  activePlatform = 'ebay',
  running = false,
  error = '',
  onDismissError,
  onRun,
  pendingProposal = null,
  currentChannelTitles = {},
  pickedChannelTitles = {},
  onApplyProposal,
  onDiscardProposal,
  onPickChannelTitle
}) {
  const [expandedHtmlFields, setExpandedHtmlFields] = useState({});
  const [titleWarningAck, setTitleWarningAck] = useState(false);

  useEffect(() => {
    setTitleWarningAck(false);
  }, [pendingProposal]);

  if (!isOpen) return null;

  const scopeConfig = getAiScopeConfig(selectedScope) || AI_SCOPES[AI_SCOPE_IDS.DESCRIPTION_ONLY];
  const activePlatformRules = getPlatformRules(activePlatform);
  const editableLabels = getScopeEditableFieldLabels(scopeConfig.id, activePlatform);

  const scopeDescription = scopeConfig.id === AI_SCOPE_IDS.FULL_OPTIMIZE
    ? `Runs full AI listing optimization for ${activePlatformRules.name} (may update channel title, description HTML/plain text${activePlatform === 'facebook' ? ', 14-day relist title, and product tags' : activePlatform === 'mercari' ? ', and hashtags' : ''}).`
    : scopeConfig.description;

  const hasProposal = Boolean(pendingProposal);
  const isTitlePicker = hasProposal && pendingProposal.scope === AI_SCOPE_IDS.TITLE_SUGGESTIONS;
  const requiresTitleAck = Boolean(
    hasProposal && (
      pendingProposal.title_token_diff?.requires_acknowledgement ||
      (Array.isArray(pendingProposal.title_token_diff?.blocking_conflicts) && pendingProposal.title_token_diff.blocking_conflicts.length > 0)
    )
  );
  const diffs = hasProposal && Array.isArray(pendingProposal.diffs) ? pendingProposal.diffs : [];
  const ignoredFields = hasProposal && Array.isArray(pendingProposal.ignored_out_of_scope_fields)
    ? pendingProposal.ignored_out_of_scope_fields
    : [];
  const clampedFields = hasProposal && Array.isArray(pendingProposal.clamped_fields)
    ? pendingProposal.clamped_fields
    : [];
  const quarantinedFields = hasProposal && Array.isArray(pendingProposal.quarantined_fields)
    ? pendingProposal.quarantined_fields
    : [];
  const guardNotes = hasProposal && Array.isArray(pendingProposal.guard_notes)
    ? pendingProposal.guard_notes
    : [];
  const rejectedCandidates = hasProposal && pendingProposal.rejected_candidates && typeof pendingProposal.rejected_candidates === 'object'
    ? pendingProposal.rejected_candidates
    : {};
  const rejectedCount = Object.values(rejectedCandidates).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);

  const orderedChannels = [
    activePlatform,
    ...SUPPORTED_PLATFORMS.filter(ch => ch !== activePlatform)
  ];

  const toggleHtmlExpand = (field) => {
    setExpandedHtmlFields(prev => ({ ...prev, [field]: !prev[field] }));
  };

  return (
    <div
      className="mx-3.5 sm:mx-6 mt-2.5 rounded-xl border border-amber-500/40 bg-slate-900/95 shadow-lg overflow-hidden shrink-0 max-h-[48dvh] flex flex-col"
      role="region"
      aria-label="Regenerate with AI"
      data-testid="workspace-ai-panel"
    >
      {/* Panel Header */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-slate-800 bg-slate-950/70 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-6 h-6 rounded-lg bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-300 shrink-0">
            <Sparkles className="w-3.5 h-3.5" />
          </div>
          <span className="text-xs font-bold text-slate-100 truncate">Regenerate with AI</span>
          <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
            <ShieldCheck className="w-3 h-3" />
            Scope Enforced
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
          aria-label="Close AI panel"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Scrollable Panel Body */}
      <div className="p-3.5 space-y-3 overflow-y-auto flex-1">
        {/* Scope Selector */}
        <div className="space-y-1.5">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Choose Scope
          </div>
          <div
            role="radiogroup"
            aria-label="AI generation scope"
            className="grid grid-cols-2 sm:grid-cols-4 gap-1.5"
          >
            {AI_SCOPE_ORDER.map(id => {
              const cfg = AI_SCOPES[id];
              const isSelected = scopeConfig.id === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={running}
                  onClick={() => onSelectScope && onSelectScope(id)}
                  className={`px-2.5 py-2 rounded-lg text-left border transition-all cursor-pointer disabled:opacity-50 ${
                    isSelected
                      ? 'bg-amber-500/20 text-amber-200 border-amber-400/60 shadow-sm'
                      : 'bg-slate-950/70 text-slate-300 border-slate-800 hover:border-slate-700 hover:text-white'
                  }`}
                >
                  <div className="text-xs font-bold leading-tight">{cfg.label}</div>
                  <div className={`text-[10px] mt-0.5 leading-snug line-clamp-2 ${isSelected ? 'text-amber-100/80' : 'text-slate-400'}`}>
                    {id === AI_SCOPE_IDS.DESCRIPTION_ONLY && 'Subheader, bullets, body'}
                    {id === AI_SCOPE_IDS.LISTING_COPY && 'Description, specs, fitment'}
                    {id === AI_SCOPE_IDS.TITLE_SUGGESTIONS && 'Per-channel titles only'}
                    {id === AI_SCOPE_IDS.FULL_OPTIMIZE && `${activePlatformRules.shortLabel} full optimize`}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Pre-Run Scope Contract Description */}
        {!hasProposal && (
          <div className="p-3 rounded-lg bg-slate-950/80 border border-slate-800 space-y-2">
            <p className="text-xs text-slate-200 leading-relaxed">{scopeDescription}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-amber-300">May update:</span>
              {editableLabels.map(label => (
                <span
                  key={label}
                  className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/30"
                >
                  {label}
                </span>
              ))}
            </div>
            <p className="text-[11px] text-slate-400">
              <span className="font-semibold text-slate-300">Untouched:</span> {scopeConfig.untouchedSummary}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-800/80">
              <span className="text-[11px] text-slate-400">
                Preview before apply: nothing changes until you click Apply, and Apply never pushes to eBay.
              </span>
              <button
                type="button"
                onClick={onRun}
                disabled={running}
                className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-950 bg-gradient-to-r from-amber-400 to-amber-300 hover:from-amber-300 hover:to-amber-200 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-md shadow-amber-500/15 cursor-pointer shrink-0"
              >
                {running ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-950" />
                    <span>{`Generating ${scopeConfig.label}...`}</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5 text-slate-950" />
                    <span>{`Run AI (${scopeConfig.label})`}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {/* Error Alert */}
        {error && (
          <div className="p-2.5 rounded-lg bg-rose-950/60 border border-rose-500/40 text-rose-200 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
            <span className="flex-1">{sanitizeOwnerAiCopy(error)}</span>
            {onDismissError && (
              <button
                type="button"
                onClick={onDismissError}
                className="text-rose-300/80 hover:text-white cursor-pointer"
                aria-label="Dismiss AI error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}

        {/* Plain-words AI Guard Notes (Tranche 3: never hard-error on guard fallback) */}
        {guardNotes.length > 0 && (
          <div
            className="p-2.5 rounded-lg bg-amber-950/50 border border-amber-500/40 text-amber-200 text-xs flex items-start gap-2"
            data-testid="workspace-ai-guard-notes"
          >
            <ShieldCheck className="w-4 h-4 shrink-0 text-amber-400 mt-0.5" />
            <div className="space-y-0.5">
              {guardNotes.map((note, idx) => (
                <div key={`gn-${idx}`}>{sanitizeOwnerAiCopy(typeof note === 'string' ? note : note?.message)}</div>
              ))}
            </div>
          </div>
        )}

        {/* Out-of-scope Ignored Notice */}
        {ignoredFields.length > 0 && (
          <div className="p-2 rounded-lg bg-sky-950/50 border border-sky-500/35 text-sky-200 text-[11px] flex items-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-sky-400" />
            <span>
              {`Scope guard ignored out-of-scope AI field(s): ${ignoredFields.join(', ')}.`}
            </span>
          </div>
        )}

        {/* eBay Field Limit Clamped Notice */}
        {clampedFields.length > 0 && (
          <div
            className="p-2 rounded-lg bg-amber-950/50 border border-amber-500/40 text-amber-200 text-[11px] flex items-start gap-2"
            data-testid="workspace-ai-clamped-notice"
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0 text-amber-400 mt-0.5" />
            <span>
              {`Clamped ${clampedFields.length} field(s) to fit eBay character limits: ${clampedFields.map(cf => `${cf.field} (${cf.original_length} -> ${cf.clamped_length}, max ${cf.limit})`).join(', ')}.`}
            </span>
          </div>
        )}

        {/* Title Token-Drop / Conflict Transparency Banner (AI-004 / AI-005) */}
        {hasProposal && pendingProposal.title_token_diff?.has_warnings && (
          <div
            className="p-2 rounded-lg bg-rose-950/50 border border-rose-500/45 text-rose-200 text-[11px] flex items-start gap-2"
            data-testid="workspace-ai-title-warning"
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-400 mt-0.5" />
            <div className="space-y-1 flex-1">
              <div className="font-bold">
                {requiresTitleAck ? 'Title Hard Warning (Acknowledgement Required):' : 'Title Review Warning:'}
              </div>
              {Array.isArray(pendingProposal.title_token_diff.dropped_tokens) && pendingProposal.title_token_diff.dropped_tokens.length > 0 && (
                <div>
                  <span className="font-semibold">Dropped tokens:</span> {pendingProposal.title_token_diff.dropped_tokens.join(', ')}
                </div>
              )}
              {pendingProposal.title_token_diff.warnings.map((w, idx) => (
                <div key={`ttw-${idx}`}>{w.message}</div>
              ))}
              {requiresTitleAck && (
                <label className="flex items-center gap-2 pt-1 text-rose-100 font-semibold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={titleWarningAck}
                    onChange={(e) => setTitleWarningAck(e.target.checked)}
                    data-testid="workspace-ai-title-ack"
                    className="rounded border-rose-400/70 bg-slate-950 text-rose-400 cursor-pointer"
                  />
                  <span>I acknowledge the signed-medium / blocking title warning and want to apply anyway.</span>
                </label>
              )}
            </div>
          </div>
        )}

        {/* Semantic Guardrails Warning Banner (AI-004) */}
        {hasProposal && Array.isArray(pendingProposal.semantic_warnings) && pendingProposal.semantic_warnings.some(w => w.severity === 'warning') && (
          <div
            className="p-2 rounded-lg bg-amber-950/50 border border-amber-500/45 text-amber-200 text-[11px] flex items-start gap-2"
            data-testid="workspace-ai-semantic-warning"
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0 text-amber-400 mt-0.5" />
            <div className="space-y-0.5">
              <div className="font-bold">Semantic Aspect Guardrail:</div>
              {pendingProposal.semantic_warnings.filter(w => w.severity === 'warning').map((w, idx) => (
                <div key={`sw-${idx}`}>{w.message}</div>
              ))}
            </div>
          </div>
        )}

        {/* Canonical Specs Auto-Correction Notice (AI-004) */}
        {hasProposal && Array.isArray(pendingProposal.specs_notices) && pendingProposal.specs_notices.length > 0 && (
          <div className="p-2 rounded-lg bg-sky-950/50 border border-sky-500/35 text-sky-200 text-[11px] flex items-start gap-2">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-sky-400 mt-0.5" />
            <span>{`Canonical specs check: ${pendingProposal.specs_notices.join(' ')}`}</span>
          </div>
        )}

        {/* AI-008 Quarantined Fields & Rejected Title Candidates */}
        {(quarantinedFields.length > 0 || rejectedCount > 0) && (
          <div
            className="p-2 rounded-lg bg-rose-950/45 border border-rose-500/40 text-rose-200 text-[11px] space-y-1"
            data-testid="workspace-ai-quarantine-notice"
          >
            <div className="font-bold flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-400" />
              <span>{`Quarantined / rejected by guardrails (${quarantinedFields.length + rejectedCount}):`}</span>
            </div>
            {quarantinedFields.map((qf, idx) => (
              <div key={`qf-${idx}`} className="text-rose-100/90">
                <span className="font-semibold">{qf.field}</span>: {sanitizeOwnerAiCopy(qf.message)}
              </div>
            ))}
            {rejectedCount > 0 && (
              <div className="text-rose-100/90">
                Filtered {rejectedCount} title suggestion(s) failing verified token, size, or COA rules.
              </div>
            )}
          </div>
        )}

        {/* Diff Preview Mode */}
        {hasProposal && !isTitlePicker && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Eye className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-xs font-bold text-slate-100">
                  {`Preview Changes (${AI_SCOPES[pendingProposal.scope]?.label || pendingProposal.scope})`}
                </span>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-slate-800 text-slate-300 border border-slate-700">
                  {`${diffs.length} field${diffs.length === 1 ? '' : 's'} changed`}
                </span>
              </div>
              <span className="text-[11px] text-slate-400">
                Nothing saves until you click Save Item. Apply never pushes to eBay.
              </span>
            </div>

            {diffs.length === 0 ? (
              <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800 text-xs text-slate-300">
                AI output matched your current workspace copy. No fields changed.
              </div>
            ) : (
              <div className="space-y-2">
                {diffs.map(diff => {
                  const isExpanded = Boolean(expandedHtmlFields[diff.field]);
                  const beforeDisplay = diff.isHtml
                    ? (diff.before ? `${stripHtmlForPreview(diff.before).slice(0, 260)}${stripHtmlForPreview(diff.before).length > 260 ? '...' : ''} (${diff.before.length} chars HTML)` : '(empty)')
                    : (diff.before || '(empty)');
                  const afterDisplay = diff.isHtml
                    ? (diff.after ? `${stripHtmlForPreview(diff.after).slice(0, 260)}${stripHtmlForPreview(diff.after).length > 260 ? '...' : ''} (${diff.after.length} chars HTML)` : '(empty)')
                    : (diff.after || '(empty)');

                  return (
                    <div
                      key={diff.field}
                      className="p-2.5 rounded-lg bg-slate-950/80 border border-slate-800 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-bold text-amber-300">{diff.label}</span>
                        {diff.isHtml && (
                          <button
                            type="button"
                            onClick={() => toggleHtmlExpand(diff.field)}
                            className="text-[10px] font-semibold text-slate-400 hover:text-slate-200 cursor-pointer"
                          >
                            {isExpanded ? 'Hide Raw HTML' : 'View Raw HTML'}
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px]">
                        <div className="p-2 rounded bg-slate-900/90 border border-slate-800">
                          <div className="text-[9px] font-bold uppercase tracking-wider text-slate-400 mb-1">Before</div>
                          <div className="text-slate-400 whitespace-pre-wrap break-words font-mono leading-relaxed">
                            {isExpanded && diff.isHtml ? (diff.before || '(empty)') : beforeDisplay}
                          </div>
                        </div>
                        <div className="p-2 rounded bg-emerald-950/35 border border-emerald-500/40">
                          <div className="text-[9px] font-bold uppercase tracking-wider text-emerald-300 mb-1">After (Proposed)</div>
                          <div className="text-emerald-100 whitespace-pre-wrap break-words font-mono leading-relaxed">
                            {isExpanded && diff.isHtml ? (diff.after || '(empty)') : afterDisplay}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={onDiscardProposal}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 cursor-pointer"
              >
                {diffs.length === 0 ? 'Close Preview' : 'Discard'}
              </button>
              {diffs.length > 0 && (
                <button
                  type="button"
                  disabled={requiresTitleAck && !titleWarningAck}
                  onClick={onApplyProposal}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 disabled:opacity-45 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-md shadow-emerald-500/15 cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{`Apply ${diffs.length} Change${diffs.length === 1 ? '' : 's'}`}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Title Suggestions Picker Mode (Never Auto-Applied) */}
        {isTitlePicker && (
          <div className="space-y-2.5">
            <div className="p-2 rounded-lg bg-amber-950/40 border border-amber-500/30 text-amber-200 text-[11px]">
              No titles are auto-applied. Pick a suggestion below to update only that channel title in your workspace draft.
            </div>

            <div className="space-y-2">
              {orderedChannels.map(ch => {
                const rule = PLATFORM_RULES_REGISTRY[ch] || { name: ch, shortLabel: ch };
                const suggestions = Array.isArray(pendingProposal.proposed?.channel_titles?.[ch])
                  ? pendingProposal.proposed.channel_titles[ch]
                  : [];
                const currentTitle = currentChannelTitles[ch] || '';
                const picked = pickedChannelTitles[ch] || '';

                return (
                  <div
                    key={ch}
                    className={`p-2.5 rounded-lg bg-slate-950/80 border space-y-2 ${
                      ch === activePlatform ? 'border-amber-500/45' : 'border-slate-800'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-slate-200">{rule.name}</span>
                        {ch === activePlatform && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">
                            Active Tab
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] font-mono text-slate-400 truncate max-w-md" title={currentTitle}>
                        {`Current: ${currentTitle || '(empty)'}`}
                      </span>
                    </div>

                    {suggestions.length === 0 ? (
                      <div className="text-[11px] text-slate-400">No valid title suggestions returned for {rule.name}.</div>
                    ) : (
                      <div className="space-y-1.5">
                        {suggestions.map(candidate => {
                          const len = computeUtf16Length(candidate);
                          const isApplied = picked === candidate;
                          return (
                            <div
                              key={`${ch}-${candidate}`}
                              className={`flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 p-2 rounded border ${
                                isApplied
                                  ? 'bg-emerald-950/35 border-emerald-500/40'
                                  : 'bg-slate-900/80 border-slate-800'
                              }`}
                            >
                              <div className="min-w-0 flex-1 flex items-center gap-2">
                                <span className="text-xs font-mono text-slate-100 break-words">{candidate}</span>
                                <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono shrink-0 border ${
                                  len > 80
                                    ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                                    : 'bg-slate-950 text-slate-300 border-slate-700'
                                }`}>
                                  {`${len}/80`}
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() => onPickChannelTitle && onPickChannelTitle(ch, candidate)}
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold shrink-0 flex items-center gap-1 cursor-pointer border transition-colors ${
                                  isApplied
                                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                                    : 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-500/35'
                                }`}
                              >
                                {isApplied && <Check className="w-3 h-3" />}
                                <span>{isApplied ? 'Applied' : `Use for ${rule.shortLabel}`}</span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={onDiscardProposal}
                className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 cursor-pointer"
              >
                {Object.keys(pickedChannelTitles || {}).length > 0 ? 'Done' : 'Discard'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
