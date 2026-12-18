import { useCallback, useSyncExternalStore } from 'react';
import type { BackendAdapter, Job } from '../types/domain';
import { useBackend } from '../context/BackendContext';

interface Snapshot { jobs: Job[]; error: string; loading: boolean }
// The stream, page and composer consume the same job list. One adapter owns one
// subscription/poller, so mounting all three cannot triple history requests.
class JobStore {
  snapshot: Snapshot = { jobs: [], error: '', loading: true };
  listeners = new Set<() => void>();
  unsubscribe?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  pending: Promise<void> | null = null;
  refreshAgain = false;
  constructor(readonly adapter: BackendAdapter) {}
  getSnapshot = () => this.snapshot;
  publish(next: Snapshot) { this.snapshot = next; this.listeners.forEach(listener => listener()); }
  poll = () => {
    clearTimeout(this.timer);
    if (this.listeners.size && this.snapshot.jobs.some(job => job.status === 'queued' || job.status === 'running')) {
      this.timer = setTimeout(() => { void this.refresh(); }, 1000);
    }
  };
  refresh = (): Promise<void> => {
    if (this.pending) { this.refreshAgain = true; return this.pending; }
    const run = async () => {
      do {
        this.refreshAgain = false;
        try { this.publish({ jobs: await this.adapter.listJobs(), error: '', loading: false }); }
        catch (error) { this.publish({ ...this.snapshot, loading: false, error: error instanceof Error ? error.message : '任务加载失败，请重新连接本地服务。' }); }
      } while (this.refreshAgain && this.listeners.size);
    };
    this.pending = run().finally(() => { this.pending = null; this.poll(); });
    return this.pending;
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      this.unsubscribe = this.adapter.subscribe('*', () => { void this.refresh(); });
      void this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { clearTimeout(this.timer); this.unsubscribe?.(); this.unsubscribe = undefined; }
    };
  };
}
const stores = new WeakMap<BackendAdapter, JobStore>();
export function useJobs() {
  const adapter = useBackend();
  let store = stores.get(adapter);
  if (!store) { store = new JobStore(adapter); stores.set(adapter, store); }
  const { jobs, error, loading } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const refresh = store.refresh;
  const cancel = useCallback(async (jobId: string) => { const result = await adapter.cancelJob(jobId); await refresh(); return result; }, [adapter, refresh]);
  const retry = useCallback(async (jobId: string) => { const result = await adapter.retryJob(jobId); if (result) await refresh(); return result; }, [adapter, refresh]);
  const hideRecord = useCallback(async (jobId: string) => { await adapter.hideJobRecord(jobId); await refresh(); }, [adapter, refresh]);
  return { jobs, error, loading, refresh, cancel, retry, hideRecord };
}
