import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App';
import { renderWithBackend } from '../../tests/utils';
import { MockBackendAdapter } from '../adapters/mock/MockBackendAdapter';
import { setSavedViewMode } from '../utils/viewMode';

function fastAdapter() {
  return new MockBackendAdapter({
    seedJobs: false,
    jobStepMs: 20,
  });
}

describe('统一工作台侧边栏收起与手机抽屉', () => {
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => {
    localStorage.clear();
    setSavedViewMode('desktop');
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth });
  });

  it('桌面端支持收起与展开侧边栏，并持久化状态', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });

    const workbench = await screen.findByTestId('desktop-workbench');
    const sidebar = screen.getByTestId('desktop-sidebar');
    expect(workbench).not.toHaveClass('is-sidebar-collapsed');
    expect(sidebar).not.toHaveClass('is-collapsed');

    await user.click(screen.getByTestId('sidebar-toggle-btn'));
    expect(workbench).toHaveClass('is-sidebar-collapsed');
    expect(sidebar).toHaveClass('is-collapsed');
    expect(localStorage.getItem('stagedesk_workbench_sidebar_collapsed')).toBe('1');
    expect(screen.getByTestId('header-brand-compact')).toBeInTheDocument();

    await user.click(screen.getByTestId('sidebar-toggle-btn'));
    expect(workbench).not.toHaveClass('is-sidebar-collapsed');
    expect(localStorage.getItem('stagedesk_workbench_sidebar_collapsed')).toBe('0');

    adapter.dispose();
  });

  it('手机窄屏默认收起历史抽屉，点击展开，点遮罩或导航后自动收起', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });

    const workbench = await screen.findByTestId('desktop-workbench');
    const sidebar = screen.getByTestId('desktop-sidebar');
    expect(workbench).toHaveClass('is-narrow-layout');
    expect(sidebar).toHaveClass('is-drawer');
    expect(sidebar).not.toHaveClass('is-drawer-open');
    expect(screen.queryByTestId('sidebar-backdrop')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('sidebar-toggle-btn'));
    expect(sidebar).toHaveClass('is-drawer-open');
    expect(screen.getByTestId('sidebar-backdrop')).toBeInTheDocument();

    await user.click(screen.getByTestId('sidebar-backdrop'));
    expect(sidebar).not.toHaveClass('is-drawer-open');
    expect(screen.queryByTestId('sidebar-backdrop')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('sidebar-toggle-btn'));
    expect(sidebar).toHaveClass('is-drawer-open');
    await user.click(screen.getByTestId('nav-presets'));
    expect(sidebar).not.toHaveClass('is-drawer-open');
    expect(screen.getByTestId('desktop-presets-modal')).toBeInTheDocument();

    adapter.dispose();
  });
});
