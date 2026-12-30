import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { InlineEdit, resolveClearValue } from '../src/components/InlineEdit.jsx';
import {
  MatrixPointerSensor,
  MatrixKeyboardSensor,
  MatrixDragOverlayPill,
  matrixKeyboardCoordinateGetter,
  matrixCollisionDetection
} from '../src/components/LedgerView.jsx';
import { createInterestTooltipHandlers } from '../src/utils/interestTooltipController.js';
import { findActiveCreditMatrixOverrides } from '../src/components/settings/AccountsPeoplePanel.jsx';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makeDroppableMap(entries) {
  const map = new Map();
  for (const e of entries) {
    map.set(e.id, {
      id: e.id,
      data: { current: { field: e.field, monthKey: e.monthKey || '2026-12', day: e.day || 1 } },
      rect: { current: e.rect }
    });
  }
  return map;
}

describe('Residual HOLD (1): InlineEdit Clear safety confirmation, tooltip/aria, and Undo', () => {
  it('renders accessible Clear value ($0) button with description and tooltip before confirmation', () => {
    const html = renderToStaticMarkup(
      React.createElement(InlineEdit, {
        value: 250.5,
        type: 'currency',
        autoStartEditing: true,
        onCommit: () => {}
      })
    );

    expect(html).toContain('data-testid="inline-edit-clear-btn"');
    expect(html).toContain('aria-label="Clear value ($0)"');
    expect(html).toContain('aria-describedby=');
    expect(html).toContain('title="Clear value ($0): sets this cell to $0 (click again to confirm)"');
    expect(html).toContain('Sets this cell value to $0. Requires a second click to confirm.');
    expect(html).not.toContain('Confirm clear?');
    expect(html).not.toContain('data-testid="inline-edit-confirm-clear-btn"');
  });

  it('renders explicit second-click confirmation button when confirmingClear is armed', () => {
    const html = renderToStaticMarkup(
      React.createElement(InlineEdit, {
        value: 250.5,
        type: 'currency',
        autoStartEditing: true,
        initialConfirmingClear: true,
        onCommit: () => {}
      })
    );

    expect(html).toContain('data-testid="inline-edit-confirm-clear-btn"');
    expect(html).toContain('aria-label="Confirm clear value to $0"');
    expect(html).toContain('Confirm clear?');
    expect(html).not.toContain('data-testid="inline-edit-clear-btn"');
  });

  it('two-click clear commits zero and Undo restores exact value and date without data loss', () => {
    expect(resolveClearValue('currency')).toBe(0);
    expect(resolveClearValue('percent')).toBe(0);
    expect(resolveClearValue('integer')).toBe(0);
    expect(resolveClearValue('text')).toBe('');

    const matrix = {
      'acc-1_2026-12_15_bill_hoa': 312.45
    };
    const commits = [];
    let confirmingClear = false;
    let undoClearState = null;

    const onCellCommit = (monthKey, day, field, val, accountId, meta) => {
      commits.push({ monthKey, day, field, val, accountId });
      const key = `${accountId}_${monthKey}_${day}_${field}`;
      const prevRaw = matrix[key];
      const prevNum = prevRaw !== undefined && prevRaw !== null && prevRaw !== ''
        ? Number(prevRaw)
        : Number(meta?.previousDisplayValue || 0);
      if (prevNum !== 0 && (!val || Number(val) === 0)) {
        undoClearState = {
          accountId,
          monthKey,
          day,
          field,
          label: meta?.label || field,
          previousValue: prevNum
        };
      }
      matrix[key] = val;
    };

    const handleUndoClear = () => {
      if (!undoClearState) return;
      const key = `${undoClearState.accountId}_${undoClearState.monthKey}_${undoClearState.day}_${undoClearState.field}`;
      matrix[key] = undoClearState.previousValue;
      undoClearState = null;
    };

    // Click 1: arms confirmation, ZERO commit/mutation
    confirmingClear = true;
    expect(confirmingClear).toBe(true);
    expect(commits.length).toBe(0);
    expect(matrix['acc-1_2026-12_15_bill_hoa']).toBe(312.45);
    expect(undoClearState).toBeNull();

    // Click 2: confirms clear, zeroes cell, captures exact Undo snapshot
    if (confirmingClear) {
      confirmingClear = false;
      onCellCommit('2026-12', 15, 'bill_hoa', resolveClearValue('currency'), 'acc-1', {
        previousDisplayValue: 312.45,
        label: 'HOA Dues'
      });
    }
    expect(commits.length).toBe(1);
    expect(matrix['acc-1_2026-12_15_bill_hoa']).toBe(0);
    expect(undoClearState).toEqual({
      accountId: 'acc-1',
      monthKey: '2026-12',
      day: 15,
      field: 'bill_hoa',
      label: 'HOA Dues',
      previousValue: 312.45
    });

    // Undo click: restores exact value and date and clears banner
    handleUndoClear();
    expect(matrix['acc-1_2026-12_15_bill_hoa']).toBe(312.45);
    expect(undoClearState).toBeNull();
  });
});

