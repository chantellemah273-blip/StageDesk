import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { AgentGatewayBackendAdapter } from '../src/adapters/AgentGatewayBackendAdapter';
import { AgentGatewayAdapter } from '../src/adapters/gateway/AgentGatewayAdapter';
import { MUX_VIDEO_MODEL_ID } from '../src/config/creationModels';
import { CanvasPage } from '../src/modules/canvas/CanvasPage';
import { CanvasTimelineEditor } from '../src/modules/canvas/CanvasTimelineEditor';
import { CanvasRepository, pruneCanvasAsset, validCanvas } from '../src/modules/canvas/canvasRepository';
import { mergeCanvasUpdate } from '../src/modules/canvas/canvasAgentExecutor';
import { newCanvas, newNode, type CanvasDocument, type CanvasNode, type CanvasTimeline, type CanvasTimelineClip } from '../src/modules/canvas/canvasModel';
import {
  collectUltimateTimelineSources, computeSnapTime, insertClipAt, layoutTimelineClips, recordTimelineEdit, removeClip,
  reorderClip, resolvePlayheadTarget, splitClipAtPlayhead, stepTimelineHistory, trimClipEnd, trimClipStart, type TimelineHistory,
} from '../src/modules/canvas/timelineModel';
import type { Asset } from '../src/types/domain';
import { renderWithBackend } from './utils';

