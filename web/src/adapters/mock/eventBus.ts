import type { BackendEventPayload, BackendEventType } from '../../types/domain';

type Handler = (payload: BackendEventPayload) => void;

/**
 * Tiny typed event emitter. Phase B can replace this with a WebSocket-backed
 * implementation exposing the same `subscribe` surface.
 */
export class MockEventBus {
  private handlers = new Map<BackendEventType, Set<Handler>>();

  subscribe(event: BackendEventType, handler: Handler): () => void {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
    return () => {
      this.handlers.get(event)?.delete(handler);
    };
  }

  emit(payload: BackendEventPayload): void {
    const targets: Handler[] = [];
    const specific = this.handlers.get(payload.type as BackendEventType);
    if (specific) targets.push(...specific);
    const all = this.handlers.get('*');
    if (all) targets.push(...all);
    for (const handler of targets) handler(payload);
  }

  clear(): void {
    this.handlers.clear();
  }
}
