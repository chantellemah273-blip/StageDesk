import type { PromptPreset, PresetSnapshot } from '../types/domain';

export const isVideoDirective = (p: Pick<PromptPreset, 'scope'>): boolean => p.scope === 'video';
export const isImageDirective = (p: Pick<PromptPreset, 'scope'>): boolean => !isVideoDirective(p);

export function composeDirectivePrompt(userPrompt: string, directive?: PresetSnapshot | null): string {
  return [directive?.prompt.trim(), userPrompt.trim()].filter(Boolean).join('\n');
}
