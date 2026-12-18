import type { ReactNode } from 'react';

/**
 * Pluggable workbench module contract.
 * Each product surface (e.g. StageDesk 创作台 or 无限画布)
 * owns its own backend scope and routes, and registers in `modules/registry.ts`.
 */
export interface WorkbenchPlugin {
  id: string;
  name: string;
  description: string;
  basePath: string;
  isDefaultEntry?: boolean;
  renderRoutes: () => ReactNode;
}