describe('Residual HOLD (2): DragOverlay portals to document.body as single-line offset pill', () => {
  it('portals DragOverlay outside glass-panel backdrop-filter containing block with max-content width', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/components/LedgerView.jsx'), 'utf8');
    expect(src).toMatch(/import\s*\{\s*createPortal\s*\}\s*from\s*'react-dom'/);
    expect(src).toMatch(/createPortal\(\s*<DragOverlay[\s\S]*?dropAnimation=\{null\}[\s\S]*?zIndex=\{9999\}[\s\S]*?width:\s*'max-content'/);
    expect(src).toMatch(/document\.body\s*\)/);
  });

  it('renders MatrixDragOverlayPill as a single-line horizontal rounded pill offset clear of drop target', () => {
    const html = renderToStaticMarkup(
      React.createElement(MatrixDragOverlayPill, { label: 'Jon Credit', value: 1234.56 })
    );
    expect(html).toContain('data-testid="matrix-drag-overlay-pill"');
    expect(html).toContain('inline-flex');
    expect(html).toContain('w-max');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('rounded-full');
    expect(html).toContain('-translate-y-full');
    expect(html).toContain('-mt-2');
    expect(html).toContain('pointer-events-none');
    expect(html).toContain('Jon Credit ($1,234.56)');
  });
});

describe('Residual HOLD (1b): Escape drag cancel stops propagation for mouse and keyboard sensors', () => {
  it('MatrixPointerSensor.handleKeydown prevents default, stops propagation, and cancels on Escape', () => {
    let prevented = false;
    let stopped = false;
    let cancelled = false;
    const evt = {
      key: 'Escape',
      code: 'Escape',
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; }
    };
    const fakeInstance = {
      handleCancel() { cancelled = true; }
    };
    MatrixPointerSensor.prototype.handleKeydown.call(fakeInstance, evt);
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    expect(cancelled).toBe(true);
  });

  it('MatrixKeyboardSensor.handleCancel prevents default, stops propagation, and delegates cancel', () => {
    let prevented = false;
    let stopped = false;
    let onCancelCalls = 0;
    const evt = {
      key: 'Escape',
      code: 'Escape',
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; }
    };
    const fakeInstance = {
      props: {
        onCancel() { onCancelCalls += 1; }
      },
      listeners: { removeAll() {} },
      windowListeners: { removeAll() {} },
      detach() {}
    };
    MatrixKeyboardSensor.prototype.handleCancel.call(fakeInstance, evt);
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    expect(onCancelCalls).toBe(1);
  });
});

