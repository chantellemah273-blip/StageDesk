import { AUDIO_VIDEO_MODEL_ID, MUX_VIDEO_MODEL_ID, S2V_VIDEO_MODEL_ID } from '../../config/creationModels';
import type { Asset } from '../../types/domain';
import { mediaMode, type CanvasDocument, type CanvasNode, type CanvasTimeline, type CanvasTimelineClip } from './canvasModel';

export const MIN_TIMELINE_CLIP = .2;
export const MAX_TIMELINE_CLIPS = 200;
export const MAX_TIMELINE_EXPORT_CLIPS = 64;
export const DEFAULT_TIMELINE_ZOOM = 72;
const HISTORY_LIMIT = 30;

export interface TimelineSourceItem {
  nodeId: string;
  assetId: string;
  refCode?: string;
  asset: Asset;
  durationSec: number;
}

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
export const timelineZoom = (value: number) => clamp(value, 24, 220);
const refNumber = (node: CanvasNode) => Number(node.refCode?.match(/\d+$/)?.[0] ?? Infinity);
const audible = (node: CanvasNode) => node.pipelineKind === 'video_audio' || node.pipelineKind === 'video_mux'
  || [AUDIO_VIDEO_MODEL_ID, MUX_VIDEO_MODEL_ID, S2V_VIDEO_MODEL_ID].includes(node.modelId ?? '');

export function collectUltimateTimelineSources(
  doc: Pick<CanvasDocument, 'nodes' | 'edges'>, assets: Readonly<Record<string, Asset>>,
): TimelineSourceItem[] {
  const videos = new Map(doc.nodes.filter(node => mediaMode(node) === 'video' && node.agentRole !== 'rejected'
    && node.pipelineKind !== 'video_merge').map(node => [node.id, node]));
  const upstream = new Map<string, string[]>();
  const upscaleInputs = new Set<string>();
  for (const edge of doc.edges) {
    if (!videos.has(edge.sourceId) || !videos.has(edge.targetId) || edge.role === 'control_video' || edge.role === 'reference_image') continue;
    const parent = videos.get(edge.sourceId)!, child = videos.get(edge.targetId)!;
    // The pipeline also marks a parent completed when it schedules a separate
    // upscale card. That flag belongs to the step, while its asset is still raw.
    if (edge.kind === 'derive' && child.pipelineKind === 'video_upscale' && parent.assetId && child.assetId !== parent.assetId
      && parent.assetId === (child.rawVideoAssetId ?? child.sourceAssetId ?? edge.referenceAssetId ?? parent.assetId)) {
      upscaleInputs.add(parent.id);
    }
    const sources = upstream.get(edge.targetId) ?? [];
    sources.push(edge.sourceId);
    upstream.set(edge.targetId, sources);
  }
  function hasAudibleLineage(id: string) {
    const pending = [id], visited = new Set<string>();
    while (pending.length) {
      const next = pending.pop()!;
      if (visited.has(next)) continue;
      visited.add(next);
      const node = videos.get(next)!;
      if (audible(node)) return true;
      pending.push(...(upstream.get(next) ?? []));
    }
    return false;
  }
  const ordered = [...videos.values()].sort((a, b) => refNumber(a) - refNumber(b));
  const unique = new Map<string, TimelineSourceItem>();
  for (const node of ordered) {
    if (!node.assetId || node.status !== 'completed'
      || (node.pipelineKind !== 'video_upscale' && (node.upscaleState !== 'completed' || upscaleInputs.has(node.id)))) continue;
    const asset = assets[node.assetId];
    if (asset?.kind !== 'video' || asset.missing || asset.has_audio === false
      || (asset.has_audio !== true && !hasAudibleLineage(node.id))) continue;
    const durationSec = Number.isFinite(asset.duration_sec) && asset.duration_sec! > 0 ? asset.duration_sec! : node.duration;
    if (!Number.isFinite(durationSec) || durationSec <= 0) continue;
    // Reinsert so the latest qualifying representative also determines its position.
    unique.delete(node.assetId);
    unique.set(node.assetId, { nodeId: node.id, assetId: node.assetId, refCode: node.refCode, asset, durationSec });
  }
  return [...unique.values()];
}

export function layoutTimelineClips(clips: CanvasTimelineClip[]) {
  let totalDuration = 0;
  const segments = clips.map(clip => {
    const start = totalDuration;
    const duration = Math.max(MIN_TIMELINE_CLIP, clip.trimEnd - clip.trimStart);
    totalDuration += duration;
    return { clip, start, end: totalDuration, duration };
  });
  return { segments, totalDuration };
}

export function validTimeline(timeline: CanvasTimeline | undefined): boolean {
  if (timeline === undefined) return true;
  if (!timeline || !Array.isArray(timeline.clips) || timeline.clips.length > MAX_TIMELINE_CLIPS) return false;
  const ids = new Set<string>();
  return (timeline.playhead === undefined || (Number.isFinite(timeline.playhead) && timeline.playhead >= 0))
    && (timeline.zoom === undefined || (Number.isFinite(timeline.zoom) && timeline.zoom === timelineZoom(timeline.zoom)))
    && (timeline.updatedAt === undefined || typeof timeline.updatedAt === 'string')
    && timeline.clips.every(clip => {
      if (!clip || typeof clip.id !== 'string' || !clip.id.trim() || ids.has(clip.id)
        || typeof clip.assetId !== 'string' || !clip.assetId.trim()
        || (clip.sourceNodeId !== undefined && typeof clip.sourceNodeId !== 'string')
        || (clip.refCode !== undefined && typeof clip.refCode !== 'string')
        || ![clip.trimStart, clip.trimEnd, clip.sourceDuration].every(Number.isFinite)
        || clip.trimStart < 0 || clip.trimEnd <= clip.trimStart || clip.trimEnd > clip.sourceDuration) return false;
      ids.add(clip.id);
      return true;
    });
}

