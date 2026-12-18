import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CanvasDocument } from './canvasModel';
import { useCanvasProjects } from './useCanvasProjects';
import './canvasProjects.css';

export function NewCanvasProjectDialog({ onClose, onCreated }: {
  onClose: () => void; onCreated: (canvas: CanvasDocument) => void;
}) {
  const { projects, createProject } = useCanvasProjects();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const panel = useRef<HTMLElement>(null);
  const lock = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;
  const fallback = `画布项目 ${projects.length + 1}`;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.querySelector('input')?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !lock.current) { event.stopPropagation(); close.current(); }
      if (event.key === 'Tab') {
        const items = panel.current?.querySelectorAll<HTMLElement>('input,button:not(:disabled)');
        if (!items?.length) return;
        const first = items[0], last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); previous?.focus(); };
  }, []);
  return createPortal(<div className="canvas-project-overlay" onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
    <section ref={panel} className="canvas-project-dialog" role="dialog" aria-modal="true" aria-label="新建画布项目">
      <span className="canvas-project-eyebrow">INFINITE CANVAS</span><h2>新建画布项目</h2>
      <form onSubmit={event => {
        event.preventDefault(); if (lock.current || !name.trim()) return;
        lock.current = true; setBusy(true); setError('');
        void createProject(name.trim()).then(onCreated).catch(e => { setError(e instanceof Error ? e.message : '创建失败'); lock.current = false; setBusy(false); });
      }}>
        <label htmlFor="new-canvas-name">项目名称</label>
        <input id="new-canvas-name" aria-label="项目名称" autoFocus maxLength={160} placeholder={fallback} value={name} disabled={busy} onChange={e => setName(e.target.value)} />
        {error && <p role="alert">{error}</p>}
        <footer><button type="button" disabled={busy} onClick={onClose}>取消</button><button className="canvas-project-primary" disabled={busy || !name.trim()}>{busy ? '创建中…' : '创建画布'}</button></footer>
      </form>
    </section>
  </div>, document.body);
}
