import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentGatewayBackendAdapter } from '../src/adapters/AgentGatewayBackendAdapter';
import { AgentGatewayAdapter } from '../src/adapters/gateway/AgentGatewayAdapter';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { CanvasPage } from '../src/modules/canvas/CanvasPage';
import { mergeCanvasUpdate } from '../src/modules/canvas/canvasAgentExecutor';
import { CanvasRepository } from '../src/modules/canvas/canvasRepository';
import {
  defaultStage3DSpec, ensureCanvasRefCodes, newCanvas, newNode, normalizeRefCode,
  type CanvasDocument, type CanvasNode,
} from '../src/modules/canvas/canvasModel';
import type { Asset, Job } from '../src/types/domain';
import { renderWithBackend } from './utils';

const media = (asset_id: string, kind: Asset['kind']): Asset =>
  ({ asset_id, kind, title: asset_id, url: '/media/' + asset_id, created_at: '', source: 'upload' });
const frame = media('clay.png', 'image');
const depth = media('depth.mp4', 'video');
const stage = { ...newNode('stage3d', { x: 20, y: 60 }), id: 'stage' };
const video = { ...newNode('video', { x: 470, y: 90 }), id: 'video', prompt: '沿走廊慢慢推镜' };
const image = { ...newNode('image', { x: 460, y: 400 }), id: 'image' };
const bakedStage = { ...stage, assetId: frame.asset_id, controlVideoAssetId: depth.asset_id, stage3dBakeHash: 'baked',
  stage3dSpec: { ...defaultStage3DSpec(), controlMode: 'depth' as const } };
const task: Job = { job_id: 'controlled-job', type: 'generate_video', input: { prompt: '沿走廊慢慢推镜' },
  status: 'queued', progress: 0, output_asset_ids: [], created_at: '', updated_at: '' };
const adapters: MockBackendAdapter[] = [];
let boardNumber = 0;

beforeEach(() => { localStorage.clear(); });
afterEach(async () => {
  cleanup();
  await new Promise(resolve => setTimeout(resolve, 0));
  for (const adapter of adapters.splice(0)) adapter.dispose();
  vi.restoreAllMocks();
});

function openBoard(nodes: CanvasNode[], edges: CanvasDocument['edges'] = []) {
  const id = 'stage3d-test-' + ++boardNumber;
  const canvas = ensureCanvasRefCodes({ ...newCanvas(id), nodes, edges, revision: 1 });
  const adapter = new MockBackendAdapter({ seedJobs: false, enableStorage: false, useNetworkLatency: false });
  adapters.push(adapter);
  const repo = new CanvasRepository(false);
  repo.cache(canvas);
  vi.spyOn(adapter, 'listJobs').mockResolvedValue([]);
  vi.spyOn(adapter, 'getAsset').mockImplementation(async id => [frame, depth].find(asset => asset.asset_id === id) ?? null);
  const submitted = vi.spyOn(adapter, 'submitJob').mockResolvedValue(task);
  const uploaded = vi.spyOn(adapter, 'uploadAsset');
  renderWithBackend(<Routes><Route path="/canvas/:canvasId" element={<CanvasPage />} /></Routes>,
    { route: '/canvas/' + id, adapter });
  return { cached: () => repo.cached(id)?.canvas, uploaded, submitted };
}

function card(id: string) {
  return screen.getByTestId('canvas-stage').querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
}
async function selectVideo() {
  await screen.findByTestId('canvas-stage');
  await waitFor(() => expect(card(video.id)).toBeInTheDocument());
  fireEvent.click(card(video.id));
  return within(card(video.id));
}
async function videoModel() {
  await userEvent.click(within(card(video.id)).getByRole('button', { name: '参数' }));
  return within(await screen.findByTestId('canvas-parameters')).getByRole('combobox', { name: '视频模型' });
}

