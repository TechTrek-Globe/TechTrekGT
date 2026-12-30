import React, { useState, useMemo, useCallback, useRef, useEffect, useLayoutEffect, useContext } from 'react';
import { createPortal } from 'react-dom';
import { useBudget } from '../context/BudgetContext';
import {
  Wallet,
  Calendar,
  Filter,
  Users,
  Check,
  ReceiptText,
  Pencil,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Sparkles,
  ArrowUpRight,
  ArrowDownRight,
  Info,
  Archive,
  RotateCcw,
  Trash2,
  GripVertical,
  Upload,
  FileSpreadsheet,
  Search,
  X
} from 'lucide-react';
import { InlineEdit } from './InlineEdit';
import { SpreadsheetImporter } from './SpreadsheetImporter';
import { ColumnHeaderHoverTooltip } from './ColumnHeaderHoverTooltip';

import { fmtMoney, fmtNum, fmtGrid, fmtDebit, fmtSignedMoney, round2, parseMoney, formatSafeLabel } from '../utils/formatters';
import { isBillDueInMonth, isPersonDepositDay, getPersonDepositDatesForMonth, effectiveDueDay, getPersonDepositAmountForAccount, getPersonExtraSavingsDepositAmountForAccount } from '../utils/paydayUtils';
import { allocateEarnerCredit, computeEffectiveLockBoundary, applyBucketRoutingAndSpillover, buildAccountStartingBalancePatch, resolveBillMonthState, resolveBillDayValue, calculateRunningBalanceAsOf, LEDGER_SOURCE } from '../utils/ledgerEngine';
import {
  resolveAccountInterestConfig,
  resolveAccountInterestForDate,
  getNextInterestCreditDate,
  getInterestAccrualPeriodForMonth,
  getAccountInterestYtd,
  describeInterestSchedule,
  DEFAULT_INTEREST_ALIASES
} from '../utils/interestEngine';
import { estimateAccountInterestForCreditDate } from '../utils/ledgerRows';
import { createInterestTooltipHandlers } from '../utils/interestTooltipController';
import { formatLocalIso } from '../utils/businessDays';
import { logTransaction, logMatrix, logLedger } from '../utils/logger';

import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  useDndContext,
  pointerWithin,
  closestCenter,
  DragOverlay
} from '@dnd-kit/core';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const DAYS_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Hardened PointerSensor that suppresses drag initiation on interactive inputs or action buttons
// and stops Escape from propagating out of an active or pending mouse drag.
export class MatrixPointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: 'onPointerDown',
      handler: ({ nativeEvent: event }) => {
        if (!event.isPrimary || event.button !== 0) return false;
        const target = event.target;
        if (target.closest('input, textarea, select, [contenteditable="true"]')) return false;
        if (target.closest('button[aria-label="Clear amount"], [data-no-dnd="true"]')) return false;
        return true;
      }
    }
  ];

  handleKeydown(event) {
    if (event && (event.code === 'Escape' || event.key === 'Escape')) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      this.handleCancel();
      return;
    }
    super.handleKeydown(event);
  }
}

// Hardened KeyboardSensor that prevents default and stops propagation on Escape cancel
// so cancelling a keyboard drag never leaks to outer keydown listeners.
export class MatrixKeyboardSensor extends KeyboardSensor {
  handleCancel(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
    super.handleCancel(event);
  }
}

// Custom keyboard coordinate getter for smooth single-row and cross-earner credit drags.
// Always derives the next drop target from the CURRENT collisionRect (not the original source row),
// so repeated ArrowDown/ArrowUp/ArrowLeft/ArrowRight presses advance smoothly cell-by-cell.
export const matrixKeyboardCoordinateGetter = (event, { context }) => {
  const { active, collisionRect, droppableContainers } = context;
  if (!active || !collisionRect) return undefined;

  const activeField = active?.data?.current?.field;
  const isEarnerCredit = Boolean(activeField?.startsWith('credit_'));

  const containerList = droppableContainers
    ? (typeof droppableContainers.values === 'function'
        ? Array.from(droppableContainers.values())
        : Array.isArray(droppableContainers)
          ? droppableContainers
          : [])
    : [];

  const compatible = containerList.filter(c => {
    const cField = c?.data?.current?.field;
    if (!cField || !c?.rect?.current) return false;
    return isEarnerCredit ? cField.startsWith('credit_') : cField === activeField;
  });

  const currentCenterX = collisionRect.left + (collisionRect.width || 0) / 2;
  const currentCenterY = collisionRect.top + (collisionRect.height || 0) / 2;

  let currentField = activeField;
  if (compatible.length > 0) {
    let closest = null;
    let closestDist = Infinity;
    for (const c of compatible) {
      const r = c.rect.current;
      const cx = r.left + (r.width || 0) / 2;
      const cy = r.top + (r.height || 0) / 2;
      const dist = Math.hypot(cx - currentCenterX, cy - currentCenterY);
      if (dist < closestDist) {
        closestDist = dist;
        closest = c;
      }
    }
    if (closest?.data?.current?.field) {
      currentField = closest.data.current.field;
    }
  }

  if (event.code === 'ArrowDown' || event.code === 'ArrowUp') {
    event.preventDefault();
    const stepY = event.code === 'ArrowDown' ? 1 : -1;
    let best = null;
    let bestDelta = Infinity;
    for (const c of compatible) {
      if (c.data?.current?.field !== currentField) continue;
      const r = c.rect.current;
      const dy = r.top - collisionRect.top;
      if (stepY > 0 && dy > 2 && dy < bestDelta) {
        bestDelta = dy;
        best = r;
      } else if (stepY < 0 && dy < -2 && Math.abs(dy) < bestDelta) {
        bestDelta = Math.abs(dy);
        best = r;
      }
    }
    if (best) {
      return { x: best.left, y: best.top };
    }

    // DOM fallback when droppable rects have not been measured yet
    const activeNode = active?.node?.current;
    const activeTd = activeNode?.closest?.('td');
    const activeRow = activeTd?.closest?.('tr');
    const tbody = activeRow?.parentElement;
    if (activeTd && activeRow && tbody) {
      const colIndex = Array.from(activeRow.children).indexOf(activeTd);
      const dataRows = Array.from(tbody.querySelectorAll('tr[data-rowkey]'));
      let curRow = activeRow;
      let minTopDiff = Infinity;
      for (const tr of dataRows) {
        const topDiff = Math.abs(tr.getBoundingClientRect().top - collisionRect.top);
        if (topDiff < minTopDiff) {
          minTopDiff = topDiff;
          curRow = tr;
        }
      }
      let cursor = stepY > 0 ? curRow.nextElementSibling : curRow.previousElementSibling;
      while (cursor && !cursor.hasAttribute('data-rowkey')) {
        cursor = stepY > 0 ? cursor.nextElementSibling : cursor.previousElementSibling;
      }
      const targetTd = cursor?.children?.[colIndex] || null;
      if (targetTd) {
        const rect = targetTd.getBoundingClientRect();
        return { x: rect.left, y: rect.top };
      }
    }
    return undefined;
  }

  if ((event.code === 'ArrowLeft' || event.code === 'ArrowRight') && isEarnerCredit) {
    event.preventDefault();
    const stepX = event.code === 'ArrowRight' ? 1 : -1;
    let best = null;
    let bestDelta = Infinity;
    for (const c of compatible) {
      const r = c.rect.current;
      if (Math.abs(r.top - collisionRect.top) >= 12) continue;
      const dx = r.left - collisionRect.left;
      if (stepX > 0 && dx > 2 && dx < bestDelta) {
        bestDelta = dx;
        best = r;
      } else if (stepX < 0 && dx < -2 && Math.abs(dx) < bestDelta) {
        bestDelta = Math.abs(dx);
        best = r;
      }
    }
    if (best) {
      return { x: best.left, y: best.top };
    }
  }

  return undefined;
};

// Pure static inline cell editor for matrix cells without drag-and-drop overhead
const StaticMatrixCell = React.memo(function StaticMatrixCell({
  value,
  onCommit,
  monthKey,
  day,
  field,
  isCredit = false,
  isInterest = false,
  isBill = false,
  isOther = false,
  isTotal = false,
  isNegative = false,
  billStatus = null,
  interestStatus = null,
  creditSource = null,
  isCreditOffSchedule = false,
  dragLabel = '',
  selectedAccountId
}) {
  const isZero = !value || value === 0;
  const [isEditingZero, setIsEditingZero] = useState(false);

  const commitHandler = useCallback((val) => {
    const cleanVal = round2(val);
    if (onCommit) onCommit(monthKey, day, field, cleanVal, selectedAccountId, { previousDisplayValue: value, label: dragLabel });
  }, [onCommit, monthKey, day, field, selectedAccountId, value, dragLabel]);

  // Lazy zero cell: render a single lightweight button with zero InlineEdit / ref / SVG overhead
  if (isZero && !isEditingZero) {
    return (
      <button
        type="button"
        data-matrix-cell="true"
        data-zero-cell="true"
        data-matrix-field={field}
        onClick={() => setIsEditingZero(true)}
        className="w-full text-right font-mono tabular-nums text-[10px] text-slate-600 hover:text-slate-300 transition-colors cursor-pointer"
        aria-label={`Edit ${field} on ${monthKey}-${day}, currently zero`}
      >
        {fmtGrid(0, { isDebit: isBill })}
      </button>
    );
  }

  const isUnpaidPlanned = isBill && billStatus === 'unpaid_planned';
  const isInterestEst = isInterest && (interestStatus === 'estimated' || interestStatus === 'unpaid_planned');
  const isCreditOverride = isCredit && !isZero && isCreditOffSchedule;
  const creditOverrideLabel = isCreditOverride
    ? `Matrix override (${creditSource === LEDGER_SOURCE.MANUAL ? 'manual' : 'imported'}) on non-scheduled date`
    : undefined;
  const cellTitle = isUnpaidPlanned
    ? 'Unpaid (Planned): awaiting actual payment'
    : isInterestEst
      ? (interestStatus === 'unpaid_planned'
          ? 'Estimated interest (unpaid/awaiting actual). Click to enter actual.'
          : 'Estimated interest (projected). Replaced automatically by actual.')
      : creditOverrideLabel;
  const cellAriaLabel = isUnpaidPlanned
    ? `${dragLabel || field}, ${fmtGrid(value, { isDebit: true })}, Unpaid (Planned)`
    : isInterestEst
      ? `Interest, ${fmtGrid(value)}, ${interestStatus === 'unpaid_planned' ? 'Estimated (awaiting actual)' : 'Estimated (projected)'}`
      : isCreditOverride
        ? `${dragLabel || field}, ${fmtGrid(value)}, ${creditOverrideLabel}`
        : undefined;

  return (
    <div
      data-matrix-cell="true"
      data-matrix-field={field}
      data-bill-status={isBill && billStatus ? billStatus : undefined}
      data-interest-status={isInterest && interestStatus ? interestStatus : undefined}
      data-credit-source={isCredit && creditSource ? creditSource : undefined}
      data-credit-off-schedule={isCreditOverride ? 'true' : undefined}
      title={cellTitle}
      aria-label={cellAriaLabel}
      className="group/matrix relative flex items-center justify-end w-full"
    >
      <InlineEdit
        value={value || 0}
        type="currency"
        autoStartEditing={isZero && isEditingZero}
        onClose={isZero ? () => setIsEditingZero(false) : undefined}
        onCommit={commitHandler}
        displayFn={() => (
          <span className="inline-flex items-center justify-end gap-1">
            <span
              title={cellTitle}
              className={`font-mono tabular-nums text-[10px] ${
                isUnpaidPlanned || isInterestEst
                  ? 'text-amber-300 italic underline decoration-dashed underline-offset-2'
                  : isTotal
                    ? isNegative ? 'text-rose-400 font-bold' : 'text-slate-100 font-bold'
                    : (isOther || isInterest)
                      ? isZero
                        ? 'text-slate-600'
                        : value > 0
                          ? 'text-emerald-400 font-semibold'
                          : 'text-rose-300 font-semibold'
                      : isCredit
                        ? isZero
                          ? 'text-slate-600'
                          : isCreditOverride
                            ? 'text-emerald-300 font-semibold underline decoration-dotted decoration-sky-400/80 underline-offset-2'
                            : 'text-emerald-400 font-semibold'
                        : isBill
                          ? isZero ? 'text-slate-600' : 'text-rose-300 font-semibold'
                          : isZero ? 'text-slate-600' : 'text-slate-300'
              }`}
            >
              {fmtGrid(value, { isDebit: isBill })}
            </span>
            {isUnpaidPlanned && (
              <span
                data-unpaid-badge="true"
                className="px-1 py-0 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[8px] font-sans font-semibold uppercase tracking-tight leading-tight not-italic no-underline shrink-0"
              >
                Plan
              </span>
            )}
          </span>
        )}
        className="justify-end w-full"
      />
    </div>
  );
});

