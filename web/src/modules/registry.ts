import type { WorkbenchPlugin } from './types';
import { workPlugin } from './work';
import { canvasPlugin } from './canvas';

/** Active workbench plugins. */
export const ACTIVE_PLUGINS: readonly WorkbenchPlugin[] = [
  workPlugin,
  canvasPlugin,
];
