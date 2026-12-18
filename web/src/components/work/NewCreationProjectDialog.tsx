import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import '../../modules/canvas/canvasProjects.css';

export function NewCreationProjectDialog({ onClose, onCreate }: { onClose: () => void; onCreate: (title: string) => Promise<void> }) {
  const [name, setName] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const panel = useRef<HTMLElement>(null), lock = useRef(false), close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.querySelector('input')?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !lock.current) { e.preventDefault(); close.current(); }
      if (e.key === 'Tab') {
        const items = panel.current?.querySelectorAll<HTMLElement>('input,button:not(:disabled)');
        if (!items?.length) return;
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); previous?.focus(); };
  }, []);
  return createPortal(<div className="canvas-project-overlay" onClick={e => { if (e.target === e.currentTarget && !lock.current) onClose(); }}>
    <section ref={panel} className="canvas-project-dialog" role="dialog" aria-modal="true" aria-label="新建创作项目">
      <span className="canvas-project-eyebrow">A NEW CREATIVE ORBIT</span><h2>新建创作项目</h2>
      <form onSubmit={e => {
        e.preventDefault(); if (!name.trim() || lock.current) return;
        lock.current = true; setBusy(true); setError('');
        void onCreate(name.trim()).then(onClose).catch(e => setError(e instanceof Error ? e.message : '创建失败')).finally(() => { lock.current = false; setBusy(false); });
      }}>
        <label htmlFor="creation-project-name">项目名称</label>
        <input id="creation-project-name" autoFocus maxLength={80} placeholder="例如：雨夜未来城" value={name} disabled={busy} onChange={e => setName(e.target.value)} />
        {error && <p role="alert">{error}</p>}
        <footer><button type="button" disabled={busy} onClick={onClose}>取消</button><button className="canvas-project-primary" disabled={busy || !name.trim()}>{busy ? '创建中…' : '创建项目'}</button></footer>
      </form>
    </section>
  </div>, document.body);
}