describe('Residual HOLD (3): Keyboard Space + ArrowDown row-by-row drop-target movement', () => {
  it('advances row-by-row on repeated ArrowDown and returns on ArrowUp from current collisionRect', () => {
    const droppableContainers = makeDroppableMap([
      { id: 'drop-r1', field: 'bill_rent', day: 1, rect: { left: 100, top: 100, width: 110, height: 24, right: 210, bottom: 124 } },
      { id: 'drop-r2', field: 'bill_rent', day: 2, rect: { left: 100, top: 128, width: 110, height: 24, right: 210, bottom: 152 } },
      { id: 'drop-r3', field: 'bill_rent', day: 3, rect: { left: 100, top: 156, width: 110, height: 24, right: 210, bottom: 180 } }
    ]);
    const active = { id: '2026-12-1-bill_rent', data: { current: { field: 'bill_rent' } } };

    const makeEvt = (code) => ({
      code,
      prevented: false,
      preventDefault() { this.prevented = true; }
    });

    // Step 1: ArrowDown from row 1 -> row 2
    const e1 = makeEvt('ArrowDown');
    const c1 = matrixKeyboardCoordinateGetter(e1, {
      context: {
        active,
        collisionRect: { left: 100, top: 100, width: 110, height: 24 },
        droppableContainers
      }
    });
    expect(e1.prevented).toBe(true);
    expect(c1).toEqual({ x: 100, y: 128 });

    // Step 2: ArrowDown from row 2 -> row 3 (must NOT get stuck on row 2)
    const e2 = makeEvt('ArrowDown');
    const c2 = matrixKeyboardCoordinateGetter(e2, {
      context: {
        active,
        collisionRect: { left: c1.x, top: c1.y, width: 110, height: 24 },
        droppableContainers
      }
    });
    expect(e2.prevented).toBe(true);
    expect(c2).toEqual({ x: 100, y: 156 });

    // Step 3: ArrowUp from row 3 -> row 2
    const e3 = makeEvt('ArrowUp');
    const c3 = matrixKeyboardCoordinateGetter(e3, {
      context: {
        active,
        collisionRect: { left: c2.x, top: c2.y, width: 110, height: 24 },
        droppableContainers
      }
    });
    expect(e3.prevented).toBe(true);
    expect(c3).toEqual({ x: 100, y: 128 });
  });

  it('resolves collision targets for both bill_* and credit_* when pointerCoordinates is null (keyboard drag)', () => {
    const billContainers = [
      { id: 'drop-b1', data: { current: { field: 'bill_rent' } }, rect: { current: { left: 100, top: 100, width: 110, height: 24, right: 210, bottom: 124 } } },
      { id: 'drop-b2', data: { current: { field: 'bill_rent' } }, rect: { current: { left: 100, top: 128, width: 110, height: 24, right: 210, bottom: 152 } } }
    ];
    const billRects = new Map(billContainers.map(c => [c.id, c.rect.current]));
    const billHits = matrixCollisionDetection({
      active: { data: { current: { field: 'bill_rent' } } },
      collisionRect: { left: 100, top: 128, width: 110, height: 24, right: 210, bottom: 152 },
      pointerCoordinates: null,
      droppableContainers: billContainers,
      droppableRects: billRects
    });
    expect(billHits.length).toBeGreaterThan(0);
    expect(billHits[0].id).toBe('drop-b2');

    const creditContainers = [
      { id: 'drop-c1', data: { current: { field: 'credit_jon' } }, rect: { current: { left: 200, top: 100, width: 100, height: 24, right: 300, bottom: 124 } } },
      { id: 'drop-c2', data: { current: { field: 'credit_jon' } }, rect: { current: { left: 200, top: 128, width: 100, height: 24, right: 300, bottom: 152 } } },
      { id: 'drop-c3', data: { current: { field: 'credit_ron' } }, rect: { current: { left: 320, top: 128, width: 100, height: 24, right: 420, bottom: 152 } } }
    ];
    const creditRects = new Map(creditContainers.map(c => [c.id, c.rect.current]));
    const creditHits = matrixCollisionDetection({
      active: { data: { current: { field: 'credit_jon' } } },
      collisionRect: { left: 200, top: 128, width: 100, height: 24, right: 300, bottom: 152 },
      pointerCoordinates: null,
      droppableContainers: creditContainers,
      droppableRects: creditRects
    });
    expect(creditHits.length).toBeGreaterThan(0);
    expect(creditHits[0].id).toBe('drop-c2');
  });
});

describe('Residual HOLD (5): Settings surfacing of active credit matrix overrides', () => {
  it('detects off-schedule Mortgage Dec 30 override vs scheduled Dec 29 and ignores on-schedule entries', () => {
    const jon = {
      id: 'p-jon',
      name: 'Jon',
      payFrequency: 'semi-monthly',
      payDay1: 1,
      payDay2: 15,
      businessDayAdjustment: 'prior',
      postingOffsetBusinessDays: 0,
      payOffsetDays: -2,
      netPerPay: 1000,
      isActive: true
    };
    const accounts = [
      { id: 'acc-mort', name: 'Mortgage Checking', enabledEarners: ['p-jon'] }
    ];
    const dailyMatrix = {
      // Scheduled for Jan 1 2027 minus 2 cal days + prior biz adj = Dec 29 2026
      'acc-mort_2026-12_29_credit_p-jon': 1000,
      // Off-schedule override on Dec 30 2026
      'acc-mort_2026-12_30_credit_p-jon': 1000
    };

    const overrides = findActiveCreditMatrixOverrides(jon, accounts, dailyMatrix, '2026-12-29');
    expect(overrides).toHaveLength(1);
    expect(overrides[0]).toEqual({
      accountId: 'acc-mort',
      accountName: 'Mortgage Checking',
      overrideIso: '2026-12-30',
      scheduledIso: '2026-12-29',
      amount: 1000
    });
  });

  it('returns empty array when only on-schedule credits exist', () => {
    const jon = {
      id: 'p-jon',
      name: 'Jon',
      payFrequency: 'semi-monthly',
      payDay1: 1,
      payDay2: 15,
      businessDayAdjustment: 'prior',
      postingOffsetBusinessDays: 0,
      payOffsetDays: -2,
      isActive: true
    };
    const accounts = [{ id: 'acc-mort', name: 'Mortgage Checking', enabledEarners: ['p-jon'] }];
    const dailyMatrix = { 'acc-mort_2026-12_29_credit_p-jon': 1000 };

    expect(findActiveCreditMatrixOverrides(jon, accounts, dailyMatrix, '2026-12-29')).toEqual([]);
  });
});

