/**
 * Pure keyboard, focus, and pointer controller for the Interest column header tooltip.
 * Fixes:
 *   1. Stale `suppressFocusRef` leak when Escape closes tooltip while button is already focused.
 *   2. Double Escape firing when portal window listener runs after button keydown handler.
 *   3. Space keyup synthetic click double-toggle after keydown.
 *   4. Unfocused pointer click firing onFocus (open) followed immediately by onClick (close).
 */

export function isSpaceKey(e) {
  return Boolean(e && (e.key === ' ' || e.key === 'Spacebar' || e.code === 'Space'));
}

export function createInterestTooltipHandlers({
  getIsOpen,
  setOpen,
  getButtonEl,
  getAnchorRect,
  refs,
  clearHoverTimeout,
  doc = (typeof document !== 'undefined' ? document : null),
  scheduleMicrotask = (typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => Promise.resolve().then(fn))
}) {
  const safeClearSuppressSoon = () => {
    scheduleMicrotask(() => {
      refs.suppressFocusRef.current = false;
    });
  };

  const focusButtonWithoutReopen = () => {
    const btn = getButtonEl ? getButtonEl() : null;
    if (!btn) return;
    const alreadyFocused = Boolean(doc && doc.activeElement === btn);
    if (!alreadyFocused) {
      refs.suppressFocusRef.current = true;
      btn.focus();
      safeClearSuppressSoon();
    } else {
      refs.suppressFocusRef.current = false;
    }
  };

  const handlePointerDown = () => {
    refs.pointerDownRef.current = true;
  };

  const handleFocus = (e) => {
    if (refs.suppressFocusRef.current) {
      refs.suppressFocusRef.current = false;
      return;
    }
    if (clearHoverTimeout) clearHoverTimeout();
    const wasOpen = Boolean(getIsOpen());
    const rect = getAnchorRect ? getAnchorRect(e) : null;
    setOpen(true, rect);
    if (!wasOpen && refs.pointerDownRef.current) {
      refs.openedViaFocusOnPointerRef.current = true;
    }
  };

  const handleClick = (e) => {
    refs.pointerDownRef.current = false;
    refs.suppressFocusRef.current = false;
    if (clearHoverTimeout) clearHoverTimeout();
    if (refs.openedViaFocusOnPointerRef.current) {
      refs.openedViaFocusOnPointerRef.current = false;
      return;
    }
    const nextOpen = !getIsOpen();
    const rect = nextOpen && getAnchorRect ? getAnchorRect(e) : null;
    setOpen(nextOpen, rect);
  };

  const handleBlur = () => {
    refs.suppressFocusRef.current = false;
    refs.pointerDownRef.current = false;
    refs.openedViaFocusOnPointerRef.current = false;
    if (getIsOpen()) {
      setOpen(false, null);
    }
  };

  const handleKeyDown = (e) => {
    if (!e) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      refs.openedViaFocusOnPointerRef.current = false;
      refs.pointerDownRef.current = false;
      setOpen(false, null);
      focusButtonWithoutReopen();
    } else if (e.key === 'Enter' || isSpaceKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      refs.suppressFocusRef.current = false;
      refs.openedViaFocusOnPointerRef.current = false;
      if (clearHoverTimeout) clearHoverTimeout();
      const nextOpen = !getIsOpen();
      const rect = nextOpen && getAnchorRect ? getAnchorRect(e) : null;
      setOpen(nextOpen, rect);
    }
  };

  const handleKeyUp = (e) => {
    if (isSpaceKey(e)) {
      e.preventDefault();
    }
  };

  const handleCloseFromPortal = () => {
    refs.openedViaFocusOnPointerRef.current = false;
    refs.pointerDownRef.current = false;
    setOpen(false, null);
    focusButtonWithoutReopen();
  };

  return {
    handlePointerDown,
    handleFocus,
    handleClick,
    handleBlur,
    handleKeyDown,
    handleKeyUp,
    handleCloseFromPortal
  };
}
