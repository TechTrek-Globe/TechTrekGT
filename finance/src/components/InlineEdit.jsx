// eslint-disable-next-line no-unused-vars -- vitest (no React plugin) uses the classic JSX runtime and needs React in scope
import React, { useState, useRef, useCallback, useEffect, useId } from 'react';
import { Pencil, Check, X, Trash2 } from 'lucide-react';
import { round2, formatSafeLabel } from '../utils/formatters';

export function resolveClearValue(type) {
  return (type === 'currency' || type === 'percent' || type === 'integer') ? 0 : '';
}

/**
 * InlineEdit - universal click-to-edit primitive.
 *
 * Props:
 *   value       - current raw numeric or string value
 *   onCommit    - called with parsed value on commit
 *   type        - 'currency' | 'integer' | 'percent' | 'text'
 *   prefix      - display prefix (e.g. '$')
 *   suffix      - display suffix (e.g. ' days')
 *   min / max   - numeric limits
 *   step        - input step
 *   displayFn   - optional override to format display text
 *   className   - extra classes on the display trigger
 *   inputClass  - extra classes on the input element
 *   dimmed      - if true, uses muted text color for display (derived/secondary fields)
 */
/**
 * @typedef {Object} InlineEditProps
 * @property {any} value
 * @property {(val: any) => void} onCommit
 * @property {'currency' | 'integer' | 'percent' | 'text'} [type]
 * @property {string} [prefix]
 * @property {string} [suffix]
 * @property {number} [min]
 * @property {number} [max]
 * @property {number | string} [step]
 * @property {(val: any) => string} [displayFn]
 * @property {string} [className]
 * @property {string} [inputClass]
 * @property {boolean} [dimmed]
 */

/**
 * @param {InlineEditProps} props
 */
