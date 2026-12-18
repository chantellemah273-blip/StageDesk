type PinchZoomSignal = {
  type: string;
  ctrlKey?: boolean;
  touches?: { length: number } | null;
};

/** Page-level pinch zoom. One-finger scrolling and ordinary mouse wheels stay available. */
export function shouldBlockPinchZoom(event: PinchZoomSignal): boolean {
  if (event.type === 'gesturestart' || event.type === 'gesturechange') return true;
  if (event.type === 'wheel' && event.ctrlKey) return true;
  if ((event.type === 'touchstart' || event.type === 'touchmove') && (event.touches?.length ?? 0) > 1) return true;
  return false;
}

function signalFromEvent(event: Event): PinchZoomSignal {
  const raw = event as Event & { ctrlKey?: boolean; touches?: { length: number } };
  return {
    type: event.type,
    ctrlKey: raw.ctrlKey,
    touches: raw.touches ? { length: raw.touches.length } : null,
  };
}

/**
 * iPad Safari ignores viewport user-scalable=no. Capture-phase listeners stop
 * the two-finger gesture before the browser scales the page.
 */
export function installPinchZoomBlock(doc: Document = document): () => void {
  const block = (event: Event) => {
    if (!shouldBlockPinchZoom(signalFromEvent(event))) return;
    event.preventDefault();
  };
  const options: AddEventListenerOptions = { capture: true, passive: false };
  doc.addEventListener('gesturestart', block, options);
  doc.addEventListener('gesturechange', block, options);
  doc.addEventListener('touchstart', block, options);
  doc.addEventListener('touchmove', block, options);
  doc.defaultView?.addEventListener('wheel', block, options);
  return () => {
    doc.removeEventListener('gesturestart', block, options);
    doc.removeEventListener('gesturechange', block, options);
    doc.removeEventListener('touchstart', block, options);
    doc.removeEventListener('touchmove', block, options);
    doc.defaultView?.removeEventListener('wheel', block, options);
  };
}
