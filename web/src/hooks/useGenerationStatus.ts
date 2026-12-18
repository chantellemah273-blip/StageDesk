import { useEffect, useSyncExternalStore } from 'react';
import { useBackend } from '../context/BackendContext';

export interface GenerationDeviceStatus {
  name: string;
  memory_used_mb: number;
  memory_total_mb: number;
  utilization: number;
}

export interface ActiveGenerationRun {
  job_id: string;
  model_id?: string;
  model_name?: string;
  phase: string;
  started_at?: string;
  step: number;
  total: number | null;
}

export interface GenerationRuntimeSnapshot {
  device: GenerationDeviceStatus | null;
  active: ActiveGenerationRun[];
  offline: boolean;
}

export const GENERATION_PHASE_LABELS: Record<string, string> = {
  preparing: '准备管线',
  loading: '加载模型',
  encoding: '理解提示词',
  sampling: '扩散渲染',
  decoding: '高清解码',
  saving: '保存作品',
  running: '正在生成',
};

export const GENERATION_PIPELINE_STEPS = [
  { key: 'loading', label: '加载模型' },
  { key: 'encoding', label: '理解提示' },
  { key: 'sampling', label: '扩散渲染' },
  { key: 'decoding', label: '解码保存' },
] as const;

export function phaseStepIndex(phase?: string): number {
  switch (phase) {
    case 'preparing':
    case 'loading':
      return 0;
    case 'encoding':
      return 1;
    case 'sampling':
    case 'running':
      return 2;
    case 'decoding':
    case 'saving':
      return 3;
    default:
      return -1;
  }
}

/**
 * Shared singleton telemetry store for `/api/generation-status`.
 * Header status, DesktopRenderingCard, and Mobile waiting cards share one
 * poller so mounting multiple cards never multiplies HTTP requests.
 */
class GenerationStatusStore {
  snapshot: GenerationRuntimeSnapshot = { device: null, active: [], offline: false };
  listeners = new Set<() => void>();
  busyTokens = new Set<symbol>();
  timer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
  enabled = false;

  getSnapshot = () => this.snapshot;

  private emit() {
    this.listeners.forEach((l) => l());
  }

  private pollIntervalMs() {
    return this.busyTokens.size > 0 || this.snapshot.active.length > 0 ? 1200 : 10000;
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.enabled || this.listeners.size === 0) return;
    this.timer = setTimeout(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void this.fetchNow();
      } else {
        this.schedule();
      }
    }, this.pollIntervalMs());
  }

  async fetchNow() {
    if (!this.enabled || this.listeners.size === 0) return;
    this.controller?.abort();
    const ctrl = new AbortController();
    this.controller = ctrl;
    try {
      const response = await fetch('/api/generation-status', { signal: ctrl.signal });
      if (!response.ok) throw new Error('status_failed');
      const data = (await response.json()) as {
        device?: GenerationDeviceStatus | null;
        active?: ActiveGenerationRun[];
      };
      this.snapshot = {
        device: data.device ?? null,
        active: Array.isArray(data.active) ? data.active : [],
        offline: false,
      };
      this.emit();
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      this.snapshot = { ...this.snapshot, offline: true };
      this.emit();
    } finally {
      this.schedule();
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1 && this.enabled) {
      void this.fetchNow();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        clearTimeout(this.timer);
        this.controller?.abort();
      }
    };
  };

  setEnabled(enabled: boolean) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (enabled && this.listeners.size > 0) {
      void this.fetchNow();
    } else if (!enabled) {
      clearTimeout(this.timer);
      this.controller?.abort();
    }
  }

  registerBusy(token: symbol, busy: boolean) {
    const had = this.busyTokens.has(token);
    if (busy && !had) {
      this.busyTokens.add(token);
      if (this.enabled && this.listeners.size > 0) void this.fetchNow();
    } else if (!busy && had) {
      this.busyTokens.delete(token);
      this.schedule();
    }
  }
}

const sharedStore = new GenerationStatusStore();

export function useGenerationStatus(busy = false): GenerationRuntimeSnapshot & { supported: boolean } {
  const adapter = useBackend();
  const supported = Boolean(adapter.capabilities?.real_jobs);

  useEffect(() => {
    sharedStore.setEnabled(supported);
  }, [supported]);

  useEffect(() => {
    if (!supported) return;
    const token = Symbol('busy');
    sharedStore.registerBusy(token, busy);
    return () => {
      sharedStore.registerBusy(token, false);
    };
  }, [supported, busy]);

  const snapshot = useSyncExternalStore(
    sharedStore.subscribe,
    sharedStore.getSnapshot,
    sharedStore.getSnapshot,
  );

  return supported
    ? { ...snapshot, supported: true }
    : { device: null, active: [], offline: false, supported: false };
}
