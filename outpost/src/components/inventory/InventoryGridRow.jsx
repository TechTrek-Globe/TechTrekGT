import React, { useState } from 'react';
import { Copy, DollarSign, Trash2, Pencil, Loader2, Edit3, ShoppingBag, RefreshCw, Shield, ShieldCheck, ExternalLink, CircleDollarSign, Package, Lock, Unlock } from 'lucide-react';
import { InlineEditCell } from './InlineEditCell';
import { InlineStatusSelect } from './InlineStatusSelect';
import { InlineSelectCell } from './InlineSelectCell';
import { updateItem } from '../../utils/auctionApi';
import { extractSafeAttributes, resolveItemImage, PREVIEW_CACHE } from './ItemImageHoverTooltip';
import { cleanItemDescription, cleanAthleteName } from '../../utils/spreadsheetParser';
import { LISTING_FORMATS } from '../../utils/constants';
import { fmtCurrency } from '../../utils/formulaPreview';
import { getItemFloorMetrics } from '../../utils/pricingMetrics';
import { resolveSingleSuggestedPrice } from '../../utils/listingPrice';
import { AUTHENTICATORS, getCertVerificationUrl } from '../../utils/certLookup';
import { ITEM_CONDITIONS, PREP_STATUSES, FRAMING_STATUSES, SOURCE_VENDORS } from '../../utils/itemCategories';
import { resolvePlatformSaleDefaults } from '../../utils/platformSaleDefaults';
import { computeListingReadiness } from '../../utils/listingReadiness';
import { useInventory } from '../../context/InventoryContext';
import { computeDaysOnMarket } from '../../../functions/utils/auction.js';

function ItemThumbnailCell({ item, photoStatus, onShowTooltip, onHideTooltip, onClick }) {
  const [imgError, setImgError] = useState(false);
  const attrs = extractSafeAttributes(item);
  const direct = resolveItemImage(item, attrs);
  const cacheKey = item?.id || item?.ebay_listing_id || attrs?.asin || item?.asin || item?.item_name;
  const cached = PREVIEW_CACHE?.get?.(cacheKey);
  const resolvedUrl = (!imgError && (direct?.imageUrl || cached?.imageUrl)) ? (direct?.imageUrl || cached?.imageUrl) : null;
  const isBroken = Number(photoStatus?.broken_url_count || 0) > 0;
  const isMismatch = photoStatus?.visual_status === 'mismatch_flagged';
  const dotCls = isBroken ? 'bg-rose-500 border-slate-950' : (isMismatch ? 'bg-amber-400 border-slate-950' : null);
  const dotTitle = isBroken
    ? `${photoStatus.broken_url_count} broken photo URL(s)`
    : (isMismatch ? 'Photo hologram / cert mismatch flagged' : '');

  return (
    <div
      onClick={onClick}
      onMouseEnter={(e) => onShowTooltip && onShowTooltip('item_image', item, e)}
      onMouseLeave={() => onHideTooltip && onHideTooltip()}
      title={dotTitle ? `${dotTitle} (click to inspect)` : (resolvedUrl ? 'Click to view details (hover to zoom)' : 'No image available (click to view details)')}
      className="relative w-8 h-8 rounded border border-slate-700/60 bg-slate-900/90 overflow-visible flex items-center justify-center flex-shrink-0 cursor-pointer hover:border-amber-500/60 hover:ring-1 hover:ring-amber-500/40 transition-all shadow-sm group/thumb"
    >
      <div className="w-full h-full rounded overflow-hidden flex items-center justify-center">
        {resolvedUrl ? (
          <img
            src={resolvedUrl}
            alt={item.item_name || 'Item thumbnail'}
            className="w-full h-full object-cover group-hover/thumb:scale-110 transition-transform duration-200"
            loading="lazy"
            onError={() => setImgError(true)}
          />
        ) : (
          <Package className="w-3.5 h-3.5 text-slate-600 group-hover/thumb:text-slate-400 transition-colors" />
        )}
      </div>
      {dotCls && (
        <span
          className={`absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border ${dotCls}`}
          aria-label={dotTitle}
        />
      )}
    </div>
  );
}