// Inline cell editor for matrix cells with active @dnd-kit Draggable capability
const DraggableMatrixCell = React.memo(function DraggableMatrixCell({
  value,
  onCommit,
  monthKey,
  day,
  field,
  isCredit = false,
  isInterest = false,
  isBill = false,
  isOther = false,
  isTotal = false,
  isNegative = false,
  billStatus = null,
  interestStatus = null,
  creditSource = null,
  isCreditOffSchedule = false,
  draggable = false,
  dragLabel = '',
  otherDesc = '',
  selectedAccountId
}) {
  const isZero = !value || value === 0;

  const commitHandler = useCallback((val) => {
    const cleanVal = round2(val);
    if (onCommit) onCommit(monthKey, day, field, cleanVal, selectedAccountId, { previousDisplayValue: value, label: dragLabel });
  }, [onCommit, monthKey, day, field, selectedAccountId, value, dragLabel]);

  const cellId = `${monthKey}-${day}-${field}`;
  const extraData = field === 'other_amount' ? { otherDesc } : {};
  const payload = useMemo(() => ({
    accountId: selectedAccountId,
    sourceMonthKey: monthKey,
    sourceDay: day,
    field,
    value,
    extraData,
    label: dragLabel
  }), [selectedAccountId, monthKey, day, field, value, otherDesc, dragLabel]);

  const {
    attributes,
    listeners,
    setNodeRef,
    isDragging
  } = useDraggable({
    id: cellId,
    data: payload,
    disabled: !draggable
  });

  const dragEndedAtRef = useRef(0);
  const wasDraggingRef = useRef(false);

  useEffect(() => {
    if (isDragging) {
      wasDraggingRef.current = true;
    } else if (wasDraggingRef.current) {
      wasDraggingRef.current = false;
      dragEndedAtRef.current = Date.now();
    }
  }, [isDragging]);

  const isUnpaidPlanned = isBill && billStatus === 'unpaid_planned';
  const isInterestEst = isInterest && (interestStatus === 'estimated' || interestStatus === 'unpaid_planned');
  const isCreditOverride = isCredit && !isZero && isCreditOffSchedule;
  const creditOverrideLabel = isCreditOverride
    ? `Matrix override (${creditSource === LEDGER_SOURCE.MANUAL ? 'manual' : 'imported'}) on non-scheduled date`
    : undefined;
  const unpaidPlannedTitle = 'Unpaid (Planned): awaiting actual payment. Drag to move or click to edit.';
  const interestEstTitle = interestStatus === 'unpaid_planned'
    ? 'Estimated interest (unpaid/awaiting actual). Click to enter actual.'
    : 'Estimated interest (projected). Replaced automatically by actual.';
  const cellAriaLabel = isUnpaidPlanned
    ? `${dragLabel || field}, ${fmtGrid(value, { isDebit: true })}, Unpaid (Planned)`
    : isInterestEst
      ? `Interest, ${fmtGrid(value)}, ${interestStatus === 'unpaid_planned' ? 'Estimated (awaiting actual)' : 'Estimated (projected)'}`
      : isCreditOverride
        ? `${dragLabel || field}, ${fmtGrid(value)}, ${creditOverrideLabel}`
        : undefined;

  return (
    <div
      ref={setNodeRef}
      data-matrix-cell="true"
      data-matrix-field={field}
      data-bill-status={isBill && billStatus ? billStatus : undefined}
      data-interest-status={isInterest && interestStatus ? interestStatus : undefined}
      data-credit-source={isCredit && creditSource ? creditSource : undefined}
      data-credit-off-schedule={isCreditOverride ? 'true' : undefined}
      {...(draggable ? attributes : {})}
      {...(draggable ? listeners : {})}
      aria-label={cellAriaLabel}
      onClickCapture={(e) => {
        if (Date.now() - dragEndedAtRef.current < 250) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      className={`group/matrix relative flex items-center justify-end w-full ${
        draggable ? 'cursor-grab active:cursor-grabbing select-none' : ''
      } ${isDragging ? 'opacity-30 scale-95' : ''}`}
      title={
        isUnpaidPlanned
          ? unpaidPlannedTitle
          : isInterestEst
            ? interestEstTitle
            : isCreditOverride
              ? `${creditOverrideLabel}. Drag to move or click to edit.`
              : draggable
                ? 'Drag to move to a different date line, or click to edit'
                : undefined
      }
    >
      {draggable && (
        <button
          type="button"
          data-drag-handle="true"
          className="w-5 h-5 min-w-[20px] min-h-[20px] flex items-center justify-center rounded opacity-45 group-hover/matrix:opacity-100 hover:opacity-100 hover:text-blue-300 hover:bg-blue-500/15 text-slate-400 transition-all absolute left-0 top-1/2 -translate-y-1/2 cursor-grab active:cursor-grabbing z-10 focus:outline-none focus:ring-1 focus:ring-blue-400"
          title="Drag amount to move date (Arrow keys move, Escape cancels)"
          aria-label={`Drag ${dragLabel || field} (${fmtMoney(value)})${isUnpaidPlanned ? ', Unpaid (Planned)' : ''}${isCreditOverride ? ', Matrix override' : ''}`}
          tabIndex={0}
        >
          <GripVertical className="w-3.5 h-3.5 pointer-events-none" />
        </button>
      )}
      <InlineEdit
        value={value || 0}
        type="currency"
        onCommit={commitHandler}
        displayFn={() => (
          <span className="inline-flex items-center justify-end gap-1">
            <span
              title={isUnpaidPlanned ? unpaidPlannedTitle : (isInterestEst ? interestEstTitle : creditOverrideLabel)}
              className={`font-mono tabular-nums text-[10px] ${
                isUnpaidPlanned || isInterestEst
                  ? 'text-amber-300 italic underline decoration-dashed underline-offset-2'
                  : isTotal
                    ? isNegative ? 'text-rose-400 font-bold' : 'text-slate-100 font-bold'
                    : (isOther || isInterest)
                      ? isZero
                        ? 'text-slate-600'
                        : value > 0
                          ? 'text-emerald-400 font-semibold'
                          : 'text-rose-300 font-semibold'
                      : isCredit
                        ? isZero
                          ? 'text-slate-600'
                          : isCreditOverride
                            ? 'text-emerald-300 font-semibold underline decoration-dotted decoration-sky-400/80 underline-offset-2'
                            : 'text-emerald-400 font-semibold'
                        : isBill
                          ? isZero ? 'text-slate-600' : 'text-rose-300 font-semibold'
                          : isZero ? 'text-slate-600' : 'text-slate-300'
              }`}
            >
              {fmtGrid(value, { isDebit: isBill })}
            </span>
            {isUnpaidPlanned && (
              <span
                data-unpaid-badge="true"
                className="px-1 py-0 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[8px] font-sans font-semibold uppercase tracking-tight leading-tight not-italic no-underline shrink-0"
              >
                Plan
              </span>
            )}
          </span>
        )}
        className="justify-end w-full"
      />
    </div>
  );
});

// Router cell component: bypasses useDraggable entirely if not draggable
const MatrixCell = React.memo(function MatrixCell(props) {
  if (!props.draggable) {
    return <StaticMatrixCell {...props} />;
  }
  return <DraggableMatrixCell {...props} />;
}, (prevProps, nextProps) => {
  return (
    prevProps.value === nextProps.value &&
    prevProps.monthKey === nextProps.monthKey &&
    prevProps.day === nextProps.day &&
    prevProps.field === nextProps.field &&
    prevProps.isCredit === nextProps.isCredit &&
    prevProps.isInterest === nextProps.isInterest &&
    prevProps.isBill === nextProps.isBill &&
    prevProps.isOther === nextProps.isOther &&
    prevProps.isTotal === nextProps.isTotal &&
    prevProps.isNegative === nextProps.isNegative &&
    prevProps.billStatus === nextProps.billStatus &&
    prevProps.interestStatus === nextProps.interestStatus &&
    prevProps.creditSource === nextProps.creditSource &&
    prevProps.isCreditOffSchedule === nextProps.isCreditOffSchedule &&
    prevProps.draggable === nextProps.draggable &&
    prevProps.dragLabel === nextProps.dragLabel &&
    prevProps.otherDesc === nextProps.otherDesc &&
    prevProps.selectedAccountId === nextProps.selectedAccountId
  );
});

// Custom matrix collision detection:
// 1. Filters droppable containers to only those matching the dragged item's field
// 2. Uses exact pointer coordinates (pointerWithin) for pixel-perfect drop targeting under the cursor
// 3. For earner credit cross-column drags: column-scoped closestCenter so the source column's
//    nearby rows cannot out-compete the destination column on centroid distance
// 4. Falls back to standard closestCenter for non-earner (bill/other) fields
export const matrixCollisionDetection = (args) => {
  const activeField = args.active?.data?.current?.field;
  if (!activeField) return [];

  const isEarnerCredit = activeField.startsWith('credit_');

  const filteredContainers = activeField
    ? args.droppableContainers.filter(c => {
        const cField = c.data?.current?.field;
        if (!cField) return false;
        if (isEarnerCredit) return cField.startsWith('credit_');
        return cField === activeField;
      })
    : args.droppableContainers;

  if (filteredContainers.length === 0) return [];

  const filteredArgs = activeField ? { ...args, droppableContainers: filteredContainers } : args;

  const pointerCollisions = pointerWithin(filteredArgs);
  if (pointerCollisions.length > 0) {
    return pointerCollisions;
  }

  // For earner credit drags: run closestCenter scoped to whichever earner column's
  // X-range contains the pointer (or collisionRect center during KeyboardSensor drags).
  if (isEarnerCredit) {
    const targetX = args.pointerCoordinates?.x
      ?? (args.collisionRect ? args.collisionRect.left + (args.collisionRect.width || 0) / 2 : null);
    if (targetX != null) {
      const TOLERANCE = 20;
      const columnGroups = {};
      for (const c of filteredContainers) {
        const f = c.data?.current?.field;
        if (!f) continue;
        if (!columnGroups[f]) columnGroups[f] = [];
        columnGroups[f].push(c);
      }
      let matchingContainers = null;
      let bestDist = Infinity;
      for (const group of Object.values(columnGroups)) {
        let colLeft = Infinity;
        let colRight = -Infinity;
        for (const c of group) {
          const rect = c.rect?.current;
          if (!rect) continue;
          if (rect.left < colLeft) colLeft = rect.left;
          if (rect.right > colRight) colRight = rect.right;
        }
        if (colLeft === Infinity) continue;
        if (targetX >= colLeft - TOLERANCE && targetX <= colRight + TOLERANCE) {
          const dist = Math.abs(targetX - (colLeft + colRight) / 2);
          if (dist < bestDist) {
            bestDist = dist;
            matchingContainers = group;
          }
        }
      }
      if (matchingContainers) {
        return closestCenter({ ...args, droppableContainers: matchingContainers });
      }
    }
    if (args.pointerCoordinates == null) {
      return closestCenter(filteredArgs);
    }
    return [];
  }

  return closestCenter(filteredArgs);
};

const ActiveDragContext = React.createContext(null);

// Active droppable container: mounted ONLY while drag interaction is active and compatible
const ActiveDroppableCellTdInner = React.memo(function ActiveDroppableCellTdInner({
  row,
  field,
  children,
  className,
  isBillField = false
}) {
  const dropId = `drop-${row.monthKey}-${row.day}-${field}`;

  const dropPayload = useMemo(() => ({
    rowKey: row.rowKey,
    monthKey: row.monthKey,
    day: row.day,
    field
  }), [row.rowKey, row.monthKey, row.day, field]);

  const { isOver, active, setNodeRef } = useDroppable({
    id: dropId,
    data: dropPayload
  });

  const activeField = active?.data?.current?.field;
  const isEarnerCredit = activeField?.startsWith('credit_');
  const isValidField = activeField
    ? (isEarnerCredit ? field.startsWith('credit_') : activeField === field)
    : false;

  const isCellOver = Boolean(active && isOver && isValidField);

  const activeHighlight = isCellOver
    ? isBillField
      ? '!bg-rose-500/35 ring-2 ring-rose-300 ring-inset shadow-[0_0_12px_rgba(244,63,94,0.45)] relative z-20'
      : '!bg-emerald-500/35 ring-2 ring-emerald-300 ring-inset shadow-[0_0_12px_rgba(16,185,129,0.45)] relative z-20'
    : '';

  return (
    <td
      ref={setNodeRef}
      data-drop-target-active={isCellOver ? 'true' : undefined}
      className={`${className} ${activeHighlight}`}
    >
      {children}
    </td>
  );
});

// Droppable Table Cell TD Wrapper for Matrix:
// Mounts useDroppable ONLY while a drag is actively in progress for a compatible column.
const DroppableCellTd = React.memo(function DroppableCellTd({
  row,
  field,
  children,
  className,
  isBillField = false
}) {
  const activeDragField = useContext(ActiveDragContext);

  if (!activeDragField) {
    return <td className={className}>{children}</td>;
  }

  const isEarnerCredit = activeDragField.startsWith('credit_');
  const isCompatible = isEarnerCredit ? field.startsWith('credit_') : activeDragField === field;

  if (!isCompatible) {
    return <td className={className}>{children}</td>;
  }

  return (
    <ActiveDroppableCellTdInner
      row={row}
      field={field}
      className={className}
      isBillField={isBillField}
    >
      {children}
    </ActiveDroppableCellTdInner>
  );
});

// Pure presentational drag preview pill (single-line horizontal pill, offset clear above drop target).
export function MatrixDragOverlayPill({ label, value }) {
  return (
    <div
      data-testid="matrix-drag-overlay-pill"
      className="inline-flex w-max max-w-none whitespace-nowrap items-center gap-2 -translate-y-full -mt-2 bg-slate-900/95 border border-blue-500 text-blue-100 px-3 py-1.5 rounded-full shadow-2xl backdrop-blur text-xs font-mono font-bold pointer-events-none ring-2 ring-blue-500/80 z-50"
    >
      <Sparkles className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
      <span className="whitespace-nowrap">{label} ({fmtMoney(value)})</span>
    </div>
  );
}

// Floating drag preview reading directly from DndContext to isolate renders from table
function MatrixDragOverlay() {
  const { active } = useDndContext();
  const activeData = active?.data?.current;

  if (!activeData) return null;

  return <MatrixDragOverlayPill label={activeData.label} value={activeData.value} />;
}

// Fully isolated text input for descriptions with interactive focus states and instant commit
const IsolatedTextInput = React.memo(function IsolatedTextInput({ 
  value, 
  monthKey, 
  day, 
  field, 
  onCommit, 
  placeholder = '-', 
  className 
}) {
  const [draft, setDraft] = useState(value || '');
  const [isFocused, setIsFocused] = useState(false);

  useEffect(() => {
    setDraft(value || '');
  }, [value]);

  const handleBlur = () => {
    setIsFocused(false);
    if (draft !== value && onCommit) {
      onCommit(monthKey, day, field, draft);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.target.blur();
    } else if (e.key === 'Escape') {
      setDraft(value || '');
      e.target.blur();
    }
  };

  return (
    <input
      type="text"
      placeholder={placeholder}
      value={draft}
      title={draft || value || 'Click to edit description'}
      onFocus={() => setIsFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      className={`${className} ${isFocused ? 'bg-slate-800 text-white ring-1 ring-blue-500 border border-blue-500 rounded px-1' : ''}`}
    />
  );
});

// ==========================================
// 1. MULTI-COLUMN DAILY SPREADSHEET MATRIX
// ==========================================
function DailySpreadsheetMatrix() {
  const {
    budget,
    isReadOnly,
    transactions,
    getDailyMatrix,
    matrixVersion,
    lineItems,
    getBillMonthlyCost,
    getDailyMatrixCell,
    updateDailyMatrixCell,
    moveDailyMatrixCell,
    updateBill,
    updatePerson,
    archiveBill,
    unarchiveBill,
    updateAccount,
    getActualAmount,
    isPersonDepositDay,
    getPersonDepositAmountForAccount,
    getPersonExtraSavingsDepositAmountForAccount,
    getCalculatedBalanceAsOf
  } = useBudget();

  const today = new Date();
  const [selectedAccountId, setSelectedAccountId] = useState(budget.accounts[0]?.id || 'all');
  const hasUserSelectedAccountRef = useRef(false);

  // Automatically select the primary account when accounts hydrate on a clean browser load
  useEffect(() => {
    if (!hasUserSelectedAccountRef.current && selectedAccountId === 'all' && budget.accounts?.length > 0) {
      setSelectedAccountId(budget.accounts[0].id);
    }
  }, [budget.accounts, selectedAccountId]);

  const [selectedMonth, setSelectedMonth] = useState(today.getMonth());
  const [selectedYear, setSelectedYear] = useState(today.getFullYear());
  const [showArchivedBills, setShowArchivedBills] = useState(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [editingBillId, setEditingBillId] = useState(null);
  const [billDraftName, setBillDraftName] = useState('');
  const [billToArchive, setBillToArchive] = useState(null);
  const [selectedRowKey, setSelectedRowKey] = useState(null);
  const [hoveredHeader, setHoveredHeader] = useState(null);
  const hoverTimeoutRef = useRef(null);
  const interestHeaderBtnRef = useRef(null);
  const suppressInterestFocusRef = useRef(false);
  const interestPointerDownRef = useRef(false);
  const interestOpenedViaFocusRef = useRef(false);
  const hoveredHeaderRef = useRef(null);
  hoveredHeaderRef.current = hoveredHeader;

  const interestTooltipHandlers = useMemo(() => createInterestTooltipHandlers({
    getIsOpen: () => hoveredHeaderRef.current?.type === 'interest',
    setOpen: (open, rect) => {
      if (!open) {
        setHoveredHeader(prev => (prev?.type === 'interest' ? null : prev));
      } else {
        const th = interestHeaderBtnRef.current?.closest('th') || interestHeaderBtnRef.current;
        const resolvedRect = rect || (th ? th.getBoundingClientRect() : null);
        if (!resolvedRect) return;
        setHoveredHeader({
          column: { id: 'interest', name: 'Interest' },
          type: 'interest',
          rect: resolvedRect
        });
      }
    },
    getButtonEl: () => interestHeaderBtnRef.current,
    getAnchorRect: (e) => {
      const target = e?.currentTarget || interestHeaderBtnRef.current;
      const th = target?.closest?.('th') || target;
      return th?.getBoundingClientRect ? th.getBoundingClientRect() : null;
    },
    refs: {
      suppressFocusRef: suppressInterestFocusRef,
      pointerDownRef: interestPointerDownRef,
      openedViaFocusOnPointerRef: interestOpenedViaFocusRef
    },
    clearHoverTimeout: () => {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
        hoverTimeoutRef.current = null;
      }
    }
  }), []);
  const [activeDragField, setActiveDragField] = useState(null);
  const [undoClearState, setUndoClearState] = useState(null);
  const isDraggingRef = useRef(false);
  const dragScrollTopRef = useRef(null);

  // Alias and Column Name update handlers for ColumnHeaderHoverTooltip
  const handleUpdateAliases = useCallback((column, type, newAliases) => {
    const aliasStr = Array.isArray(newAliases) ? newAliases.join(', ') : (newAliases || '');
    if (type === 'bill') {
      updateBill(column.id, { bankMatchNames: aliasStr, matchingKey: aliasStr });
    } else if (type === 'person') {
      updatePerson(column.id, { bankMatchNames: aliasStr, matchingKey: aliasStr });
    }
  }, [updateBill, updatePerson]);

  const handleUpdateColumnName = useCallback((column, type, newName) => {
    if (!newName || !newName.trim()) return;
    if (type === 'bill') {
      updateBill(column.id, { name: newName.trim() });
    } else if (type === 'person') {
      updatePerson(column.id, { name: newName.trim() });
    }
  }, [updateBill, updatePerson]);

  // Keep hoveredHeader column reference current with latest state from budget
  const activeHoveredColumn = useMemo(() => {
    if (!hoveredHeader || !hoveredHeader.column) return null;
    if (hoveredHeader.type === 'interest') {
      return hoveredHeader.column;
    }
    const colId = hoveredHeader.column.id;
    if (hoveredHeader.type === 'bill') {
      return budget.bills.find(b => b.id === colId) || hoveredHeader.column;
    }
    return budget.people.find(p => p.id === colId) || hoveredHeader.column;
  }, [hoveredHeader, budget.bills, budget.people]);


  // Drag and drop sensor configuration
  const sensors = useSensors(
    useSensor(MatrixPointerSensor, {
      activationConstraint: {
        distance: 3
      }
    }),
    useSensor(MatrixKeyboardSensor, {
      coordinateGetter: matrixKeyboardCoordinateGetter
    })
  );

  const handleDragStart = useCallback((event) => {
    const field = event.active?.data?.current?.field;
    isDraggingRef.current = true;
    dragScrollTopRef.current = containerRef.current?.scrollTop ?? null;
    setActiveDragField(field || null);
  }, []);

  const restoreDragScrollIfJumped = useCallback(() => {
    const savedScrollTop = dragScrollTopRef.current;
    dragScrollTopRef.current = null;
    if (savedScrollTop !== null && containerRef.current) {
      if (Math.abs(containerRef.current.scrollTop - savedScrollTop) > 2) {
        containerRef.current.scrollTop = savedScrollTop;
      }
    }
    requestAnimationFrame(() => {
      isDraggingRef.current = false;
    });
  }, []);

  const handleDragEnd = useCallback((event) => {
    setActiveDragField(null);
    restoreDragScrollIfJumped();
    if (isReadOnly) return;
    const { active, over } = event;
    const activeData = active?.data?.current;
    const overData = over?.data?.current;

    if (activeData && overData) {
      const isSameField = overData.field === activeData.field;
      const isCrossEarnerDrop = activeData.field?.startsWith('credit_') && overData.field?.startsWith('credit_') && !isSameField;
      const isValidDrop = isSameField || isCrossEarnerDrop;
      const hasMovedDate = activeData.sourceMonthKey !== overData.monthKey || activeData.sourceDay !== overData.day;

      if (isValidDrop && (hasMovedDate || isCrossEarnerDrop)) {
        logTransaction('UI_DRAG_MOVE', `User dragged ${activeData.label || activeData.field} from ${activeData.sourceMonthKey}-${activeData.sourceDay} to ${overData.monthKey}-${overData.day}`, {
          activeData,
          overData
        });
        moveDailyMatrixCell(
          activeData.accountId || selectedAccountId,
          activeData.sourceMonthKey,
          activeData.sourceDay,
          overData.monthKey,
          overData.day,
          activeData.field,
          activeData.value,
          activeData.extraData,
          isCrossEarnerDrop ? overData.field : undefined
        );
      }
    }
  }, [isReadOnly, moveDailyMatrixCell, selectedAccountId, restoreDragScrollIfJumped]);

  const handleDragCancel = useCallback(() => {
    setActiveDragField(null);
    restoreDragScrollIfJumped();
    logTransaction('UI_DRAG_CANCEL', 'User cancelled cell drag interaction');
  }, [restoreDragScrollIfJumped]);

  const handleCellCommit = useCallback((monthKey, day, field, val, cellAccountId, meta) => {
    if (isReadOnly) return;
    const targetAccId = (cellAccountId && cellAccountId !== 'all') ? cellAccountId : (selectedAccountId === 'all' ? (budget.accounts[0]?.id || 'all') : selectedAccountId);
    const isTextField = field.endsWith('_desc');
    const cleanVal = isTextField ? (val || '') : round2(val);
    const prevRaw = getDailyMatrixCell(targetAccId, monthKey, day, field);
    const hadStoredValue = prevRaw !== undefined && prevRaw !== null && prevRaw !== '';
    const effectivePrevNum = isTextField
      ? 0
      : (hadStoredValue ? round2(parseMoney(prevRaw, 0)) : round2(parseMoney(meta?.previousDisplayValue, 0)));

    if (!isTextField && effectivePrevNum !== 0 && (!val || round2(val) === 0)) {
      const prevOtherDesc = field === 'other_amount' ? getDailyMatrixCell(targetAccId, monthKey, day, 'other_desc') : undefined;
      const prevOtherCreditDesc = field === 'other_credit_amount' ? getDailyMatrixCell(targetAccId, monthKey, day, 'other_credit_desc') : undefined;
      setUndoClearState({
        accountId: targetAccId,
        monthKey,
        day,
        field,
        label: meta?.label || field,
        previousValue: effectivePrevNum,
        previousOtherDesc: prevOtherDesc || '',
        previousOtherCreditDesc: prevOtherCreditDesc || ''
      });
    }

    logTransaction('UI_CELL_COMMIT', `User committed ${field} on ${monthKey}-${day}: ${cleanVal}`, { targetAccId, monthKey, day, field, val: cleanVal });
    updateDailyMatrixCell(targetAccId, monthKey, day, field, cleanVal);

    // If clearing out an other amount (val === 0 or ''), automatically clear associated other description
    if ((field === 'other_amount' || field === 'other_credit_amount') && (!val || round2(val) === 0)) {
      updateDailyMatrixCell(targetAccId, monthKey, day, 'other_desc', '');
      updateDailyMatrixCell(targetAccId, monthKey, day, 'other_credit_desc', '');
    }
  }, [isReadOnly, updateDailyMatrixCell, getDailyMatrixCell, selectedAccountId, budget.accounts]);

  const handleUndoClear = useCallback(() => {
    if (!undoClearState) return;
    const { accountId, monthKey, day, field, previousValue, previousOtherDesc, previousOtherCreditDesc } = undoClearState;
    updateDailyMatrixCell(accountId, monthKey, day, field, previousValue);
    if (field === 'other_amount' && previousOtherDesc) {
      updateDailyMatrixCell(accountId, monthKey, day, 'other_desc', previousOtherDesc);
    }
    if (field === 'other_credit_amount' && previousOtherCreditDesc) {
      updateDailyMatrixCell(accountId, monthKey, day, 'other_credit_desc', previousOtherCreditDesc);
    }
    setUndoClearState(null);
  }, [undoClearState, updateDailyMatrixCell]);

  const handleStartBalanceCommit = useCallback((field, val, row) => {
    if (isReadOnly || selectedAccountId === 'all') return;
    const numVal = parseFloat(val) || 0;
    const targetAcc = budget.accounts.find(a => a.id === selectedAccountId);
    if (!targetAcc) return;

    let newStartingBalance = parseFloat(targetAcc.startingBalance) || 0;
    let newExtraStartingBalance = parseFloat(targetAcc.extraStartingBalance) || 0;

    if (field === 'total') {
      if (targetAcc.enableExtraSavings !== false && newExtraStartingBalance > 0) {
        newStartingBalance = round2(numVal - newExtraStartingBalance);
      } else {
        newStartingBalance = numVal;
      }
    } else if (field === 'reg') {
      newStartingBalance = numVal;
    } else if (field === 'extra') {
      newExtraStartingBalance = numVal;
    }

    logTransaction('UI_START_BALANCE_UPDATE', `User updated start balance for account "${targetAcc.name}" (${field}): reg=${newStartingBalance}, extra=${newExtraStartingBalance}`, {
      accountId: selectedAccountId,
      field,
      val: numVal,
      newStartingBalance,
      newExtraStartingBalance,
      rowKey: row.rowKey
    });

    const isoDate = `${row.year}-${String(row.month + 1).padStart(2, '0')}-${String(row.day).padStart(2, '0')}`;
    const currentReg = parseMoney(targetAcc.startingBalance, 0);
    const currentExtra = parseMoney(targetAcc.extraStartingBalance, 0);
    const deltaReg = round2(newStartingBalance - currentReg);
    const deltaExtra = round2(newExtraStartingBalance - currentExtra);
    const patches = buildAccountStartingBalancePatch(targetAcc, {
      startingBalance: newStartingBalance,
      extraStartingBalance: newExtraStartingBalance,
      startDate: isoDate
    });

    // Also synchronize reg_ending in dailyMatrix if custom ending exists on that start row
    const existingCustomReg = getDailyMatrixCell(selectedAccountId, row.monthKey, row.day, 'reg_ending');
    if (existingCustomReg !== undefined && existingCustomReg !== null && existingCustomReg !== '') {
      updateDailyMatrixCell(selectedAccountId, row.monthKey, row.day, 'reg_ending', round2(parseMoney(existingCustomReg, 0) + deltaReg));
    }
    const existingCustomExtra = getDailyMatrixCell(selectedAccountId, row.monthKey, row.day, 'extra_ending');
    if (existingCustomExtra !== undefined && existingCustomExtra !== null && existingCustomExtra !== '') {
      updateDailyMatrixCell(selectedAccountId, row.monthKey, row.day, 'extra_ending', round2(parseMoney(existingCustomExtra, 0) + deltaExtra));
    }

    updateAccount(selectedAccountId, patches);
  }, [selectedAccountId, budget.accounts, updateAccount, getDailyMatrixCell, updateDailyMatrixCell]);


  const monthKey = `${selectedYear}-${String(selectedMonth + 1).padStart(2, '0')}`;
  const daysInMonth = new Date(selectedYear, selectedMonth + 1, 0).getDate();

  const todayRowRef = useRef(null);

  // Active account(s)
  const selectedAccount = budget.accounts.find(a => a.id === selectedAccountId);

  // Today's date matching
  const todayObj = useMemo(() => new Date(), []);
  const isCurrentMonthView = todayObj.getMonth() === selectedMonth && todayObj.getFullYear() === selectedYear;
  const currentDayNum = todayObj.getDate();

  // Tooltip as-of cutoff date: clamp to end of viewed month if past month, otherwise todayObj
  const tooltipCutoffDate = useMemo(() => {
    const isPastMonth = selectedYear < todayObj.getFullYear() || (selectedYear === todayObj.getFullYear() && selectedMonth < todayObj.getMonth());
    if (isPastMonth) {
      return new Date(selectedYear, selectedMonth + 1, 0);
    }
    return todayObj;
  }, [selectedYear, selectedMonth, todayObj]);

  // Relevant active bills assigned to this account
  const accountBills = useMemo(() => {
    if (selectedAccountId === 'all') return budget.bills.filter(b => !b.isArchived);
    return budget.bills.filter(b => b.accountId === selectedAccountId && !b.isArchived);
  }, [budget.bills, selectedAccountId]);

  // All bills for math (includes archived)
  const allBillsForMath = useMemo(() => {
    if (selectedAccountId === 'all') return budget.bills;
    return budget.bills.filter(b => b.accountId === selectedAccountId);
  }, [budget.bills, selectedAccountId]);

  // Archived bills list for this account
  const archivedBills = useMemo(() => {
    if (selectedAccountId === 'all') return budget.bills.filter(b => b.isArchived);
    return budget.bills.filter(b => b.accountId === selectedAccountId && b.isArchived);
  }, [budget.bills, selectedAccountId]);

  // Household earners
  const people = budget.people || [];

  // Earner filter dropdown state
  const [showEarnerDropdown, setShowEarnerDropdown] = useState(false);
  const earnerDropdownRef = useRef(null);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (earnerDropdownRef.current && !earnerDropdownRef.current.contains(e.target)) {
        setShowEarnerDropdown(false);
      }
    };
    if (showEarnerDropdown) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [showEarnerDropdown]);

  // Relevant active earners/creditors assigned to this account
  const accountPeople = useMemo(() => {
    if (selectedAccountId === 'all') return people;
    if (selectedAccount?.enabledEarners && Array.isArray(selectedAccount.enabledEarners) && selectedAccount.enabledEarners.length > 0) {
      return people.filter(p => selectedAccount.enabledEarners.includes(p.id));
    }
    return people;
  }, [people, selectedAccountId, selectedAccount]);

  const handleToggleEarner = (personId) => {
    if (!selectedAccount) return;
    const currentEnabled = (selectedAccount.enabledEarners && Array.isArray(selectedAccount.enabledEarners) && selectedAccount.enabledEarners.length > 0)
      ? selectedAccount.enabledEarners
      : people.map(p => p.id);

    let updated;
    if (currentEnabled.includes(personId)) {
      if (currentEnabled.length <= 1) return;
      updated = currentEnabled.filter(id => id !== personId);
    } else {
      updated = [...currentEnabled, personId];
    }
    updateAccount(selectedAccountId, { enabledEarners: updated });
  };

  // Effective start date based on selected account (or earliest account date when All Accounts is selected)
  const effectiveStartDateStr = useMemo(() => {
    if (selectedAccountId === 'all') {
      if (!budget.accounts || budget.accounts.length === 0) return '2024-01-01';
      const dates = budget.accounts
        .flatMap(a => [
          a.balanceAsOfDate,
          a.startDate,
          ...(a.importedLedgerRows && typeof a.importedLedgerRows === 'object' ? Object.keys(a.importedLedgerRows) : [])
        ])
        .filter(Boolean)
        .sort();
      return dates[0] || '2024-01-01';
    }
    const importedDates = (selectedAccount?.importedLedgerRows && typeof selectedAccount.importedLedgerRows === 'object')
      ? Object.keys(selectedAccount.importedLedgerRows).sort()
      : [];
    return selectedAccount?.balanceAsOfDate || selectedAccount?.startDate || importedDates[0] || '2024-01-01';
  }, [selectedAccountId, selectedAccount, budget.accounts]);

  const startDateObj = useMemo(() => {
    const parts = (effectiveStartDateStr || '').split('-');
    if (parts.length === 3) {
      const y = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10) - 1;
      const d = parseInt(parts[2], 10);
      if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
        return new Date(y, m, d);
      }
    }
    return new Date(2024, 0, 1);
  }, [effectiveStartDateStr]);

  const isProgrammaticScrollRef = useRef(false);
  const firstSelectedMonthRowRef = useRef(null);
  const pendingScrollTargetRef = useRef(null);
  const pendingPrependScrollRef = useRef(null);

  // Continuous multi-year stream range (startYear to endYear)
  const [yearRange, setYearRange] = useState(() => {
    const curYear = today.getFullYear();
    const minYear = startDateObj ? startDateObj.getFullYear() : curYear;
    return {
      startYear: Math.max(minYear, curYear),
      endYear: curYear + 1
    };
  });

  const effectiveStartYear = Math.max(yearRange.startYear, startDateObj.getFullYear());

  // Multi-year continuous stream for completely stable, smooth cross-year scrolling
  const monthList = useMemo(() => {
    const list = [];
    for (let y = effectiveStartYear; y <= yearRange.endYear; y++) {
      for (let m = 0; m < 12; m++) {
        const mKey = `${y}-${String(m + 1).padStart(2, '0')}`;
        const mDays = new Date(y, m + 1, 0).getDate();
        list.push({
          year: y,
          month: m,
          monthKey: mKey,
          daysInMonth: mDays,
          offset: (y - effectiveStartYear) * 12 + m
        });
      }
    }
    return list;
  }, [effectiveStartYear, yearRange.endYear]);

  // Compensate scroll position when prepending a previous year above the viewport
  useLayoutEffect(() => {
    if (pendingPrependScrollRef.current && containerRef.current) {
      const { oldScrollHeight, oldScrollTop } = pendingPrependScrollRef.current;
      pendingPrependScrollRef.current = null;
      const heightDiff = containerRef.current.scrollHeight - oldScrollHeight;
      if (heightDiff > 0) {
        containerRef.current.scrollTop = oldScrollTop + heightDiff;
      }
    }
  }, [monthList]);

  const showExtraColumns = selectedAccountId === 'all'
    ? budget.accounts.some(a => a.enableExtraSavings !== false)
    : (selectedAccount?.enableExtraSavings !== false);

  // Delegate to the shared getCalculatedBalanceAsOf engine to get the initial beginning balances
  // for the rolling window. This replaces the previous manual fast-forward while loop and ensures
  // the Ledger's starting balance is always synchronized with the Dashboard calculation.
  const { initialRegBeg, initialExtraBeg } = useMemo(() => {
    if (monthList.length === 0) return { initialRegBeg: 0, initialExtraBeg: 0 };

    // We need the balance at the END of the day before the first visible month starts.
    // getCalculatedBalanceAsOf(id, date) returns the ending balance of that date.
    const firstMonthStart = new Date(monthList[0].year, monthList[0].month, 1);
    const dayBeforeFirstMonth = new Date(firstMonthStart);
    dayBeforeFirstMonth.setDate(dayBeforeFirstMonth.getDate() - 1);

    if (selectedAccountId === 'all') {
      let totalReg = 0;
      let totalExtra = 0;
      budget.accounts.forEach(a => {
        const balObj = getCalculatedBalanceAsOf(a.id, dayBeforeFirstMonth);
        totalReg += balObj.regEnding || 0;
        totalExtra += balObj.extraEnding || 0;
      });
      return {
        initialRegBeg: round2(totalReg),
        initialExtraBeg: round2(totalExtra)
      };
    } else {
      if (!selectedAccount) return { initialRegBeg: 0, initialExtraBeg: 0 };
      const balObj = getCalculatedBalanceAsOf(selectedAccountId, dayBeforeFirstMonth);
      return {
        initialRegBeg: balObj.regEnding || 0,
        initialExtraBeg: balObj.extraEnding || 0
      };
    }
  }, [
    selectedAccountId,
    selectedAccount,
    budget.accounts,
    monthList,
    getCalculatedBalanceAsOf,
    matrixVersion
  ]);

  // Generate continuous daily matrix rows across monthList (starting on startDateObj with no prior dates)
  const matrixData = useMemo(() => {
    const rows = [];
    if (monthList.length === 0) return rows;

    const matrixObj = getDailyMatrix();
    const todayStr = `${todayObj.getFullYear()}-${String(todayObj.getMonth() + 1).padStart(2, '0')}-${String(todayObj.getDate()).padStart(2, '0')}`;

    // Rule A: single-account import mode only - 'all' view always projects
    const lockBoundary = (selectedAccountId !== 'all' && selectedAccount)
      ? computeEffectiveLockBoundary({
          account: selectedAccount,
          transactions,
          dailyMatrix: matrixObj,
          todayStr
        })
      : { isImportMode: false, effectiveLockEnd: null };
    const { isImportMode, effectiveLockEnd } = lockBoundary;

    let runningRegBeg = initialRegBeg;
    let runningExtraBeg = initialExtraBeg;
    const firstMonthStartDate = new Date(monthList[0].year, monthList[0].month, 1);
    const dayBeforeFirstMonth = new Date(firstMonthStartDate);
    dayBeforeFirstMonth.setDate(dayBeforeFirstMonth.getDate() - 1);
    const singleAccMeta = {
      ...budget,
      accounts: budget.accounts || [],
      people: budget.people || [],
      bills: budget.bills || [],
      lineItems: lineItems || []
    };
    const singleAccSeed = (selectedAccountId !== 'all' && selectedAccount)
      ? calculateRunningBalanceAsOf({
          targetAccountId: selectedAccountId,
          targetDate: dayBeforeFirstMonth,
          metadataState: singleAccMeta,
          dailyMatrix: matrixObj,
          transactions: transactions || [],
          lineItems: lineItems || [],
          detailed: true,
          includeBalanceHistory: true,
          todayStr
        })
      : null;
    const singleAccBalanceHistory = singleAccSeed?.balanceHistory instanceof Map ? singleAccSeed.balanceHistory : new Map();
    const singleAccFallbackStart = selectedAccount
      ? round2(parseMoney(selectedAccount.startingBalance, 0) + (showExtraColumns ? parseMoney(selectedAccount.extraStartingBalance, 0) : 0))
      : 0;
    const perAccBalanceHistory = new Map();
    const perAccRunningState = new Map();
    const perAccLockBoundaries = new Map();
    const depositDaysCache = new Map();
    if (selectedAccountId === 'all') {
      (budget.accounts || []).forEach(a => {
        const seed = calculateRunningBalanceAsOf({
          targetAccountId: a.id,
          targetDate: dayBeforeFirstMonth,
          metadataState: singleAccMeta,
          dailyMatrix: matrixObj,
          transactions: transactions || [],
          lineItems: lineItems || [],
          detailed: true,
          includeBalanceHistory: true,
          todayStr
        });
        perAccBalanceHistory.set(a.id, seed?.balanceHistory instanceof Map ? seed.balanceHistory : new Map());
        perAccRunningState.set(a.id, {
          reg: seed?.regEnding || 0,
          extra: a.enableExtraSavings !== false ? (seed?.extraEnding || 0) : 0
        });
        perAccLockBoundaries.set(a.id, computeEffectiveLockBoundary({
          account: a,
          transactions,
          dailyMatrix: matrixObj,
          todayStr
        }));
      });
    }

    const earnerPlanCache = new Map();
    accountPeople.forEach(p => {
      const planDep = round2(getPersonDepositAmountForAccount(p, selectedAccountId, budget));
      const planExtra = planDep > 0 ? round2(getPersonExtraSavingsDepositAmountForAccount(p, selectedAccountId, budget)) : 0;
      earnerPlanCache.set(p.id, { planDeposit: planDep, planExtra });
    });

    const billMonthStateCache = new Map();
    const getCachedBillMonthState = (bill, billAccId, mKey) => {
      const cacheKey = `${billAccId}_${bill.id}_${mKey}`;
      if (!billMonthStateCache.has(cacheKey)) {
        billMonthStateCache.set(cacheKey, resolveBillMonthState(bill, billAccId, mKey, {
          dailyMatrix: matrixObj,
          lineItems: lineItems || [],
          transactions: transactions || [],
          todayStr
        }));
      }
      return billMonthStateCache.get(cacheKey);
    };

    monthList.forEach(mItem => {
      const { year, month, monthKey, daysInMonth } = mItem;

      for (let day = 1; day <= daysInMonth; day++) {
        const dateObj = new Date(year, month, day);

        // Filter out dates before startDateObj - nothing before start date
        if (dateObj < startDateObj) {
          continue;
        }

        const dayOfWeekName = DAYS_OF_WEEK[dateObj.getDay()];
        const isPayday = people.some(p => isPersonDepositDay(p, year, month, day));
        const isToday = todayObj.getFullYear() === year && todayObj.getMonth() === month && todayObj.getDate() === day;

        const isoDate = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        // Shared lock boundary anchored to authentic historical bank activity.
        // Stored credit cells on unlocked dates still win via allocateEarnerCredit.
        const isLockedDay = Boolean(isImportMode && effectiveLockEnd && isoDate <= effectiveLockEnd);

        // 1. Credits (Deposits) for enabled account earners
        const personCredits = {};
        const personCreditSources = {};
        const personCreditOffSchedule = {};
        let totalRegCredits = 0;
        let dayExtraAdd = 0;

        accountPeople.forEach(p => {
          const plan = earnerPlanCache.get(p.id);

          const alloc = allocateEarnerCredit(p, selectedAccountId, year, month, day, budget, matrixObj, {
            isLockedDay: isLockedDay,
            planDeposit: plan?.planDeposit,
            planExtra: plan?.planExtra,
            depositDaysCache
          });
          personCredits[p.id] = alloc.earnerDeposit;
          personCreditSources[p.id] = alloc.source;

          const depCacheKey = `${p.id}_${year}_${month}`;
          let depDaySet = depositDaysCache.get(depCacheKey);
          if (!depDaySet) {
            depDaySet = new Set(getPersonDepositDatesForMonth(p, year, month).map(dObj => dObj.getDate()));
            depositDaysCache.set(depCacheKey, depDaySet);
          }
          personCreditOffSchedule[p.id] = Boolean(
            alloc.earnerDeposit > 0 &&
            alloc.source !== LEDGER_SOURCE.PROJECTED &&
            !depDaySet.has(day)
          );

          const earnerExtra = alloc.earnerExtra;
          const earnerReg = alloc.earnerReg;

          dayExtraAdd += earnerExtra;
          totalRegCredits += earnerReg;
        });

        // 2. Individual Bill Deductions
        const billValues = {};
        const billStatuses = {};
        let totalDayBills = 0;

        allBillsForMath.forEach(b => {
          const billAccId = selectedAccountId === 'all' ? b.accountId : selectedAccountId;
          const monthState = getCachedBillMonthState(b, billAccId, monthKey);
          const resolved = resolveBillDayValue(b, billAccId, year, month, day, {
            dailyMatrix: matrixObj,
            monthState,
            isLockedDay,
            todayStr
          });

          billValues[b.id] = resolved.amount;
          billStatuses[b.id] = resolved.status;
          totalDayBills = round2(totalDayBills + resolved.amount);
        });

        // 3. Interest (routes to Reg; signed by entry type; auto-estimated when enabled and no actual in window)
        let interestAmt = 0;
        let interestStatus = 'none';
        let interestIsEstimated = false;
        if (selectedAccountId === 'all') {
          let anyEst = false;
          let anyUnpaid = false;
          let anyActual = false;
          budget.accounts.forEach(a => {
            const accShowExtra = a.enableExtraSavings !== false;
            const accLock = perAccLockBoundaries.get(a.id);
            const isAccLocked = Boolean(accLock?.isImportMode && accLock?.effectiveLockEnd && isoDate <= accLock.effectiveLockEnd);
            const accFallback = round2(parseMoney(a.startingBalance, 0) + (accShowExtra ? parseMoney(a.extraStartingBalance, 0) : 0));
            const accHist = perAccBalanceHistory.get(a.id);
            const accRun = perAccRunningState.get(a.id) || { reg: parseMoney(a.startingBalance, 0), extra: accShowExtra ? parseMoney(a.extraStartingBalance, 0) : 0 };
            const accPeople = (a.enabledEarners && Array.isArray(a.enabledEarners) && a.enabledEarners.length > 0)
              ? people.filter(p => a.enabledEarners.includes(p.id))
              : people;
            let accRegCredits = 0;
            let accExtraAdd = 0;
            accPeople.forEach(p => {
              const alloc = allocateEarnerCredit(p, a.id, year, month, day, budget, matrixObj, {
                isLockedDay: isAccLocked,
                depositDaysCache
              });
              accRegCredits = round2(accRegCredits + alloc.earnerReg);
              accExtraAdd = round2(accExtraAdd + alloc.earnerExtra);
            });
            let accBills = 0;
            allBillsForMath.forEach(b => {
              if (b.accountId !== a.id) return;
              const monthState = getCachedBillMonthState(b, a.id, monthKey);
              const resolvedAccBill = resolveBillDayValue(b, a.id, year, month, day, {
                dailyMatrix: matrixObj,
                monthState,
                isLockedDay: isAccLocked,
                todayStr
              });
              accBills = round2(accBills + resolvedAccBill.amount);
            });
            const accOther = round2(
              parseMoney(getDailyMatrixCell(a.id, monthKey, day, 'other_amount'), 0) +
              parseMoney(getDailyMatrixCell(a.id, monthKey, day, 'other_credit_amount'), 0)
            );
            const accPreInt = applyBucketRoutingAndSpillover({
              runningReg: accRun.reg,
              runningExtra: accRun.extra,
              regCredits: accRegCredits,
              dayBills: accBills,
              interestAmt: 0,
              extraAdd: accExtraAdd,
              otherAmt: accOther,
              showExtra: accShowExtra
            });
            const res = resolveAccountInterestForDate({
              account: a,
              year,
              month,
              day,
              dailyMatrix: matrixObj,
              transactions,
              isLockedDay: isAccLocked,
              todayStr,
              balanceHistory: accHist,
              currentDayPreInterestBalance: accPreInt.totalEnd,
              fallbackBalance: accFallback
            });
            const accPostInt = applyBucketRoutingAndSpillover({
              runningReg: accRun.reg,
              runningExtra: accRun.extra,
              regCredits: accRegCredits,
              dayBills: accBills,
              interestAmt: res.amount,
              extraAdd: accExtraAdd,
              otherAmt: accOther,
              showExtra: accShowExtra
            });
            accRun.reg = accPostInt.regEnding;
            accRun.extra = accPostInt.extraEnding;
            perAccRunningState.set(a.id, accRun);
            if (accHist) accHist.set(isoDate, accPostInt.totalEnd);
            interestAmt = round2(interestAmt + res.amount);
            if (res.status === 'actual' && res.amount !== 0) anyActual = true;
            if (res.status === 'unpaid_planned' && res.amount !== 0) anyUnpaid = true;
            if (res.status === 'estimated' && res.amount !== 0) anyEst = true;
          });
          if (anyActual) interestStatus = 'actual';
          else if (anyUnpaid) { interestStatus = 'unpaid_planned'; interestIsEstimated = true; }
          else if (anyEst) { interestStatus = 'estimated'; interestIsEstimated = true; }
        } else if (selectedAccount) {
          // Pre-interest ending total balance avoids circularity
          const preOther = round2(
            parseMoney(getDailyMatrixCell(selectedAccountId, monthKey, day, 'other_amount'), 0) +
            parseMoney(getDailyMatrixCell(selectedAccountId, monthKey, day, 'other_credit_amount'), 0)
          );
          const preInt = applyBucketRoutingAndSpillover({
            runningReg: runningRegBeg,
            runningExtra: runningExtraBeg,
            regCredits: totalRegCredits,
            dayBills: totalDayBills,
            interestAmt: 0,
            extraAdd: dayExtraAdd,
            otherAmt: preOther,
            showExtra: showExtraColumns
          });
          const res = resolveAccountInterestForDate({
            account: selectedAccount,
            year,
            month,
            day,
            dailyMatrix: matrixObj,
            transactions,
            isLockedDay,
            todayStr,
            balanceHistory: singleAccBalanceHistory,
            currentDayPreInterestBalance: preInt.totalEnd,
            fallbackBalance: singleAccFallbackStart
          });
          interestAmt = res.amount;
          interestStatus = res.status;
          interestIsEstimated = res.isEstimated;
        }
        interestAmt = round2(interestAmt);

        // 4. Other (consolidated credit and debit; routes to Extra when enabled, Reg fallback otherwise)
        let otherAmt = 0;
        let rawOtherDesc = '';

        if (selectedAccountId === 'all') {
          budget.accounts.forEach(a => {
            const customOther = getDailyMatrixCell(a.id, monthKey, day, 'other_amount');
            const customOtherCredit = getDailyMatrixCell(a.id, monthKey, day, 'other_credit_amount');
            if (customOther !== undefined) otherAmt += parseMoney(customOther, 0);
            if (customOtherCredit !== undefined) otherAmt += parseMoney(customOtherCredit, 0);

            const d1 = formatSafeLabel(getDailyMatrixCell(a.id, monthKey, day, 'other_desc'), '');
            const d2 = formatSafeLabel(getDailyMatrixCell(a.id, monthKey, day, 'other_credit_desc'), '');
            const desc = d1 && d2 ? `${d1} | ${d2}` : (d1 || d2);
            if (desc) {
              rawOtherDesc = rawOtherDesc ? `${rawOtherDesc} | ${desc}` : desc;
            }
          });
        } else {
          const customOther = getDailyMatrixCell(selectedAccountId, monthKey, day, 'other_amount');
          const customOtherCredit = getDailyMatrixCell(selectedAccountId, monthKey, day, 'other_credit_amount');
          if (customOther !== undefined) otherAmt += parseMoney(customOther, 0);
          if (customOtherCredit !== undefined) otherAmt += parseMoney(customOtherCredit, 0);

          const d1 = formatSafeLabel(getDailyMatrixCell(selectedAccountId, monthKey, day, 'other_desc'), '');
          const d2 = formatSafeLabel(getDailyMatrixCell(selectedAccountId, monthKey, day, 'other_credit_desc'), '');
          rawOtherDesc = d1 && d2 ? `${d1} | ${d2}` : (d1 || d2);
        }

        otherAmt = round2(otherAmt);
        const customOtherDesc = rawOtherDesc.replace(/^Other\s*\$?\s*\(?(.*?)\)?$/i, '$1').trim();

        // Ending formula: Interest routes to Reg; Other routes to Extra (falls back to Reg if Extra is disabled).
        // Bidirectional spillover keeps Extra >= 0 when Reg > 0 and covers Reg shortfalls from Extra.
        const {
          regEnding,
          extraEnding,
          totalEnd,
          spilloverToReg,
          spilloverToExtra
        } = applyBucketRoutingAndSpillover({
          runningReg: runningRegBeg,
          runningExtra: runningExtraBeg,
          regCredits: totalRegCredits,
          dayBills: totalDayBills,
          interestAmt,
          extraAdd: dayExtraAdd,
          otherAmt,
          showExtra: showExtraColumns
        });
        const isHistoricalLock = isLockedDay;
        const totalBeg = round2(runningRegBeg + (showExtraColumns ? runningExtraBeg : 0));

        const isStartRow = (
          dateObj.getFullYear() === startDateObj.getFullYear() &&
          dateObj.getMonth() === startDateObj.getMonth() &&
          dateObj.getDate() === startDateObj.getDate()
        ) || (
          rows.length === 0 && dateObj <= startDateObj
        );

        rows.push({
          rowKey: `${monthKey}-${day}`,
          day,
          month,
          year,
          monthKey,
          isFirstDayOfMonth: day === 1,
          isStartRow,
          monthLabel: `${MONTHS[month]} ${year}`,
          dateFormatted: `${month + 1}/${day}/${year}`,
          dayOfWeekName,
          isPayday,
          isToday,
          totalBeg,
          regBeg: round2(runningRegBeg),
          extraBeg: round2(runningExtraBeg),
          personCredits,
          personCreditSources,
          personCreditOffSchedule,
          totalRegCredits,
          interestAmt: round2(interestAmt),
          interestStatus,
          interestIsEstimated,
          billValues,
          billStatuses,
          otherAmt: round2(otherAmt),
          otherDesc: customOtherDesc,
          regEnding,
          extraEnding,
          totalEnd,
          spilloverToReg,
          spilloverToExtra,
          reg: regEnding,
          extra: extraEnding,
          total: totalEnd,
          isDeficit: totalEnd < 0,
          isHistoricalLock
        });

        // Carry ending balances forward as the next day's opening
        singleAccBalanceHistory.set(isoDate, totalEnd);
        runningRegBeg = regEnding;
        runningExtraBeg = extraEnding;
      }
    });

    return rows;
  }, [
    monthList,
    selectedAccountId,
    selectedAccount,
    budget.accounts,
    accountBills,
    allBillsForMath,
    accountPeople,
    people,
    getDailyMatrixCell,
    todayObj,
    startDateObj,
    showExtraColumns,
    initialRegBeg,
    initialExtraBeg,
    getActualAmount,
    isPersonDepositDay,
    getPersonDepositAmountForAccount,
    getPersonExtraSavingsDepositAmountForAccount,
    matrixVersion,
    lineItems,
    transactions
  ]);

  // Filter state (Status & Search query)
  const [filterStatus, setFilterStatus] = useState('all'); // 'all' | 'deficit' | 'locked' | 'payday'
  const [searchQuery, setSearchQuery] = useState('');
  const isFiltered = Boolean((searchQuery || '').trim()) || filterStatus !== 'all';
  const isFilteredRef = useRef(isFiltered);
  isFilteredRef.current = isFiltered;
  const wasFilteredRef = useRef(false);
  const preFilterAnchorRef = useRef(null);
  const programmaticScrollTimerRef = useRef(null);
  const filterRestoreRafRef = useRef(null);

  const filteredMatrixData = useMemo(() => {
    const q = (searchQuery || '').trim().toLowerCase();
    if (filterStatus === 'all' && !q) return matrixData;

    return matrixData.filter(row => {
      if (filterStatus === 'deficit' && !row.isDeficit) return false;
      if (filterStatus === 'locked' && !row.isHistoricalLock) return false;
      if (filterStatus === 'payday' && !row.isPayday) return false;

      if (q) {
        const matchesDate = row.dateFormatted?.includes(q) || row.dayOfWeekName?.toLowerCase().includes(q);
        const matchesOther = row.otherDesc?.toLowerCase().includes(q);
        const matchesInterestKeyword = q.includes('interest') && Boolean(row.interestAmt && row.interestAmt !== 0);
        const matchesBill = accountBills.some(b => {
          const val = row.billValues?.[b.id];
          if (val && val !== 0) {
            return b.name.toLowerCase().includes(q) || (b.notes && b.notes.toLowerCase().includes(q));
          }
          return false;
        });
        const matchesPerson = Object.entries(row.personCredits || {}).some(([personId, amt]) => {
          if (amt && amt !== 0) {
            const person = people.find(p => p.id === personId);
            return person?.name?.toLowerCase().includes(q);
          }
          return false;
        });
        // Numeric/currency search: matches both positive ("44.99") and negative ("-44.99") queries
        const normalizedNumQ = q.replace(/[$,+\s]/g, '');
        const isNumericQuery = /^-?\d+(\.\d+)?$/.test(normalizedNumQ);
        let matchesAmount = false;
        if (isNumericQuery) {
          const queryAbs = Math.abs(parseMoney(normalizedNumQ, NaN));
          const queryDigits = normalizedNumQ.replace(/^-/, '');
          const cellMatches = (amt) => {
            const clean = round2(amt, 0);
            if (clean === 0) return false;
            const absVal = Math.abs(clean);
            if (Number.isFinite(queryAbs) && Math.abs(absVal - queryAbs) < 0.005) return true;
            return absVal.toFixed(2).includes(queryDigits);
          };
          matchesAmount =
            cellMatches(row.interestAmt) ||
            cellMatches(row.otherAmt) ||
            Object.values(row.billValues || {}).some(cellMatches) ||
            Object.values(row.personCredits || {}).some(cellMatches);
        }
        if (!matchesDate && !matchesOther && !matchesInterestKeyword && !matchesBill && !matchesPerson && !matchesAmount) {
          return false;
        }
      }
      return true;
    });
  }, [matrixData, filterStatus, searchQuery, accountBills, people]);

  // Group matrix rows by month so each month gets its own tbody with a sticky month banner
  const monthGroups = useMemo(() => {
    const groups = [];
    let currentGroup = null;
    filteredMatrixData.forEach(row => {
      if (!currentGroup || currentGroup.monthKey !== row.monthKey) {
        currentGroup = {
          monthKey: row.monthKey,
          month: row.month,
          year: row.year,
          monthLabel: row.monthLabel,
          rows: []
        };
        groups.push(currentGroup);
      }
      currentGroup.rows.push(row);
    });
    return groups;
  }, [filteredMatrixData]);

  const containerRef = useRef(null);
  const scrollRafIdRef = useRef(null);

  const startProgrammaticScrollLock = useCallback((durationMs = 400) => {
    isProgrammaticScrollRef.current = true;
    if (scrollRafIdRef.current) {
      cancelAnimationFrame(scrollRafIdRef.current);
      scrollRafIdRef.current = null;
    }
    if (programmaticScrollTimerRef.current) {
      clearTimeout(programmaticScrollTimerRef.current);
    }
    programmaticScrollTimerRef.current = setTimeout(() => {
      programmaticScrollTimerRef.current = null;
      isProgrammaticScrollRef.current = false;
    }, durationMs);
  }, []);

  const alignContainerToAnchor = useCallback((anchor) => {
    const c = containerRef.current;
    if (!c || !anchor) return false;
    const targetEl =
      (anchor.rowKey && c.querySelector(`tr[data-rowkey="${anchor.rowKey}"]`)) ||
      c.querySelector(`tr[data-month-header="${anchor.year}-${anchor.month}"]`) ||
      c.querySelector(`tr[data-rowkey="${anchor.year}-${String(anchor.month + 1).padStart(2, '0')}-1"]`);
    if (!targetEl) return false;
    const theadHeight = c.querySelector('thead')?.getBoundingClientRect().height || 64;
    const targetRect = targetEl.getBoundingClientRect();
    const containerRect = c.getBoundingClientRect();
    const delta = targetRect.top - containerRect.top - theadHeight;
    if (Math.abs(delta) > 1) {
      c.scrollTop = Math.max(0, c.scrollTop + delta);
    }
    return true;
  }, []);

  const capturePreFilterAnchor = useCallback(() => {
    if (isFilteredRef.current) return;
    const c = containerRef.current;
    let rowKey = null;
    if (c) {
      const rect = c.getBoundingClientRect();
      const theadHeight = c.querySelector('thead')?.getBoundingClientRect().height || 64;
      const el = document.elementFromPoint(rect.left + 50, rect.top + theadHeight + 8);
      const row = el?.closest('tr[data-rowkey]');
      if (row) {
        const rowYear = parseInt(row.getAttribute('data-year'), 10);
        const rowMonth = parseInt(row.getAttribute('data-month'), 10);
        if (rowYear === selectedYear && rowMonth === selectedMonth) {
          rowKey = row.getAttribute('data-rowkey');
        }
      }
    }
    preFilterAnchorRef.current = {
      year: selectedYear,
      month: selectedMonth,
      rowKey
    };
  }, [selectedYear, selectedMonth]);

  useEffect(() => {
    return () => {
      if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
      if (filterRestoreRafRef.current) cancelAnimationFrame(filterRestoreRafRef.current);
    };
  }, []);

  // Jump to Today action (called by button click or keyboard shortcut Ctrl/Cmd+J or T)
  const jumpToToday = useCallback(() => {
    const now = new Date();
    const curYear = now.getFullYear();
    const curMonth = now.getMonth();
    setSelectedMonth(curMonth);
    setSelectedYear(curYear);
    if (isFilteredRef.current) {
      preFilterAnchorRef.current = { year: curYear, month: curMonth, rowKey: null };
    }

    if (curYear < yearRange.startYear || curYear > yearRange.endYear) {
      pendingScrollTargetRef.current = 'today';
      setYearRange({
        startYear: Math.max(startDateObj.getFullYear(), curYear - 1),
        endYear: curYear + 1
      });
    } else {
      startProgrammaticScrollLock(400);
      if (todayRowRef.current) {
        todayRowRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }, [yearRange, startDateObj, startProgrammaticScrollLock]);

  // Keyboard shortcut listener: Ctrl+J / Cmd+J or T (when outside inputs) to jump to today
  useEffect(() => {
    const handleKeyDown = (e) => {
      const isInput = e.target.closest('input, textarea, select, [contenteditable="true"]');
      if ((e.ctrlKey || e.metaKey) && (e.key === 'j' || e.key === 'J')) {
        e.preventDefault();
        jumpToToday();
      } else if (!isInput && (e.key === 't' || e.key === 'T')) {
        e.preventDefault();
        jumpToToday();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [jumpToToday]);

  // Arrow & Tab cell navigation across the spreadsheet matrix
  const handleGridKeyDown = useCallback((e) => {
    if (isDraggingRef.current) return;
    const targetCell = e.target.closest('[data-matrix-cell="true"]');
    if (!targetCell) return;
    const isInput = e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA';

    if (e.key === 'Tab' || (!isInput && (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'ArrowDown'))) {
      const allCells = Array.from(containerRef.current?.querySelectorAll('[data-matrix-cell="true"]') || []);
      const currentIndex = allCells.indexOf(targetCell);
      if (currentIndex === -1) return;

      let nextIndex = -1;
      if (e.key === 'Tab') {
        e.preventDefault();
        nextIndex = e.shiftKey ? currentIndex - 1 : currentIndex + 1;
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        nextIndex = currentIndex + 1;
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        nextIndex = currentIndex - 1;
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const currentRow = targetCell.closest('tr');
        const nextRow = e.key === 'ArrowDown' ? currentRow?.nextElementSibling : currentRow?.previousElementSibling;
        if (nextRow) {
          const cellIndexInRow = Array.from(currentRow.children).indexOf(targetCell.closest('td'));
          const targetTd = nextRow.children[cellIndexInRow];
          const nextCell = targetTd?.querySelector('[data-matrix-cell="true"]');
          if (nextCell) {
            const focusable = nextCell.querySelector('input, button, [tabindex="0"]') || nextCell;
            focusable.focus();
            return;
          }
        }
      }

      if (nextIndex >= 0 && nextIndex < allCells.length) {
        const nextCell = allCells[nextIndex];
        const focusable = nextCell.querySelector('input, button, [tabindex="0"]') || nextCell;
        focusable.focus();
      }
    }
  }, []);

  // P1-6: Synchronously restore scroll position before paint and before IntersectionObserver re-attaches
  // when clearing a search or status filter (isFiltered: true -> false).
  useLayoutEffect(() => {
    const wasFiltered = wasFilteredRef.current;
    wasFilteredRef.current = isFiltered;

    if (!wasFiltered && isFiltered) {
      if (!preFilterAnchorRef.current) {
        preFilterAnchorRef.current = {
          year: selectedYear,
          month: selectedMonth,
          rowKey: null
        };
      }
      return;
    }

    if (wasFiltered && !isFiltered) {
      const anchor = preFilterAnchorRef.current || {
        year: selectedYear,
        month: selectedMonth,
        rowKey: null
      };
      preFilterAnchorRef.current = null;

      startProgrammaticScrollLock(400);
      if (anchor.year !== selectedYear) setSelectedYear(anchor.year);
      if (anchor.month !== selectedMonth) setSelectedMonth(anchor.month);

      alignContainerToAnchor(anchor);

      if (filterRestoreRafRef.current) {
        cancelAnimationFrame(filterRestoreRafRef.current);
      }
      filterRestoreRafRef.current = requestAnimationFrame(() => {
        filterRestoreRafRef.current = null;
        alignContainerToAnchor(anchor);
        startProgrammaticScrollLock(250);
      });
    }
  }, [isFiltered, selectedYear, selectedMonth, alignContainerToAnchor, startProgrammaticScrollLock]);

  // Sync toolbar Month & Year selector using IntersectionObserver on month headers (zero forced reflows)
  // P1-6: Never mutate selectedMonth/selectedYear while a search or status filter is active.
  useEffect(() => {
    if (isFiltered) return;
    const container = containerRef.current;
    if (!container) return;

    const headers = container.querySelectorAll('tr[data-month-header]');
    if (!headers.length) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (isDraggingRef.current) return;
        if (isProgrammaticScrollRef.current || isFilteredRef.current) return;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const raw = entry.target.getAttribute('data-month-header');
            if (raw) {
              const [yStr, mStr] = raw.split('-');
              const y = parseInt(yStr, 10);
              const m = parseInt(mStr, 10);
              if (!isNaN(m)) {
                setSelectedMonth(prev => prev !== m ? m : prev);
              }
              if (!isNaN(y)) {
                setSelectedYear(prev => prev !== y ? y : prev);
              }
            }
          }
        }
      },
      {
        root: container,
        rootMargin: '0px 0px -75% 0px',
        threshold: 0
      }
    );

    headers.forEach(h => observer.observe(h));
    return () => observer.disconnect();
  }, [monthGroups, isFiltered]);

  // Handle programmatic scroll target when year/month changes outside the loaded window
  useEffect(() => {
    if (pendingScrollTargetRef.current) {
      const target = pendingScrollTargetRef.current;
      pendingScrollTargetRef.current = null;
      startProgrammaticScrollLock(400);
      if (target === 'today') {
        todayRowRef.current?.scrollIntoView({ behavior: 'auto', block: 'center' });
      } else {
        const targetEl = containerRef.current?.querySelector(`tr[data-rowkey="${target}"]`);
        targetEl?.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
    }
  }, [monthGroups, startProgrammaticScrollLock]);

  // Scroll to selected month when user picks a new month from the dropdown
  const handleMonthSelect = (m) => {
    setSelectedMonth(m);
    if (isFilteredRef.current) {
      preFilterAnchorRef.current = { year: selectedYear, month: m, rowKey: null };
    }
    const targetKey = `${selectedYear}-${String(m + 1).padStart(2, '0')}-1`;
    const targetEl = containerRef.current?.querySelector(`tr[data-rowkey="${targetKey}"]`);
    if (targetEl) {
      startProgrammaticScrollLock(400);
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  // Scroll to selected year when user changes year
  const handleYearSelect = (y) => {
    if (isNaN(y) || y < 2000 || y > 2100) return;
    setSelectedYear(y);
    if (isFilteredRef.current) {
      preFilterAnchorRef.current = { year: y, month: selectedMonth, rowKey: null };
    }
    const targetKey = `${y}-${String(selectedMonth + 1).padStart(2, '0')}-1`;
    if (y < yearRange.startYear || y > yearRange.endYear) {
      pendingScrollTargetRef.current = targetKey;
      setYearRange({
        startYear: Math.max(startDateObj.getFullYear(), y - 1),
        endYear: y + 1
      });
    } else {
      const targetEl = containerRef.current?.querySelector(`tr[data-rowkey="${targetKey}"]`);
      if (targetEl) {
        startProgrammaticScrollLock(400);
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  };

  // Initial scroll to today on mount
  useEffect(() => {
    if (todayRowRef.current) {
      todayRowRef.current.scrollIntoView({ behavior: 'auto', block: 'center' });
    }
  }, []);

  // Synchronize active month & year on scroll, auto-expand years at boundaries, and dismiss tooltip
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleScroll = () => {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
        hoverTimeoutRef.current = null;
      }
      setHoveredHeader(null);

      if (scrollRafIdRef.current) return;
      scrollRafIdRef.current = requestAnimationFrame(() => {
        scrollRafIdRef.current = null;
        const c = containerRef.current;
        if (!c) return;

        // P1-6: Do not auto-expand years or mutate active month while filtered, dragging, or during programmatic scroll restore
        if (isDraggingRef.current) return;
        if (isFilteredRef.current || isProgrammaticScrollRef.current) return;

        // Auto-expand next year when scrolling near the end of loaded months
        const distanceToBottom = c.scrollHeight - c.scrollTop - c.clientHeight;
        if (distanceToBottom < 800) {
          setYearRange(prev => {
            if (prev.endYear < 2050) {
              return { ...prev, endYear: prev.endYear + 1 };
            }
            return prev;
          });
        }

        // Prepend previous year when scrolling near top (if after account start date)
        if (c.scrollTop < 400) {
          const minStartYear = startDateObj.getFullYear();
          setYearRange(prev => {
            if (prev.startYear > minStartYear) {
              pendingPrependScrollRef.current = {
                oldScrollHeight: c.scrollHeight,
                oldScrollTop: c.scrollTop
              };
              return { ...prev, startYear: prev.startYear - 1 };
            }
            return prev;
          });
        }

        // Synchronize selectedMonth and selectedYear to the top visible row
        if (!isProgrammaticScrollRef.current) {
          const containerRect = c.getBoundingClientRect();
          const topY = containerRect.top + 70;
          const el = document.elementFromPoint(containerRect.left + 50, topY);
          const monthHeader = el?.closest('tr[data-month-header]');
          if (monthHeader) {
            const raw = monthHeader.getAttribute('data-month-header');
            if (raw) {
              const [yStr, mStr] = raw.split('-');
              const y = parseInt(yStr, 10);
              const m = parseInt(mStr, 10);
              if (!isNaN(y)) setSelectedYear(prev => prev !== y ? y : prev);
              if (!isNaN(m)) setSelectedMonth(prev => prev !== m ? m : prev);
            }
          } else {
            const row = el?.closest('tr[data-year]');
            if (row) {
              const y = parseInt(row.getAttribute('data-year'), 10);
              const m = parseInt(row.getAttribute('data-month'), 10);
              if (!isNaN(y)) setSelectedYear(prev => prev !== y ? y : prev);
              if (!isNaN(m)) setSelectedMonth(prev => prev !== m ? m : prev);
            }
          }
        }
      });
    };

    container.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('scroll', handleScroll, { passive: true });

    return () => {
      container.removeEventListener('scroll', handleScroll);
      window.removeEventListener('scroll', handleScroll);
      if (scrollRafIdRef.current) cancelAnimationFrame(scrollRafIdRef.current);
      if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
    };
  }, [startDateObj]);

  // Column totals for selected month
  const columnTotals = useMemo(() => {
    const totals = {
      regCredits: {},
      bills: {},
      billsActual: {},
      billsUnpaidPlanned: {},
      billsPlanned: {},
      interest: 0,
      interestActual: 0,
      interestEstimated: 0,
      interestInflows: 0,
      interestOutflows: 0,
      other: 0,
      totalRegCredits: 0,
      totalBills: 0,
      totalBillsActual: 0,
      totalBillsUnpaidPlanned: 0,
      totalBillsPlanned: 0
    };

    accountPeople.forEach(p => {
      totals.regCredits[p.id] = 0;
    });

    accountBills.forEach(b => {
      totals.bills[b.id] = 0;
      totals.billsActual[b.id] = 0;
      totals.billsUnpaidPlanned[b.id] = 0;
      totals.billsPlanned[b.id] = 0;
    });

    const selectedMonthRows = matrixData.filter(r => r.month === selectedMonth && r.year === selectedYear);

    selectedMonthRows.forEach(r => {
      accountPeople.forEach(p => {
        totals.regCredits[p.id] += r.personCredits[p.id] || 0;
      });

      accountBills.forEach(b => {
        const amt = round2(r.billValues[b.id] || 0);
        const status = r.billStatuses?.[b.id] || null;
        totals.bills[b.id] = round2((totals.bills[b.id] || 0) + amt);
        if (amt !== 0) {
          if (status === 'actual') {
            totals.billsActual[b.id] = round2((totals.billsActual[b.id] || 0) + amt);
          } else if (status === 'unpaid_planned') {
            totals.billsUnpaidPlanned[b.id] = round2((totals.billsUnpaidPlanned[b.id] || 0) + amt);
          } else if (status === 'planned') {
            totals.billsPlanned[b.id] = round2((totals.billsPlanned[b.id] || 0) + amt);
          }
        }
      });

      const rowInt = round2(r.interestAmt || 0);
      totals.interest += rowInt;
      if (r.interestIsEstimated) {
        totals.interestEstimated = round2(totals.interestEstimated + rowInt);
      } else if (rowInt !== 0) {
        totals.interestActual = round2(totals.interestActual + rowInt);
      }
      if (rowInt > 0) totals.interestInflows = round2(totals.interestInflows + rowInt);
      if (rowInt < 0) totals.interestOutflows = round2(totals.interestOutflows + Math.abs(rowInt));

      totals.other += r.otherAmt || 0;
      totals.totalRegCredits += r.totalRegCredits;
    });

    totals.interest = round2(totals.interest);
    totals.interestInflows = round2(totals.interestInflows);
    totals.interestOutflows = round2(totals.interestOutflows);
    totals.other = round2(totals.other);
    totals.totalRegCredits = round2(totals.totalRegCredits);
    totals.totalBills = round2(Object.values(totals.bills).reduce((s, v) => s + v, 0));
    totals.totalBillsActual = round2(Object.values(totals.billsActual).reduce((s, v) => s + v, 0));
    totals.totalBillsUnpaidPlanned = round2(Object.values(totals.billsUnpaidPlanned).reduce((s, v) => s + v, 0));
    totals.totalBillsPlanned = round2(Object.values(totals.billsPlanned).reduce((s, v) => s + v, 0));

    return totals;
  }, [matrixData, selectedMonth, selectedYear, accountPeople, accountBills]);

  const finalEndingBalance = useMemo(() => {
    const selectedMonthRows = matrixData.filter(r => r.month === selectedMonth && r.year === selectedYear);
    if (selectedMonthRows.length > 0) {
      return selectedMonthRows[selectedMonthRows.length - 1].totalEnd;
    }
    return matrixData[matrixData.length - 1]?.totalEnd || 0;
  }, [matrixData, selectedMonth, selectedYear]);

  // Interest header tooltip metadata for selected account (or combined summary)
  const interestHeaderMeta = useMemo(() => {
    const matrixObj = getDailyMatrix ? getDailyMatrix() : {};
    const todayIso = formatLocalIso(todayObj);
    const cutoffIso = formatLocalIso(tooltipCutoffDate);
    const ytdYear = tooltipCutoffDate.getFullYear();
    const ytdTotal = getAccountInterestYtd({
      accountId: selectedAccountId,
      year: ytdYear,
      dailyMatrix: matrixObj,
      transactions: transactions || budget.transactions || [],
      asOfIso: cutoffIso
    });

    if (selectedAccountId === 'all' || !selectedAccount) {
      const enabledCount = (budget.accounts || []).filter(a => resolveAccountInterestConfig(a).enabled).length;
      return {
        enabled: enabledCount > 0,
        apyPercent: 0,
        scheduleLabel: enabledCount > 0 ? `${enabledCount} account(s) auto-interest` : 'Auto-interest disabled',
        nextCreditDate: null,
        nextEstimatedAmount: 0,
        ytdTotal,
        ytdYear,
        aliases: DEFAULT_INTEREST_ALIASES
      };
    }

    const cfg = resolveAccountInterestConfig(selectedAccount);
    const nextCreditDate = cfg.enabled ? getNextInterestCreditDate(cfg, todayIso) : null;
    let nextEstimatedAmount = 0;
    let accrualWindowLabel = null;
    if (nextCreditDate) {
      const [ny, nm] = nextCreditDate.split('-').map(Number);
      const period = getInterestAccrualPeriodForMonth(cfg, ny, nm - 1, {
        accountId: selectedAccountId,
        dailyMatrix: matrixObj,
        transactions: transactions || budget.transactions || []
      });
      accrualWindowLabel = `${period.startIso.slice(5)} - ${period.endIso.slice(5)} (${period.days}d)`;

      const nextRow = matrixData.find(r => `${r.monthKey}-${String(r.day).padStart(2, '0')}` === nextCreditDate);
      if (nextRow) {
        nextEstimatedAmount = round2(nextRow.interestAmt || 0);
      } else {
        const estRes = estimateAccountInterestForCreditDate({
          accountId: selectedAccountId,
          creditIso: nextCreditDate,
          todayStr: todayIso,
          budget: {
            ...budget,
            transactions: transactions || budget.transactions || [],
            lineItems: lineItems || budget.lineItems || []
          },
          dailyMatrix: matrixObj
        });
        nextEstimatedAmount = round2(estRes.amount || 0);
      }
    }

    return {
      enabled: cfg.enabled,
      apyPercent: cfg.apyPercent,
      scheduleLabel: describeInterestSchedule(cfg),
      accrualWindowLabel,
      nextCreditDate,
      nextEstimatedAmount,
      ytdTotal,
      ytdYear,
      aliases: Array.isArray(selectedAccount.interestAliases) && selectedAccount.interestAliases.length > 0
        ? selectedAccount.interestAliases
        : DEFAULT_INTEREST_ALIASES
    };
  }, [selectedAccountId, selectedAccount, budget.accounts, budget.bills, budget.people, budget.fundingGoals, budget.transactions, transactions, lineItems, getDailyMatrix, tooltipCutoffDate, todayObj, matrixData, matrixVersion, getCalculatedBalanceAsOf]);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={matrixCollisionDetection}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <ActiveDragContext.Provider value={activeDragField}>
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-2xl border border-slate-800 glass-panel shadow-2xl">

      {/* Compact Fixed Toolbar Header - Scooted to Left for Maximum Workspace */}
      <div className="relative z-50 bg-slate-950/95 backdrop-blur border-b border-slate-800 px-3 py-1.5 min-h-[42px] flex items-center justify-between gap-3 shadow-lg shrink-0 whitespace-nowrap text-xs">
        <div className="flex items-center gap-2 flex-shrink-0">
          {/* Account Selector */}
          <div className="flex items-center gap-1.5 bg-slate-800/90 hover:bg-slate-800 px-2.5 py-1 rounded-lg border border-slate-700 hover:border-blue-500/50 shadow-sm transition-all text-xs">
            <Filter className="w-3.5 h-3.5 text-blue-400" />
            <select
              value={selectedAccountId}
              onChange={e => {
                hasUserSelectedAccountRef.current = true;
                const nextId = e.target.value;
                const curYear = selectedYear || today.getFullYear();
                const minYear = startDateObj ? startDateObj.getFullYear() : curYear;
                setYearRange({
                  startYear: Math.max(minYear, curYear),
                  endYear: curYear + 1
                });
                React.startTransition(() => {
                  setSelectedAccountId(nextId);
                });
              }}
              className="bg-transparent text-xs font-bold text-slate-100 focus:outline-none cursor-pointer"
            >
              <option value="all" className="bg-slate-900 text-slate-100 py-1">All Accounts Combined</option>
              {budget.accounts.map(acc => (
                <option key={acc.id} value={acc.id} className="bg-slate-900 text-slate-100 py-1">{acc.name}</option>
              ))}
            </select>
          </div>

          {/* Earner / Creditor Filter Popover */}
          <div className="relative" ref={earnerDropdownRef}>
            <button
              type="button"
              onClick={() => setShowEarnerDropdown(!showEarnerDropdown)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-bold text-xs shadow-sm transition-all cursor-pointer ${
                accountPeople.length < people.length
                  ? 'bg-emerald-950/80 text-emerald-300 border-emerald-500/60 hover:bg-emerald-900/80'
                  : 'bg-slate-800/90 hover:bg-slate-800 text-slate-200 border-slate-700'
              }`}
              title="Filter Creditors / Earners shown for this account"
            >
              <Users className="w-3.5 h-3.5 text-emerald-400" />
              <span>Earners ({accountPeople.length}/{people.length})</span>
              <ChevronDown className={`w-3 h-3 text-slate-400 transition-transform ${showEarnerDropdown ? 'rotate-180' : ''}`} />
            </button>

            {showEarnerDropdown && (
              <div className="absolute left-0 mt-2 w-60 bg-slate-900 border border-slate-700/90 rounded-xl shadow-2xl p-3 z-[100] space-y-2 animate-fade-in text-xs">
                <div className="flex items-center justify-between pb-1.5 border-b border-slate-800">
                  <span className="font-bold text-slate-200 text-[11px]">Creditors for {selectedAccount?.name || 'View'}</span>
                  {selectedAccountId !== 'all' && (
                    <button
                      type="button"
                      onClick={() => {
                        const allIds = people.map(p => p.id);
                        updateAccount(selectedAccountId, { enabledEarners: allIds });
                      }}
                      className="text-[10px] text-blue-400 hover:text-blue-300 font-semibold"
                    >
                      Select All
                    </button>
                  )}
                </div>
                <div className="space-y-1 max-h-48 overflow-y-auto">
                  {people.map(p => {
                    const isChecked = accountPeople.some(ap => ap.id === p.id);
                    const isLastChecked = isChecked && accountPeople.length <= 1;
                    return (
                      <label
                        key={p.id}
                        title={isLastChecked ? 'At least one earner must remain enabled' : undefined}
                        className={`flex items-center justify-between p-1.5 rounded-lg transition-colors ${
                          isLastChecked ? 'cursor-not-allowed opacity-80' : 'cursor-pointer'
                        } ${
                          isChecked ? 'bg-slate-800/80 text-slate-100' : 'text-slate-400 hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => handleToggleEarner(p.id)}
                            disabled={selectedAccountId === 'all' || isLastChecked}
                            className="rounded border-slate-700 bg-slate-950 text-emerald-500 focus:ring-0 focus:outline-none cursor-pointer disabled:cursor-not-allowed"
                          />
                          <span className="font-medium text-xs">{p.name}</span>
                        </div>
                        <span className="text-[10px] text-slate-500 font-mono">{p.role || 'Earner'}</span>
                      </label>
                    );
                  })}
                </div>
                {selectedAccountId === 'all' && (
                  <p className="text-[10px] text-slate-500 italic pt-1 border-t border-slate-800">
                    Select a specific account above to customize its creditors.
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Month / Year Selector */}
          <div className="flex items-center gap-1 bg-slate-800/90 hover:bg-slate-800 px-2 py-0.5 rounded-lg border border-slate-700 hover:border-blue-500/50 shadow-sm transition-all text-xs">
            <Calendar className="w-3 h-3 text-blue-400" />
            <select
              value={selectedMonth}
              onChange={e => handleMonthSelect(parseInt(e.target.value))}
              className="bg-transparent text-[11px] font-bold text-slate-100 focus:outline-none cursor-pointer"
            >
              {MONTHS.map((m, i) => (
                <option key={i} value={i} className="bg-slate-900 text-slate-100 py-1">{m}</option>
              ))}
            </select>
            <input
              type="number"
              value={selectedYear}
              onChange={e => handleYearSelect(parseInt(e.target.value) || todayObj.getFullYear())}
              className="w-12 bg-slate-900/60 border border-slate-700/80 rounded px-1 py-0.5 text-[11px] font-mono text-slate-100 font-bold focus:outline-none text-center focus:border-blue-400"
            />
          </div>

          {/* Today Quick-Jump Button */}
          <button
            onClick={jumpToToday}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/50 hover:border-amber-400 font-bold text-xs shadow-sm transition-all cursor-pointer active:scale-95"
            title="Jump to Today's Date (Ctrl+J or T)"
          >
            <Sparkles className="w-3.5 h-3.5 text-amber-400" />
            <span>Today</span>
          </button>

          {/* Status Filter Selector */}
          <div className="flex items-center bg-slate-900 border border-slate-700/80 rounded-lg p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setFilterStatus('all')}
              className={`px-2 py-0.5 rounded font-semibold transition-colors ${filterStatus === 'all' ? 'bg-slate-800 text-blue-300' : 'text-slate-400 hover:text-slate-200'}`}
            >
              All
            </button>
            <button
              type="button"
              onClick={() => {
                capturePreFilterAnchor();
                setFilterStatus('deficit');
              }}
              className={`px-2 py-0.5 rounded font-semibold transition-colors ${filterStatus === 'deficit' ? 'bg-rose-950 text-rose-300' : 'text-slate-400 hover:text-rose-300'}`}
              title="Show only days with negative total balance"
            >
              Deficits
            </button>
            <button
              type="button"
              onClick={() => {
                capturePreFilterAnchor();
                setFilterStatus('locked');
              }}
              className={`px-2 py-0.5 rounded font-semibold transition-colors ${filterStatus === 'locked' ? 'bg-indigo-950 text-indigo-300' : 'text-slate-400 hover:text-indigo-300'}`}
              title="Show historical locked dates"
            >
              Locked
            </button>
            <button
              type="button"
              onClick={() => {
                capturePreFilterAnchor();
                setFilterStatus('payday');
              }}
              className={`px-2 py-0.5 rounded font-semibold transition-colors ${filterStatus === 'payday' ? 'bg-emerald-950 text-emerald-300' : 'text-slate-400 hover:text-emerald-300'}`}
              title="Show payday deposit dates"
            >
              Paydays
            </button>
          </div>

          {/* Payee / Description Search */}
          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => {
                const nextVal = e.target.value;
                if (nextVal.trim()) capturePreFilterAnchor();
                setSearchQuery(nextVal);
              }}
              placeholder="Search payee / bill / note..."
              className="bg-slate-900 border border-slate-700/80 rounded-lg pl-7 pr-6 py-1 text-slate-100 placeholder-slate-500 text-[11px] focus:outline-none focus:border-blue-500 w-36 sm:w-44 transition-all"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-1.5 p-0.5 text-slate-400 hover:text-slate-200"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">
          {/* Account-Bound Import Button */}
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => setIsImportModalOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs shadow-sm shadow-indigo-600/30 transition-all cursor-pointer active:scale-95 flex-shrink-0"
              title={selectedAccountId !== 'all' && selectedAccount ? `Import CSV or Spreadsheet directly into ${selectedAccount.name}` : 'Import CSV or Spreadsheet'}
            >
              <Upload className="w-3.5 h-3.5 text-indigo-200" />
              <span>Import CSV/Spreadsheet</span>
            </button>
          )}

          {/* Archived Bills Drawer Toggle */}
          {archivedBills.length > 0 && (
            <button
              type="button"
              onClick={() => setShowArchivedBills(!showArchivedBills)}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-lg border font-bold text-xs shadow-sm transition-all cursor-pointer ${
                showArchivedBills
                  ? 'bg-amber-600/20 text-amber-300 border-amber-500/60'
                  : 'bg-slate-800/90 hover:bg-slate-800 text-amber-400 border-slate-700'
              }`}
              title="View & Restore Archived Bills"
            >
              <Archive className="w-3.5 h-3.5 text-amber-400" />
              <span>Archived ({archivedBills.length})</span>
            </button>
          )}
        </div>
      </div>

      {/* Compact Ledger Status Legend */}
      <div
        data-testid="ledger-status-legend"
        className="px-3 py-1 bg-slate-950/80 border-b border-slate-800/80 flex items-center gap-4 text-[10px] text-slate-400 shrink-0 overflow-x-auto whitespace-nowrap"
      >
        <span className="inline-flex items-center gap-1.5">
          <span className="font-mono text-amber-300 italic underline decoration-dashed underline-offset-2">$0</span>
          <span className="px-1 py-0 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[8px] font-sans font-semibold uppercase tracking-tight leading-tight">Plan</span>
          <span>Unpaid (Planned)</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="font-mono text-emerald-300 font-semibold underline decoration-dotted decoration-sky-400/80 underline-offset-2">$0</span>
          <span>Matrix override</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="font-mono text-amber-300 italic underline decoration-dashed underline-offset-2">+$0.00</span>
          <span>Est. interest</span>
        </span>
      </div>

      {/* Non-blocking Undo banner after clearing a cell inside the editor */}
      {undoClearState && (
        <div
          role="status"
          aria-live="polite"
          data-testid="ledger-undo-clear-banner"
          className="px-3 py-1.5 bg-amber-950/60 border-b border-amber-700/60 flex items-center justify-between gap-2 text-xs text-amber-200 shrink-0"
        >
          <span className="font-mono text-[11px]">
            Cleared {undoClearState.label || undoClearState.field} on {undoClearState.monthKey}-{String(undoClearState.day).padStart(2, '0')} ({fmtMoney(undoClearState.previousValue)}).
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="ledger-undo-clear-btn"
              onClick={handleUndoClear}
              className="px-2 py-0.5 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-[11px] cursor-pointer"
            >
              Undo
            </button>
            <button
              type="button"
              onClick={() => setUndoClearState(null)}
              aria-label="Dismiss undo banner"
              className="p-0.5 text-amber-300 hover:text-white cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* ARCHIVED BILLS RESTORATION DRAWER */}
      {showArchivedBills && archivedBills.length > 0 && (
        <div className="p-2 bg-amber-950/20 border-b border-amber-800/40 flex flex-wrap items-center justify-between gap-2 shrink-0 text-xs animate-fade-in">
          <div className="flex items-center gap-2 text-amber-300 font-bold">
            <Archive className="w-3.5 h-3.5 text-amber-400" />
            <span>Archived Bills</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {archivedBills.map(b => (
              <div key={b.id} className="flex items-center gap-1.5 px-2 py-0.5 bg-slate-900 border border-slate-700 rounded-lg text-slate-200 font-medium text-[11px]">
                <span>{b.name} (${b.amount})</span>
                <button
                  type="button"
                  onClick={() => unarchiveBill(b.id)}
                  className="p-0.5 text-emerald-400 hover:text-emerald-300 transition-colors flex items-center gap-1 font-bold text-[10px]"
                  title="Restore Bill Column to Active Register"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Restore</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SPREADSHEET MATRIX TABLE CONTAINER (Scrolls table vertically & horizontally) */}
      <div
        ref={containerRef}
        onKeyDown={handleGridKeyDown}
        className="flex-1 min-h-0 overflow-auto matrix-scrollbar relative"
      >
        <table className="w-full text-left text-[10px] border-separate border-spacing-0">
          {/* Header Row 1 & 2: Sticky Matrix Header */}
          <thead>
            {/* Header Row 1: Category Banners & Spanning Headers */}
            <tr className="bg-slate-950 text-slate-300 uppercase font-extrabold text-[9px] tracking-wider h-6">
              {/* Date, Day & Total Beg Sticky Frozen Left Headers (Pinned at top-0 z-[40..42] to prevent bleed-through and overlap) */}
              <th className="px-1 h-6 min-w-[88px] w-[88px] max-w-[88px] overflow-hidden bg-slate-950 text-slate-200 font-bold text-center align-middle sticky left-0 top-0 z-[42] border-b border-slate-800 shadow-[2px_0_5px_rgba(0,0,0,0.5)]">
                Date
              </th>
              <th className="px-1 h-6 min-w-[54px] w-[54px] max-w-[54px] bg-slate-950 text-slate-200 font-bold text-center align-middle sticky left-[88px] top-0 z-[41] border-b border-slate-800">
                Day
              </th>
              <th className="px-1.5 h-6 min-w-[84px] w-[84px] max-w-[84px] overflow-hidden bg-slate-950 text-blue-300 font-black text-right align-middle sticky left-[142px] top-0 z-[40] border-b border-slate-800 border-r border-slate-700 shadow-[4px_0_8px_rgba(0,0,0,0.5)]" title="Total Beginning Balance">
                <span className="block text-[10px] leading-tight font-black">Total Beg</span>
              </th>

              {/* Beg Balances Banner */}
              <th colSpan={showExtraColumns ? 2 : 1} className="px-2 h-6 text-center border-r-2 border-blue-600 bg-blue-950 text-blue-200 font-black sticky top-0 z-20 align-middle">Beg Balances</th>
              <th colSpan={accountPeople.length + 1} className="px-2 h-6 text-center border-r border-slate-800 bg-emerald-950 text-emerald-300 font-black sticky top-0 z-20 align-middle">Credits (Deposits)</th>
              <th colSpan={accountBills.length + 2} className="px-2 h-6 text-center border-r border-slate-800 bg-rose-950 text-rose-300 font-black sticky top-0 z-20 align-middle">Bills &amp; Deductions</th>
              <th colSpan={showExtraColumns ? 2 : 1} className="px-2 h-6 text-center border-r border-slate-800 bg-purple-950 text-purple-300 font-black sticky top-0 z-20 align-middle">Ending Balances</th>
              
              {/* Total End Banner Container (Pinned at top-0 z-40 to prevent bleed-through) */}
              <th className="px-1.5 h-6 min-w-[125px] w-[125px] max-w-[125px] bg-slate-950 text-blue-300 font-black sticky right-0 top-0 z-40 align-middle text-right border-b border-slate-800 border-l border-slate-700 shadow-[-4px_0_8px_rgba(0,0,0,0.5)]">
                <span className="block text-[10px] leading-tight font-black">Total End</span>
              </th>
            </tr>

            {/* Header Row 2: Individual Columns (2-Line Responsive Headers, Full Legibility) */}
            <tr className="bg-slate-900 text-slate-300 font-bold text-xs h-10">
              {/* Date, Day & Total Beg in Row 2 (Pinned at top-[24px] z-[40..42] to eliminate any gap or overlap) */}
              <th className="px-1 h-10 min-w-[88px] w-[88px] max-w-[88px] overflow-hidden bg-slate-900 text-slate-400 font-bold text-center align-middle sticky left-0 top-[24px] z-[42] border-b border-slate-700 shadow-[2px_0_5px_rgba(0,0,0,0.5)]">
                <span className="block text-[11px] leading-tight text-slate-400">Date</span>
              </th>
              <th className="px-1 h-10 min-w-[54px] w-[54px] max-w-[54px] bg-slate-900 text-slate-400 font-bold text-center align-middle sticky left-[88px] top-[24px] z-[41] border-b border-slate-700">
                <span className="block text-[11px] leading-tight text-slate-400">Day</span>
              </th>
              <th className="px-1.5 h-10 min-w-[84px] w-[84px] max-w-[84px] overflow-hidden bg-slate-900 text-blue-300 font-black text-right align-middle sticky left-[142px] top-[24px] z-[40] border-b border-slate-700 border-r border-slate-700 shadow-[4px_0_8px_rgba(0,0,0,0.5)]" title="Total Beginning Balance. Click the first row (e.g. 12/31/2025) to edit starting balance.">
                <span className="block text-[11px] leading-tight">Total<br/>Beg</span>
              </th>

              {/* Regular Beg Balance */}
              <th className="px-1.5 h-10 text-right min-w-[72px] bg-slate-900 text-blue-300 font-bold border-r border-blue-900/80 align-middle sticky top-[24px] z-20 border-b border-slate-700" title="Regular Beginning Balance. Click the first row (e.g. 12/31/2025) to edit starting balance.">
                <span className="block text-[11px] leading-tight">Reg<br/>Beg</span>
              </th>
              {showExtraColumns && (
                <th className="px-1.5 h-10 text-right min-w-[72px] border-r-2 border-blue-600 bg-slate-900 text-blue-300 font-bold align-middle sticky top-[24px] z-20 border-b border-slate-700" title="Extra Beginning Balance. Click the first row (e.g. 12/31/2025) to edit starting extra balance.">
                  <span className="block text-[11px] leading-tight">Extra<br/>Beg</span>
                </th>
              )}

              {/* Credits */}
              {accountPeople.map(p => (
                <th
                  key={`hdr-cred-${p.id}`}
                  className="px-2 h-10 text-right min-w-[85px] text-emerald-400 bg-slate-900 border-r border-slate-800 align-middle sticky top-[24px] z-20 border-b border-slate-700 font-bold cursor-help"
                  onMouseEnter={(e) => {
                    if (hoverTimeoutRef.current) {
                      clearTimeout(hoverTimeoutRef.current);
                      hoverTimeoutRef.current = null;
                    }
                    const rect = e.currentTarget.getBoundingClientRect();
                    setHoveredHeader({
                      column: p,
                      type: 'person',
                      rect
                    });
                  }}
                  onMouseLeave={() => {
                    hoverTimeoutRef.current = setTimeout(() => {
                      setHoveredHeader(null);
                    }, 120);
                  }}
                >
                  <span className="block text-[11px] leading-tight break-words whitespace-normal text-right">{p.name}</span>
                </th>
              ))}

              {/* Interest Column (Fixed to Reg) */}
              <th
                className="px-1.5 h-10 text-right min-w-[68px] text-emerald-300 bg-slate-900 border-r border-slate-800 align-middle sticky top-[24px] z-20 border-b border-slate-700 font-bold cursor-help"
                onMouseEnter={(e) => {
                  if (hoverTimeoutRef.current) {
                    clearTimeout(hoverTimeoutRef.current);
                    hoverTimeoutRef.current = null;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  setHoveredHeader({
                    column: { id: 'interest', name: 'Interest' },
                    type: 'interest',
                    rect
                  });
                }}
                onMouseLeave={() => {
                  hoverTimeoutRef.current = setTimeout(() => {
                    setHoveredHeader(null);
                  }, 120);
                }}
              >
                <button
                  ref={interestHeaderBtnRef}
                  type="button"
                  aria-label={`Interest history, ${interestHeaderMeta.enabled ? `${Number(interestHeaderMeta.apyPercent || 0).toFixed(2)}% APY, ${interestHeaderMeta.scheduleLabel}${interestHeaderMeta.nextCreditDate ? `, next ${interestHeaderMeta.nextCreditDate}` : ''}` : 'auto-interest disabled'}, routes to Reg`}
                  aria-describedby={hoveredHeader?.type === 'interest' ? 'interest-header-tooltip' : undefined}
                  aria-expanded={hoveredHeader?.type === 'interest'}
                  onPointerDown={interestTooltipHandlers.handlePointerDown}
                  onClick={interestTooltipHandlers.handleClick}
                  onFocus={interestTooltipHandlers.handleFocus}
                  onBlur={interestTooltipHandlers.handleBlur}
                  onKeyDown={interestTooltipHandlers.handleKeyDown}
                  onKeyUp={interestTooltipHandlers.handleKeyUp}
                  className="w-full text-right text-[11px] leading-tight font-bold text-emerald-300 focus:outline-none focus:underline decoration-emerald-400 cursor-help"
                >
                  Interest
                </button>
              </th>

              {/* Bill Columns with Direct Inline Editing and 2nd Confirmation Archive */}
              {accountBills.map(b => (
                <th
                  key={`hdr-bill-${b.id}`}
                  className="px-2 h-10 text-right min-w-[115px] text-rose-300 bg-slate-900 group align-middle sticky top-[24px] z-20 border-b border-slate-700 border-r border-slate-800 relative font-bold cursor-help"
                  onMouseEnter={(e) => {
                    if (editingBillId === b.id) return;
                    if (hoverTimeoutRef.current) {
                      clearTimeout(hoverTimeoutRef.current);
                      hoverTimeoutRef.current = null;
                    }
                    const rect = e.currentTarget.getBoundingClientRect();
                    setHoveredHeader({
                      column: b,
                      type: 'bill',
                      rect
                    });
                  }}
                  onMouseLeave={() => {
                    hoverTimeoutRef.current = setTimeout(() => {
                      setHoveredHeader(null);
                    }, 120);
                  }}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setHoveredHeader(null);
                      setBillToArchive(b);
                    }}
                    className="opacity-0 group-hover:opacity-100 hover:scale-110 p-0.5 text-slate-400 hover:text-amber-400 transition-all rounded absolute top-1 left-0.5 z-10 cursor-pointer"
                    title={`Archive bill "${b.name}"`}
                  >
                    <Archive className="w-3 h-3" />
                  </button>
                  {editingBillId === b.id ? (
                    <input
                      type="text"
                      value={billDraftName}
                      autoFocus
                      onChange={e => setBillDraftName(e.target.value)}
                      onBlur={() => {
                        if (billDraftName.trim() && billDraftName.trim() !== b.name) {
                          updateBill(b.id, { name: billDraftName.trim() });
                        }
                        setEditingBillId(null);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter') e.target.blur();
                        if (e.key === 'Escape') setEditingBillId(null);
                      }}
                      className="bg-slate-950 text-rose-200 border border-rose-500 rounded px-1 py-0.5 text-[11px] font-bold text-right w-full outline-none"
                    />
                  ) : (
                    <div
                      onClick={() => {
                        setHoveredHeader(null);
                        setEditingBillId(b.id);
                        setBillDraftName(b.name);
                      }}
                      className="cursor-pointer hover:text-white hover:underline transition-colors block text-[11px] leading-tight font-bold text-rose-300 break-words whitespace-normal text-right"
                      title={`Click to rename "${b.name}"`}
                    >
                      {b.name}
                    </div>
                  )}
                </th>
              ))}
              <th className="px-1.5 h-10 text-right min-w-[65px] text-amber-300 bg-slate-900 align-middle sticky top-[24px] z-20 border-b border-slate-700 border-r border-slate-800 font-bold" title="Other credits/debits (routes to Extra; excess debits spill into Reg when Reg > 0).">
                <span className="block text-[11px] leading-tight">Other<br/>$</span>
              </th>
              <th className="px-2 h-10 text-left min-w-[120px] text-amber-300/80 bg-slate-900 border-r border-slate-800 align-middle sticky top-[24px] z-20 border-b border-slate-700 font-semibold">
                <span className="block text-[11px] leading-tight">Other<br/>Description</span>
              </th>

              {/* Ending Balances */}
              <th className="px-1.5 h-10 text-right min-w-[76px] text-purple-300 bg-slate-900 align-middle sticky top-[24px] z-20 border-b border-slate-700 border-r border-slate-800 font-bold" title="Regular Ending Balance">
                <span className="block text-[11px] leading-tight">Reg<br/>End</span>
              </th>
              {showExtraColumns && (
                <th className="px-1.5 h-10 text-right min-w-[72px] text-purple-300 bg-slate-900 border-r border-slate-800 align-middle sticky top-[24px] z-20 border-b border-slate-700 font-bold" title="Click any row cell below to edit Extra Ending Balance">
                  <span className="block text-[11px] leading-tight">Extra<br/>End</span>
                </th>
              )}

              {/* Total End in Row 2 (Pinned at top-[24px] z-40 to eliminate any gap or bleed-through) */}
              <th className="px-1.5 h-10 min-w-[125px] w-[125px] max-w-[125px] bg-slate-900 text-blue-300 font-black sticky right-0 top-[24px] z-40 align-middle text-right border-b border-slate-700 border-l border-slate-700 shadow-[-4px_0_8px_rgba(0,0,0,0.5)]" title="Total Ending Balance">
                <span className="block text-[11px] leading-tight font-black">Total<br/>End</span>
              </th>
            </tr>
          </thead>

          {/* Matrix Rows (Continuous Multi-Month Stream with Natural In-Flow Month Banners) */}
          {monthGroups.map(group => {
            const groupMonthIndex = group.year * 12 + group.month;
            const activeMonthIndex = (selectedYear || todayObj.getFullYear()) * 12 + (selectedMonth !== undefined ? selectedMonth : todayObj.getMonth());
            const isDistant = (filterStatus === 'all' && !searchQuery) && Math.abs(groupMonthIndex - activeMonthIndex) > 2;

            return (
              <tbody
                key={group.monthKey}
                data-month-group={`${group.year}-${group.month}`}
                className="divide-y divide-slate-800/50 font-mono text-[10px]"
              >
                {/* Natural In-Flow Month Header Row (Non-sticky so it never obscures date rows) */}
                <tr
                  className="bg-slate-950 border-b border-slate-800"
                  data-month-header={`${group.year}-${group.month}`}
                >
                  <td
                    colSpan={100}
                    className="py-1 px-3 bg-slate-950 text-slate-300 border-b border-slate-800"
                  >
                    <div className="inline-flex items-center gap-1.5 font-mono uppercase tracking-wider text-[11px] font-bold text-blue-400">
                      <Calendar className="w-3.5 h-3.5 text-blue-400" />
                      <span>{group.monthLabel}</span>
                    </div>
                  </td>
                </tr>

                {isDistant ? (
                  <tr style={{ height: `${Math.max(48, group.rows.length * 36)}px` }}>
                    <td colSpan={100} className="text-center text-slate-500 font-mono py-6 bg-slate-950/40">
                      <div className="flex items-center justify-center gap-2">
                        <span>{group.monthLabel} ({group.rows.length} days)</span>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedMonth(group.month);
                            setSelectedYear(group.year);
                            handleMonthSelect(group.month);
                          }}
                          className="text-xs text-blue-400 hover:text-blue-300 underline cursor-pointer"
                        >
                          Scroll into view
                        </button>
                      </div>
                    </td>
                  </tr>
                ) : (
                  group.rows.map(row => {
                const isFirstSelectedDay = row.month === selectedMonth && row.year === selectedYear && row.day === 1;
                const rowRef = row.isToday ? todayRowRef : (isFirstSelectedDay ? firstSelectedMonthRowRef : null);
                const isSelected = row.rowKey === selectedRowKey;

                return (
                  <tr
                    key={row.rowKey}
                    ref={rowRef}
                    data-month={row.month}
                    data-year={row.year}
                    data-rowkey={row.rowKey}
                    onClick={(e) => {
                      if (e.target.closest('button, input, select, textarea, [data-drag-handle="true"], [data-matrix-cell="true"]')) {
                        return;
                      }
                      setSelectedRowKey(prev => prev === row.rowKey ? null : row.rowKey);
                    }}
                    className={`transition-colors cursor-pointer ${
                      row.isToday && isSelected
                        ? 'bg-amber-900/90 border-l-4 border-l-amber-300 border-r-2 border-r-amber-300 border-y-2 border-y-amber-300 ring-2 ring-amber-300 shadow-[0_0_20px_rgba(251,191,36,0.6)] font-extrabold text-amber-100 z-10'
                        : row.isToday
                          ? 'bg-amber-950/70 border-l-4 border-l-amber-400 border-r-2 border-r-amber-400 border-y border-y-amber-400/80 ring-1 ring-amber-400/50 shadow-[0_0_15px_rgba(251,191,36,0.35)] font-extrabold text-amber-100 z-10'
                          : isSelected
                            ? 'bg-blue-950/80 border-l-4 border-l-blue-400 border-r-2 border-r-blue-400 border-y-2 border-y-blue-500 ring-2 ring-blue-500/70 shadow-[0_0_18px_rgba(59,130,246,0.45)] font-bold text-blue-100 z-10'
                            : row.isHistoricalLock
                              ? 'bg-indigo-950/20 border-l-2 border-l-indigo-500/60 hover:bg-indigo-950/30'
                              : row.isDeficit
                                ? 'bg-rose-950/30 hover:bg-slate-800/40'
                                : row.isPayday
                                  ? 'bg-emerald-950/25 border-l-2 border-l-emerald-500 hover:bg-slate-800/40'
                                  : 'hover:bg-slate-800/50'
                    }`}
                  >
                      {/* Date (Frozen Left & Highlight) */}
                      <td className={`p-1 font-black whitespace-nowrap min-w-[88px] w-[88px] max-w-[88px] overflow-hidden sticky left-0 z-[23] shadow-[2px_0_5px_rgba(0,0,0,0.4)] ${
                        row.isToday
                          ? 'bg-amber-950 text-amber-300 border-l-4 border-l-amber-400 border-y border-y-amber-400/80'
                          : isSelected
                            ? 'bg-blue-950 text-blue-200 border-l-4 border-l-blue-400 border-y border-y-blue-500'
                            : 'bg-slate-900 text-slate-300'
                      }`}>
                        <div className="flex items-center justify-center font-mono">
                          <span>{row.dateFormatted}</span>
                        </div>
                      </td>

                      {/* Day of Week / NOW Highlight (Frozen Left) */}
                      <td className={`p-1 text-center whitespace-nowrap min-w-[54px] w-[54px] max-w-[54px] sticky left-[88px] z-[22] ${
                        row.isToday
                          ? 'bg-amber-950 text-amber-300 border-y border-y-amber-400/80'
                          : isSelected
                            ? 'bg-blue-950 text-blue-200 border-y border-y-blue-500'
                            : 'bg-slate-900 text-slate-300'
                      }`}>
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
                          row.isToday
                            ? 'bg-amber-400 text-slate-950 font-black uppercase tracking-wider shadow-md animate-pulse'
                            : row.isStartRow
                              ? 'bg-blue-600/30 text-blue-300 border border-blue-500/50 font-bold'
                              : isSelected
                                ? 'bg-blue-500 text-white font-black shadow-md'
                                : row.isPayday
                                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                  : 'text-slate-400'
                        }`}
                        title={
                          row.isStartRow
                            ? "Account Starting Balance Row"
                            : row.isHistoricalLock
                              ? "Locked to imported data (scheduled projections suppressed)"
                              : undefined
                        }
                        >
                          {row.isToday ? 'NOW' : row.isStartRow ? 'START' : row.dayOfWeekName.substring(0, 3)}
                        </span>
                      </td>

                      {/* Total Beg Balance (Frozen Left) */}
                      <td className={`p-1 text-right font-black min-w-[84px] w-[84px] max-w-[84px] overflow-hidden sticky left-[142px] z-[21] border-r border-slate-700 shadow-[4px_0_8px_rgba(0,0,0,0.5)] ${
                        row.isToday
                          ? 'bg-amber-950 text-amber-200 border-y border-y-amber-400/80'
                          : isSelected
                            ? 'bg-blue-950 text-blue-100 border-y border-y-blue-500'
                            : 'bg-slate-950 text-blue-300'
                      }`}>
                        {row.isStartRow && selectedAccountId !== 'all' ? (
                          <InlineEdit
                            value={row.totalBeg}
                            type="currency"
                            onCommit={(val) => handleStartBalanceCommit('total', val, row)}
                            displayFn={() => (
                              <span
                                className="font-mono text-[10px] font-black text-blue-300 hover:text-white hover:underline cursor-pointer block text-right transition-colors"
                                title="Click to edit Starting Total Balance"
                              >
                                {fmtMoney(row.totalBeg)}
                              </span>
                            )}
                            className="justify-end w-full"
                          />
                        ) : (
                          <span
                            className="font-mono text-[10px] font-black text-blue-300 block text-right"
                            title={row.isStartRow && selectedAccountId === 'all' ? "Select a specific account above to edit starting balance" : undefined}
                          >
                            {fmtMoney(row.totalBeg)}
                          </span>
                        )}
                      </td>

                      {/* Regular Beg Balance */}
                      <td className={`p-1 text-right font-bold border-r border-blue-900/60 min-w-[72px] ${
                        row.isToday
                          ? 'bg-amber-950/90 text-amber-200 border-y border-y-amber-400/80'
                          : isSelected
                            ? 'bg-blue-900/40 text-blue-100 border-y border-y-blue-500/80'
                            : 'bg-blue-950/40 text-blue-200'
                      }`}>
                        {row.isStartRow && selectedAccountId !== 'all' ? (
                          <InlineEdit
                            value={row.regBeg}
                            type="currency"
                            onCommit={(val) => handleStartBalanceCommit('reg', val, row)}
                            displayFn={() => (
                              <span
                                className="font-mono text-[10px] font-bold text-blue-200 hover:text-white hover:underline cursor-pointer block text-right transition-colors"
                                title="Click to edit Starting Regular Balance"
                              >
                                {fmtMoney(row.regBeg)}
                              </span>
                            )}
                            className="justify-end w-full"
                          />
                        ) : (
                          <span
                            className="font-mono text-[10px] font-bold text-blue-200 block text-right"
                            title={row.isStartRow && selectedAccountId === 'all' ? "Select a specific account above to edit starting balance" : undefined}
                          >
                            {fmtMoney(row.regBeg)}
                          </span>
                        )}
                      </td>

                      {/* Extra Beg Balance */}
                      {showExtraColumns && (
                        <td className={`p-1 text-right font-bold border-r-2 border-blue-600/80 min-w-[72px] ${
                          row.isToday
                            ? 'bg-amber-950/90 text-amber-200 border-y border-y-amber-400/80'
                            : isSelected
                              ? 'bg-blue-900/40 text-blue-100 border-y border-y-blue-500/80'
                              : 'bg-blue-950/40 text-blue-200'
                        }`}>
                          {row.isStartRow && selectedAccountId !== 'all' ? (
                            <InlineEdit
                              value={row.extraBeg}
                              type="currency"
                              onCommit={(val) => handleStartBalanceCommit('extra', val, row)}
                              displayFn={() => (
                                <span
                                  className="font-mono text-[10px] font-bold text-blue-200 hover:text-white hover:underline cursor-pointer block text-right transition-colors"
                                  title="Click to edit Starting Extra Balance"
                                >
                                  {fmtMoney(row.extraBeg)}
                                </span>
                              )}
                              className="justify-end w-full"
                            />
                          ) : (
                            <span
                              className="font-mono text-[10px] font-bold text-blue-200 block text-right"
                              title={row.isStartRow && selectedAccountId === 'all' ? "Select a specific account above to edit starting balance" : undefined}
                            >
                              {fmtMoney(row.extraBeg)}
                            </span>
                          )}
                        </td>
                      )}

                      {/* Earner Credits */}
                      {accountPeople.map(p => (
                        <DroppableCellTd
                          key={`cred-${row.rowKey}-${p.id}`}
                          row={row}
                          field={`credit_${p.id}`}
                          className={`p-1 text-right min-w-[85px] border-r border-slate-800/80 transition-colors relative ${
                            isSelected && !row.isToday ? 'bg-blue-950/30' : ''
                          }`}
                        >
                          <MatrixCell
                            value={row.personCredits[p.id]}
                            isCredit
                            creditSource={row.personCreditSources?.[p.id] || null}
                            isCreditOffSchedule={Boolean(row.personCreditOffSchedule?.[p.id])}
                            monthKey={row.monthKey}
                            day={row.day}
                            field={`credit_${p.id}`}
                            onCommit={handleCellCommit}
                            draggable={Boolean(row.personCredits[p.id] && row.personCredits[p.id] > 0)}
                            dragLabel={`${p.name.split(' ')[0]} Credit`}
                            selectedAccountId={selectedAccountId}
                          />
                        </DroppableCellTd>
                      ))}

                      {/* Interest Column Cell (Fixed to Reg / Main) */}
                      <DroppableCellTd
                        row={row}
                        field="interest_amount"
                        className={`p-1 text-right min-w-[68px] border-r border-slate-800/80 transition-colors relative ${
                          isSelected && !row.isToday ? 'bg-blue-950/30' : ''
                        }`}
                        isBillField={row.interestAmt < 0}
                      >
                        <MatrixCell
                          value={row.interestAmt}
                          isInterest
                          interestStatus={row.interestStatus || null}
                          monthKey={row.monthKey}
                          day={row.day}
                          field="interest_amount"
                          onCommit={handleCellCommit}
                          draggable={Boolean(row.interestAmt && row.interestAmt !== 0 && !row.interestIsEstimated)}
                          dragLabel="Interest"
                          selectedAccountId={selectedAccountId}
                        />
                      </DroppableCellTd>

                      {/* Individual Bill Columns */}
                      {accountBills.map(b => (
                        <DroppableCellTd
                          key={`bill-${row.rowKey}-${b.id}`}
                          row={row}
                          field={`bill_${b.id}`}
                          className={`p-1 text-right min-w-[115px] transition-colors relative ${
                            isSelected && !row.isToday ? 'bg-blue-950/30' : ''
                          }`}
                          isBillField
                        >
                          <MatrixCell
                            value={row.billValues[b.id]}
                            isBill
                            billStatus={row.billStatuses?.[b.id] || null}
                            monthKey={row.monthKey}
                            day={row.day}
                            field={`bill_${b.id}`}
                            onCommit={handleCellCommit}
                            draggable={Boolean(row.billValues[b.id] && row.billValues[b.id] > 0)}
                            dragLabel={b.name}
                            selectedAccountId={selectedAccountId === 'all' ? b.accountId : selectedAccountId}
                          />
                        </DroppableCellTd>
                      ))}

                      {/* Consolidated Other Column */}
                      <DroppableCellTd
                        row={row}
                        field="other_amount"
                        className={`p-1 text-right min-w-[65px] transition-colors relative ${
                          isSelected && !row.isToday ? 'bg-blue-950/30' : ''
                        }`}
                        isBillField={row.otherAmt < 0}
                      >
                        <MatrixCell
                          value={row.otherAmt}
                          isOther
                          monthKey={row.monthKey}
                          day={row.day}
                          field="other_amount"
                          onCommit={handleCellCommit}
                          draggable={Boolean(row.otherAmt && row.otherAmt !== 0)}
                          dragLabel={row.otherDesc ? `Other (${row.otherDesc})` : 'Other'}
                          otherDesc={row.otherDesc}
                          selectedAccountId={selectedAccountId}
                        />
                      </DroppableCellTd>

                      {/* Single Other Description */}
                      <td className={`p-1 border-r border-slate-800/80 min-w-[120px] ${
                        isSelected && !row.isToday ? 'bg-blue-950/30' : ''
                      }`} title={row.otherDesc || 'Click to edit other description'}>
                        <IsolatedTextInput
                          value={row.otherDesc}
                          monthKey={row.monthKey}
                          day={row.day}
                          field="other_desc"
                          onCommit={handleCellCommit}
                          placeholder="-"
                          className="bg-transparent text-[10px] text-slate-300 hover:bg-slate-800/70 focus:bg-slate-800 focus:text-white px-1.5 py-0.5 rounded outline-none w-full truncate cursor-text transition-colors border border-transparent hover:border-slate-700/60"
                        />
                      </td>

                      {/* Regular Ending Balance (Pure calculated value) */}
                      <td
                        className={`p-1 text-right border-r border-slate-700 min-w-[76px] ${
                          isSelected && !row.isToday ? 'bg-blue-950/40 text-blue-100' : (row.regEnding < 0 ? 'text-rose-400' : 'text-slate-200')
                        }`}
                        title={
                          row.spilloverToReg > 0
                            ? `Includes ${fmtMoney(row.spilloverToReg)} from Extra to cover deficit`
                            : row.spilloverToExtra > 0
                              ? `Transferred ${fmtMoney(row.spilloverToExtra)} to cover Extra deficit`
                              : undefined
                        }
                      >
                        <span
                          className={`font-mono text-[10px] font-bold block ${
                            isSelected && !row.isToday
                              ? 'text-blue-100'
                              : row.regEnding < 0
                                ? 'text-rose-400'
                                : 'text-slate-200'
                          }`}
                        >
                          {fmtMoney(row.regEnding)}
                        </span>
                      </td>

                      {/* Extra Ending Balance (Pure calculated value) */}
                      {showExtraColumns && (
                        <td
                          className={`p-1 text-right border-r border-slate-800/80 min-w-[72px] ${
                            isSelected && !row.isToday ? 'bg-blue-950/40 text-blue-100' : (row.extraEnding < 0 ? 'text-rose-400' : 'text-slate-300')
                          }`}
                          title={
                            row.spilloverToExtra > 0
                              ? `Includes ${fmtMoney(row.spilloverToExtra)} from Reg to cover deficit`
                              : row.spilloverToReg > 0
                                ? `Transferred ${fmtMoney(row.spilloverToReg)} to cover Reg deficit`
                                : undefined
                          }
                        >
                          <span
                            className={`font-mono text-[10px] block ${
                              isSelected && !row.isToday
                                ? 'text-blue-100'
                                : row.extraEnding < 0
                                  ? 'text-rose-400'
                                  : 'text-slate-300'
                            }`}
                          >
                            {fmtMoney(row.extraEnding)}
                          </span>
                        </td>
                      )}

                      {/* Total End Balance (Sticky Right) */}
                      <td className={`p-1 min-w-[125px] w-[125px] max-w-[125px] overflow-hidden text-right font-extrabold sticky right-0 z-20 border-l border-slate-700 shadow-[-4px_0_8px_rgba(0,0,0,0.5)] ${
                        row.isToday
                          ? 'bg-amber-950 text-amber-100 border-y border-y-amber-400/80'
                          : isSelected
                            ? 'bg-blue-950 text-blue-100 border-y border-y-blue-500'
                            : row.isDeficit
                              ? 'bg-slate-900 text-rose-400 animate-pulse'
                              : 'bg-slate-900 text-blue-300'
                      }`}>
                        <span className="font-mono text-[10px] block">
                          {fmtMoney(row.totalEnd)}
                        </span>
                      </td>
                    </tr>
                );
              }))}
            </tbody>
          );
        })}

          {/* Matrix Footers (Sticky Totals) */}
          <tfoot className="sticky bottom-0 z-30 bg-slate-900 font-extrabold text-[10px] text-slate-100 border-t-2 border-slate-700 shadow-lg">
            <tr>
              <td
                className="p-1 text-slate-300 bg-slate-900 sticky left-0 z-[42] min-w-[88px] w-[88px] max-w-[88px] overflow-hidden shadow-[2px_0_5px_rgba(0,0,0,0.5)]"
                title={`Bills total ${fmtDebit(columnTotals.totalBills, { zeroText: '$0.00' })} (Actual: ${fmtDebit(columnTotals.totalBillsActual, { zeroText: '$0.00' })} | Unpaid (Planned): ${fmtDebit(columnTotals.totalBillsUnpaidPlanned, { zeroText: '$0.00' })}${columnTotals.totalBillsPlanned > 0 ? ` | Planned: ${fmtDebit(columnTotals.totalBillsPlanned)}` : ''})`}
              >
                Monthly
              </td>
              <td className="p-1 text-slate-300 bg-slate-900 sticky left-[88px] z-[41] min-w-[54px] w-[54px] max-w-[54px]">Totals</td>
              <td className="p-1 text-slate-300 bg-slate-900 border-r border-slate-700 sticky left-[142px] z-[40] min-w-[84px] w-[84px] max-w-[84px] overflow-hidden shadow-[4px_0_8px_rgba(0,0,0,0.5)] text-right">&mdash;</td>
              <td className="p-1 text-right text-slate-400 bg-slate-900 min-w-[72px]">&mdash;</td>
              {showExtraColumns && (
                <td className="p-1 text-right text-slate-400 bg-slate-900 border-r border-slate-800 min-w-[72px]">&mdash;</td>
              )}

              {/* Credit Subtotals */}
              {accountPeople.map(p => {
                const tot = columnTotals.regCredits[p.id] || 0;
                return (
                  <td key={`tot-cred-${p.id}`} className={`p-1 text-right font-mono tabular-nums bg-slate-900 min-w-[85px] border-r border-slate-800 ${tot < 0 ? 'text-rose-400 font-bold' : tot > 0 ? 'text-emerald-400' : 'text-slate-400'}`}>
                    {fmtSignedMoney(tot, { showPlus: true, zeroText: '$0.00' })}
                  </td>
                );
              })}

              {/* Interest Subtotal */}
              <td
                className={`p-1 text-right font-mono tabular-nums bg-slate-900 min-w-[68px] border-r border-slate-800 ${
                  columnTotals.interest > 0
                    ? (columnTotals.interestEstimated !== 0 && columnTotals.interestActual === 0 ? 'text-amber-300 italic' : 'text-emerald-400')
                    : columnTotals.interest < 0
                      ? 'text-rose-400 font-bold'
                      : 'text-slate-400'
                }`}
                title={
                  columnTotals.interestEstimated !== 0
                    ? `Interest total ${fmtSignedMoney(columnTotals.interest, { showPlus: true, zeroText: '$0.00' })} (Actual: ${fmtSignedMoney(columnTotals.interestActual, { showPlus: true, zeroText: '$0.00' })} | Est: ${fmtSignedMoney(columnTotals.interestEstimated, { showPlus: true, zeroText: '$0.00' })})`
                    : `Interest total ${fmtSignedMoney(columnTotals.interest, { showPlus: true, zeroText: '$0.00' })} (routes to Reg)`
                }
                data-interest-total-actual={columnTotals.interestActual}
                data-interest-total-estimated={columnTotals.interestEstimated}
              >
                <div>{fmtSignedMoney(columnTotals.interest, { showPlus: true, zeroText: '$0.00' })}</div>
                {columnTotals.interestEstimated !== 0 && (
                  <div className="text-[9px] font-normal leading-tight text-amber-300/90 whitespace-nowrap">
                    Est {fmtSignedMoney(columnTotals.interestEstimated, { showPlus: true, zeroText: '$0.00' })}
                  </div>
                )}
              </td>

              {/* Bill Subtotals */}
              {accountBills.map(b => {
                const billTot = round2(columnTotals.bills[b.id] || 0);
                const billActual = round2(columnTotals.billsActual[b.id] || 0);
                const billUnpaid = round2(columnTotals.billsUnpaidPlanned[b.id] || 0);
                const billPlanned = round2(columnTotals.billsPlanned[b.id] || 0);
                const billTotalPlanned = round2(billUnpaid + billPlanned);
                const hasMixedOrUnpaid = billUnpaid > 0 || (billActual > 0 && billTotalPlanned > 0);
                const breakdownParts = [];
                if (billActual > 0) breakdownParts.push(`Actual: ${fmtDebit(billActual)}`);
                if (billUnpaid > 0) breakdownParts.push(`Unpaid (Planned): ${fmtDebit(billUnpaid)}`);
                if (billPlanned > 0) breakdownParts.push(`Planned: ${fmtDebit(billPlanned)}`);
                const billTitle = breakdownParts.length > 0
                  ? `${b.name} total ${fmtDebit(billTot, { zeroText: '$0.00' })} (${breakdownParts.join(' | ')})`
                  : `${b.name} total ${fmtDebit(billTot, { zeroText: '$0.00' })}`;
                return (
                  <td
                    key={`tot-bill-${b.id}`}
                    title={billTitle}
                    aria-label={billTitle}
                    data-bill-total-actual={billActual}
                    data-bill-total-unpaid-planned={billUnpaid}
                    data-bill-total-planned={billPlanned}
                    className={`p-1 text-right font-mono tabular-nums bg-slate-900 min-w-[115px] ${billTot !== 0 ? 'text-rose-400' : 'text-slate-400'}`}
                  >
                    <div>{fmtDebit(billTot, { zeroText: '$0.00' })}</div>
                    {hasMixedOrUnpaid && (
                      <div className="text-[9px] font-normal leading-tight text-slate-400 whitespace-nowrap">
                        <span>Act {fmtDebit(billActual, { zeroText: '$0.00' })}</span>
                        {billUnpaid > 0 && (
                          <span className="text-amber-300/90 ml-1">Unp {fmtDebit(billUnpaid)}</span>
                        )}
                        {billPlanned > 0 && (
                          <span className="text-slate-400 ml-1">Plan {fmtDebit(billPlanned)}</span>
                        )}
                      </div>
                    )}
                  </td>
                );
              })}
              <td className={`p-1 text-right font-mono tabular-nums bg-slate-900 min-w-[65px] ${
                columnTotals.other > 0 ? 'text-emerald-400' : columnTotals.other < 0 ? 'text-rose-300 font-semibold' : 'text-slate-400'
              }`}>
                {fmtSignedMoney(columnTotals.other, { showPlus: true, zeroText: '$0.00' })}
              </td>
              <td className="p-1 bg-slate-900 border-r border-slate-800 min-w-[120px]">&mdash;</td>

              {/* Ending Balances Subtotals */}
              <td className="p-1 text-right font-mono text-slate-200 bg-slate-900 min-w-[76px]">&mdash;</td>
              {showExtraColumns && (
                <td className="p-1 text-right font-mono text-slate-200 bg-slate-900 border-r border-slate-800 min-w-[72px]">&mdash;</td>
              )}
              {/* Sticky Right Total End Footer */}
              <td className="p-1 text-right font-mono text-blue-400 font-black bg-slate-950 border-l border-slate-700 sticky right-0 z-40 shadow-[-4px_0_8px_rgba(0,0,0,0.5)] min-w-[125px] w-[125px] max-w-[125px]">
                {fmtMoney(finalEndingBalance)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      {/* Floating Drag Overlay portaled to document.body to bypass glass-panel backdrop-filter containing block */}
      {typeof document !== 'undefined' && createPortal(
        <DragOverlay
          dropAnimation={null}
          zIndex={9999}
          style={{ width: 'max-content', height: 'auto', pointerEvents: 'none' }}
        >
          <MatrixDragOverlay />
        </DragOverlay>,
        document.body
      )}

      {/* Smart Spreadsheet & Bank Importer Modal */}
      {isImportModalOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in overflow-y-auto">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-4xl p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto my-auto">
            <SpreadsheetImporter
              isModal={true}
              targetAccountId={selectedAccountId !== 'all' ? selectedAccountId : (budget.accounts[0]?.id || null)}
              targetAccountName={selectedAccountId !== 'all' ? selectedAccount?.name : (budget.accounts[0]?.name || null)}
              onClose={() => setIsImportModalOpen(false)}
            />
          </div>
        </div>
      )}

      {/* Archive Bill Confirmation Modal (2nd Confirmation Popup) */}
      {billToArchive && (
        <div className="fixed inset-0 z-[200] bg-black/75 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl p-5 max-w-sm w-full shadow-2xl space-y-4">
            <div className="flex items-center gap-3 text-amber-400">
              <div className="p-2.5 rounded-xl bg-amber-500/20 border border-amber-500/30">
                <Archive className="w-5 h-5 text-amber-400" />
              </div>
              <div>
                <h4 className="text-sm font-bold text-slate-100">Archive Bill Column?</h4>
                <p className="text-xs text-amber-300/90 font-mono font-bold">"{billToArchive.name}"</p>
              </div>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Are you sure you want to archive the <strong className="text-white font-bold">{billToArchive.name}</strong> column? It will be hidden from your active spreadsheet register, but you can restore it anytime from the <span className="text-amber-400 font-semibold">Archived Bills</span> drawer.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setBillToArchive(null)}
                className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  archiveBill(billToArchive.id);
                  setBillToArchive(null);
                }}
                className="px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs shadow-lg shadow-amber-500/25 transition-all cursor-pointer"
              >
                Archive Bill
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Interactive Column Header Hover Tooltip (Portal) */}
      {hoveredHeader && activeHoveredColumn && (
        <ColumnHeaderHoverTooltip
          id={hoveredHeader.type === 'interest' ? 'interest-header-tooltip' : undefined}
          column={activeHoveredColumn}
          type={hoveredHeader.type}
          rect={hoveredHeader.rect}
          transactions={transactions || budget.transactions || []}
          dailyMatrix={getDailyMatrix ? getDailyMatrix() : {}}
          selectedAccountId={selectedAccountId}
          asOfDate={tooltipCutoffDate}
          people={budget.people || []}
          accounts={budget.accounts || []}
          interestMeta={hoveredHeader.type === 'interest' ? interestHeaderMeta : null}
          onUpdateAliases={handleUpdateAliases}
          onUpdateName={handleUpdateColumnName}
          onClose={() => {
            if (hoveredHeader?.type === 'interest') {
              interestTooltipHandlers.handleCloseFromPortal();
            } else {
              setHoveredHeader(null);
            }
          }}
          onMouseEnter={() => {
            if (hoverTimeoutRef.current) {
              clearTimeout(hoverTimeoutRef.current);
              hoverTimeoutRef.current = null;
            }
          }}
          onMouseLeave={() => {
            hoverTimeoutRef.current = setTimeout(() => {
              setHoveredHeader(null);
            }, 120);
          }}
        />
      )}
    </div>
      </ActiveDragContext.Provider>
    </DndContext>
  );
}

// ==========================================
// 2. MAIN LEDGER VIEW WRAPPER WITH TABS
// ==========================================
export function LedgerView() {
  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <DailySpreadsheetMatrix />
    </div>
  );
}
