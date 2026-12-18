import type { ReactNode } from 'react';
import { Route } from 'react-router-dom';
import { BackendProvider } from '../../context/BackendContext';
import { workBackendAdapter } from '../../adapters';
import { UnifiedCreatePage } from '../../pages/UnifiedCreatePage';
import { AssetGalleryPage } from '../../pages/AssetGalleryPage';
import { TaskListPage } from '../../pages/TaskListPage';
import type { WorkbenchPlugin } from '../types';

/**
 * Installs the real AgentGateway backend for the Work creation surface.
 * In unit tests the test-provided mock adapter wins.
 */
function WorkBackendScope({ children }: { children: ReactNode }) {
  if (import.meta.env.MODE === 'test') return <>{children}</>;
  return <BackendProvider adapter={workBackendAdapter}>{children}</BackendProvider>;
}

function MobileShell({ children }: { children: ReactNode }) {
  return <div className="app-shell">{children}</div>;
}

/**
 * StageDesk 本地 AIGC 创作工作台插件。
 * Opens directly on `/` and `/work` without an intermediate landing page.
 */
export const workPlugin: WorkbenchPlugin = {
  id: 'work',
  name: 'StageDesk 创作台',
  description: '本地 AIGC 创作工作台（生图 / 改图 / 视频 / 超分 / 资产库）',
  basePath: '/work',
  isDefaultEntry: true,
  renderRoutes: () => (
    <>
      <Route path="/" element={<WorkBackendScope><UnifiedCreatePage /></WorkBackendScope>} />
      <Route path="/work" element={<WorkBackendScope><UnifiedCreatePage /></WorkBackendScope>} />
      <Route path="/work/assets" element={<WorkBackendScope><AssetGalleryPage /></WorkBackendScope>} />
      <Route path="/work/tasks" element={<MobileShell><WorkBackendScope><TaskListPage /></WorkBackendScope></MobileShell>} />
    </>
  ),
};