export function InventoryGridRow({
  item,
  index,
  columnVisibility = {},
  columnWidths = {},
  DEFAULT_COLUMNS = [],
  categoryOptions = [],
  platformOptions = [],
  deleting,
  onUpdateItem,
  onDelete,
  onOpenEditModal,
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
  isSelected = false,
  onToggleSelect,
  onShowTooltip,
  onHideTooltip
}) {
  let invCtx = null;
  try { invCtx = useInventory(); } catch (_) {}
  const [updating, setUpdating] = useState(false);
  const [editingCert, setEditingCert] = useState(false);
  const [editingInvoiceRef, setEditingInvoiceRef] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const [togglingLock, setTogglingLock] = useState(false);

  const commitInlineTitle = async () => {
    const trimmed = titleDraft.trim();
    const prevTitle = item.item_name || '';
    if (!trimmed || trimmed === prevTitle) {
      setEditingTitle(false);
      return;
    }
    setSavingTitle(true);
    if (onUpdateItem) onUpdateItem(item.id, { item_name: trimmed });
    try {
      await updateItem(item.id, { item_name: trimmed });
    } catch (err) {
      if (onUpdateItem) onUpdateItem(item.id, { item_name: prevTitle });
      setTitleDraft(prevTitle);
      if (onActionError) {
        onActionError(`Failed to update title: ${err?.message || 'Server error'}`);
      }
    } finally {
      setSavingTitle(false);
      setEditingTitle(false);
    }
  };

  const handleToggleRepriceLock = async (e) => {
    e.stopPropagation();
    if (togglingLock) return;
    const prevLocked = item.reprice_locked ? 1 : 0;
    const nextLocked = prevLocked ? 0 : 1;
    setTogglingLock(true);
    if (onUpdateItem) onUpdateItem(item.id, { reprice_locked: nextLocked });
    try {
      await updateItem(item.id, { reprice_locked: nextLocked });
    } catch (err) {
      if (onUpdateItem) onUpdateItem(item.id, { reprice_locked: prevLocked });
      if (onActionError) {
        onActionError(`Failed to update price lock: ${err?.message || 'Server error'}`);
      }
    } finally {
      setTogglingLock(false);
    }
  };

  const isEven = index % 2 === 0;
  const rowBg = isEven ? 'bg-[#0b101d]' : 'bg-[#141d30]';
  const stickyBg = isEven ? 'bg-[#0b101d]' : 'bg-[#141d30]';
  const actionsWidth = Math.max(195, columnWidths.actions || 195);
  const imageWidth = columnWidths.image || 44;
  const isImageVisible = columnVisibility.image !== false;

  // Detect if item was imported via VScout / Amazon Vine
  const isVineItem = Boolean(
    (item.invoice_ref && item.invoice_ref.startsWith('AMAZON-')) ||
    (item.notes && item.notes.includes('ASIN:')) ||
    (item.attributes && (typeof item.attributes === 'string' ? item.attributes.includes('amazon_vinescout') : item.attributes?.source === 'amazon_vinescout'))
  );

  // Compute aging in inventory - only for actively listed items (single owner computeDaysOnMarket)
  const isListed = item.status === 'Listed';
  const listedDate = isListed ? (item.date_listed || item.date_acquired || item.purchase_date || item.created_at) : null;
  const daysListed = isListed ? (computeDaysOnMarket(item) ?? 0) : 0;

  return (
    <tr className={`border-b border-slate-800/70 transition-colors group ${rowBg} hover:bg-amber-500/[0.08]`}>
      {/* 1. Actions (Sticky Left) */}
      {columnVisibility.actions !== false && (
        <td
          style={{
            width: `${actionsWidth}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'actions')?.minWidth || 100}px`,
            maxWidth: `${actionsWidth}px`
          }}
          className={`px-2 py-1.5 whitespace-nowrap overflow-hidden lg:sticky left-0 z-10 border-r border-slate-800/80 shadow-r transition-colors ${stickyBg} group-hover:bg-[#1a263d]`}
        >
          <div className="flex items-center gap-1">
            {onToggleSelect && (
              <input
                type="checkbox"
                aria-label={`Select ${item.item_name || 'item'}`}
                checked={isSelected}
                onChange={() => onToggleSelect(item.id)}
                className="w-3.5 h-3.5 rounded border-slate-600 bg-slate-950 text-amber-500 focus:ring-0 cursor-pointer flex-shrink-0"
              />
            )}
            {/* Update / Sync Item Button */}
            <button
              type="button"
              onClick={async () => {
                if (updating) return;
                setUpdating(true);
                try {
                  if (onUpdateItemSync) {
                    await onUpdateItemSync(item);
                  }
                } finally {
                  setUpdating(false);
                }
              }}
              disabled={updating}
              aria-label={item.ebay_listing_id ? `Pull from eBay listing ${item.ebay_listing_id}` : `Refresh details for ${item.item_name || 'item'}`}
              title={item.ebay_listing_id ? `Pull from eBay #${item.ebay_listing_id} (preview diff)` : 'Refresh item details'}
              className={`w-7 h-7 sm:w-6 sm:h-6 rounded flex items-center justify-center transition-all ${
                updating
                  ? 'text-cyan-400 bg-cyan-500/20 animate-pulse'
                  : 'text-slate-400 hover:text-cyan-400 hover:bg-cyan-500/15'
              }`}
            >
              {updating ? <Loader2 className="w-3.5 h-3.5 sm:w-3 sm:h-3 animate-spin text-cyan-400" /> : <RefreshCw className="w-3.5 h-3.5 sm:w-3 sm:h-3" />}
            </button>

            {/* Quick Edit & Details Button */}
            <button
              type="button"
              onClick={() => (onOpenEditModal ? onOpenEditModal(item) : (onOpenQuickEdit && onOpenQuickEdit(item)))}
              aria-label={`Edit details for ${item.item_name || 'item'}`}
              title="Open Item Details & Quick Edit"
              className="w-7 h-7 sm:w-6 sm:h-6 rounded flex items-center justify-center text-slate-400 hover:text-amber-400 hover:bg-amber-500/15 transition-all"
            >
              <Edit3 className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
            </button>

            {/* eBay Listing ID Link Button */}
            <button
              type="button"
              onClick={() => onOpenListingIdModal && onOpenListingIdModal(item)}
              aria-label={item.ebay_listing_id ? `Manage eBay listing ${item.ebay_listing_id}` : `Link ${item.item_name || 'item'} to active eBay listing`}
              title={item.ebay_listing_id ? `Linked to eBay #${item.ebay_listing_id} (click to view / edit)` : 'Link to active eBay listing'}
              className={`w-7 h-7 sm:w-6 sm:h-6 rounded flex items-center justify-center transition-all ${
                item.ebay_listing_id
                  ? 'text-emerald-400 bg-emerald-500/15 border border-emerald-500/30 shadow-sm'
                  : 'text-slate-400 hover:text-amber-400 hover:bg-slate-800/80'
              }`}
            >
              <ShoppingBag className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
            </button>

            {/* Listing Tab Button */}
            <button
              type="button"
              onClick={() => onOpenCopyModal && onOpenCopyModal(item)}
              aria-label={`Open Listing tab for ${item.item_name || 'item'}`}
              title={
                item.fb_channel_status
                  ? `Facebook: ${item.fb_channel_status.replace(/_/g, ' ')} (click to open Listing tab)`
                  : 'Open Listing tab'
              }
              className={`w-7 h-7 sm:w-6 sm:h-6 rounded flex items-center justify-center transition-all relative ${
                item.fb_channel_status === 'needs_delist'
                  ? 'text-amber-300 bg-amber-500/20 border border-amber-500/40'
                  : item.fb_channel_status === 'active' || item.fb_channel_status === 'pending_pickup'
                    ? 'text-sky-300 bg-sky-500/15 border border-sky-500/35'
                    : 'text-slate-400 hover:text-amber-400 hover:bg-slate-800/80'
              }`}
            >
              <Copy className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
              {item.fb_channel_status && (
                <span
                  aria-hidden="true"
                  className={`absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full ${
                    item.fb_channel_status === 'needs_delist'
                      ? 'bg-amber-400'
                      : item.fb_channel_status === 'sold'
                        ? 'bg-purple-400'
                        : item.fb_channel_status === 'ended'
                          ? 'bg-slate-500'
                          : 'bg-sky-400'
                  }`}
                />
              )}
            </button>

            {/* Log Sale Button */}
            {item.status !== 'Sold' && (
              <button
                type="button"
                onClick={() => onOpenSaleModal && onOpenSaleModal(item)}
                aria-label={`Record sale for ${item.item_name || 'item'}`}
                title="Record sale"
                className="w-7 h-7 sm:w-6 sm:h-6 rounded flex items-center justify-center text-slate-400 hover:text-emerald-400 hover:bg-slate-800/80 transition-all"
              >
                <DollarSign className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
              </button>
            )}

            {/* Delete Item Button */}
            <button
              type="button"
              onClick={() => onDelete && onDelete(item.id)}
              disabled={deleting === item.id || item.status === 'Sold'}
              aria-label={item.status === 'Sold' ? `Cannot delete sold item ${item.item_name || ''}` : `Delete ${item.item_name || 'item'}`}
              title={item.status === 'Sold' ? 'Cannot delete a sold item' : 'Delete item'}
              className="w-7 h-7 sm:w-6 sm:h-6 rounded flex items-center justify-center text-slate-400 hover:text-red-400 hover:bg-slate-800/80 transition-all disabled:opacity-20 disabled:cursor-not-allowed"
            >
              {deleting === item.id ? <Loader2 className="w-3.5 h-3.5 sm:w-3 sm:h-3 animate-spin" /> : <Trash2 className="w-3.5 h-3.5 sm:w-3 sm:h-3" />}
            </button>

            {/* Pricing & Profit Breakdown Hover Icon */}
            <button
              type="button"
              onMouseEnter={(e) => onShowTooltip && onShowTooltip('pricing_details', item, e)}
              onMouseLeave={onHideTooltip}
              onClick={() => onOpenEditModal && onOpenEditModal(item)}
              aria-label="Pricing & cost breakdown"
              className="w-7 h-7 sm:w-6 sm:h-6 rounded flex items-center justify-center text-amber-400 hover:text-amber-300 hover:bg-amber-500/20 border border-amber-500/25 shadow-sm transition-all cursor-help"
            >
              <CircleDollarSign className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
            </button>
          </div>
        </td>
      )}

      {/* 2. Item Photo / Thumbnail (Sticky Left between Actions and Item Name) */}
      {isImageVisible && (
        <td
          style={{
            width: `${imageWidth}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'image')?.minWidth || 44}px`,
            maxWidth: `${imageWidth}px`,
            left: `${actionsWidth}px`
          }}
          className={`px-1 py-1 whitespace-nowrap overflow-hidden lg:sticky z-10 border-r border-slate-800/80 shadow-r transition-colors ${stickyBg} group-hover:bg-[#1a263d]`}
        >
          <div className="flex items-center justify-center">
            <ItemThumbnailCell
              item={item}
              photoStatus={invCtx?.photoSummaryByItem?.[item.id] || null}
              onShowTooltip={onShowTooltip}
              onHideTooltip={onHideTooltip}
              onClick={() => onOpenEditModal ? onOpenEditModal(item) : (onOpenQuickEdit && onOpenQuickEdit(item))}
            />
          </div>
        </td>
      )}

      {/* 3. Item Name & Description (Sticky Left next to Thumbnail) */}
      {columnVisibility.item_name !== false && (
        <td
          style={{
            width: `${columnWidths.item_name || 220}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'item_name')?.minWidth || 160}px`,
            maxWidth: `${columnWidths.item_name || 220}px`,
            left: `${actionsWidth + (isImageVisible ? imageWidth : 0)}px`
          }}
          className={`px-3 py-1.5 border-r border-slate-800/60 transition-colors overflow-hidden text-xs lg:sticky z-10 ${stickyBg} group-hover:bg-[#1a263d] shadow-r cursor-pointer`}
          onClick={() => { if (!editingTitle && onOpenEditModal) onOpenEditModal(item); }}
          title={editingTitle ? undefined : 'Click to view & edit full item details'}
        >
          {editingTitle ? (
            <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
              <input
                type="text"
                autoFocus
                value={titleDraft}
                disabled={savingTitle}
                onChange={e => setTitleDraft(e.target.value)}
                onBlur={commitInlineTitle}
                onKeyDown={e => {
                  if (e.key === 'Enter') { e.preventDefault(); commitInlineTitle(); }
                  else if (e.key === 'Escape') { e.preventDefault(); setEditingTitle(false); }
                }}
                aria-label="Edit item title inline"
                className="w-full bg-slate-900 border border-amber-500 rounded px-1.5 py-0.5 text-xs text-white outline-none"
              />
              {savingTitle && <Loader2 className="w-3 h-3 animate-spin text-amber-400 flex-shrink-0" />}
            </div>
          ) : (
            <div className="group/name flex items-center justify-between gap-1.5 hover:bg-slate-800/60 rounded px-1 -mx-1 py-0.5 transition-colors">
              <div className="flex items-center gap-1.5 truncate">
                {isVineItem && (
                  <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-teal-500/20 text-teal-300 border border-teal-500/40 flex-shrink-0 tracking-wide" title="Imported from VScout">
                    VScout
                  </span>
                )}
                <span className="text-slate-200 font-medium group-hover/name:text-amber-400 group-hover/name:underline transition-colors truncate text-xs">
                  {cleanItemDescription(item.item_name, item.athlete_person, item.authenticator)}
                </span>
              </div>
              <button
                type="button"
                onClick={e => {
                  e.stopPropagation();
                  setTitleDraft(item.item_name || '');
                  setEditingTitle(true);
                }}
                title="Edit title inline"
                aria-label="Edit title inline"
                className="p-0.5 rounded hover:bg-amber-500/20 text-slate-500 hover:text-amber-400 transition-colors opacity-70 lg:opacity-0 lg:group-hover/name:opacity-100 flex-shrink-0 cursor-pointer"
              >
                <Pencil className="w-2.5 h-2.5" />
              </button>
            </div>
          )}
          {item.athlete_person && (
            <p className="text-slate-400 text-[10px] pointer-events-none truncate leading-none mt-0.5 font-medium">{cleanAthleteName(item.athlete_person)}</p>
          )}
          {Array.isArray(item.bundle_children) && item.bundle_children.length > 0 && (
            <span className="inline-flex items-center gap-1 mt-1 px-1.5 py-0.2 rounded text-[9px] font-bold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
              Bundle ({item.bundle_children.length + 1})
            </span>
          )}
          {item.bundle_parent && (
            <span className="inline-flex items-center gap-1 mt-1 px-1.5 py-0.2 rounded text-[9px] font-semibold bg-slate-800 text-cyan-300 border border-cyan-500/30 truncate max-w-full" title={`Tied to ${item.bundle_parent.item_name}`}>
              Tied -&gt; {item.bundle_parent.item_name}
            </span>
          )}
        </td>
      )}

      {/* 4. Status */}
      {columnVisibility.status !== false && (
        <td
          style={{
            width: `${columnWidths.status || 120}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'status')?.minWidth || 100}px`,
            maxWidth: `${columnWidths.status || 120}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-visible text-xs relative"
        >
          <InlineStatusSelect
            itemId={item.id}
            current={item.status}
            item={item}
            onUpdated={onUpdateItem}
            onMarkSold={onMarkSold}
          />
          {item.prep_status && item.prep_status !== 'Ready' && (
            <div className="mt-1">
              <span
                className="inline-block px-1.5 py-0.2 rounded text-[9px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30 tracking-wide"
                title={`Prep Workflow: ${item.prep_status}`}
              >
                {item.prep_status}
              </span>
            </div>
          )}
          {!['Sold', 'Kept for Self', 'Returned'].includes(item.status) && (() => {
            const readiness = computeListingReadiness(item);
            const compInfo = invCtx?.completenessMap?.[item.id] || null;
            return (
              <div className="mt-1 flex items-center gap-1 flex-wrap">
                <span
                  onMouseEnter={(e) => onShowTooltip && onShowTooltip('readiness', item, e)}
                  onMouseLeave={onHideTooltip}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-mono font-bold border cursor-help ${
                    readiness.level === 'ready'
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                      : readiness.level === 'blocked'
                      ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                      : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                  }`}
                >
                  {readiness.level === 'ready' ? 'Ready' : readiness.level === 'blocked' ? 'Block' : 'Prep'} {readiness.score}/{readiness.maxScore}
                </span>
                {compInfo && (
                  <span
                    title={`Listing completeness: ${compInfo.score}/100 (${compInfo.grade})${compInfo.excluded_note ? ` | ${compInfo.excluded_note}` : ''}${compInfo.position && compInfo.position !== 'insufficient_data' ? ` | Market: ${compInfo.position.replace(/_/g, ' ')}` : ''}`}
                    className={`inline-flex items-center px-1.5 py-0.2 rounded text-[10px] font-mono font-bold border ${
                      compInfo.score >= 90
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : compInfo.score >= 75
                        ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                        : compInfo.score >= 60
                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                        : 'bg-red-500/15 text-red-300 border-red-500/30'
                    }`}
                  >
                    Q:{compInfo.score}
                  </span>
                )}
              </div>
            );
          })()}
          {isListed && daysListed > 0 && (
            <div className="flex items-center gap-1 mt-1">
              <span
                className={`px-1.5 py-0.2 rounded text-[9.5px] font-mono font-bold border tracking-wide ${
                  daysListed > 90
                    ? 'bg-red-500/15 text-red-300 border-red-500/30'
                    : daysListed > 60
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    : daysListed > 30
                    ? 'bg-blue-500/15 text-blue-300 border-blue-500/30'
                    : 'bg-slate-800 text-slate-400 border-slate-700'
                }`}
                title={`Listed: ${item.date_listed ? item.date_listed.slice(0, 10) : (listedDate ? listedDate.slice(0, 10) : '')} (${daysListed} days on market)`}
              >
                {daysListed}d
              </span>
              <button
                type="button"
                disabled={togglingLock}
                onClick={handleToggleRepriceLock}
                className={`p-0.5 rounded transition-colors cursor-pointer disabled:opacity-50 ${
                  item.reprice_locked
                    ? 'text-amber-400 hover:text-amber-300 bg-amber-500/10'
                    : 'text-slate-600 hover:text-slate-400'
                }`}
                title={item.reprice_locked ? 'Price locked against automated markdowns (click to unlock)' : 'Click to lock price against repricing'}
              >
                {togglingLock ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : (item.reprice_locked ? <Lock className="w-2.5 h-2.5" /> : <Unlock className="w-2.5 h-2.5" />)}
              </button>
            </div>
          )}
        </td>
      )}

      {/* 5. Current List Price */}
      {columnVisibility.current_list_price !== false && (
        <td
          style={{
            width: `${columnWidths.current_list_price || 110}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'current_list_price')?.minWidth || 95}px`,
            maxWidth: `${columnWidths.current_list_price || 110}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs font-mono font-bold"
        >
          {item.bundle_parent_id ? (
            <span
              className="text-[11px] font-semibold text-cyan-400/80"
              title={`Priced on lead listing: ${item.bundle_parent?.item_name || 'Lead'}`}
            >
              In Bundle
            </span>
          ) : (
            <InlineEditCell
              value={item.current_list_price}
              itemId={item.id}
              field="current_list_price"
              type="number"
              prefix="$"
              className="text-amber-300 font-bold"
              onUpdated={onUpdateItem}
            />
          )}
        </td>
      )}

      {/* 5b. Landed & Floor */}
      {columnVisibility.landed_floor !== false && (
        <td
          style={{
            width: `${columnWidths.landed_floor || 150}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'landed_floor')?.minWidth || 130}px`,
            maxWidth: `${columnWidths.landed_floor || 150}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs font-mono"
        >
          {(() => {
            const isTiedChild = Boolean(item.bundle_parent_id);
            const floorMetrics = getItemFloorMetrics(item);
            const listVal = floorMetrics.listPrice;
            const floorVal = floorMetrics.breakEvenFloor;
            const landedVal = floorMetrics.landedCost;
            if (isTiedChild) {
              return (
                <div className="flex flex-col leading-tight min-w-0">
                  <span className="text-[10px] text-slate-400 truncate">
                    Landed {landedVal > 0 ? fmtCurrency(landedVal) : '--'}
                  </span>
                  <span
                    className="text-[10px] text-cyan-400/80 truncate"
                    title={`Shipping & floor calculated on lead listing: ${item.bundle_parent?.item_name || 'Lead'}`}
                  >
                    Floor: In Lead
                  </span>
                </div>
              );
            }
            let badge = null;
            if (listVal > 0 && floorVal > 0) {
              if (listVal < floorVal) {
                badge = { text: 'Below floor', cls: 'bg-red-500/15 text-red-300 border-red-500/30' };
              } else if (listVal <= floorVal * 1.05) {
                badge = { text: 'At floor', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' };
              }
            }
            return (
              <div className="flex items-center gap-2">
                <div className="flex flex-col leading-tight min-w-0">
                  <span className="text-[10px] text-slate-500 truncate">
                    Landed {landedVal > 0 ? fmtCurrency(landedVal) : '--'}
                  </span>
                  <div className="flex items-center gap-1 text-cyan-400 font-semibold">
                    <span className="text-[10px] text-slate-500 font-normal">Floor</span>
                    <InlineEditCell
                      value={floorVal}
                      itemId={item.id}
                      field="floor_price"
                      type="number"
                      prefix="$"
                      className="text-cyan-400 font-semibold"
                      onUpdated={onUpdateItem}
                    />
                  </div>
                </div>
                {badge && (
                  badge.text === 'Below floor' ? (
                    <a
                      href={`/outpost/attention?rule=price_below_floor&item_id=${encodeURIComponent(item.id)}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        window.history.pushState({}, '', `/outpost/attention?rule=price_below_floor&item_id=${encodeURIComponent(item.id)}`);
                        window.dispatchEvent(new PopStateEvent('popstate'));
                      }}
                      className={`px-1.5 py-0.5 rounded border text-[9px] font-bold flex-shrink-0 hover:bg-red-500/25 ${badge.cls}`}
                      title="Open in Attention Queue"
                    >
                      {badge.text}
                    </a>
                  ) : (
                    <span className={`px-1.5 py-0.5 rounded border text-[9px] font-bold flex-shrink-0 ${badge.cls}`}>
                      {badge.text}
                    </span>
                  )
                )}
              </div>
            );
          })()}
        </td>
      )}
      {/* 10. Stored Target List (canonical single Suggested resolver tooltip) */}
      {columnVisibility.suggested_list_price !== false && (() => {
        const rowSuggested = resolveSingleSuggestedPrice({
          compsRecommended: item?.recommended_list_price,
          storedSuggestedPrice: item?.suggested_list_price,
          activeCount: item?.active_comp_count,
          soldCount: item?.sold_comp_count,
          landedMedian: item?.landed_median
        });
        return (
        <td
          style={{
            width: `${columnWidths.suggested_list_price || 110}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'suggested_list_price')?.minWidth || 95}px`,
            maxWidth: `${columnWidths.suggested_list_price || 110}px`
          }}
          title={rowSuggested.basis}
          onMouseEnter={(e) => onShowTooltip && onShowTooltip('suggested', item, e)}
          onMouseLeave={onHideTooltip}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs font-mono cursor-help"
        >
          <InlineEditCell
            value={rowSuggested.price > 0 ? rowSuggested.price : item.suggested_list_price}
            itemId={item.id}
            field="suggested_list_price"
            type="number"
            prefix="$"
            className="text-blue-400"
            onUpdated={onUpdateItem}
          />
        </td>
        );
      })()}

      {/* 11. Listing Format */}
      {columnVisibility.listing_format !== false && (
        <td
          style={{
            width: `${columnWidths.listing_format || 110}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'listing_format')?.minWidth || 90}px`,
            maxWidth: `${columnWidths.listing_format || 110}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineSelectCell
            value={item.listing_format}
            itemId={item.id}
            field="listing_format"
            options={LISTING_FORMATS}
            placeholder="-- Format --"
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 12. Athlete / Signer */}
      {columnVisibility.athlete_person !== false && (
        <td
          style={{
            width: `${columnWidths.athlete_person || 140}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'athlete_person')?.minWidth || 110}px`,
            maxWidth: `${columnWidths.athlete_person || 140}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineEditCell
            value={item.athlete_person}
            itemId={item.id}
            field="athlete_person"
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 12. Category */}
      {columnVisibility.category !== false && (
        <td
          style={{
            width: `${columnWidths.category || 120}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'category')?.minWidth || 100}px`,
            maxWidth: `${columnWidths.category || 120}px`
          }}
          className="px-3 py-1.5 text-slate-400 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineSelectCell
            value={item.category}
            itemId={item.id}
            field="category"
            options={categoryOptions}
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 13. Authenticator */}
      {columnVisibility.authenticator !== false && (
        <td
          style={{
            width: `${columnWidths.authenticator || 120}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'authenticator')?.minWidth || 100}px`,
            maxWidth: `${columnWidths.authenticator || 120}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineSelectCell
            value={item.authenticator ? item.authenticator.replace(/#.*$/, '').trim() : ''}
            itemId={item.id}
            field="authenticator"
            options={AUTHENTICATORS.map(a => a.id)}
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 14. Cert # */}
      {columnVisibility.cert_number !== false && (
        <td
          style={{
            width: `${columnWidths.cert_number || 110}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'cert_number')?.minWidth || 90}px`,
            maxWidth: `${columnWidths.cert_number || 110}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs font-mono"
        >
          {(() => {
            if (editingCert) {
              return (
                <InlineEditCell
                  value={item.cert_number}
                  itemId={item.id}
                  field="cert_number"
                  onUpdated={(id, patch) => {
                    setEditingCert(false);
                    if (onUpdateItem) onUpdateItem(id, patch);
                  }}
                />
              );
            }

            if (!item.cert_number) {
              return (
                <InlineEditCell
                  value={item.cert_number}
                  itemId={item.id}
                  field="cert_number"
                  placeholder="-- Cert --"
                  onUpdated={onUpdateItem}
                />
              );
            }

            const certUrl = item.cert_verification_url || getCertVerificationUrl(item.authenticator, item.cert_number);
            const isCertVerified = Boolean(
              item.cert_verified ||
              (item.attributes && (typeof item.attributes === 'string' ? item.attributes.includes('"cert_verified":true') : item.attributes?.cert_verified))
            );

            return (
              <div className="group/cert flex items-center justify-between gap-1 w-full">
                <div className="flex items-center gap-1 min-w-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onVerifyCert) {
                        onVerifyCert(item, !isCertVerified);
                      }
                    }}
                    className="p-0.5 rounded hover:bg-slate-800 transition-colors flex-shrink-0 cursor-pointer"
                    title={isCertVerified
                      ? `Verified Certificate: ${item.authenticator || ''} #${item.cert_number} (Click to unverify / mark not found)`
                      : `Unverified Certificate (Click to mark verified)`
                    }
                  >
                    {isCertVerified ? (
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 hover:text-rose-400 transition-colors" />
                    ) : (
                      <Shield className="w-3.5 h-3.5 text-slate-500 hover:text-emerald-400 transition-colors" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (certUrl) {
                        window.open(certUrl, '_blank', 'noopener,noreferrer');
                      }
                      if (onPromptCertVerify) {
                        onPromptCertVerify(item, certUrl);
                      }
                    }}
                    className={`cursor-pointer flex items-center gap-1 min-w-0 hover:underline transition-colors text-left text-xs ${
                      isCertVerified ? 'text-emerald-300 hover:text-emerald-200 font-bold' : 'text-cyan-300 hover:text-cyan-200'
                    }`}
                    title={isCertVerified
                      ? `Verified Certificate: ${item.authenticator || ''} #${item.cert_number} (Click to open verification site)`
                      : `Click to open official certificate verification in new tab (${item.authenticator || 'Database'})`
                    }
                  >
                    <span className="truncate">{item.cert_number}</span>
                    <ExternalLink className="w-2.5 h-2.5 flex-shrink-0 text-slate-500 group-hover/cert:text-cyan-400" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingCert(true)}
                  className="opacity-70 lg:opacity-0 lg:group-hover/cert:opacity-100 p-0.5 text-slate-500 hover:text-amber-400 rounded transition-opacity flex-shrink-0"
                  title="Edit cert number"
                >
                  <Pencil className="w-2.5 h-2.5" />
                </button>
              </div>
            );
          })()}
        </td>
      )}

      {/* 14a. Color */}
      {columnVisibility.color !== false && (
        <td
          style={{
            width: `${columnWidths.color || 105}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'color')?.minWidth || 85}px`,
            maxWidth: `${columnWidths.color || 105}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineEditCell
            value={item.color}
            itemId={item.id}
            field="color"
            placeholder="-- Color --"
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 14b. Condition */}
      {columnVisibility.item_condition !== false && (
        <td
          style={{
            width: `${columnWidths.item_condition || 115}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'item_condition')?.minWidth || 95}px`,
            maxWidth: `${columnWidths.item_condition || 115}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineSelectCell
            value={item.item_condition}
            itemId={item.id}
            field="item_condition"
            options={ITEM_CONDITIONS}
            placeholder="-- Cond --"
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 14c. Prep Status */}
      {columnVisibility.prep_status !== false && (
        <td
          style={{
            width: `${columnWidths.prep_status || 125}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'prep_status')?.minWidth || 105}px`,
            maxWidth: `${columnWidths.prep_status || 125}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineSelectCell
            value={item.prep_status || 'Ready'}
            itemId={item.id}
            field="prep_status"
            options={PREP_STATUSES}
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 14d. Framing / Display */}
      {columnVisibility.framing_status !== false && (
        <td
          style={{
            width: `${columnWidths.framing_status || 125}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'framing_status')?.minWidth || 105}px`,
            maxWidth: `${columnWidths.framing_status || 125}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineSelectCell
            value={item.framing_status}
            itemId={item.id}
            field="framing_status"
            options={FRAMING_STATUSES}
            placeholder="-- Display --"
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 14e. Storage Bin */}
      {columnVisibility.storage_location !== false && (
        <td
          style={{
            width: `${columnWidths.storage_location || 110}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'storage_location')?.minWidth || 90}px`,
            maxWidth: `${columnWidths.storage_location || 110}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs font-mono"
        >
          <InlineEditCell
            value={item.storage_location}
            itemId={item.id}
            field="storage_location"
            placeholder="-- Bin --"
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 14f. Source Vendor */}
      {columnVisibility.source_vendor !== false && (
        <td
          style={{
            width: `${columnWidths.source_vendor || 130}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'source_vendor')?.minWidth || 105}px`,
            maxWidth: `${columnWidths.source_vendor || 130}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineSelectCell
            value={item.source_vendor}
            itemId={item.id}
            field="source_vendor"
            options={SOURCE_VENDORS}
            placeholder="-- Source --"
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 15. Platform */}
      {columnVisibility.platform !== false && (
        <td
          style={{
            width: `${columnWidths.platform || 110}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'platform')?.minWidth || 90}px`,
            maxWidth: `${columnWidths.platform || 110}px`
          }}
          className="px-3 py-1.5 text-slate-400 whitespace-nowrap overflow-hidden text-xs"
        >
          <InlineSelectCell
            value={item.platform}
            itemId={item.id}
            field="platform"
            options={platformOptions}
            buildPatch={(newPlat) => {
              if (!newPlat) return { platform: null };
              const resolved = resolvePlatformSaleDefaults(newPlat, [], item);
              return {
                platform: newPlat,
                platform_fee_pct: resolved.feePctFraction,
                platform_flat_fee: Number(resolved.platformFlatFee),
                ...(resolved.isLocal ? {
                  buyer_shipping_cost: 0,
                  ebay_promoted_rate: null
                } : {})
              };
            }}
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 16. Quantity */}
      {columnVisibility.quantity !== false && (
        <td
          style={{
            width: `${columnWidths.quantity || 80}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'quantity')?.minWidth || 60}px`,
            maxWidth: `${columnWidths.quantity || 80}px`
          }}
          className="px-3 py-1.5 whitespace-nowrap overflow-hidden text-xs font-mono text-center"
        >
          <InlineEditCell
            value={item.quantity ?? 1}
            itemId={item.id}
            field="quantity"
            type="number"
            isInteger={true}
            onUpdated={onUpdateItem}
          />
        </td>
      )}

      {/* 17. Invoice Ref */}
      {columnVisibility.invoice_ref !== false && (
        <td
          style={{
            width: `${columnWidths.invoice_ref || 100}px`,
            minWidth: `${DEFAULT_COLUMNS.find(c => c.key === 'invoice_ref')?.minWidth || 80}px`,
            maxWidth: `${columnWidths.invoice_ref || 100}px`
          }}
          className="px-3 py-1.5 text-slate-500 whitespace-nowrap overflow-hidden text-xs"
        >
          {(() => {
            if (editingInvoiceRef) {
              return (
                <InlineEditCell
                  value={item.invoice_ref}
                  itemId={item.id}
                  field="invoice_ref"
                  onUpdated={(id, patch) => {
                    setEditingInvoiceRef(false);
                    if (onUpdateItem) onUpdateItem(id, patch);
                  }}
                />
              );
            }

            if (!item.invoice_ref) {
              return (
                <InlineEditCell
                  value={item.invoice_ref}
                  itemId={item.id}
                  field="invoice_ref"
                  placeholder="-- Ref --"
                  onUpdated={onUpdateItem}
                />
              );
            }

            const isAmazon = Boolean(
              (item.invoice_ref && item.invoice_ref.startsWith('AMAZON-')) ||
              item.is_amazon ||
              item.asin ||
              (item.notes && item.notes.includes('ASIN:')) ||
              (item.attributes && (typeof item.attributes === 'string' ? item.attributes.includes('amazon_vinescout') : item.attributes?.source === 'amazon_vinescout'))
            );

            const amazonAsin = item.asin ||
              item.notes?.match(/\b(B0[A-Z0-9]{8})\b/i)?.[1] ||
              item.invoice_ref?.match(/AMAZON-(B0[A-Z0-9]{8})/i)?.[1];
            const amazonOrderId = item.order_id ||
              item.notes?.match(/\b(\d{3}-\d{7}-\d{7})\b/)?.[1] ||
              item.invoice_ref?.match(/AMAZON-ORDER-([\d-]+)/i)?.[1];

            const amazonUrl = amazonAsin
              ? `https://www.amazon.com/dp/${amazonAsin}`
              : amazonOrderId
              ? `https://www.amazon.com/gp/your-account/order-details?orderID=${amazonOrderId}`
              : item.item_name
              ? `https://www.amazon.com/s?k=${encodeURIComponent(item.item_name)}`
              : 'https://www.amazon.com';

            return (
              <div className="group/inv flex items-center justify-between gap-1 w-full">
                <button
                  type="button"
                  onClick={() => {
                    if (isAmazon) {
                      window.open(amazonUrl, '_blank', 'noopener,noreferrer');
                    } else if (onOpenInvoiceModal) {
                      onOpenInvoiceModal(item.invoice_ref, item.invoice_id);
                    }
                  }}
                  className="cursor-pointer flex items-center gap-1 min-w-0 hover:underline transition-colors truncate text-left"
                  title={isAmazon
                    ? `View Amazon Item (${amazonAsin ? `ASIN: ${amazonAsin}` : 'Amazon product'}) ↗`
                    : `Click to view Invoice #${item.invoice_ref} details & items`
                  }
                >
                  <span className={`truncate text-xs font-mono font-medium ${
                    isAmazon
                      ? 'text-teal-400 hover:text-teal-300'
                      : 'text-amber-400/90 hover:text-amber-300'
                  }`}>
                    {item.invoice_ref}
                  </span>
                  <ExternalLink className="w-2.5 h-2.5 text-slate-500 group-hover/inv:text-amber-400 flex-shrink-0" />
                </button>
                <button
                  type="button"
                  onClick={() => setEditingInvoiceRef(true)}
                  className="opacity-70 lg:opacity-0 lg:group-hover/inv:opacity-100 p-0.5 text-slate-500 hover:text-amber-400 rounded transition-opacity flex-shrink-0"
                  title="Edit invoice reference"
                >
                  <Pencil className="w-2.5 h-2.5" />
                </button>
              </div>
            );
          })()}
        </td>
      )}
    </tr>
  );
}
