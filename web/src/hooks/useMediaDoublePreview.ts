import { useRef, type PointerEvent, type MouseEvent } from 'react';

/** Keep native playback on single taps; recognize a short, stationary double tap. */
export function useMediaDoublePreview(onPreview: (event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>) => void) {
  const down = useRef<{ id: number; x: number; y: number; at: number; moved: boolean } | null>(null);
  const last = useRef<{ x: number; y: number; at: number } | null>(null);
  const opened = useRef(-Infinity);
  const clear = () => { down.current = null; last.current = null; };
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.button !== 0 || down.current) { clear(); return; }
      down.current = { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now(), moved: false };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      event.stopPropagation();
      const start = down.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 24) start.moved = true;
    },
    onPointerCancel: (event: PointerEvent<HTMLElement>) => { event.stopPropagation(); clear(); },
    onPointerUp: (event: PointerEvent<HTMLElement>) => {
      event.stopPropagation();
      const start = down.current, now = performance.now();
      down.current = null;
      if (!start || start.id !== event.pointerId || start.moved || now - start.at >= 340 || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 24) { last.current = null; return; }
      const previous = last.current;
      if (previous && now - previous.at < 340 && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 24) {
        last.current = null;
        opened.current = now;
        event.preventDefault();
        onPreview(event);
      } else last.current = { x: event.clientX, y: event.clientY, at: now };
    },
    onDoubleClickCapture: (event: MouseEvent<HTMLElement>) => {
      event.stopPropagation();
      event.preventDefault();
      if (performance.now() - opened.current < 500) return;
      opened.current = performance.now();
      last.current = null;
      onPreview(event);
    },
  };
}