export function pruneTimelineAsset(timeline: CanvasTimeline | undefined, assetId: string) {
  if (!timeline?.clips.some(clip => clip.assetId === assetId)) return timeline;
  const clips = timeline.clips.filter(clip => clip.assetId !== assetId);
  return { ...timeline, clips, playhead: Math.min(timeline.playhead ?? 0, layoutTimelineClips(clips).totalDuration) };
}

export function insertClipAt(clips: CanvasTimelineClip[], newClip: CanvasTimelineClip, index: number) {
  if (clips.length >= MAX_TIMELINE_CLIPS) return clips;
  const slot = clamp(index, 0, clips.length);
  return [...clips.slice(0, slot), newClip, ...clips.slice(slot)];
}

export function reorderClip(clips: CanvasTimelineClip[], clipId: string, targetIndex: number) {
  const from = clips.findIndex(clip => clip.id === clipId);
  const to = clamp(targetIndex, 0, clips.length - 1);
  if (from < 0 || from === to) return clips;
  return insertClipAt(clips.filter(clip => clip.id !== clipId), clips[from], to);
}

function trimClip(clips: CanvasTimelineClip[], clipId: string, boundary: 'trimStart' | 'trimEnd', value: number) {
  const clip = clips.find(clip => clip.id === clipId);
  if (!clip || !Number.isFinite(value)) return clips;
  const minDuration = Math.min(MIN_TIMELINE_CLIP, clip.trimEnd - clip.trimStart);
  const next = boundary === 'trimStart'
    ? clamp(value, 0, clip.trimEnd - minDuration)
    : clamp(value, clip.trimStart + minDuration, clip.sourceDuration);
  if (Math.abs(next - clip[boundary]) < 1e-9) return clips;
  return clips.map(item => item.id === clipId ? { ...clip, [boundary]: next } : item);
}

export const trimClipStart = (clips: CanvasTimelineClip[], id: string, time: number) => trimClip(clips, id, 'trimStart', time);
export const trimClipEnd = (clips: CanvasTimelineClip[], id: string, time: number) => trimClip(clips, id, 'trimEnd', time);

export function splitClipAtPlayhead(clips: CanvasTimelineClip[], clipId: string, playhead: number) {
  const index = clips.findIndex(clip => clip.id === clipId);
  if (index < 0 || clips.length >= MAX_TIMELINE_CLIPS || !Number.isFinite(playhead)) return clips;
  const { clip, start } = layoutTimelineClips(clips).segments[index];
  const at = clip.trimStart + playhead - start;
  if (at - clip.trimStart < MIN_TIMELINE_CLIP - 1e-9 || clip.trimEnd - at < MIN_TIMELINE_CLIP - 1e-9) return clips;
  let suffix = 1;
  while (clips.some(item => item.id === clipId + '_' + suffix)) suffix++;
  return [...clips.slice(0, index), { ...clip, trimEnd: at }, { ...clip, id: clipId + '_' + suffix, trimStart: at }, ...clips.slice(index + 1)];
}

export function removeClip(clips: CanvasTimelineClip[], clipId: string) {
  return clips.some(clip => clip.id === clipId) ? clips.filter(clip => clip.id !== clipId) : clips;
}

export function computeSnapTime(candidateTime: number, snapTargets: number[], pxPerSec: number, thresholdPx = 10) {
  let guideTime: number | null = null;
  let best = thresholdPx;
  for (const time of snapTargets) {
    const distance = Math.abs(candidateTime - time) * pxPerSec;
    if (distance <= best && (distance < best || guideTime === null)) {
      guideTime = time;
      best = distance;
    }
  }
  return { snappedTime: guideTime ?? candidateTime, guideTime };
}

export function resolvePlayheadTarget(clips: CanvasTimelineClip[], playhead: number) {
  if (!clips.length || !Number.isFinite(playhead)) return null;
  const { segments, totalDuration } = layoutTimelineClips(clips);
  const time = clamp(playhead, 0, totalDuration);
  const index = segments.findIndex(segment => time < segment.end);
  const clipIndex = index < 0 ? clips.length - 1 : index;
  const { clip, start } = segments[clipIndex];
  return { clipIndex, clip, sourceTime: Math.min(clip.trimEnd, clip.trimStart + time - start) };
}

export interface TimelineHistory {
  past: CanvasTimelineClip[][];
  future: CanvasTimelineClip[][];
}

export function recordTimelineEdit(history: TimelineHistory, before: CanvasTimelineClip[]): TimelineHistory {
  return { past: [...history.past, before].slice(-HISTORY_LIMIT), future: [] };
}

export function stepTimelineHistory(history: TimelineHistory, clips: CanvasTimelineClip[], direction: 'undo' | 'redo') {
  const undo = direction === 'undo';
  const stack = undo ? history.past : history.future;
  const next = stack.at(-1);
  if (!next) return { history, clips };
  return { clips: next, history: undo
    ? { past: stack.slice(0, -1), future: [...history.future, clips] }
    : { past: [...history.past, clips], future: stack.slice(0, -1) } };
}
