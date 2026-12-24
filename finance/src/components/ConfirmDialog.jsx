import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Trash2, X, Loader2 } from 'lucide-react';

/**
 * Accessible dark-mode confirmation dialog for destructive actions (P1-8).
 * Replaces native window.confirm/window.alert and guards unconfirmed deletes.
 */
export function ConfirmDialog({
  isOpen = false,
  title = 'Confirm Delete',
  message = 'Are you sure you want to proceed? This action cannot be undone.',
  itemName = '',
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  variant = 'danger',
  isBusy = false,
  onConfirm,
  onCancel
}) {
  const cancelBtnRef = useRef(null);
  const prevFocusRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    prevFocusRef.current = document.activeElement;
    if (cancelBtnRef.current && typeof cancelBtnRef.current.focus === 'function') {
      cancelBtnRef.current.focus();
    }
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !isBusy) {
        e.preventDefault();
        if (onCancel) onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (prevFocusRef.current && typeof prevFocusRef.current.focus === 'function') {
        prevFocusRef.current.focus();
      }
    };
  }, [isOpen, isBusy, onCancel]);

  if (!isOpen) return null;

  const isWarning = variant === 'warning';
  const dialog = (
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in"
      onClick={() => {
        if (!isBusy && onCancel) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-desc"
        onClick={(e) => e.stopPropagation()}
        className={`w-full max-w-md rounded-2xl bg-slate-900 border p-5 shadow-2xl text-slate-100 space-y-4 ${
          isWarning ? 'border-amber-700/70' : 'border-rose-800/70'
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className={`p-2 rounded-xl border shrink-0 ${
              isWarning
                ? 'bg-amber-500/15 border-amber-500/30 text-amber-400'
                : 'bg-rose-500/15 border-rose-500/30 text-rose-400'
            }`}>
              {isWarning ? <AlertTriangle className="w-5 h-5" /> : <Trash2 className="w-5 h-5" />}
            </div>
            <div className="space-y-1">
              <h3 id="confirm-dialog-title" className="text-sm font-bold text-white">
                {title}
              </h3>
              {itemName && (
                <p className="text-xs font-mono font-semibold text-rose-300 break-all">
                  {itemName}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onCancel && onCancel()}
            aria-label="Close confirmation dialog"
            className="p-1 text-slate-400 hover:text-slate-200 rounded-lg transition-colors disabled:opacity-40 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p id="confirm-dialog-desc" className="text-xs text-slate-300 leading-relaxed whitespace-pre-line">
          {message}
        </p>

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
          <button
            ref={cancelBtnRef}
            type="button"
            disabled={isBusy}
            onClick={() => onCancel && onCancel()}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 transition-colors disabled:opacity-50 cursor-pointer"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onConfirm && onConfirm()}
            className={`px-4 py-2 rounded-xl text-white text-xs font-bold shadow-md transition-colors disabled:opacity-50 flex items-center gap-1.5 cursor-pointer ${
              isWarning
                ? 'bg-amber-600 hover:bg-amber-500'
                : 'bg-rose-600 hover:bg-rose-500'
            }`}
          >
            {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{confirmLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(dialog, document.body);
  }
  return dialog;
}
