import { useEffect, useMemo, useState } from 'react';
import { useBackend } from '../../context/BackendContext';
import { CanvasRepository, subscribeCanvasChanges } from './canvasRepository';
import { newCanvas, uid, type CanvasSummary } from './canvasModel';

// Canvas documents have their own repository and notifications, independent of chat.
export function useCanvasProjects() {
  const backend = useBackend();
  const repository = useMemo(() => new CanvasRepository(!!backend.capabilities?.real_jobs), [backend]);
  const [projects, setProjects] = useState<CanvasSummary[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    let revision = 0;
    const changed = new Map<string, CanvasSummary | null>();
    const refresh = async () => {
      const version = ++revision;
      changed.clear();
      const list = await repository.list().catch(() => []);
      if (alive && version === revision) {
        setProjects([...list.filter(p => !changed.has(p.id)), ...[...changed.values()].filter((p): p is CanvasSummary => p !== null)]);
        setLoading(false);
      }
    };
    const unsubscribe = subscribeCanvasChanges(change => {
      if ('deleted' in change) changed.set(change.deleted, null);
      else { const d = change.canvas; changed.set(d.id, { id: d.id, title: d.title, updated_at: d.updated_at, node_count: d.nodes.length }); }
      setProjects(previous => {
        if ('deleted' in change) return previous.filter(p => p.id !== change.deleted);
        const d = change.canvas;
        const summary = { id: d.id, title: d.title, updated_at: d.updated_at, node_count: d.nodes.length };
        return [summary, ...previous.filter(p => p.id !== d.id)];
      });
      setLoading(false);
    });
    void refresh();
    const onStorage = () => { void refresh(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onStorage);
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') onStorage(); }, 15000);
    return () => { alive = false; clearInterval(timer); unsubscribe(); window.removeEventListener('storage', onStorage); window.removeEventListener('focus', onStorage); };
  }, [repository]);
  return {
    projects, loading, repository,
    createProject: async (title: string) => {
      const canvas = { ...newCanvas(`canvas_${uid()}`), title: title.trim() || `画布项目 ${projects.length + 1}` };
      const synced = await repository.save(canvas);
      if (!synced && !repository.cached(canvas.id)) throw new Error('画布保存失败，请检查存储空间或后端连接');
      return canvas;
    },
    deleteProject: (id: string) => repository.delete(id),
  };
}