export function InlineEdit({
  value,
  onCommit,
  type = 'currency',
  prefix = '',
  suffix = '',
  min,
  max,
  step,
  displayFn,
  className = '',
  inputClass = '',
  dimmed = false,
  autoStartEditing = false,
  initialConfirmingClear = false,
  onClose,
}) {
  const formatInitialDraft = useCallback(() => {
    return type === 'currency' || type === 'percent'
      ? parseFloat(value || 0).toFixed(type === 'percent' ? 3 : 2)
      : type === 'integer'
        ? String(parseInt(value || 0, 10))
        : formatSafeLabel(value, '');
  }, [value, type]);

  const [editing, setEditing] = useState(autoStartEditing);
  const [confirmingClear, setConfirmingClear] = useState(Boolean(initialConfirmingClear));
  const [draft, setDraft] = useState(() => (autoStartEditing ? formatInitialDraft() : ''));
  const inputRef = useRef(null);
  const clearDescId = useId();

  const plainFormatted = type === 'currency'
    ? `$${parseFloat(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : type === 'percent'
      ? `${parseFloat(value || 0).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 })}%`
      : type === 'integer'
        ? `${prefix}${parseInt(value || 0, 10).toLocaleString('en-US')}${suffix}`
        : `${prefix}${formatSafeLabel(value, '')}${suffix}`;

  // Format for display
  const formatted = displayFn ? displayFn(value) : plainFormatted;
  const accessibleValueText = (typeof formatted === 'string' || typeof formatted === 'number')
    ? String(formatted)
    : plainFormatted;

  const open = useCallback(() => {
    const raw = type === 'currency' || type === 'percent'
      ? parseFloat(value || 0).toFixed(type === 'percent' ? 3 : 2)
      : type === 'integer'
        ? String(parseInt(value || 0, 10))
        : formatSafeLabel(value, '');
    setConfirmingClear(false);
    setDraft(raw);
    setEditing(true);
  }, [value, type]);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.select();
    }
  }, [editing]);

  const cancel = useCallback(() => {
    setConfirmingClear(false);
    setEditing(false);
    setDraft('');
    if (onClose) onClose();
  }, [onClose]);

  const commit = useCallback(() => {
    let parsed;
    const str = String(draft ?? '').trim();
    if (type === 'currency' || type === 'percent') {
      if (str === '') {
        parsed = 0;
      } else {
        parsed = parseFloat(str);
        if (isNaN(parsed)) { cancel(); return; }
      }
      if (min !== undefined) parsed = Math.max(min, parsed);
      if (max !== undefined) parsed = Math.min(max, parsed);
      if (type === 'currency') parsed = round2(parsed);
    } else if (type === 'integer') {
      if (str === '') {
        parsed = 0;
      } else {
        parsed = parseInt(str, 10);
        if (isNaN(parsed)) { cancel(); return; }
      }
      if (min !== undefined) parsed = Math.max(min, parsed);
      if (max !== undefined) parsed = Math.min(max, parsed);
    } else {
      parsed = str;
    }
    setConfirmingClear(false);
    onCommit(parsed);
    setEditing(false);
    if (onClose) onClose();
  }, [draft, type, min, max, onCommit, cancel, onClose]);

  const handleClear = useCallback(() => {
    const clearVal = resolveClearValue(type);
    setConfirmingClear(false);
    onCommit(clearVal);
    setEditing(false);
    if (onClose) onClose();
  }, [type, onCommit, onClose]);

  const onKeyDown = useCallback((e) => {
    if (e.key === 'Enter')  { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  }, [commit, cancel]);

  if (editing) {
    return (
      <span className="inline-flex items-center gap-1">
        {(type === 'currency') && <span className="text-slate-500 text-xs">$</span>}
        <input
          ref={inputRef}
          type={type === 'text' ? 'text' : 'number'}
          step={step ?? (type === 'currency' ? '0.01' : type === 'percent' ? '0.001' : '1')}
          min={min}
          max={max}
          value={draft}
          autoFocus
          aria-label="Edit value"
          onPointerDown={e => e.stopPropagation()}
          onChange={e => { setConfirmingClear(false); setDraft(e.target.value); }}
          onKeyDown={onKeyDown}
          onBlur={commit}
          className={`bg-slate-800 border border-blue-500/70 rounded px-1.5 py-0.5 text-blue-200 text-xs font-mono text-right focus:outline-none focus:border-blue-400 w-24 ${inputClass}`}
        />
        {suffix && <span className="text-slate-500 text-xs">{suffix}</span>}
        <span id={clearDescId} className="sr-only">
          Sets this cell value to $0. Requires a second click to confirm.
        </span>
        <button
          type="button"
          onPointerDown={e => e.stopPropagation()}
          onMouseDown={e => e.preventDefault()}
          onClick={e => { e.preventDefault(); e.stopPropagation(); commit(); }}
          aria-label="Save changes"
          className="p-0.5 text-emerald-400 hover:text-emerald-300 transition-colors"
          title="Commit (Enter)"
        >
          <Check className="w-3 h-3" />
        </button>
        {!confirmingClear ? (
          <button
            key="clear-arm"
            type="button"
            data-testid="inline-edit-clear-btn"
            onPointerDown={e => e.stopPropagation()}
            onMouseDown={e => e.preventDefault()}
            onClick={e => { e.preventDefault(); e.stopPropagation(); setConfirmingClear(true); }}
            aria-label="Clear value ($0)"
            aria-describedby={clearDescId}
            className="p-0.5 text-slate-400 hover:text-rose-400 transition-colors"
            title="Clear value ($0): sets this cell to $0 (click again to confirm)"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        ) : (
          <button
            key="clear-confirm"
            type="button"
            data-testid="inline-edit-confirm-clear-btn"
            onPointerDown={e => e.stopPropagation()}
            onMouseDown={e => e.preventDefault()}
            onClick={e => { e.preventDefault(); e.stopPropagation(); handleClear(); }}
            aria-label="Confirm clear value to $0"
            aria-describedby={clearDescId}
            className="px-1.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-bold whitespace-nowrap transition-colors"
            title="Click to confirm clearing this value to $0"
          >
            Confirm clear?
          </button>
        )}
        <button
          type="button"
          onPointerDown={e => e.stopPropagation()}
          onMouseDown={e => e.preventDefault()}
          onClick={e => { e.preventDefault(); e.stopPropagation(); cancel(); }}
          aria-label="Cancel editing"
          className="p-0.5 text-slate-400 hover:text-rose-400 transition-colors"
          title="Cancel (Esc)"
        >
          <X className="w-3 h-3" />
        </button>
      </span>
    );
  }

  const hasCustomJustify = /\bjustify-(start|end|center|between|around|evenly)\b/.test(className);
  const isLeftAligned = /\bjustify-start\b/.test(className);

  return (
    <button
      type="button"
      onClick={open}
      aria-label={`Edit value, current value is ${accessibleValueText}`}
      className={`group/ie flex items-center ${hasCustomJustify ? '' : 'justify-end'} w-full hover:opacity-90 transition-opacity relative ${className}`}
      title="Click to edit"
    >
      <span className={dimmed ? 'text-slate-400 font-mono text-xs' : ''}>{formatted}</span>
      <Pencil className={`w-2.5 h-2.5 text-slate-600 opacity-0 group-hover/ie:opacity-100 group-hover/ie:text-blue-400 transition-all absolute ${isLeftAligned ? 'right-0.5' : 'left-0.5'} top-1/2 -translate-y-1/2 pointer-events-none`} />
    </button>
  );
}