const asset = (id: string, patch: Partial<Asset> = {}): Asset => ({
  asset_id: id, title: id + '.mp4', url: '/api/assets/' + id + '/file', poster_url: '/api/assets/' + id + '/poster',
  kind: 'video', duration_sec: 5, created_at: '', source: 'mock', ...patch,
});
const video = (id: string, refCode?: string, patch: Partial<CanvasNode> = {}): CanvasNode => ({
  ...newNode('video', { x: 100, y: 140 }), id, refCode, assetId: id, status: 'completed', pipelineKind: 'video_upscale', ...patch,
});
const clip = (id: string, trimEnd = 3, trimStart = 0): CanvasTimelineClip => ({ id, assetId: id, trimStart, trimEnd, sourceDuration: 8 });
const adapters: MockBackendAdapter[] = [];
const renderCanvas = (id: string, adapter: MockBackendAdapter) => renderWithBackend(
  <Routes><Route path="/canvas/:canvasId" element={<CanvasPage />} /></Routes>, { route: '/canvas/' + id, adapter },
);
function mockAdapter(assets: Asset[]) {
  const adapter = new MockBackendAdapter({ seedJobs: false, enableStorage: false, useNetworkLatency: false });
  adapters.push(adapter);
  vi.spyOn(adapter, 'getAsset').mockImplementation(async id => assets.find(asset => asset.asset_id === id) ?? null);
  return adapter;
}
beforeEach(() => {
  localStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(async () => {
  cleanup();
  await Promise.resolve();
  adapters.splice(0).forEach(adapter => adapter.dispose());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('终极视频素材', () => {
  it('requires completed upscaled video and positive audio evidence, with a hard veto for detected silence', () => {
    const nodes = [
      video('latest', 'V12', { assetId: 'dedup' }),
      video('merge', 'V02', { pipelineKind: 'video_merge', upscaleState: 'completed' }),
      video('muted', 'V15'),
      video('waiting', 'V03', { status: 'running' }),
      video('anchor', 'V01', { pipelineKind: undefined, modelId: MUX_VIDEO_MODEL_ID }),
      video('middle', 'V04', { pipelineKind: undefined }),
      video('from-lineage', 'V07'),
      video('rejected', 'V09', { agentRole: 'rejected' }),
      video('old', 'V05', { assetId: 'dedup' }),
      video('already-upscaled', 'V11', { pipelineKind: undefined, upscaleState: 'completed' }),
      video('file-missing', 'V13'), video('no-asset', 'V14'), video('image-asset', 'V16'), video('unknown-audio', 'V17'),
      video('control-only', 'V18'), video('last-no-ref'), video('next-no-ref'),
    ];
    const edges: CanvasDocument['edges'] = [
      { id: '1', kind: 'derive', sourceId: 'anchor', targetId: 'middle' },
      { id: '2', kind: 'derive', sourceId: 'middle', targetId: 'from-lineage' },
      { id: '3', kind: 'derive', sourceId: 'anchor', targetId: 'muted' },
      { id: '4', kind: 'derive', sourceId: 'from-lineage', targetId: 'middle' },
      { id: '5', kind: 'reference', role: 'control_video', sourceId: 'anchor', targetId: 'control-only' },
    ];
    const assets = Object.fromEntries(nodes.filter(node => node.id !== 'no-asset').map(node => [node.assetId!, asset(node.assetId!, { has_audio: true })]));
    for (const id of ['from-lineage', 'unknown-audio', 'control-only']) delete assets[id].has_audio;
    assets.muted.has_audio = false;
    assets['image-asset'].kind = 'image';
    assets['file-missing'].missing = true;
    assets.foreign = asset('foreign', { has_audio: true });
    const sources = collectUltimateTimelineSources({ nodes, edges }, assets);
    expect(sources.map(source => source.nodeId)).toEqual(['from-lineage', 'already-upscaled', 'latest', 'last-no-ref', 'next-no-ref']);
    expect(sources[0]).toMatchObject({ assetId: 'from-lineage', refCode: 'V07', durationSec: 5 });
  });

  it('excludes the raw parent when completion refers to a separate upscale card', () => {
    const raw = video('raw', 'V01', { pipelineKind: 'video_mux', upscaleState: 'completed' });
    const upscaled = video('upscaled', 'V02', { rawVideoAssetId: 'raw' });
    const edge = { id: 'upscale-edge', kind: 'derive' as const, sourceId: raw.id, targetId: upscaled.id };
    const assets = { raw: asset('raw', { has_audio: true }), upscaled: asset('upscaled') };
    expect(collectUltimateTimelineSources({ nodes: [raw, upscaled], edges: [edge] }, assets).map(item => item.assetId)).toEqual(['upscaled']);
    expect(collectUltimateTimelineSources({ nodes: [raw, { ...upscaled, status: 'waiting_upstream', assetId: undefined }], edges: [edge] }, assets)).toEqual([]);
  });
});

describe('单主轨算法', () => {
  it('inserts, reorders and removes at contiguous boundaries', () => {
    const a = clip('a'), b = clip('b', 4), c = clip('c', 1);
    const inserted = insertClipAt([a, b], c, 1);
    expect(inserted).toEqual([a, c, b]);
    const ordered = reorderClip(inserted, 'a', 2);
    expect(ordered).toEqual([c, b, a]);
    const layout = layoutTimelineClips(removeClip(ordered, 'b'));
    expect(layout.totalDuration).toBe(4);
    expect(layout.segments.map(({ start, end }) => [start, end])).toEqual([[0, 1], [1, 4]]);
    expect(layoutTimelineClips([clip('tiny', .05)]).totalDuration).toBe(.2);
  });

  it('clamps both trim handles, splits at the playhead, and resolves the next clip on a seam', () => {
    const a = clip('a', 4, 1), b = clip('b', 5, 2);
    expect(trimClipStart([a, b], 'a', -1)[0].trimStart).toBe(0);
    expect(trimClipStart([a, b], 'a', 8)[0].trimStart).toBeCloseTo(3.8);
    expect(trimClipEnd([a, b], 'a', 0)[0].trimEnd).toBe(1.2);
    expect(trimClipEnd([a, b], 'a', 99)[0].trimEnd).toBe(8);
    const clips = [a, b];
    expect(splitClipAtPlayhead(clips, 'b', 3.19)).toBe(clips);
    expect(splitClipAtPlayhead(clips, 'b', 6)).toBe(clips);
    const split = splitClipAtPlayhead(clips, 'b', 4);
    expect(split.map(({ assetId, trimStart, trimEnd }) => [assetId, trimStart, trimEnd])).toEqual([['a', 1, 4], ['b', 2, 3], ['b', 3, 5]]);
    expect(new Set(split.map(clip => clip.id)).size).toBe(3);
    expect(resolvePlayheadTarget(split, 4)).toMatchObject({ clipIndex: 2, sourceTime: 3 });
    expect(resolvePlayheadTarget(split, 20)?.sourceTime).toBe(5);
  });

  it('computes a zoom-relative snap guide and supports a 30-edit undo/redo history', () => {
    expect(computeSnapTime(1.92, [0, 2, 4], 100)).toEqual({ snappedTime: 2, guideTime: 2 });
    expect(computeSnapTime(1.92, [0, 2, 4], 200)).toEqual({ snappedTime: 1.92, guideTime: null });
    let history: TimelineHistory = { past: [], future: [] };
    for (let i = 0; i < 36; i++) history = recordTimelineEdit(history, [clip(String(i))]);
    expect(history.past).toHaveLength(30);
    expect(history.past[0][0].id).toBe('6');
    const current = [clip('36')];
    const undone = stepTimelineHistory(history, current, 'undo');
    expect(undone.clips[0].id).toBe('35');
    expect(stepTimelineHistory(undone.history, undone.clips, 'redo').clips).toBe(current);
    expect(recordTimelineEdit(undone.history, undone.clips).future).toEqual([]);
  });

  it('validates cached timelines and preserves the remote retirement during local playhead edits', () => {
    const base = { ...newCanvas('timeline-merge'), timeline: { clips: [clip('a'), clip('b')], playhead: 4, zoom: 80 } };
    expect(validCanvas(base)).toBe(true);
    expect(validCanvas({ ...base, timeline: { clips: [clip('a', 12)] } })).toBe(false);
    expect(validCanvas({ ...base, timeline: { clips: [clip('a')], zoom: Infinity } })).toBe(false);
    const remote = pruneCanvasAsset(base, 'a');
    expect(remote.timeline).toMatchObject({ clips: [clip('b')], playhead: 3 });
    const local = { ...base, timeline: { ...base.timeline, playhead: 5, zoom: 100 } };
    expect(mergeCanvasUpdate(base, local, remote).timeline).toMatchObject({ clips: [clip('b')], playhead: 3, zoom: 100 });
  });
});

describe('剪辑台与画布入口', () => {
  it('reduces the top bar and closes the project panel on touch and Escape', async () => {
    const adapter = mockAdapter([]);
    renderCanvas('timeline-ui-dock', adapter);
    const timelineButton = await screen.findByRole('button', { name: '剪辑预览台' });
    const dock = screen.getByRole('navigation', { name: '画布工具' });
    expect(within(dock).getAllByRole('button')).toEqual([timelineButton]);
    expect(dock).toHaveClass('canvas-right-dock');
    expect(screen.queryByRole('button', { name: /新建台词节点/ })).toBeNull();
    const header = screen.getByLabelText('画布标题').closest('header')!;
    expect(within(header).queryByRole('button', { name: /新建画布/ })).toBeNull();
    const trigger = screen.getByRole('button', { name: '切换画布' });
    await userEvent.click(trigger);
    const projects = screen.getByTestId('canvas-projects');
    expect(within(projects).getAllByRole('button').at(-1)).toHaveAccessibleName(/新建画布/);
    expect(screen.queryByRole('button', { name: '收起项目' })).toBeNull();
    fireEvent.pointerDown(projects, { pointerType: 'touch' });
    expect(projects).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByTestId('canvas-stage'), { pointerType: 'touch', pointerId: 1 });
    expect(projects).not.toBeInTheDocument();
    await userEvent.click(trigger);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('canvas-projects')).toBeNull();
    await userEvent.click(timelineButton);
    const editor = screen.getByRole('dialog', { name: '剪辑预览台' });
    expect(within(editor).getByLabelText('暂无剪辑素材')).toBeVisible();
    expect(within(editor).getByRole('button', { name: '导出视频' })).toBeDisabled();
    expect(editor.querySelectorAll('.timeline-video-stage > video')).toHaveLength(2);
    await userEvent.keyboard('{Escape}');
    expect(editor).not.toBeInTheDocument();
  });

  it('renders posters and keeps legacy source tiles free of unrequested video loads', async () => {
    const doc = { ...newCanvas('timeline-posters'), nodes: [video('with-poster', 'V01'), video('no-poster', 'V02')] };
    new CanvasRepository(false).cache(doc);
    const poster = asset('with-poster', { has_audio: true });
    const legacy = asset('no-poster', { has_audio: true, poster_url: undefined });
    renderCanvas(doc.id, mockAdapter([poster, legacy]));
    await userEvent.click(await screen.findByRole('button', { name: '剪辑预览台' }));
    const tile = await screen.findByRole('button', { name: '预览 V01' });
    const image = tile.querySelector('img')!;
    expect(image).toHaveAttribute('src', poster.poster_url);
    expect(tile.querySelector('video')).toBeNull();
    fireEvent.error(image);
    expect(tile.querySelector('video')).toBeNull();
    const legacyTile = await screen.findByRole('button', { name: '预览 V02' });
    expect(legacyTile.querySelector('video')).toBeNull();
    expect(legacyTile.querySelector('svg')).toBeInTheDocument();
  });

  it('keeps each canvas independent on close, navigation and reload', async () => {
    const repo = new CanvasRepository(false);
    const a = { ...newCanvas('timeline-a'), title: '分镜甲', nodes: [video('shot-a', 'V01')] };
    const b = { ...newCanvas('timeline-b'), title: '分镜乙', nodes: [video('shot-b', 'V02')] };
    repo.cache(a, false);
    repo.cache(b, false);
    const adapter = mockAdapter([asset('shot-a', { has_audio: true }), asset('shot-b', { has_audio: true })]);
    const view = renderCanvas(a.id, adapter);
    const open = async () => userEvent.click(await screen.findByRole('button', { name: '剪辑预览台' }));
    const close = async () => userEvent.click(screen.getByRole('button', { name: '返回画布' }));
    await open();
    await userEvent.click(await screen.findByRole('button', { name: '添加 V01' }));
    await userEvent.click(screen.getByRole('button', { name: '放大时间轴' }));
    const ruler = screen.getByRole('slider', { name: '播放头' });
    ruler.focus();
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    await close();
    await waitFor(() => expect(repo.cached(a.id)?.canvas.timeline).toMatchObject({ playhead: .2, zoom: 90, clips: [{ assetId: 'shot-a' }] }));
    await open();
    expect(screen.getByRole('button', { name: '选择 V01' })).toBeVisible();
    expect(screen.getByRole('slider', { name: '播放头' })).toHaveAttribute('aria-valuenow', '0.2');
    await close();
    expect(screen.getByRole('button', { name: '剪辑预览台' })).toHaveAttribute('data-active', 'true');
    await userEvent.click(screen.getByRole('button', { name: '切换画布' }));
    await userEvent.click(await screen.findByRole('button', { name: '分镜乙' }));
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toHaveValue('分镜乙'));
    await open();
    expect(screen.queryByRole('button', { name: '选择 V01' })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: '添加 V02' }));
    await close();
    await waitFor(() => expect(repo.cached(b.id)?.canvas.timeline?.clips[0].assetId).toBe('shot-b'));
    view.unmount();
    renderCanvas(a.id, adapter);
    await open();
    expect(screen.getByRole('button', { name: '选择 V01' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '选择 V02' })).toBeNull();
  });

  it('selects, splits, deletes, undoes and exports the edited sequence with automatic download', async () => {
    const repo = new CanvasRepository(false);
    const doc = { ...newCanvas('timeline-export'), title: '试剪', nodes: [video('shot', 'V06')] };
    repo.cache(doc, false);
    const source = asset('shot', { has_audio: true });
    const result = asset('exported');
    const adapter = mockAdapter([source]);
    const exportTimeline = vi.spyOn(adapter, 'exportTimeline').mockResolvedValue(result);
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob(['video'], { type: 'video/mp4' }) })));
    renderCanvas(doc.id, adapter);
    const launch = await screen.findByRole('button', { name: '剪辑预览台' });
    await waitFor(() => expect(launch).toHaveTextContent('1'));
    await userEvent.click(launch);
    const add = await screen.findByRole('button', { name: '添加 V06' });
    await userEvent.click(screen.getByRole('button', { name: '预览 V06' }));
    expect(screen.queryByRole('button', { name: '选择 V06' })).toBeNull();
    await userEvent.click(add);
    await userEvent.click(screen.getByRole('button', { name: '选择 V06' }));
    const ruler = screen.getByRole('slider', { name: '播放头' });
    fireEvent.pointerDown(ruler, { clientX: 164, pointerId: 1, pointerType: 'touch' });
    fireEvent.pointerUp(ruler, { clientX: 164, pointerId: 1, pointerType: 'touch' });
    await userEvent.click(screen.getByRole('button', { name: '分割' }));
    expect(screen.getAllByRole('button', { name: '选择 V06' })).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: '删除片段' }));
    expect(screen.getAllByRole('button', { name: '选择 V06' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getAllByRole('button', { name: '选择 V06' })).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: '重做' }));
    expect(screen.getAllByRole('button', { name: '选择 V06' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '撤销' }));
    await userEvent.click(screen.getByRole('button', { name: '导出视频' }));
    expect(exportTimeline).toHaveBeenCalledWith({ canvas_id: doc.id, canvas_title: '试剪',
      clips: [{ asset_id: 'shot', trim_start: 0, trim_end: 2 }, { asset_id: 'shot', trim_start: 2, trim_end: 5 }] });
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
  });

  it('drags using touch pointers, inserts at the closest slot, trims and supports pinch zoom', async () => {
    const repo = new CanvasRepository(false);
    const doc = { ...newCanvas('timeline-gestures'), nodes: [video('p-a', 'V01'), video('p-b', 'V02')] };
    repo.cache(doc, false);
    const adapter = mockAdapter([asset('p-a', { has_audio: true }), asset('p-b', { has_audio: true })]);
    renderCanvas(doc.id, adapter);
    await userEvent.click(await screen.findByRole('button', { name: '剪辑预览台' }));
    await userEvent.click(await screen.findByRole('button', { name: '添加 V01' }));
    const editor = screen.getByRole('dialog', { name: '剪辑预览台' });
    const track = editor.querySelector<HTMLDivElement>('.canvas-timeline-scroll')!;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 200, 500, 130));
    const tile = screen.getByRole('button', { name: '预览 V02' });
    fireEvent.pointerDown(tile, { pointerType: 'touch', pointerId: 1, clientX: 40, clientY: 90 });
    fireEvent.pointerMove(tile, { pointerType: 'touch', pointerId: 1, clientX: 250, clientY: 280 });
    expect(editor.querySelector('.timeline-insert-line')).toBeVisible();
    expect(editor.querySelector('.timeline-drag-preview')).toBeVisible();
    fireEvent.pointerUp(tile, { pointerType: 'touch', pointerId: 1, clientX: 250, clientY: 280 });
    expect(within(track).getAllByRole('button', { name: /^选择/ }).map(button => button.getAttribute('aria-label'))).toEqual(['选择 V02', '选择 V01']);
    const trim = screen.getByRole('button', { name: '修剪出点' });
    fireEvent.pointerDown(trim, { pointerType: 'touch', pointerId: 2, clientX: 580, clientY: 270 });
    fireEvent.pointerMove(track, { pointerType: 'touch', pointerId: 2, clientX: 508, clientY: 270 });
    fireEvent.pointerUp(track, { pointerType: 'touch', pointerId: 2, clientX: 508, clientY: 270 });
    expect(screen.getByRole('button', { name: '选择 V02' })).toHaveTextContent('4.0s');
    const content = track.querySelector('.canvas-timeline-content')!;
    fireEvent.pointerDown(content, { pointerType: 'touch', pointerId: 3, clientX: 300, clientY: 307 });
    fireEvent.pointerDown(content, { pointerType: 'touch', pointerId: 4, clientX: 400, clientY: 307 });
    fireEvent.pointerMove(track, { pointerType: 'touch', pointerId: 4, clientX: 450, clientY: 307 });
    fireEvent.pointerUp(track, { pointerType: 'touch', pointerId: 4 });
    fireEvent.pointerUp(track, { pointerType: 'touch', pointerId: 3 });
    await userEvent.click(screen.getByRole('button', { name: '返回画布' }));
    await waitFor(() => expect(repo.cached(doc.id)?.canvas.timeline).toMatchObject({ zoom: 108, clips: [{ trimEnd: 4 }, { trimEnd: 5 }] }));
  });

  it('bridges both audio flags and the export request through the gateway adapter', async () => {
    const gateway = new AgentGatewayAdapter('http://127.0.0.1:3308');
    const remote = vi.fn(async (url: string) => Response.json({ asset: {
      asset_id: 'bridge-asset', name: '桥接.mp4', type: 'video', audio: true,
      ...(url.endsWith('/export-timeline') && { has_audio: false }),
    } }));
    vi.stubGlobal('fetch', remote);
    const adapter = new AgentGatewayBackendAdapter(gateway, null, { skipGateway: false });
    expect(await adapter.getAsset('bridge-asset')).toMatchObject({ has_audio: true, proxy_url: 'http://127.0.0.1:3308/api/assets/bridge-asset/proxy' });
    const input = { clips: [{ asset_id: 'bridge-asset', trim_start: 0, trim_end: 1 }] };
    expect(await adapter.exportTimeline(input)).toMatchObject({ has_audio: false });
    expect(remote).toHaveBeenLastCalledWith('http://127.0.0.1:3308/api/assets/export-timeline', expect.objectContaining({
      method: 'POST', body: JSON.stringify(input),
    }));
    await adapter.cleanupTimelineProxies(['bridge-asset']);
    expect(remote).toHaveBeenLastCalledWith('http://127.0.0.1:3308/api/assets/timeline-proxy-cleanup', expect.objectContaining({
      method: 'POST', keepalive: true, headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: '{"asset_ids":["bridge-asset"]}',
    }));
  });
});

