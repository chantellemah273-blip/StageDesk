import { Link, useNavigate } from 'react-router-dom';
import { useRef, useState, type ReactNode, type UIEvent } from 'react';
import { NewCanvasProjectDialog } from '../../modules/canvas/NewCanvasProjectDialog';
import { CanvasProjectList } from '../../modules/canvas/CanvasProjectList';
import { DesktopBrandHeader } from './DesktopBrand';
import { GenerationStatus } from '../work/GenerationStatus';

export type DesktopNavId = 'create' | 'assets' | 'tasks' | 'presets';

export function DesktopSidebar({
  activeNav,
  onNavChange,
  onNewCreation,
  onHome,
  onOpenPresets,
  onOpenTasks,
  gpuBusy = false,
  collapsed = false,
  isDrawer = false,
  drawerOpen = false,
  onCloseDrawer,
  onToggleCollapse,
  children,
}: {
  activeNav: DesktopNavId;
  onNavChange: (nav: DesktopNavId) => void;
  onNewCreation?: () => void;
  onHome?: () => void;
  onOpenPresets: () => void;
  onOpenTasks?: () => void;
  gpuBusy?: boolean;
  collapsed?: boolean;
  isDrawer?: boolean;
  drawerOpen?: boolean;
  onCloseDrawer?: () => void;
  onToggleCollapse?: () => void;
  children?: ReactNode;
}) {
  const navigate = useNavigate();
  const [creatingCanvas, setCreatingCanvas] = useState(false);
  const scrollTimer = useRef<number | null>(null);
  const handleScroll = (event: UIEvent<HTMLElement>) => {
    const el = event.currentTarget;
    el.classList.add('is-scrolling');
    if (scrollTimer.current !== null) window.clearTimeout(scrollTimer.current);
    scrollTimer.current = window.setTimeout(() => {
      el.classList.remove('is-scrolling');
      scrollTimer.current = null;
    }, 900);
  };
  const closeIfDrawer = () => {
    if (isDrawer) onCloseDrawer?.();
  };
  const sidebarClass = [
    'desktop-sidebar',
    'desktop-sidebar--studio',
    !isDrawer && collapsed ? 'is-collapsed' : '',
    isDrawer ? 'is-drawer' : '',
    isDrawer && drawerOpen ? 'is-drawer-open' : '',
  ].filter(Boolean).join(' ');

  return (
    <aside
      className={sidebarClass}
      data-testid="desktop-sidebar"
      aria-hidden={isDrawer ? !drawerOpen : collapsed}
      onScroll={handleScroll}
    >
      <div className="desktop-studio-brand-row">
        <Link
          to="/work"
          className="desktop-studio-brand"
          title="StageDesk"
          aria-label="StageDesk"
          onClick={() => {
            onNavChange('create');
            onHome?.();
            closeIfDrawer();
          }}
        >
          <DesktopBrandHeader />
        </Link>
        {(isDrawer ? onCloseDrawer : onToggleCollapse) && (
          <button
            type="button"
            className="desktop-sidebar__collapse-btn"
            onClick={() => (isDrawer ? onCloseDrawer?.() : onToggleCollapse?.())}
            aria-label={isDrawer ? '关闭历史侧边栏' : '收起侧边栏'}
            title={isDrawer ? '关闭侧边栏' : '收起侧边栏'}
            data-testid={!isDrawer && !collapsed ? 'sidebar-toggle-btn' : 'sidebar-collapse-btn'}
          >
            {isDrawer ? (
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4" width="18" height="16" rx="3" />
                <path d="M9 4v16" />
              </svg>
            )}
          </button>
        )}
      </div>

      <nav className="desktop-sidebar__nav" aria-label="主导航">
        <button
          type="button"
          className="desktop-sidebar__item desktop-sidebar__item--new"
          data-testid="nav-create"
          disabled={!onNewCreation}
          aria-label="新建创作"
          onClick={() => {
            onNewCreation?.();
            onNavChange('create');
            onHome?.();
            closeIfDrawer();
          }}
        >
          <svg className="desktop-sidebar__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
          <span className="desktop-sidebar__label">新建创作</span>
        </button>

        <button type="button" className="desktop-sidebar__item" data-testid="nav-canvas" onClick={() => setCreatingCanvas(true)}>
          <svg className="desktop-sidebar__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="3" y="3" width="7" height="7" rx="2" /><rect x="14" y="14" width="7" height="7" rx="2" /><path d="M10 6h7v8M6 10v7h8" /></svg>
          <span className="desktop-sidebar__label">无限画布</span>
        </button>

        <Link
          to="/work/assets"
          className={`desktop-sidebar__item ${activeNav === 'assets' ? 'is-active' : ''}`}
          data-testid="nav-assets"
          onClick={() => {
            onNavChange('assets');
            closeIfDrawer();
          }}
        >
          <svg className="desktop-sidebar__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <circle cx="9" cy="10" r="1.6" />
            <path d="m21 16-5-5-9 9" />
          </svg>
          <span className="desktop-sidebar__label">资产</span>
        </Link>

        <button
          type="button"
          className={`desktop-sidebar__item ${activeNav === 'tasks' ? 'is-active' : ''}`}
          data-testid="nav-tasks"
          onClick={() => {
            onNavChange('tasks');
            onOpenTasks?.();
            closeIfDrawer();
          }}
        >
          <svg className="desktop-sidebar__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01" />
          </svg>
          <span className="desktop-sidebar__label">任务</span>
        </button>

        <button
          type="button"
          className={`desktop-sidebar__item ${activeNav === 'presets' ? 'is-active' : ''}`}
          data-testid="nav-presets"
          onClick={() => {
            onOpenPresets();
            closeIfDrawer();
          }}
        >
          <svg className="desktop-sidebar__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
            <path d="m12 3 9 5-9 5-9-5Z" />
            <path d="m3 13 9 5 9-5" />
          </svg>
          <span className="desktop-sidebar__label">指令管理</span>
        </button>
      </nav>

      <CanvasProjectList allowDelete showCreate={false} onCreate={() => setCreatingCanvas(true)} onOpen={id => { closeIfDrawer(); navigate(`/canvas/${id}`); }} />
      {creatingCanvas && <NewCanvasProjectDialog onClose={() => setCreatingCanvas(false)} onCreated={canvas => { setCreatingCanvas(false); closeIfDrawer(); navigate(`/canvas/${canvas.id}`); }} />}
      {children}

      <div className="desktop-sidebar__footer">
        <GenerationStatus busy={gpuBusy} variant="footer" />
      </div>
    </aside>
  );
}
