import React, { useState, useEffect } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

/**
 * Lightweight zero-dependency collapsible section wrapper for Item Edit Modal tabs.
 * Keeps `id`, `data-testid`, and `data-fix-anchor` on the outer wrapper so DOM
 * anchor queries and scroll targets work even before expansion.
 */
export function CollapsibleSection({
  id,
  testId,
  fixAnchor,
  title,
  icon: Icon = null,
  summary = null,
  badge = null,
  defaultOpen = true,
  forceOpen = false,
  className = '',
  bodyClassName = 'space-y-3',
  children
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen || forceOpen));

  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);

  return (
    <section
      id={id}
      data-testid={testId}
      data-fix-anchor={fixAnchor}
      data-collapsible-open={open ? 'true' : 'false'}
      className={`rounded-xl bg-slate-900/70 border border-slate-800 overflow-hidden ${className}`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-slate-800/50 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          )}
          {Icon && <Icon className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
          <span className="text-[11px] font-bold uppercase tracking-wider text-white truncate">
            {title}
          </span>
          {badge}
        </div>
        {!open && summary && (
          <span className="text-[11px] text-slate-400 truncate max-w-[60%] text-right">
            {summary}
          </span>
        )}
      </button>

      {open && (
        <div className={`px-3 pb-3 pt-2 border-t border-slate-800/70 ${bodyClassName}`}>
          {children}
        </div>
      )}
    </section>
  );
}
