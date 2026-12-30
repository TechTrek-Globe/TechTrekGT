import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { ArrowUpDown } from 'lucide-react';
import { InventoryGridRow } from './InventoryGridRow';
import { ItemImageHoverTooltip } from './ItemImageHoverTooltip';
import { InventoryPricingTooltip } from './InventoryPricingTooltip';
import { DEFAULT_COLUMNS as USER_DEFAULT_COLUMNS } from '../../utils/userSettings';
import { computeListingReadiness } from '../../utils/listingReadiness';

export const DEFAULT_COLUMNS = USER_DEFAULT_COLUMNS.map((col) =>
  col.key === 'image' ? { ...col, ...{ key: 'image', label: '', minWidth: 44 } } : col
);

export function InventoryDataGrid({
  items = [],
  hasActiveFilters = false,
  onResetFilters,
  pagination,
  onPageChange,
  sortConfig,
  onSort,
  categoryOptions,
  platformOptions,
  deleting,
  onUpdateItem,
  onDelete,
  onOpenEditModal,
  onOpenFixTarget,
  onOpenQuickEdit,
  onOpenCopyModal,
  onOpenSaleModal,
  onOpenListingIdModal,
  onMarkSold,
  onOpenInvoiceModal,
  onUpdateItemSync,
  onVerifyCert,
  onPromptCertVerify,
  onActionError,
  selectedIds = [],
  onToggleSelectRow,
  onToggleSelectAll,
  userSettings,
  setUserSettings
}) {
  const columnVisibility = userSettings?.columnVisibility || {};
  const columnWidths = userSettings?.columnWidths || {};
  const [resizingCol, setResizingCol] = useState(null);
  const [hoverTooltip, setHoverTooltip] = useState(null);
  const tableRef = useRef(null);

  const actionsWidth = Math.max(150, columnWidths.actions || 156);
  const imageWidth = columnWidths.image || 44;
  const isImageVisible = columnVisibility.image !== false;
  const visibleColCount = DEFAULT_COLUMNS.filter(c => columnVisibility[c.key] !== false).length;

  const showTooltip = (type, item, e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setHoverTooltip({ type, item, rect });
  };

  const hideTooltip = () => {
    setHoverTooltip(null);
  };

  // Active items filter (completed sales belong strictly to the Sales Log)
  const activeItems = useMemo(() => {
    return (items || []).filter(it => it.status !== 'Sold');
  }, [items]);

  // Column resizing logic
  const handleResizeStart = useCallback((e, colKey) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = columnWidths[colKey] || DEFAULT_COLUMNS.find(c => c.key === colKey)?.minWidth || 100;
    setResizingCol({ key: colKey, startX, startWidth });
  }, [columnWidths]);

  useEffect(() => {
    if (!resizingCol) return;
    const handleMouseMove = (e) => {
      const diff = e.clientX - resizingCol.startX;
      const newWidth = Math.max(50, resizingCol.startWidth + diff);
      setUserSettings(prev => ({
        ...prev,
        columnWidths: { ...prev.columnWidths, [resizingCol.key]: newWidth }
      }));
    };
    const handleMouseUp = () => setResizingCol(null);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [resizingCol, setUserSettings]);

  return (
    <div className="flex-1 min-h-0 flex flex-col glass-panel rounded-2xl overflow-hidden border border-slate-800">
      <div className="flex-1 overflow-auto" ref={tableRef}>
        <table className="w-full text-left border-collapse text-sm whitespace-nowrap">
          <thead className="bg-slate-900/95 text-slate-400 text-xs uppercase tracking-wider sticky top-0 z-20 shadow-sm backdrop-blur-md">
            <tr>
              {DEFAULT_COLUMNS.map(({ key, label, minWidth }) => {
                if (columnVisibility[key] === false) return null;
                const width = columnWidths[key] || minWidth;
                const isStickyLeft = key === 'actions' || key === 'image' || key === 'item_name';
                const stickyLeftVal = key === 'actions'
                  ? 0
                  : key === 'image'
                    ? `${actionsWidth}px`
                    : key === 'item_name'
                      ? `${actionsWidth + (isImageVisible ? imageWidth : 0)}px`
                      : undefined;

                return (
                  <th
                    key={key}
                    style={{ 
                      width: `${width}px`, 
                      minWidth: `${minWidth}px`, 
                      maxWidth: `${width}px`,
                      left: stickyLeftVal
                    }}
                    className={`font-semibold py-[var(--row-py)] ${key === 'image' ? 'px-1' : 'px-3'} border-b border-slate-800 relative select-none text-[11px] ${
                      isStickyLeft ? 'lg:sticky bg-slate-900 shadow-r z-30' : ''
                    }`}
                  >
                    {key === 'image' ? (
                      <div className="flex items-center justify-center">
                        <span className="sr-only">Photo</span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        {key === 'actions' && onToggleSelectAll && (
                          <input
                            type="checkbox"
                            aria-label="Select all rows on page"
                            checked={activeItems.length > 0 && activeItems.every(it => selectedIds.includes(it.id))}
                            onChange={() => onToggleSelectAll(activeItems.map(it => it.id))}
                            onClick={(e) => e.stopPropagation()}
                            className="w-3.5 h-3.5 rounded border-slate-600 bg-slate-950 text-amber-500 focus:ring-0 cursor-pointer"
                          />
                        )}
                        <div
                          className="flex items-center gap-1.5 cursor-pointer hover:text-slate-200 transition-colors"
                          onClick={() => onSort && onSort(key === 'landed_floor' ? 'floor_price' : key)}
                        >
                          {label}
                          {key !== 'actions' && (
                            <ArrowUpDown className={`w-3 h-3 ${(key === 'landed_floor' ? sortConfig?.key === 'floor_price' : sortConfig?.key === key) ? 'text-amber-400' : 'text-slate-600'}`} />
                          )}
                        </div>
                      </div>
                    )}
                    {key !== 'actions' && key !== 'image' && (
                      <div
                        className="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-amber-500/50 z-40 transition-colors"
                        onMouseDown={e => handleResizeStart(e, key)}
                      />
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/40 text-slate-300">
            {activeItems.length === 0 ? (
              <tr>
                <td colSpan={visibleColCount} className="px-4 py-12 text-center text-slate-300">
                  <p className="text-sm font-semibold">No inventory items match your current filter criteria.</p>
                  <p className="text-xs text-slate-400 mt-1">Try resetting filters or adjusting search terms.</p>
                  {onResetFilters && (
                    <button
                      type="button"
                      onClick={onResetFilters}
                      className="mt-3 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 transition-colors cursor-pointer"
                    >
                      Reset Filters
                    </button>
                  )}
                </td>
              </tr>
            ) : (
              activeItems.map((item, i) => (
                <InventoryGridRow
                  key={item.id}
                  item={item}
                  index={i}
                  columnVisibility={columnVisibility}
                  columnWidths={columnWidths}
                  DEFAULT_COLUMNS={DEFAULT_COLUMNS}
                  categoryOptions={categoryOptions}
                  platformOptions={platformOptions}
                  deleting={deleting}
                  onUpdateItem={onUpdateItem}
                  onDelete={onDelete}
                  onOpenEditModal={onOpenEditModal}
                  onOpenFixTarget={onOpenFixTarget}
                  onOpenQuickEdit={onOpenQuickEdit}
                  onOpenCopyModal={onOpenCopyModal}
                  onOpenSaleModal={onOpenSaleModal}
                  onOpenListingIdModal={onOpenListingIdModal}
                  onMarkSold={onMarkSold}
                  onOpenInvoiceModal={onOpenInvoiceModal}
                  onUpdateItemSync={onUpdateItemSync}
                  onVerifyCert={onVerifyCert}
                  onPromptCertVerify={onPromptCertVerify}
                  onActionError={onActionError}
                  isSelected={selectedIds.includes(item.id)}
                  onToggleSelect={onToggleSelectRow}
                  onShowTooltip={showTooltip}
                  onHideTooltip={hideTooltip}
                />
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer */}
      {pagination && pagination.pages > 1 && (
        <div className="flex items-center justify-between px-3 py-1.5 border-t border-slate-800/40 bg-slate-950/40">
          <span className="text-[11px] text-slate-400">
            Page {pagination.page} of {pagination.pages} ({pagination.total} {pagination.total === 1 ? 'item' : 'items'})
          </span>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => onPageChange(pagination.page - 1)}
              disabled={pagination.page <= 1}
              className="px-2.5 py-1 rounded-md text-[11px] border border-slate-700 text-slate-400 hover:text-slate-200 disabled:opacity-40 transition-all cursor-pointer"
            >
              ← Prev
            </button>
            <button
              onClick={() => onPageChange(pagination.page + 1)}
              disabled={pagination.page >= pagination.pages}
              className="px-2.5 py-1 rounded-md text-[11px] border border-slate-700 text-slate-400 hover:text-slate-200 disabled:opacity-40 transition-all cursor-pointer"
            >
              Next →
            </button>
          </div>
        </div>
      )}

      {/* Floating Product Photo Tooltip (eBay or Amazon) */}
      {hoverTooltip && hoverTooltip.type === 'item_image' && (
        <ItemImageHoverTooltip
          key={hoverTooltip.item.id || hoverTooltip.item.ebay_listing_id || hoverTooltip.item.item_name}
          target={hoverTooltip.item}
          rect={hoverTooltip.rect}
        />
      )}

      {/* Unified Pricing Tooltip (List Price + Landed & Floor + Suggested) */}
      {hoverTooltip && (hoverTooltip.type === 'list' || hoverTooltip.type === 'landed_floor' || hoverTooltip.type === 'pricing_details' || hoverTooltip.type === 'suggested') && (
        <InventoryPricingTooltip item={hoverTooltip.item} rect={hoverTooltip.rect} />
      )}

      {/* Listing Readiness Breakdown Tooltip */}
      {hoverTooltip && hoverTooltip.type === 'readiness' && (() => {
        const readiness = computeListingReadiness(hoverTooltip.item);
        const rect = hoverTooltip.rect;
        const flipUp = typeof window !== 'undefined' && rect.bottom + 220 > window.innerHeight;
        const left = typeof window !== 'undefined'
          ? Math.min(Math.max(12, rect.left), window.innerWidth - 268)
          : rect.left;
        const top = flipUp ? Math.max(12, rect.top - 8) : rect.bottom + 6;
        return (
          <div
            style={{
              position: 'fixed',
              left: `${left}px`,
              top: `${top}px`,
              transform: flipUp ? 'translateY(-100%)' : 'none',
              zIndex: 9999
            }}
            className="w-64 p-3 rounded-xl bg-slate-950/95 border border-slate-700/80 shadow-2xl backdrop-blur-md pointer-events-none text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-1.5 mb-2">
              <span className="font-bold text-slate-200 uppercase tracking-wider text-[10px]">
                Listing Readiness
              </span>
              <span className={`font-mono font-black text-[11px] ${
                readiness.level === 'ready'
                  ? 'text-emerald-400'
                  : readiness.level === 'blocked'
                  ? 'text-rose-400'
                  : 'text-amber-400'
              }`}>
                {readiness.score}/{readiness.maxScore}
              </span>
            </div>
            <div className="space-y-1">
              {readiness.missing.map(msg => (
                <div key={msg} className="flex items-center gap-1.5 text-[11px] text-amber-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 flex-shrink-0" />
                  <span>{msg}</span>
                </div>
              ))}
              {readiness.passed.map(msg => (
                <div key={msg} className="flex items-center gap-1.5 text-[11px] text-emerald-400/90">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 flex-shrink-0" />
                  <span>{msg}</span>
                </div>
              ))}
            </div>
          </div>
        );
      })()}
    </div>
  );
}
