import { describe, expect, it } from 'vitest';
import { installPinchZoomBlock, shouldBlockPinchZoom } from '../utils/preventPinchZoom';

describe('preventPinchZoom', () => {
  it('blocks pinch and ctrl-wheel, and leaves one-finger scrolling alone', () => {
    expect(shouldBlockPinchZoom({ type: 'gesturestart' })).toBe(true);
    expect(shouldBlockPinchZoom({ type: 'gesturechange' })).toBe(true);
    expect(shouldBlockPinchZoom({ type: 'touchstart', touches: { length: 2 } })).toBe(true);
    expect(shouldBlockPinchZoom({ type: 'touchmove', touches: { length: 2 } })).toBe(true);
    expect(shouldBlockPinchZoom({ type: 'wheel', ctrlKey: true })).toBe(true);

    expect(shouldBlockPinchZoom({ type: 'touchmove', touches: { length: 1 } })).toBe(false);
    expect(shouldBlockPinchZoom({ type: 'touchstart', touches: { length: 1 } })).toBe(false);
    expect(shouldBlockPinchZoom({ type: 'wheel', ctrlKey: false })).toBe(false);
    expect(shouldBlockPinchZoom({ type: 'keydown' })).toBe(false);
  });

  it('cancels a two-finger touch and a ctrl wheel, then can be removed', () => {
    const restore = installPinchZoomBlock(document);

    const pinch = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(pinch, 'touches', { value: [{}, {}] });
    document.dispatchEvent(pinch);
    expect(pinch.defaultPrevented).toBe(true);

    const scroll = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(scroll, 'touches', { value: [{}] });
    document.dispatchEvent(scroll);
    expect(scroll.defaultPrevented).toBe(false);

    const zoomWheel = new WheelEvent('wheel', { ctrlKey: true, cancelable: true });
    window.dispatchEvent(zoomWheel);
    expect(zoomWheel.defaultPrevented).toBe(true);

    restore();
    const after = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(after, 'touches', { value: [{}, {}] });
    document.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});