describe('Stage3D canvas', () => {
  it('allocates durable S codes and merges stage specs, baked assets and edge roles across revisions', () => {
    const base = ensureCanvasRefCodes({ ...newCanvas('merge-stage'), nodes: [stage, video] });
    expect(base.nodes.map(node => node.refCode)).toEqual(['S01', 'V01']);
    expect(normalizeRefCode(' @s001 ')).toBe('S01');
    const added = newNode('stage3d', { x: 630, y: 60 });
    const local = ensureCanvasRefCodes({ ...base, nodes: [...base.nodes, added],
      edges: [{ id: 'control', sourceId: stage.id, targetId: video.id, kind: 'reference', role: 'control_video' }] }, base);
    const spec = { ...defaultStage3DSpec(), scene: 'street' as const };
    const remote = { ...base, revision: 2, nodes: [{ ...bakedStage, refCode: 'S01', stage3dSpec: spec }, base.nodes[1]] };
    const merged = mergeCanvasUpdate(base, local, remote);
    expect(merged.refCounters?.S).toBe(2);
    expect(merged.nodes.find(node => node.id === added.id)?.refCode).toBe('S02');
    expect(merged.nodes[0]).toMatchObject({ stage3dSpec: spec, controlVideoAssetId: depth.asset_id, stage3dBakeHash: 'baked' });
    expect(merged.edges[0].role).toBe('control_video');
  });

  it('shows the unbaked summary and keeps the stage selectable, draggable and removable', async () => {
    const board = openBoard([{ ...stage, stage3dSpec: { ...defaultStage3DSpec(), actors: [] } }]);
    const element = await screen.findByTestId('canvas-node-stage3d');
    const node = within(element);
    expect(node.getByText('S01')).toBeVisible();
    expect(node.getByText('摄影棚')).toBeVisible();
    expect(node.getByRole('status')).toHaveTextContent('待烘焙');
    expect(node.getAllByText(/16:9 · 5s · 0 角色/)[0]).toBeVisible();
    expect(element.querySelector('canvas, .canvas-output-port')).not.toBeInTheDocument();
    expect(node.queryByRole('button', { name: /编辑舞台|导入白膜草稿|烘焙预演|精绘首帧|锁运镜视频|看深度|看骨骼预演/ })).not.toBeInTheDocument();
    const root = screen.getByTestId('canvas-stage');
    const pointer = { pointerId: 5, pointerType: 'mouse', button: 0 };
    fireEvent.pointerDown(node.getByText('· 3D 舞台'), { ...pointer, clientX: 200, clientY: 220 });
    fireEvent.pointerMove(root, { ...pointer, clientX: 250, clientY: 260 });
    fireEvent.pointerUp(root, { ...pointer, clientX: 250, clientY: 260 });
    expect(element).toHaveClass('is-selected');
    expect(element).toHaveStyle({ left: '70px', top: '100px' });
    await userEvent.click(node.getByRole('button', { name: '移除舞台节点' }));
    await waitFor(() => expect(board.cached()?.nodes).toEqual([]));
  });

  it('shows a baked PNG and director note, opens the depth video, and keeps baking stages protected', async () => {
    openBoard([{ ...bakedStage, agentNote: '门框前景中缓慢推镜' },
      { ...stage, id: 'baking', x: 480, status: 'running' }]);
    await screen.findAllByTestId('canvas-node-stage3d');
    const element = card(stage.id);
    const node = within(element);
    expect(await node.findByAltText('白模首帧')).toHaveAttribute('src', frame.url);
    expect(node.getByRole('status')).toHaveTextContent('白模已就绪');
    expect(node.getByText('门框前景中缓慢推镜')).toBeVisible();
    expect(element.querySelector('canvas, .stage3d-editor, .canvas-output-port')).not.toBeInTheDocument();
    await userEvent.click(await node.findByRole('button', { name: '看深度' }));
    expect((await screen.findByRole('dialog')).querySelector('video')).toHaveAttribute('src', depth.url);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const baking = within(card('baking'));
    expect(baking.getByRole('status')).toHaveTextContent('烘焙中…');
    expect(baking.getByRole('button', { name: '移除舞台节点' })).toBeDisabled();
  });

  it('renders director-controlled edges and submits depth separately from the painted image', async () => {
    const painted = { ...image, assetId: frame.asset_id };
    const board = openBoard([bakedStage, { ...video, modelId: 'wan22_fun_control', videoModelExplicit: true, sourceAssetId: frame.asset_id, batchAssetIds: [frame.asset_id] }, painted], [
      { id: 'composition', sourceId: stage.id, targetId: painted.id, kind: 'reference', role: 'reference_image', referenceAssetId: frame.asset_id, slotIndex: 0 },
      { id: 'first-frame', sourceId: painted.id, targetId: video.id, kind: 'reference', referenceAssetId: frame.asset_id, slotIndex: 0 },
      { id: 'control', sourceId: stage.id, targetId: video.id, kind: 'reference', role: 'control_video' },
    ]);
    const target = await selectVideo();
    const root = screen.getByTestId('canvas-stage');
    expect(root.querySelectorAll('g[data-edge-id]')).toHaveLength(3);
    expect(root.querySelector('g[data-edge-role="control_video"] path')).toHaveAttribute('d', expect.stringMatching(/ C /));
    expect(target.getByText('骨骼控制 · S01')).toBeVisible();
    expect(card(video.id).querySelector('.canvas-control-input, .canvas-control-output, .canvas-control-slot')).not.toBeInTheDocument();
    const model = await videoModel();
    expect(model).toHaveValue('wan22_fun_control');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(target.getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(board.submitted).toHaveBeenCalledWith('generate_video',
      expect.objectContaining({ model_id: 'wan22_fun_control', control_video_asset_id: depth.asset_id, source_asset_id: frame.asset_id, lock_start_frame: true, fast: true })));
  });

  it('keeps a completed video’s tail-frame port and displays an existing director video binding', async () => {
    const parent = { ...newNode('video', { x: stage.x, y: stage.y }), id: 'source-video', status: 'completed' as const, assetId: depth.asset_id };
    const board = openBoard([parent, video], [
      { id: 'control', sourceId: parent.id, targetId: video.id, kind: 'reference', role: 'control_video' },
    ]);
    const target = await selectVideo();
    expect(target.getByText('骨骼控制 · V01')).toBeVisible();
    await waitFor(() => expect(board.cached()?.nodes.find(node => node.id === video.id)).toMatchObject({
      controlVideoAssetId: depth.asset_id, modelId: 'wan22_fun_control', batchAssetIds: [],
    }));
    const source = card(parent.id);
    fireEvent.click(source);
    const port = await within(source).findByRole('button', { name: '派生下游节点' });
    expect(port).toHaveClass('canvas-output-port');
    expect(port).toBeEnabled();
    expect(source.querySelector('.canvas-control-output')).not.toBeInTheDocument();
  });

  it('keeps Fun Control unavailable until the director binds motion and ignores manual video drops', async () => {
    const board = openBoard([video]);
    const target = await selectVideo();
    const model = await videoModel();
    expect(within(model).getByRole('option', { name: /骨骼控制.*需连接 3D 舞台或上传控制视频/ })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    const file = new File(['video'], 'outside.webm', { type: 'video/webm' });
    fireEvent.drop(card(video.id), { dataTransfer: { types: ['Files'], files: [file] } });
    expect(board.uploaded).not.toHaveBeenCalled();
    expect(target.queryByLabelText('上传控制视频')).not.toBeInTheDocument();
    expect(target.queryByText('运镜锁定')).not.toBeInTheDocument();
    expect(board.submitted).not.toHaveBeenCalled();
  });

  it('forwards the control asset and fast flag to the real adapter gateway request', async () => {
    const gateway = new AgentGatewayAdapter();
    const backend = new AgentGatewayBackendAdapter(gateway);
    vi.spyOn(gateway, 'ensureSession').mockResolvedValue({ workspace: { workspace_id: 'work' }, conversation: { conversation_id: 'conversation' } } as never);
    vi.spyOn(gateway, 'connect').mockImplementation(() => {});
    vi.spyOn(gateway, 'getJob').mockResolvedValue({ job_id: 'real-control', tool: 'generate_video', state: 'queued', output_asset_ids: [] } as never);
    const run = vi.spyOn(gateway, 'submitManualJob').mockResolvedValue({ job_id: 'real-control' } as never);
    await backend.submitJob('generate_video', { model_id: 'wan22_fun_control', prompt: '推镜', source_asset_id: frame.asset_id,
      control_video_asset_id: depth.asset_id, aspect_ratio: '16:9', quality: 'fast', fast: true });
    expect(run.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'generate_video',
      input: expect.objectContaining({ source_asset_id: frame.asset_id, control_video_asset_id: depth.asset_id, fast: true }) })]));
  });
});
