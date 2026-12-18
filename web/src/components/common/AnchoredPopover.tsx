import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

type AnchoredPopoverProps<T extends HTMLElement> = {
  open: boolean;
  anchorRef: { current: T | null };
  onClose: () => void;
  children: ReactNode;
  panelClassName?: string;
  backdropClassName?: string;
  role?: string;
  ariaLabel: string;
  testId?: string;
  backdropTestId?: string;
};

type Position = { left: number; top: number; maxHeight: number; placement: 'top' | 'bottom' };

/** A small fixed, body-portaled popover for controls docked near a viewport edge. */
export function AnchoredPopover<T extends HTMLElement>({
  open,
  anchorRef,
  onClose,
  children,
  panelClassName = '',
  backdropClassName = '',
  role = 'dialog',
  ariaLabel,
  testId,
  backdropTestId,
}: AnchoredPopoverProps<T>) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<Position | null>(null);

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined' || typeof document === 'undefined') {
      setPosition(null);
      return undefined;
    }

    const update = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;

      const visualViewport = window.visualViewport;
      const viewportTop = visualViewport?.offsetTop ?? 0;
      const viewportLeft = visualViewport?.offsetLeft ?? 0;
      const viewportHeight = visualViewport?.height || window.innerHeight || document.documentElement.clientHeight || 768;
      const viewportWidth = visualViewport?.width || window.innerWidth || document.documentElement.clientWidth || 1024;
      const rootStyle = getComputedStyle(document.documentElement);
      const safeInset = (name: string) => Number.parseFloat(rootStyle.getPropertyValue(name)) || 0;
      const safeTop = safeInset('--safe-area-inset-top');
      const safeRight = safeInset('--safe-area-inset-right');
      const safeBottom = safeInset('--safe-area-inset-bottom');
      const safeLeft = safeInset('--safe-area-inset-left');
      const anchorRect = anchor.getBoundingClientRect();
      const panelWidth = panel.getBoundingClientRect().width || Math.min(280, viewportWidth * 0.78);
      const topBound = viewportTop + safeTop + 8;
      const bottomBound = viewportTop + viewportHeight - safeBottom - 8;
      const leftBound = viewportLeft + safeLeft + 8;
      const rightBound = viewportLeft + viewportWidth - safeRight - 8;
      const aboveSpace = Math.max(0, anchorRect.top - 6 - topBound);
      const belowSpace = Math.max(0, bottomBound - anchorRect.bottom - 6);
      const maxByViewport = Math.max(0, Math.min(viewportHeight * 0.46, panel.scrollHeight || viewportHeight * 0.46));
      // Prefer above the dock. If the full menu does not fit, use the side with
      // more room and let the panel scroll within that measured space.
      const placement: Position['placement'] =
        aboveSpace >= maxByViewport || aboveSpace >= belowSpace ? 'top' : 'bottom';
      const availableSpace = placement === 'top' ? aboveSpace : belowSpace;
      const maxHeight = Math.max(0, Math.min(maxByViewport, availableSpace));
      const top = placement === 'top'
        ? Math.max(topBound, anchorRect.top - maxHeight - 6)
        : Math.min(bottomBound - maxHeight, anchorRect.bottom + 6);
      const left = Math.max(leftBound, Math.min(anchorRect.left, rightBound - panelWidth));

      setPosition({ left, top, maxHeight, placement });
    };

    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    if (panelRef.current) observer?.observe(panelRef.current);

    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [anchorRef, children, open]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !panelRef.current?.contains(event.target)
        && !anchorRef.current?.contains(event.target)) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchorRef, onClose, open]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <>
      <button
        type="button"
        className={`mobile-popover__backdrop ${backdropClassName}`.trim()}
        aria-label="关闭"
        data-testid={backdropTestId ?? 'mobile-popover-backdrop'}
        onClick={onClose}
      />
      <div
        ref={panelRef}
        className={`mobile-popover__panel ${panelClassName}`.trim()}
        role={role}
        aria-label={ariaLabel}
        data-testid={testId}
        data-placement={position?.placement}
        style={position
          ? { left: position.left, top: position.top, maxHeight: position.maxHeight, visibility: 'visible' }
          : { left: 0, top: 0, maxHeight: '46vh', visibility: 'hidden' }}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}
