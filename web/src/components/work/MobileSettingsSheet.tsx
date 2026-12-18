import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Keep preference controls mounted: closing the sheet must not reset preset state. */
export function MobileSettingsSheet({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); previous?.focus(); };
  }, [open]);
  return createPortal(<div hidden={!open} className="sheet mobile-studio-sheet mobile-settings-sheet" role="dialog" aria-modal="true" aria-label="创作设置">
    <button type="button" className="sheet__backdrop" aria-label="关闭创作设置" onClick={onClose} />
    <div className="sheet__panel" ref={panel} tabIndex={-1}>
      <div className="sheet__grab" />
      <div className="sheet__header"><h2>创作设置</h2><button type="button" className="mobile-icon" aria-label="关闭创作设置" onClick={onClose}>×</button></div>
      <div className="sheet__body">{children}</div>
    </div>
  </div>, document.body);
}