function mediaAsset(id: string) {
  return asset(id, { proxy_url: `/api/assets/${id}/proxy`, has_audio: true });
}

function renderEditor(items: Asset[], initialClips: CanvasTimelineClip[] = []) {
  const assets = Object.fromEntries(items.map(item => [item.asset_id, item]));
  const sources = items.map(item => ({ asset: item, assetId: item.asset_id, refCode: item.asset_id, durationSec: 5 }));
  const cleanupTimelineProxies = vi.fn(async (_ids: string[]) => {});
  const exportTimeline = vi.fn(async () => asset('output'));
  const adapter = { cleanupTimelineProxies, exportTimeline };
  function Editor() {
    const [timeline, setTimeline] = useState<CanvasTimeline>({ clips: initialClips });
    const [open, setOpen] = useState(true);
    return open && <CanvasTimelineEditor canvasId="test" canvasTitle="试剪" {...{ timeline, assets, sources, adapter }}
      onChange={setTimeline} onExport={() => {}} onClose={() => setOpen(false)} />;
  }
  return { ...render(<Editor />), ...adapter };
}

function mockMediaFetch() {
  let counter = 0;
  const createObjectURL = vi.fn(() => `blob:timeline-${++counter}`);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const requests: { url: string; signal: AbortSignal; respond: (status?: number) => void }[] = [];
  const fetch = vi.fn((url: string, { signal }: { signal: AbortSignal }) => new Promise<Response>((resolve, reject) => {
    requests.push({ url, signal, respond: (status = 200) => resolve(new Response('video', { status, headers: { 'content-type': 'video/mp4' } })) });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  vi.stubGlobal('fetch', fetch);
  return { requests, fetch, createObjectURL, revokeObjectURL };
}

const mediaButton = (name: string) => screen.getByRole('button', { name });
const currentVideo = () => screen.getByRole('dialog').querySelector<HTMLVideoElement>('video[data-visible=true]')!;

describe('剪辑台预拉与双槽接力', () => {
  it('only preloads unique track assets, keeps two requests in flight, and revokes the last reference', async () => {
    const a = mediaAsset('V01'), b = mediaAsset('V02'), c = mediaAsset('V03'), unused = mediaAsset('V04');
    const media = mockMediaFetch();
    const editor = renderEditor([a, b, c, unused]);
    expect(media.fetch).not.toHaveBeenCalled();
    for (const id of ['V01', 'V01', 'V02', 'V03']) fireEvent.click(mediaButton(`添加 ${id}`));
    fireEvent.click(screen.getAllByRole('button', { name: '选择 V01' })[0]);
    await waitFor(() => expect(media.requests.map(req => req.url)).toEqual([a.proxy_url, b.proxy_url]));
    expect(currentVideo()).toHaveAttribute('src', a.proxy_url);
    expect(screen.getByRole('dialog').querySelectorAll('.timeline-media-loading')).toHaveLength(4);
    await act(async () => media.requests[0].respond());
    expect(media.requests.map(req => req.url)).toEqual([a.proxy_url, b.proxy_url, c.proxy_url]);
    expect(currentVideo()).toHaveAttribute('src', 'blob:timeline-1');
    fireEvent.click(mediaButton('删除片段'));
    expect(media.revokeObjectURL).not.toHaveBeenCalled();
    fireEvent.click(mediaButton('选择 V01'));
    fireEvent.click(mediaButton('删除片段'));
    expect(media.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:timeline-1');
    fireEvent.click(mediaButton('返回画布'));
    expect(media.requests.every(req => req.signal.aborted)).toBe(true);
    expect(editor.cleanupTimelineProxies).toHaveBeenCalledExactlyOnceWith(['V01', 'V02', 'V03']);
  });

  it('toggles icon-only quality, reloads the requested sources, and exports original asset IDs', async () => {
    const a = mediaAsset('V01'), media = mockMediaFetch();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const editor = renderEditor([a], [clip('V01')]);
    const low = mediaButton('切换预览画质：当前 480P');
    expect(low).toHaveAttribute('aria-pressed', 'false');
    expect(low).not.toHaveAttribute('title');
    expect(low.textContent).toBe('');
    expect(currentVideo()).toHaveAttribute('src', a.proxy_url);
    await waitFor(() => expect(media.requests).toHaveLength(1));
    await act(async () => media.requests[0].respond());
    expect(currentVideo()).toHaveAttribute('src', 'blob:timeline-1');
    fireEvent.click(low);
    const high = mediaButton('切换预览画质：当前 1080P');
    expect(high).toHaveAttribute('aria-pressed', 'true');
    expect(currentVideo()).toHaveAttribute('src', a.url);
    expect(media.revokeObjectURL).toHaveBeenCalledWith('blob:timeline-1');
    await waitFor(() => expect(media.requests.map(req => req.url)).toEqual([a.proxy_url, a.url]));
    fireEvent.click(high);
    expect(currentVideo()).toHaveAttribute('src', a.proxy_url);
    expect(media.requests[1].signal.aborted).toBe(true);
    await waitFor(() => expect(media.requests.map(req => req.url)).toEqual([a.proxy_url, a.url, a.proxy_url]));
    fireEvent.click(mediaButton('切换预览画质：当前 480P'));
    await act(async () => fireEvent.click(mediaButton('导出视频')));
    expect(editor.exportTimeline).toHaveBeenCalledExactlyOnceWith({ canvas_id: 'test', canvas_title: '试剪', clips: [
      { asset_id: 'V01', trim_start: 0, trim_end: 3 },
    ] });
    editor.unmount();
    expect(editor.cleanupTimelineProxies).toHaveBeenCalledExactlyOnceWith(['V01']);
  });

  it('falls back to the original if a proxy fetch fails and aborts cleanly on pagehide', async () => {
    const a = mediaAsset('V01'), b = mediaAsset('V02'), media = mockMediaFetch();
    const editor = renderEditor([a, b], [clip('V01')]);
    await waitFor(() => expect(media.requests).toHaveLength(1));
    await act(async () => media.requests[0].respond(404));
    expect(media.requests.map(req => req.url)).toEqual([a.proxy_url, a.url]);
    expect(currentVideo()).toHaveAttribute('src', a.url);
    await act(async () => media.requests[1].respond());
    expect(currentVideo()).toHaveAttribute('src', 'blob:timeline-1');
    fireEvent.click(mediaButton('预览 V02'));
    expect(currentVideo()).toHaveAttribute('src', b.proxy_url);
    expect(media.requests).toHaveLength(2);
    const video = currentVideo();
    fireEvent(window, new Event('pagehide'));
    expect(video).not.toHaveAttribute('src');
    expect(media.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:timeline-1');
    expect(editor.cleanupTimelineProxies).toHaveBeenCalledExactlyOnceWith(['V01', 'V02']);
    editor.unmount();
    expect(editor.cleanupTimelineProxies).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('unlocks both slots in one gesture and hands off with a ready standby (%s)', async readyAtSeam => {
    const a = mediaAsset('V01'), b = mediaAsset('V02'), media = mockMediaFetch();
    const running = new Set<HTMLMediaElement>();
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) { return !running.has(this); });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      running.add(this);
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) { running.delete(this); });
    let frame: FrameRequestCallback | undefined;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1; });
    const editor = renderEditor([a, b], [clip('V01'), clip('V02', 4, 1)]);
    const [main, standby] = screen.getByRole('dialog').querySelectorAll<HTMLVideoElement>('.timeline-video-stage video');
    const ready = new Map([[main, 2], [standby, 2]]);
    for (const slot of [main, standby]) {
      Object.defineProperty(slot, 'readyState', { get: () => ready.get(slot) });
      fireEvent.loadedMetadata(slot);
    }
    expect(standby.currentTime).toBe(1);
    fireEvent.click(mediaButton('播放'));
    expect(play.mock.contexts).toEqual([main, standby]);
    expect(standby.muted).toBe(true);
    await act(async () => {});
    expect(standby.paused).toBe(true);
    await act(async () => {
      media.requests[0].respond();
      media.requests[1].respond();
    });
    expect(main).toHaveAttribute('src', a.proxy_url);
    expect(standby.getAttribute('src')).toMatch(/^blob:/);
    fireEvent.loadedMetadata(standby);
    if (readyAtSeam) {
      main.currentTime = 2.95;
      act(() => frame?.(16));
      expect(main.paused).toBe(false);
      expect(standby.paused).toBe(false);
      expect(currentVideo()).toBe(main);
      standby.currentTime = 1.01;
    } else {
      ready.set(standby, 1);
      main.currentTime = 3;
      act(() => frame?.(16));
      expect(main.paused).toBe(true);
      expect(currentVideo()).toBe(main);
      ready.set(standby, 2);
    }
    act(() => frame?.(32));
    expect(currentVideo()).toBe(standby);
    expect(main.muted).toBe(true);
    expect(main.paused).toBe(true);
    expect(standby.muted).toBe(false);
    expect(standby.paused).toBe(false);
    editor.unmount();
  });
});
