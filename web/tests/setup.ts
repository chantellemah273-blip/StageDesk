import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// Vitest's jsdom defaults to an insecure context; production assumes HTTPS on
// the LAN/capable browsers unless a test explicitly opts into HTTP.
Object.defineProperty(globalThis, 'isSecureContext', { value: true, writable: true, configurable: true });

afterEach(() => {
  cleanup();
});

// Minimal media-query mock keyed to the current jsdom window width.
function makeMatchMedia() {
  return (query: string): MediaQueryList => {
    const width = window.innerWidth;
    let matches = false;
    const max = /max-width:\s*(\d+(?:\.\d+)?)px/.exec(query);
    const min = /min-width:\s*(\d+(?:\.\d+)?)px/.exec(query);
    if (max) matches = width <= Number(max[1]);
    if (min) matches = width >= Number(min[1]);
    return {
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList;
  };
}

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  configurable: true,
  value: makeMatchMedia(),
});

// jsdom's URL.createObjectURL is missing or non-functional depending on version;
// always provide a deterministic mock for upload paths in tests.
Object.defineProperty(URL, 'createObjectURL', {
  writable: true,
  configurable: true,
  value: vi.fn(() => 'blob:mock-object-url'),
});
Object.defineProperty(URL, 'revokeObjectURL', {
  writable: true,
  configurable: true,
  value: vi.fn(),
});

// jsdom ships no WebSocket, but Node >= 22 exposes a real (undici) one, so any
// component that connects the gateway would open a REAL socket to ws:///api/ws
// and blow up inside dispatchEvent. Replace it unconditionally: tests that care
// about socket behaviour call vi.stubGlobal('WebSocket', ...) themselves.
class OfflineWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 3;
  constructor(public readonly url: string) {}
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {}
}

Object.defineProperty(globalThis, 'WebSocket', {
  writable: true,
  configurable: true,
  value: OfflineWebSocket,
});

if (!globalThis.PointerEvent) {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number;
    pointerType: string;
    isPrimary: boolean;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 0;
      this.pointerType = params.pointerType ?? 'touch';
      this.isPrimary = params.isPrimary ?? true;
    }
  }
  Object.defineProperty(globalThis, 'PointerEvent', {
    writable: true,
    configurable: true,
    value: PointerEventPolyfill,
  });
}

window.HTMLElement.prototype.scrollIntoView = vi.fn();
window.HTMLElement.prototype.scrollTo = vi.fn();
