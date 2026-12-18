import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useCanvasProjects } from './useCanvasProjects';
import { ConfirmDialog } from '../../components/common/ConfirmDialog';
import type { CanvasSummary } from './canvasModel';
import './canvasProjects.css';

export function CanvasProjectList({ onCreate, onOpen, allowDelete = false, showCreate = true }: {
  onCreate: () => void; onOpen: (id: string) => void; allowDelete?: boolean; showCreate?: boolean;
}) {
  const { projects, loading, deleteProject } = useCanvasProjects();
  const location = useLocation();
  const [deleting, setDeleting] = useState<CanvasSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <section className="canvas-project-list" aria-label="画布项目" data-testid="canvas-projects">
    <header><span>画布项目</span></header>
    {!projects.length && loading && <p className="canvas-project-empty">加载画布…</p>}
    {projects.map(project => <div key={project.id} className={`canvas-project-row ${location.pathname === `/canvas/${project.id}` ? 'is-active' : ''}`}>
      <button type="button" onClick={() => onOpen(project.id)} aria-current={location.pathname === `/canvas/${project.id}` ? 'page' : undefined}><span aria-hidden="true">▧</span><span>{project.title || '未命名画布'}</span></button>
      {allowDelete && <button className="canvas-project-delete" type="button" aria-label={`删除画布 ${project.title}`} onClick={() => { setDeleting(project); setError(''); }}>×</button>}
    </div>)}
    {showCreate && <button type="button" className="canvas-project-new" onClick={onCreate}>＋ 新建画布项目</button>}
    <ConfirmDialog open={!!deleting} title="删除画布" body={`确定删除「${deleting?.title ?? ''}」吗？`} confirmLabel="删除" busy={busy} error={error} onCancel={() => { if (!busy) setDeleting(null); }} onConfirm={() => {
      if (!deleting || busy) return; setBusy(true);
      void deleteProject(deleting.id).then(() => setDeleting(null)).catch(e => setError(e instanceof Error ? e.message : '删除失败')).finally(() => setBusy(false));
    }} />
  </section>;
}
