import { useState, useRef, useEffect } from 'react';
import type { WorkbenchViewMode } from '../../utils/viewMode';
import type { Job } from '../../types/domain';
import { GenerationStatus } from '../work/GenerationStatus';
import { DesktopBrandMark } from './DesktopBrand';

export function DesktopHeader({
  viewMode,
  onSwitchViewMode,
  jobs = [],
  onOpenTasks,
  sidebarOpen = true,
  onToggleSidebar,
  conversationTitle,
  onHome,
  isNarrow = false,
}: {
  workspaceId?: string;
  imageService?: 'checking' | 'online' | 'offline';
  onCheckService?: () => void;
  viewMode: WorkbenchViewMode;
  onSwitchViewMode: (mode: WorkbenchViewMode) => void;
  jobs?: Job[];
  onOpenTasks?: () => void;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  conversationTitle?: string;
  onHome?: () => void;
  isNarrow?: boolean;
}) {
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (moreMenuOpen && moreRef.current && !moreRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [moreMenuOpen]);

  const runningCount = jobs.filter((j) => j.status === 'running').length;
  const queuedCount = jobs.filter((j) => j.status === 'queued').length;
  const activeCount = runningCount + queuedCount;
  const showCompactLeft = !sidebarOpen || isNarrow;

  return (
    <header className="desktop-header" data-testid="desktop-header">
      <div className="desktop-header__left">
        {showCompactLeft && onToggleSidebar && (
          <button
            type="button"
            className="desktop-header__icon-btn desktop-header__sidebar-btn"
            onClick={onToggleSidebar}
            aria-label={sidebarOpen ? '收起历史侧边栏' : '展开历史侧边栏'}
            aria-expanded={sidebarOpen}
            title={sidebarOpen ? '收起侧边栏' : '展开侧边栏与历史对话'}
            data-testid="sidebar-toggle-btn"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="3" />
              <path d="M9 4v16" />
            </svg>
          </button>
        )}
        {showCompactLeft && (
          <div className="desktop-header__brand-compact" data-testid="header-brand-compact"><button type="button" className="desktop-header__icon-btn" aria-label="StageDesk · 返回门户" onClick={onHome}>
            <DesktopBrandMark className="desktop-header__brand-mark" />
            <span className="desktop-header__brand-name">StageDesk</span>
            </button>{conversationTitle && (
              <span className="desktop-header__conv-title" title={conversationTitle}>
                {conversationTitle}
              </span>
            )}
          </div>
        )}
        {showCompactLeft && <GenerationStatus busy={activeCount > 0} variant="pill" />}
      </div>

      <div className="desktop-header__right">
        {activeCount > 0 && (
          <button
            type="button"
            className="desktop-header__link-btn desktop-header__tasks-btn"
            onClick={onOpenTasks}
            data-testid="header-nav-tasks"
            title="查看生成任务队列"
          >
            <span>{runningCount > 0 ? '正在生成' : '等待生成'}</span>
            <span className="desktop-header__badge" data-testid="header-tasks-badge">
              {activeCount}
            </span>
          </button>
        )}

        <div className="desktop-device-dropdown" ref={moreRef}>
          <button
            type="button"
            className="desktop-header__icon-btn"
            aria-label="更多操作"
            title="更多操作"
            data-testid="desktop-header-more-btn"
            onClick={() => setMoreMenuOpen((open) => !open)}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="1.6" />
              <circle cx="12" cy="12" r="1.6" />
              <circle cx="19" cy="12" r="1.6" />
            </svg>
          </button>
          {moreMenuOpen && (
            <div className="desktop-device-menu" data-testid="desktop-header-more-menu">
              <button
                type="button"
                className={`desktop-device-menu__item ${viewMode === 'desktop' ? 'is-active' : ''}`}
                onClick={() => {
                  onSwitchViewMode('desktop');
                  setMoreMenuOpen(false);
                }}
                data-testid="switch-to-desktop"
              >
                <span>桌面视图</span>
                {viewMode === 'desktop' && <span className="desktop-device-menu__check">✓</span>}
              </button>
              <button
                type="button"
                className={`desktop-device-menu__item ${viewMode === 'mobile' ? 'is-active' : ''}`}
                onClick={() => {
                  onSwitchViewMode('mobile');
                  setMoreMenuOpen(false);
                }}
                data-testid="switch-to-mobile"
              >
                <span>经典手机视图</span>
                {viewMode === 'mobile' && <span className="desktop-device-menu__check">✓</span>}
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
