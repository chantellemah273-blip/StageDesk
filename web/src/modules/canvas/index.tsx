import { Route } from 'react-router-dom';
import type { WorkbenchPlugin } from '../types';
import { CanvasPage } from './CanvasPage';

export const canvasPlugin: WorkbenchPlugin = {
  id: 'canvas', name: '无限画布', description: '自由连接图片、视频与批量扩散', basePath: '/canvas',
  renderRoutes: () => <><Route path="/canvas" element={<CanvasPage />} /><Route path="/canvas/:canvasId" element={<CanvasPage />} /></>,
};