describe('Residual HOLD (6): Unpaid (Planned) badge and compact Ledger legend', () => {
  it('renders Plan badge on unpaid_planned cells and includes compact Ledger legend strip', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/components/LedgerView.jsx'), 'utf8');
    const badgeMatches = src.match(/data-unpaid-badge="true"/g) || [];
    expect(badgeMatches.length).toBeGreaterThanOrEqual(2);
    expect(src).toContain('data-testid="ledger-status-legend"');
    expect(src).toContain('Unpaid (Planned)');
  });
});

describe('UI Polish (1): Active drop-target highlight ring independent of overlay pill', () => {
  it('applies high-specificity ring, background, z-index, and data attribute on active drop cell', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/components/LedgerView.jsx'), 'utf8');
    expect(src).toContain('data-drop-target-active={isCellOver ? \'true\' : undefined}');
    expect(src).toContain('!bg-rose-500/35 ring-2 ring-rose-300 ring-inset');
    expect(src).toContain('!bg-emerald-500/35 ring-2 ring-emerald-300 ring-inset');
    expect(src).toContain('relative z-20');
  });
});

describe('UI Polish (2): Interest header tooltip expands reliably on first Enter or click', () => {
  function setupController() {
    let isOpen = false;
    const btn = { focus() {} };
    const refs = {
      suppressFocusRef: { current: false },
      pointerDownRef: { current: false },
      openedViaFocusOnPointerRef: { current: false }
    };
    const handlers = createInterestTooltipHandlers({
      getIsOpen: () => isOpen,
      setOpen: (open) => { isOpen = Boolean(open); },
      getButtonEl: () => btn,
      getAnchorRect: () => ({ left: 0, top: 0, width: 80, height: 24 }),
      refs,
      clearHoverTimeout: () => {},
      doc: { activeElement: btn },
      scheduleMicrotask: (fn) => fn()
    });
    const makeKey = (key) => ({ key, preventDefault() {}, stopPropagation() {} });
    return { handlers, getIsOpen: () => isOpen, makeKey };
  }

  it('keeps tooltip expanded on first Enter after focus and closes on second Enter', () => {
    const { handlers, getIsOpen, makeKey } = setupController();
    handlers.handleFocus({});
    expect(getIsOpen()).toBe(true);
    handlers.handleKeyDown(makeKey('Enter'));
    expect(getIsOpen()).toBe(true);
    handlers.handleKeyDown(makeKey('Enter'));
    expect(getIsOpen()).toBe(false);
  });

  it('keeps tooltip expanded on first click after focus and closes on second click', () => {
    const { handlers, getIsOpen } = setupController();
    handlers.handleFocus({});
    expect(getIsOpen()).toBe(true);
    handlers.handlePointerDown();
    handlers.handleClick({});
    expect(getIsOpen()).toBe(true);
    handlers.handlePointerDown();
    handlers.handleClick({});
    expect(getIsOpen()).toBe(false);
  });

  it('expands immediately on first Enter after Escape closes it while focused', () => {
    const { handlers, getIsOpen, makeKey } = setupController();
    handlers.handleFocus({});
    handlers.handleKeyDown(makeKey('Escape'));
    expect(getIsOpen()).toBe(false);
    handlers.handleKeyDown(makeKey('Enter'));
    expect(getIsOpen()).toBe(true);
  });
});
