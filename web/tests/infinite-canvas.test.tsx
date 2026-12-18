import { loadLastUsedConfig, updateLastUsedConfig } from '../src/utils/creationPrefs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AUDIO_VIDEO_MODEL_ID, CAMERA_VIDEO_MODEL_ID, CONTROL_VIDEO_MODEL_ID, getModelCapabilities, modelById, MUX_VIDEO_MODEL_ID, S2V_VIDEO_MODEL_ID, selectableModels, SPEECH_MODEL_ID, VIDEO_MODEL_ID } from '../src/config/creationModels';

import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { AgentGatewayBackendAdapter } from '../src/adapters/AgentGatewayBackendAdapter';
import { AgentGatewayAdapter } from '../src/adapters/gateway/AgentGatewayAdapter';
import { DesktopSidebar } from '../src/components/desktop/DesktopSidebar';
import { renderWithBackend } from './utils';
import { CanvasNodeCard, mockCanvasModels } from '../src/modules/canvas/CanvasNodeCard';
import { bezier, edgePath, CanvasEdgeLayer } from '../src/modules/canvas/CanvasEdgeLayer';
import { CanvasRepository, pruneCanvasAsset, validCanvas } from '../src/modules/canvas/canvasRepository';
import { placeNodeGroup, routeNode, submitNode, autoLayoutCanvas, gridDimensions, layoutChainNextNode, active, cancelBatch, fanOut, newCanvas, newNode, NODE_HEIGHT, NODE_WIDTH, orderedVideoChain, pruneCancelledNodes, segmentCountForDuration, videoRelay, layoutFanOutNodes, newSmartNode, pinchViewport, zoomAt, type CanvasDocument, type CanvasNode } from '../src/modules/canvas/canvasModel';
import { jobOutputKind, type Asset, type Job, type JobEventPayload, type JobInput } from '../src/types/domain';
import { setSavedViewMode } from '../src/utils/viewMode';
import { installPinchZoomBlock } from '../src/utils/preventPinchZoom';
import { notifyAssetDeleted } from '../src/utils/assetChanges';
import { createBatchSummaryNodes, ensureCanvasRefCodes, FAN_OUT_ANCHOR, siblingPreviewNodes } from '../src/modules/canvas/canvasModel';
import { canConnectNodes, canPreLinkNodes, canvasInputLocked, connectCanvasNodes, disconnectCanvasEdge, edgeReferenceAssetId, IMAGE_REFERENCE_LIMIT, normalizeCanvasVideoModel, outputAssetId, videoModelInputError, normalizeMentionPrompt, PORT_Y, referenceIds, remapPromptMentionsOnRemove, removeCanvasReferences, type CanvasEdge } from '../src/modules/canvas/canvasModel';
import * as downloads from '../src/utils/download';

async function openCanvasParameters(node: HTMLElement) {
  await userEvent.click(within(node).getByRole('button', { name: '参数', exact: true }));
  return screen.findByTestId('canvas-parameters');
}

async function expectCanvasModel(node: HTMLElement, modelId: string) {
  const panel = await openCanvasParameters(node);
  expect(within(panel).getByTestId('canvas-model-folder-toggle')).toHaveTextContent(modelById(modelId).shortLabel);
  await userEvent.keyboard('{Escape}');
}

const asset = (i: number): Asset => ({ asset_id: `asset_${i}`, title: `图片 ${i}`, kind: 'image', url: `data:image/png;base64,${i}`, created_at: '2026-11-29T00:00:00Z', source: 'mock' });
const queuedVideo = (job_id: string): Job => ({ job_id, type: 'generate_video', input: { prompt: '接力' }, status: 'queued', progress: 0, output_asset_ids: [], created_at: '', updated_at: '' });
function swipePreview(target: Element, dx: number, dy = 0) {
  const pointer = { pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0 };
  fireEvent.pointerDown(target, { ...pointer, clientX: 120, clientY: 120 });
  fireEvent.pointerMove(target, { ...pointer, clientX: 120 + dx, clientY: 120 + dy });
  fireEvent.pointerUp(target, { ...pointer, clientX: 120 + dx, clientY: 120 + dy });
}

function fixture() {
  const adapter = new MockBackendAdapter({ seedJobs: false, enableStorage: false, useNetworkLatency: false });
  const jobs: Job[] = [];
  const images = [asset(1), asset(2), asset(3)];
  vi.spyOn(adapter, 'listJobs').mockImplementation(async () => [...jobs]);
  vi.spyOn(adapter, 'getJob').mockImplementation(async id => jobs.find(j => j.job_id === id) ?? null);
  vi.spyOn(adapter, 'listAssets').mockResolvedValue(images);
  vi.spyOn(adapter, 'getAsset').mockImplementation(async id => images.find(a => a.asset_id === id) ?? null);
  let uploadIndex = 0;
  vi.spyOn(adapter, 'uploadAsset').mockImplementation(async () => images[uploadIndex++ % images.length]);
  const submit = vi.spyOn(adapter, 'submitJob').mockImplementation(async (type, input) => {
    const job: Job = { job_id: `job_${jobs.length}`, type, input: input as JobInput, status: 'queued', progress: 0, output_asset_ids: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    jobs.push(job); return job;
  });
  vi.spyOn(adapter, 'cancelJob').mockImplementation(async id => { const j = jobs.find(j => j.job_id === id); if (j) j.status = 'cancelled'; return j ?? null; });
  return { adapter, jobs, images, submit };
}
function observeJobUpdates(adapter: MockBackendAdapter) {
  const listeners = new Set<(update: JobEventPayload) => void>();
  vi.spyOn(adapter, 'subscribe').mockImplementation((event, handler) => {
    const listener = (update: JobEventPayload) => { if (event === '*' || event === update.type) handler(update); };
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  return (job: Job) => listeners.forEach(listener => listener({ type: `job.${job.status}`, job }));
}
const disposables: MockBackendAdapter[] = [];
beforeEach(() => { localStorage.clear(); });
afterEach(() => { disposables.forEach(a => a.dispose()); disposables.length = 0; vi.restoreAllMocks(); });

it('uses workspace-scoped Option B jobs and maps gateway WAV and video results', async () => {
  const gateway = new AgentGatewayAdapter();
  const backend = new AgentGatewayBackendAdapter(gateway, undefined, { skipGateway: false });
  vi.spyOn(gateway, 'ensureSession').mockResolvedValue({ workspace: { workspace_id: 'work' }, conversation: { conversation_id: 'session' } } as never);
  vi.spyOn(gateway, 'connect').mockImplementation(() => {});
  const request = vi.spyOn(gateway, 'fetchJson').mockResolvedValue({ job_id: 'option-b' });
  const job = { job_id: 'option-b', status: 'completed', output_asset_ids: ['wav'] };
  const getJob = vi.spyOn(gateway, 'getJob').mockResolvedValue({ ...job, tool: 'generate_speech', request_snapshot: {
    version: 1, mode: 'audio', text: '走吧', speaker_name: '阿遥', voice_instruct: '温和', ref_audio_asset_id: 'anchor', ref_text: '你好',
  } as Job['request_snapshot'] });
  const body = () => JSON.parse(String(request.mock.lastCall?.[1]?.body));
  const speech = await backend.submitJob('generate_speech', { text: '走吧', speaker_name: '阿遥', voice_instruct: '温和',
    language: 'Chinese', ref_audio_asset_id: 'anchor', ref_text: '你好', source_surface: 'canvas', canvas_id: 'scene' });
  expect(request.mock.lastCall?.[0]).toBe('/api/jobs');
  expect(body()).toEqual({ tool: 'generate_speech', workspace_id: 'work', input: {
    text: '走吧', speaker_name: '阿遥', voice_instruct: '温和', language: 'Chinese', ref_audio_asset_id: 'anchor',
    ref_text: '你好', source_surface: 'canvas', canvas_id: 'scene',
  } });
  expect(jobOutputKind(speech)).toBe('audio');
  expect(speech).toMatchObject({ type: 'generate_speech', input: { text: '走吧', model_id: SPEECH_MODEL_ID, ref_audio_asset_id: 'anchor', ref_text: '你好' } });

  getJob.mockResolvedValue({ ...job, tool: 'mux_video_audio', input_asset_ids: ['shot', 'wav'] });
  const mux = await backend.submitJob('mux_video_audio', { video_asset_id: 'shot', audio_asset_id: 'wav',
    ambience_video_asset_id: 'room', ambience_volume_db: -14 });
  expect(body()).toEqual({ tool: 'mux_video_audio', workspace_id: 'work',
    input: { video_asset_id: 'shot', audio_asset_id: 'wav', ambience_video_asset_id: 'room', ambience_volume_db: -14 } });
  expect(jobOutputKind(mux)).toBe('video');
  expect(mux).toMatchObject({ type: 'mux_video_audio', input: { model_id: MUX_VIDEO_MODEL_ID, video_asset_id: 'shot', audio_asset_id: 'wav' } });

  getJob.mockResolvedValue({ ...job, tool: 'generate_video', request_snapshot: { version: 1, mode: 'video', model_id: S2V_VIDEO_MODEL_ID,
    source_asset_id: 'frame', audio_asset_id: 'wav' } as Job['request_snapshot'] });
  const video = await backend.submitJob('generate_video', { model_id: S2V_VIDEO_MODEL_ID, source_asset_id: 'frame', audio_asset_id: 'wav',
    aspect_ratio: '16:9', quality: 'standard', prompt: '侧头说台词' });
  expect(body()).toMatchObject({ tool: 'generate_video', input: { model_id: S2V_VIDEO_MODEL_ID, source_asset_id: 'frame', audio_asset_id: 'wav' } });
  expect(video.input).toMatchObject({ model_id: S2V_VIDEO_MODEL_ID, audio_asset_id: 'wav' });
  expect(selectableModels().map(model => model.model_id)).not.toContain(SPEECH_MODEL_ID);
  expect(selectableModels().map(model => model.model_id)).not.toContain(MUX_VIDEO_MODEL_ID);
  expect(selectableModels().map(model => model.model_id)).not.toContain(S2V_VIDEO_MODEL_ID);

  request.mockResolvedValue({ asset: { asset_id: 'wav', type: 'audio', name: '第一句.wav', duration: 2.5 } });
  const wav = await backend.getAsset('wav');
  expect(wav).toMatchObject({ kind: 'audio', duration_sec: 2.5, url: gateway.assetFileUrl('wav') });
  expect(wav?.url).toMatch(/\/api\/assets\/wav\/file$/);
});

describe('canvas camera and video audio', () => {
  it('lists the camera model with supported settings and validates its two required inputs', async () => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const empty = { ...newNode('video', { x: 0, y: 0 }), id: 'no-frame', prompt: 'push in',
      modelId: CAMERA_VIDEO_MODEL_ID, videoModelExplicit: true };
    const noCamera = { ...empty, id: 'no-camera', x: 400, sourceAssetId: 'asset_1' };
    const canvas = { ...newCanvas('camera-inputs'), nodes: [empty, noCamera] };
    expect(validCanvas(canvas)).toBe(true);
    expect(selectableModels().map(model => model.model_id)).toContain(CAMERA_VIDEO_MODEL_ID);
    expect(getModelCapabilities(CAMERA_VIDEO_MODEL_ID)).toMatchObject({ cameraControl: true, endFrame: true, maxReferenceImages: 2, supportedDurations: [3.5, 5, 7],
      supportedResolutions: ['360p', '480p', '720p'], supportedAspectRatios: ['16:9', '9:16', '1:1', '3:4'], count: false });
    expect(getModelCapabilities(CONTROL_VIDEO_MODEL_ID)).toMatchObject({ endFrame: true, referenceImage: true, maxReferenceImages: 3 });
    expect(videoModelInputError({ ...noCamera, cameraPreset: 'push_in' })).toBe('');
    expect(normalizeCanvasVideoModel({ ...noCamera, duration: 15 }, mockCanvasModels).duration).toBe(5);
    new CanvasRepository(false).cache(canvas);
    renderWithBackend(<App />, { route: '/canvas/camera-inputs', adapter });

    const [first, second] = await screen.findAllByTestId('canvas-node-video');
    fireEvent.click(first);
    expect(within(first).getByRole('alert')).toHaveTextContent('3D 运镜需要一张首帧图片');
    expect(within(first).getByRole('button', { name: '生成', exact: true })).toBeDisabled();
    fireEvent.click(second);
    expect(within(second).getByRole('alert')).toHaveTextContent('需连接 3D 舞台或指定运镜轨迹');
    const parameters = await openCanvasParameters(second);
    const picker = within(parameters).getByRole('combobox', { name: '视频模型' });
    expect(within(picker).getByRole('option', { name: /3D 运镜 · 需连接 3D 舞台或指定运镜轨迹/ })).toBeDisabled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('derives an editable MMAudio card, submits empty prompts and recovers the same card after cancellation or failure', async () => {
    const { adapter, submit, images, jobs } = fixture(); disposables.push(adapter);
    const emit = observeJobUpdates(adapter);
    const original: Asset = { ...asset(4), kind: 'video', url: '/original.mp4', duration_sec: 12 };
    const dubbed: Asset = { ...original, asset_id: 'dubbed', url: '/dubbed.mp4' };
    images.push(original, dubbed);
    const parent = { ...newNode('video', { x: 40, y: 100 }), id: 'original', status: 'completed' as const, assetId: original.asset_id };
    const image = newNode('image', { x: 40, y: 430 }, 'asset_1');
    const canvas = { ...newCanvas('audio-card'), title: '雨夜', nodes: [parent, image] };
    const repo = new CanvasRepository(false);
    repo.cache(canvas);
    renderWithBackend(<App />, { route: '/canvas/audio-card', adapter });

    const source = await screen.findByTestId('canvas-node-video');
    fireEvent.click(source);
    fireEvent.click(await within(source).findByRole('button', { name: '♪ 配音效' }));
    const [, element] = await screen.findAllByTestId('canvas-node-video');
    const card = within(element);
    expect(element).toHaveClass('is-selected');
    expect(card.getByText('视频配音')).toBeVisible();
    expect(card.getByText('44kHz 视频配音')).toBeVisible();
    expect(element.querySelector('video')).toBeNull();
    expect(card.queryByRole('button', { name: '参数' })).not.toBeInTheDocument();
    expect(card.queryByRole('combobox')).not.toBeInTheDocument();

    await waitFor(() => expect(repo.cached(canvas.id)?.canvas.nodes).toHaveLength(3));
    const saved = repo.cached(canvas.id)!.canvas;
    const audio = saved.nodes[2];
    expect(validCanvas(saved)).toBe(true);
    expect(audio).toMatchObject({ type: 'video', pipelineKind: 'video_audio', modelId: AUDIO_VIDEO_MODEL_ID,
      autopilotUpscale: false, sourceAssetId: original.asset_id, batchAssetIds: [original.asset_id], prompt: '', duration: 12 });
    expect(audio.x).toBeGreaterThan(parent.x);
    expect(saved.edges).toMatchObject([{ kind: 'derive', sourceId: parent.id, targetId: audio.id }]);
    expect(normalizeCanvasVideoModel(audio, mockCanvasModels)).toBe(audio);
    expect(normalizeCanvasVideoModel({ ...audio, pipelineKind: undefined }, mockCanvasModels).modelId).toBe(AUDIO_VIDEO_MODEL_ID);
    expect(selectableModels().map(model => model.model_id)).not.toContain(AUDIO_VIDEO_MODEL_ID);
    expect(modelById(AUDIO_VIDEO_MODEL_ID)).toMatchObject({ mode: 'audio', hidden: true });
    expect(outputAssetId(audio)).toBeUndefined();
    expect(canPreLinkNodes(saved, image.id, audio.id).ok).toBe(false);
    expect(canvasInputLocked(audio)).toBe(false);
    expect(canvasInputLocked({ ...audio, status: 'waiting_upstream' })).toBe(true);

    const prompt = card.getByRole('textbox', { name: '配音提示词' });
    expect(prompt).toHaveAttribute('placeholder', expect.stringContaining('soft footsteps on wet stone'));
    const generate = card.getByRole('button', { name: '生成配音' });
    fireEvent.click(generate);
    await waitFor(() => expect(submit).toHaveBeenCalledWith('add_video_audio', {
      source_asset_id: original.asset_id, prompt: '', duration_sec: 12, model_id: AUDIO_VIDEO_MODEL_ID,
      source_surface: 'canvas', canvas_id: canvas.id, canvas_title: canvas.title,
    }));
    expect(await card.findByText('配音排队中')).toBeVisible();
    await waitFor(() => expect(card.getByRole('button', { name: '取消', exact: true })).toBeEnabled());
    fireEvent.click(card.getByRole('button', { name: '取消', exact: true }));
    await waitFor(() => expect(generate).toBeEnabled());
    await waitFor(() => expect(repo.cached(canvas.id)?.canvas.nodes[2]).toMatchObject({ id: audio.id, status: 'cancelled' }));

    fireEvent.change(prompt, { target: { value: 'soft footsteps on wet stone' } });
    fireEvent.click(generate);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    await act(async () => {
      jobs[1] = { ...jobs[1], status: 'failed', error: '配音模型暂不可用' };
      emit(jobs[1]);
    });
    expect(await card.findByRole('alert')).toHaveTextContent('配音模型暂不可用');
    expect(generate).toBeEnabled();
    expect(prompt).toHaveValue('soft footsteps on wet stone');
    fireEvent.click(generate);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    expect(submit).toHaveBeenLastCalledWith('add_video_audio', expect.objectContaining({ prompt: 'soft footsteps on wet stone' }));
    await act(async () => {
      jobs[2] = { ...jobs[2], status: 'running' };
      emit(jobs[2]);
    });
    expect(await card.findByText('配音合成中')).toBeVisible();
    expect(prompt).toBeDisabled();
    await act(async () => {
      jobs[2] = { ...jobs[2], status: 'completed', output_asset_ids: [dubbed.asset_id] };
      emit(jobs[2]);
    });
    expect(await card.findByText('♪ 44kHz 有声')).toBeVisible();
    expect(element.querySelector('video')).toHaveAttribute('src', dubbed.url);
    expect(element.querySelector('video')).toHaveAttribute('controls');
    expect(card.getByRole('button', { name: '重配音效' })).toBeEnabled();
    expect(card.queryByRole('button', { name: '♪ 配音效' })).not.toBeInTheDocument();
    await waitFor(() => expect(repo.cached(canvas.id)?.canvas.nodes[2]).toMatchObject({ id: audio.id, assetId: dubbed.asset_id }));
  });

  it('uses the production adapter to submit video audio and forwards optional camera and skeleton fields', async () => {
    const gateway = new AgentGatewayAdapter();
    const backend = new AgentGatewayBackendAdapter(gateway);
    vi.spyOn(gateway, 'ensureSession').mockResolvedValue({ workspace: { workspace_id: 'work' }, conversation: { conversation_id: 'session' } } as never);
    vi.spyOn(gateway, 'connect').mockImplementation(() => {});
    const request = vi.spyOn(gateway, 'fetchJson').mockResolvedValue({ job_id: 'generated-job' });
    const getJob = vi.spyOn(gateway, 'getJob').mockResolvedValue({
      job_id: 'generated-job', tool: 'add_video_audio', status: 'completed', input_asset_ids: ['original-video'], output_asset_ids: ['voiced-video'],
    });
    const audio = await backend.submitJob('add_video_audio', { source_asset_id: 'original-video', prompt: '',
      negative_prompt: 'music', duration_sec: 7, source_surface: 'canvas', canvas_id: 'test', canvas_title: '雨夜', conversation_id: 'session' });
    const body = () => JSON.parse(String(request.mock.lastCall?.[1]?.body));
    expect(request.mock.lastCall?.[0]).toBe('/api/jobs');
    expect(body()).toEqual({ tool: 'add_video_audio', workspace_id: 'work', conversation_id: 'session',
      input: { source_asset_id: 'original-video', prompt: '', negative_prompt: 'music', duration_sec: 7,
        model_id: AUDIO_VIDEO_MODEL_ID, source_surface: 'canvas', canvas_id: 'test', canvas_title: '雨夜' } });
    expect(jobOutputKind(audio)).toBe('video');
    expect(audio).toMatchObject({ type: 'add_video_audio', status: 'completed', output_asset_ids: ['voiced-video'],
      input: { model_id: AUDIO_VIDEO_MODEL_ID, source_asset_id: 'original-video' } });

    const queued = { job_id: 'generated-job', tool: 'generate_video', status: 'queued' as const };
    const videoInput = { source_asset_id: 'painted', aspect_ratio: '16:9' as const, quality: 'standard' as const, prompt: 'dolly' };
    getJob.mockResolvedValue({ ...queued, priority: 100, request_snapshot: {
      ...videoInput, version: 1, mode: 'video', model_id: CAMERA_VIDEO_MODEL_ID, end_frame_asset_id: 'ending',
    } as Job['request_snapshot'] });
    const camera = await backend.submitJob('generate_video', { ...videoInput, model_id: CAMERA_VIDEO_MODEL_ID,
      camera_spec: { preset: 'push_in' }, camera_preset: 'push_in', camera_speed: 0.8, end_frame_asset_id: 'ending' });
    expect(body()).toMatchObject({ tool: 'generate_video', input: { camera_spec: { preset: 'push_in' },
      camera_preset: 'push_in', camera_speed: 0.8, end_frame_asset_id: 'ending' } });
    expect(camera).toMatchObject({ priority: 100, input: { source_asset_id: 'painted', end_frame_asset_id: 'ending' } });
    expect(body().input).not.toHaveProperty('lock_start_frame');
    getJob.mockResolvedValue({ ...queued, priority: Infinity, request_snapshot: {
      ...videoInput, version: 1, mode: 'video', model_id: CONTROL_VIDEO_MODEL_ID, ref_image_asset_id: 'reference',
    } as Job['request_snapshot'] });
    const control = await backend.submitJob('generate_video', { ...videoInput, model_id: CONTROL_VIDEO_MODEL_ID,
      control_video_asset_id: 'pose', ref_image_asset_id: 'reference', lock_start_frame: false });
    expect(body()).toMatchObject({ tool: 'generate_video', input: { control_video_asset_id: 'pose',
      ref_image_asset_id: 'reference', lock_start_frame: false } });
    expect(body().input).not.toHaveProperty('camera_spec');
    expect(body().input).not.toHaveProperty('end_frame_asset_id');
    expect(control.input).toMatchObject({ source_asset_id: 'painted', ref_image_asset_id: 'reference' });
    expect(control).not.toHaveProperty('priority');

    getJob.mockResolvedValue({ ...queued, request_snapshot: {
      ...videoInput, version: 1, mode: 'video', model_id: CONTROL_VIDEO_MODEL_ID,
      end_frame_asset_id: 'ending', ref_image_asset_id: 'reference',
    } as Job['request_snapshot'] });
    const job = await backend.submitJob('generate_video', { ...videoInput, model_id: CONTROL_VIDEO_MODEL_ID,
      control_video_asset_id: 'pose', end_frame_asset_id: 'ending', ref_image_asset_id: 'reference', lock_start_frame: true });
    expect(body().input).toMatchObject({ source_asset_id: 'painted', control_video_asset_id: 'pose',
      end_frame_asset_id: 'ending', ref_image_asset_id: 'reference', lock_start_frame: true });
    expect(job.input).toMatchObject({ end_frame_asset_id: 'ending', ref_image_asset_id: 'reference' });
  });

  it('shows priority only for queued automatic redraws', async () => {
    const { adapter, jobs } = fixture(); disposables.push(adapter);
    jobs.push(
      { ...queuedVideo('redraw'), priority: 100, input: { prompt: '质检重抽镜头' } },
      { ...queuedVideo('continuation'), priority: 50, input: { prompt: '待续跑镜头' } },
      { ...queuedVideo('normal'), priority: 0, input: { prompt: '普通镜头' } },
      { ...queuedVideo('running'), priority: 100, status: 'running', input: { prompt: '已开始重抽镜头' } },
    );
    renderWithBackend(<App />, { route: '/work/tasks', adapter });
    const cards = await screen.findAllByTestId('task-card');
    expect(cards).toHaveLength(4);
    expect(within(cards.find(card => within(card).queryByText('质检重抽镜头'))!).getByText('优先重抽')).toBeVisible();
    expect(screen.getAllByText('优先重抽')).toHaveLength(1);
  });
});

describe('canvas wires and ordered prompt references', () => {
  const source = { ...newNode('image', { x: 10, y: 20 }, 'asset_1'), id: 'source' };
  const target = { ...newNode('image', { x: 540, y: 120 }, 'asset_2'), id: 'target' };
  const third = { ...newNode('image', { x: 1050, y: 140 }, 'asset_3'), id: 'third' };
  const initialView = { x: 42, y: 75, zoom: 1.5 };
  const graph = (nodes = [source, target, third], edges: CanvasEdge[] = []): CanvasDocument =>
    ({ ...newCanvas('wire-refs'), viewport: initialView, nodes, edges });
  const lookup = Object.fromEntries(Array.from({ length: 9 }, (_, i) => { const image = asset(i + 1); return [image.asset_id, image]; }));

  async function openGraph(doc: CanvasDocument, images: Asset[] = Object.values(lookup)) {
    const test = fixture(); disposables.push(test.adapter);
    test.images.splice(0, test.images.length, ...images);
    const repo = new CanvasRepository(false);
    repo.cache(doc);
    renderWithBackend(<App />, { route: '/canvas/wire-refs', adapter: test.adapter });
    await screen.findByTestId('infinite-canvas');
    const stage = screen.getByTestId('canvas-stage');
    const card = (id: string) => stage.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
    await waitFor(() => expect(card(doc.nodes[0].id)).toBeInTheDocument());
    const snapshot = () => repo.cached(doc.id)!.canvas;
    return { ...test, stage, card, snapshot };
  }
  async function startWire(card: HTMLElement, node: CanvasNode, pointerType = 'mouse') {
    fireEvent.click(card);
    const port = within(card).getByRole('button', { name: '派生下游节点' });
    await waitFor(() => expect(port).toBeEnabled());
    const pointer = { pointerId: 55, pointerType, button: 0 };
    const at = (x: number, y: number) => ({ ...pointer, clientX: initialView.x + initialView.zoom * x, clientY: initialView.y + initialView.zoom * y });
    fireEvent.pointerDown(port, at(node.x + NODE_WIDTH, node.y + PORT_Y));
    return at;
  }

  it.each([
    [CAMERA_VIDEO_MODEL_ID, ['首帧', '尾帧'], { cameraPreset: 'push_in' }],
    [CONTROL_VIDEO_MODEL_ID, ['首帧', '尾帧', '角色参考'], { controlVideoAssetId: 'pose' }],
  ] as const)('connects and submits ordered image slots for %s', async (modelId, labels, settings) => {
    const firstImage = { ...source, refCode: 'I64' };
    const secondImage = { ...third, refCode: 'I65' };
    const extraImage = { ...source, id: 'extra', y: 430, refCode: 'I66', sourceAssetId: 'asset_2' };
    const fourthImage = { ...third, id: 'fourth', y: 430, refCode: 'I67', sourceAssetId: 'asset_4' };
    const images = [firstImage, secondImage, extraImage, fourthImage];
    const accepted = images.slice(0, labels.length);
    const video = { ...newNode('video', { x: target.x, y: target.y }), id: target.id, modelId, videoModelExplicit: true, prompt: '角色转向镜头', ...settings };
    const { stage, card, snapshot, submit } = await openGraph(graph([firstImage, video, secondImage, extraImage, fourthImage]));
    for (const image of images) {
      const at = await startWire(card(image.id), image);
      const drop = at(video.x + 10, video.y + PORT_Y);
      fireEvent.pointerMove(stage, drop);
      fireEvent.pointerUp(stage, drop);
    }
    expect(screen.getByRole('alert')).toHaveTextContent(`该视频模型最多支持 ${labels.length} 张参考图`);
    await waitFor(() => expect(snapshot().edges.map(edge => edge.sourceId)).toEqual(accepted.map(image => image.id)));
    expect(referenceIds(snapshot().nodes[1])).toEqual(accepted.map(image => image.sourceAssetId));
    fireEvent.click(card(video.id));
    const strip = within(within(card(video.id)).getByLabelText('参考图序号'));
    for (const [i, label] of labels.entries()) {
      expect(strip.getByRole('button', { name: '插入 @图' + (i + 1) })).toHaveTextContent(label);
    }
    fireEvent.click(within(card(video.id)).getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      model_id: modelId, source_asset_id: 'asset_1', end_frame_asset_id: 'asset_3',
      ...(modelId === CONTROL_VIDEO_MODEL_ID && { ref_image_asset_id: 'asset_2', control_video_asset_id: 'pose' }),
    })));
    if (modelId === CAMERA_VIDEO_MODEL_ID) expect(submit.mock.calls[0][1]).not.toHaveProperty('ref_image_asset_id');
  });

  it('replaces the single first-frame wire and submits only the new frame', async () => {
    const video = { ...newNode('video', { x: target.x, y: target.y }), id: target.id, modelId: VIDEO_MODEL_ID, prompt: '让 @图1 动起来' };
    const { stage, card, snapshot, submit } = await openGraph(graph([source, video, third]));
    for (const image of [source, third]) {
      const at = await startWire(card(image.id), image);
      const drop = at(video.x + 10, video.y + PORT_Y);
      fireEvent.pointerMove(stage, drop);
      fireEvent.pointerUp(stage, drop);
    }
    await waitFor(() => expect(snapshot().edges.map(edge => edge.sourceId)).toEqual([third.id]));
    expect(referenceIds(snapshot().nodes[1])).toEqual(['asset_3']);
    fireEvent.click(card(video.id));
    expect(within(card(video.id)).queryByRole('button', { name: '插入 @图2' })).not.toBeInTheDocument();
    fireEvent.click(within(card(video.id)).getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      model_id: VIDEO_MODEL_ID, source_asset_id: 'asset_3', prompt: '让 图1 动起来',
    })));
    expect(submit.mock.calls[0][1]).not.toHaveProperty('end_frame_asset_id');
    expect(submit.mock.calls[0][1]).not.toHaveProperty('ref_image_asset_id');
  });

  it('omits a missing optional tail frame without clearing the saved reference', async () => {
    const camera = { ...newNode('video', { x: target.x, y: target.y }), id: target.id, modelId: CAMERA_VIDEO_MODEL_ID,
      videoModelExplicit: true, cameraPreset: 'push_in', prompt: '镜头缓缓转动', sourceAssetId: 'asset_1',
      batchAssetIds: ['asset_1', 'asset_2'] };
    const { card, snapshot, submit } = await openGraph(graph([camera]), [asset(1), { ...asset(2), missing: true }]);
    fireEvent.click(card(camera.id));
    fireEvent.click(within(card(camera.id)).getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      model_id: CAMERA_VIDEO_MODEL_ID, source_asset_id: 'asset_1',
    })));
    expect(submit.mock.calls[0][1]).not.toHaveProperty('end_frame_asset_id');
    expect(referenceIds(snapshot().nodes[0])).toEqual(['asset_1', 'asset_2']);
  });

  it('keeps slot three as a character reference when the optional tail image is missing', async () => {
    const control = { ...newNode('video', { x: target.x, y: target.y }), id: target.id, modelId: CONTROL_VIDEO_MODEL_ID,
      videoModelExplicit: true, controlVideoAssetId: 'pose', prompt: '人物转向镜头', sourceAssetId: 'asset_1',
      batchAssetIds: ['asset_1', 'asset_2', 'asset_3'] };
    const { card, snapshot, submit } = await openGraph(graph([control]), [asset(1), { ...asset(2), missing: true }, asset(3)]);
    fireEvent.click(card(control.id));
    fireEvent.click(within(card(control.id)).getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      model_id: CONTROL_VIDEO_MODEL_ID, source_asset_id: 'asset_1', ref_image_asset_id: 'asset_3',
    })));
    expect(submit.mock.calls[0][1]).not.toHaveProperty('end_frame_asset_id');
    expect(referenceIds(snapshot().nodes[0])).toEqual(['asset_1', 'asset_2', 'asset_3']);
  });

  it.each(['mouse', 'touch'])('keeps a captured %s port click menu open through the retargeted stage click', async pointerType => {
    const { stage, card } = await openGraph(graph([source]));
    const header = within(card(source.id)).getByText('改图', { selector: 'strong' });
    const select = { pointerId: 54, pointerType, button: 0, clientX: 70, clientY: 114 };
    fireEvent.pointerDown(header, select);
    fireEvent.pointerUp(stage, select);
    fireEvent.click(stage, { detail: 1 });
    expect(card(source.id)).toHaveClass('is-selected');
    const at = await startWire(card(source.id), source, pointerType);
    fireEvent.pointerUp(stage, at(source.x + NODE_WIDTH, source.y + PORT_Y));
    fireEvent.click(stage, { detail: 1 });
    expect(screen.getByRole('button', { name: '批量任务' })).toBeVisible();
    if (pointerType === 'mouse') {
      fireEvent.pointerDown(stage, at(900, 300));
      fireEvent.pointerUp(stage, at(900, 300));
      fireEvent.click(stage, { detail: 1 });
    } else fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: '批量任务' })).not.toBeInTheDocument();
  });

  it('snaps at zoom within the left-port tolerance, connects an upload, and disconnects with the midpoint and keyboard', async () => {
    const { stage, card, snapshot } = await openGraph(graph());
    const at = await startWire(card(source.id), source);
    const intoPort = at(target.x - 15, target.y + PORT_Y + 3);
    fireEvent.pointerMove(stage, intoPort);
    expect(card(target.id)).toHaveClass('is-connect-target');
    expect(card(target.id).querySelector('.canvas-input-port')).toHaveAttribute('data-input-port', target.id);
    expect(screen.getByTestId('drag-wire')).toHaveAttribute('d', bezier({ x: source.x + NODE_WIDTH, y: source.y + PORT_Y }, { x: target.x, y: target.y + PORT_Y }));
    fireEvent.pointerUp(stage, intoPort);
    fireEvent.click(stage, { detail: 1 });
    expect(screen.queryByRole('button', { name: '批量任务' })).not.toBeInTheDocument();
    expect(card(target.id)).not.toHaveClass('is-connect-target');
    await waitFor(() => expect(snapshot().edges).toHaveLength(1));
    const first = snapshot().edges[0];
    expect(first).toMatchObject({ sourceId: source.id, targetId: target.id, kind: 'reference', referenceAssetId: 'asset_1' });
    expect(snapshot().nodes.find(n => n.id === target.id)).toMatchObject({ batchAssetIds: ['asset_2', 'asset_1'], modelId: 'qwen21_stock_t2i' });
    const hit = stage.querySelector(`[data-edge-id="${first.id}"] .edge-hit`)!;
    expect(hit).toHaveAttribute('stroke-width', '14');
    fireEvent.pointerDown(hit, at(440, 220));
    fireEvent.pointerUp(hit, at(440, 220));
    fireEvent.click(hit);
    const control = screen.getByRole('button', { name: '断开连线' });
    expect(control).toHaveAttribute('data-edge-disconnect', first.id);
    fireEvent.click(control);
    await waitFor(() => expect(snapshot().edges).toHaveLength(0));
    expect(snapshot().nodes.find(n => n.id === target.id)).toMatchObject({ batchAssetIds: ['asset_2'], modelId: 'qwen21_stock_edit' });
    const reconnect = await startWire(card(source.id), source);
    fireEvent.pointerMove(stage, reconnect(target.x + 40, target.y + 20));
    fireEvent.pointerUp(stage, reconnect(target.x + 40, target.y + 20));
    fireEvent.click(stage, { detail: 1 });
    fireEvent.click(stage.querySelector('.edge-hit')!);
    fireEvent.keyDown(document.body, { key: 'Backspace' });
    expect(stage.querySelector('.edge-hit')).not.toBeInTheDocument();
  });

  it('creates a smart batch card with its left port at the captured blank drop point', async () => {
    const { stage, card, snapshot } = await openGraph(graph([source]));
    const at = await startWire(card(source.id), source);
    const drop = at(670, 380);
    fireEvent.pointerMove(stage, drop);
    fireEvent.pointerUp(stage, drop);
    fireEvent.click(stage, { detail: 1 });
    expect(screen.getByRole('button', { name: '改图 / 生图' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '批量任务' }));
    await waitFor(() => expect(snapshot().nodes).toHaveLength(2));
    expect(snapshot().nodes[1]).toMatchObject({ smart: true, batchEnabled: true, creationMode: 'image', x: 670, y: 380 - PORT_Y, batchAssetIds: ['asset_1'] });
  });

  it('rejects self, duplicate, cyclic, missing, active and locked connections and reports the six-image limit', () => {
    const edges: CanvasEdge[] = [
      { id: 'a', sourceId: source.id, targetId: 'target', kind: 'reference' },
      { id: 'b', sourceId: 'target', targetId: third.id, kind: 'reference' },
    ];
    const doc = graph(undefined, edges);
    expect(canConnectNodes(doc, source.id, source.id, lookup)).toMatchObject({ ok: false, reason: expect.stringContaining('自身') });
    expect(canConnectNodes(doc, source.id, target.id, lookup)).toMatchObject({ ok: false, reason: expect.stringContaining('已经连接') });
    expect(canConnectNodes(doc, third.id, source.id, lookup)).toMatchObject({ ok: false, reason: expect.stringContaining('环路') });
    expect(canConnectNodes(doc, source.id, third.id, { ...lookup, asset_1: { ...lookup.asset_1, missing: true } })).toMatchObject({ ok: false });
    for (const lock of [{ status: 'queued' }, { status: 'submitting' }, { chainId: 'chain' }, { chainRole: 'merged' }] as const) {
      expect(canConnectNodes(graph([source, { ...target, ...lock }]), source.id, target.id, lookup)).toMatchObject({ ok: false, reason: expect.stringContaining('锁定') });
    }
    const full = { ...target, batchAssetIds: Object.keys(lookup).slice(1, 7) };
    expect(canConnectNodes(graph([source, full]), source.id, target.id, lookup)).toMatchObject({ ok: false, reason: expect.stringContaining('最多支持 6 张') });
    expect(canConnectNodes(graph([source, { ...full, batchEnabled: true }]), source.id, target.id, lookup)).toMatchObject({ ok: true });
    const sameAsset = { ...full, batchAssetIds: ['asset_1', ...full.batchAssetIds.slice(1)] };
    const duplicateAsset = connectCanvasNodes(graph([source, sameAsset]), edges[0], 'asset_1', mockCanvasModels);
    expect(referenceIds(duplicateAsset.nodes[1])).toEqual(sameAsset.batchAssetIds);
  });

  it('rejects video into an image and extracts a completed video into the first slot of an existing video target', async () => {
    const video = { ...newNode('video', { x: source.x, y: source.y }), id: source.id, assetId: 'asset_1', status: 'completed' as const };
    const videoTarget = { ...third, type: 'video' as const, prompt: '用 @图1 继续' };
    const { stage, card, adapter, snapshot } = await openGraph(graph([video, target, videoTarget]), [{ ...lookup.asset_1, kind: 'video' }, ...Object.values(lookup).slice(1)]);
    const extract = vi.spyOn(adapter, 'extractVideoLastFrame').mockResolvedValue(lookup.asset_4);
    const at = await startWire(card(source.id), video);
    fireEvent.pointerMove(stage, at(target.x + 10, target.y + 10));
    expect(card(target.id)).not.toHaveClass('is-connect-target');
    fireEvent.pointerUp(stage, at(target.x + 10, target.y + 10));
    expect(screen.getByRole('alert')).toHaveTextContent('视频尾帧只能连入视频模式节点');
    expect(extract).not.toHaveBeenCalled();
    const next = await startWire(card(source.id), video);
    fireEvent.pointerMove(stage, next(videoTarget.x + 10, videoTarget.y + 10));
    expect(card(videoTarget.id)).toHaveClass('is-connect-target');
    fireEvent.pointerUp(stage, next(videoTarget.x + 10, videoTarget.y + 10));
    await waitFor(() => expect(snapshot().edges).toHaveLength(1));
    expect(extract).toHaveBeenCalledWith('asset_1');
    const saved = snapshot();
    expect(saved.edges[0]).toMatchObject({ kind: 'derive', referenceAssetId: 'asset_4' });
    expect(saved.nodes[2]).toMatchObject({ batchAssetIds: ['asset_4', 'asset_3'], sourceAssetId: 'asset_4' });
    expect(disconnectCanvasEdge(saved, saved.edges[0].id, mockCanvasModels).nodes[2]).toMatchObject({ sourceAssetId: 'asset_3', prompt: videoTarget.prompt });
  });

  it('blocks a seventh dropped image, limits the import and upload paths, and disables legacy over-limit generation', async () => {
    const full = { ...target, prompt: '画面', modelId: 'qwen21_stock_t2i', batchAssetIds: Object.keys(lookup).slice(1, 8), batchEnabled: true };
    const { stage, card, adapter, submit, snapshot } = await openGraph(graph([source, full]));
    fireEvent.click(card(target.id));
    expect(screen.getByText('已加载 7 张')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '批量', exact: true }));
    expect(screen.getByRole('button', { name: '生成', exact: true })).toBeDisabled();
    expect(screen.getByText(IMAGE_REFERENCE_LIMIT)).toBeVisible();
    const at = await startWire(card(source.id), source);
    fireEvent.pointerUp(stage, at(target.x + 20, target.y + 20));
    expect(screen.getByRole('alert')).toHaveTextContent('开启批量可突破上限');
    fireEvent.click(card(target.id));
    fireEvent.click(screen.getByRole('button', { name: '移除参考图 7' }));
    fireEvent.click(screen.getByRole('button', { name: '移除参考图 6' }));
    fireEvent.click(screen.getByRole('button', { name: '从资产库选' }));
    const library = await screen.findByRole('dialog', { name: '资产库多选' });
    fireEvent.click(within(library).getByRole('button', { name: '选择 图片 8' }));
    fireEvent.click(within(library).getByRole('button', { name: '选择 图片 9' }));
    fireEvent.click(within(library).getByRole('button', { name: '导入 (2)' }));
    fireEvent.change(screen.getByLabelText('上传图片'), { target: { files: [new File(['image'], 'one.png', { type: 'image/png' })] } });
    expect(adapter.uploadAsset).not.toHaveBeenCalled();
    await waitFor(() => expect(referenceIds(snapshot().nodes[1])).toEqual(['asset_2', 'asset_3', 'asset_4', 'asset_5', 'asset_6', 'asset_8']));
    expect(submit).not.toHaveBeenCalled();
  });

  it('opens mentions from keyboard and touch shortcut, filters by title, connects an image and submits all slots with the original prompt', async () => {
    const { card, submit, stage, snapshot } = await openGraph(graph());
    fireEvent.click(card(target.id));
    const prompt = screen.getByRole('textbox', { name: '提示词' }) as HTMLTextAreaElement;
    await userEvent.type(prompt, '使用：@1');
    expect(within(screen.getByRole('group', { name: '当前参考图' })).getByRole('option')).toHaveTextContent('图1 · 图片 2');
    fireEvent.keyDown(prompt, { key: 'Tab' });
    expect(prompt).toHaveValue('使用：@图1 ');
    await userEvent.type(prompt, '混合 @');
    fireEvent.keyDown(prompt, { key: 'ArrowDown' });
    const canvasGroup = screen.getByRole('group', { name: '画布中的图片（自动连线）' });
    expect(within(canvasGroup).getByRole('option', { name: /图片 1/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(prompt, { key: 'ArrowUp' });
    expect(within(screen.getByRole('group', { name: '当前参考图' })).getByRole('option')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(prompt, { key: 'ArrowDown' });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(prompt).toHaveValue('使用：@图1 混合 @图2 ');
    await expectCanvasModel(card(target.id), 'qwen21_stock_t2i');
    const chip = screen.getByRole('button', { name: '插入 @图2' }).parentElement!;
    fireEvent.mouseEnter(chip);
    expect(stage.querySelector('.canvas-edge')).toHaveClass('is-highlighted');
    fireEvent.mouseLeave(chip);
    expect(stage.querySelector('.canvas-edge')).not.toHaveClass('is-highlighted');
    fireEvent.click(screen.getByRole('button', { name: '引用参考图' }));
    expect(screen.getByRole('listbox')).toBeVisible();
    fireEvent.keyDown(prompt, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await userEvent.type(prompt, '再用 @3');
    fireEvent.click(within(screen.getByRole('group', { name: '画布中的图片（自动连线）' })).getByRole('option', { name: /图片 3/ }));
    expect(prompt).toHaveValue('使用：@图1 混合 @图2 再用 @图3 ');
    fireEvent.change(screen.getByRole('slider', { name: '生成数量' }), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '生成 (2)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    for (const [type, input] of submit.mock.calls) {
      expect(type).toBe('generate_image');
      expect(input).toMatchObject({ reference_asset_ids: ['asset_2', 'asset_1', 'asset_3'],
        prompt: '使用：图1 混合 图2 再用 图3', user_prompt: '使用：@图1 混合 @图2 再用 @图3' });
    }
    await waitFor(() => expect(snapshot().nodes.filter(n => n.jobId)).toHaveLength(2));
    const clone = snapshot().nodes.find(n => n.jobId)!;
    expect(snapshot().edges.filter(e => e.targetId === clone.id).map(e => edgeReferenceAssetId(e, undefined, clone))).toEqual(['asset_2', 'asset_1', 'asset_3']);
  });

  it.each(['chip', 'grid', 'keyboard'] as const)('syncs prompt slots, edges and manual references when removing via %s', async method => {
    const node = { ...target, modelId: 'qwen21_stock_t2i', batchAssetIds: ['asset_1', 'asset_2', 'asset_3'], prompt: '把 @图1 和 @图3 放到 @图2 旁边' };
    const links: CanvasEdge[] = [
      { id: 'first', sourceId: source.id, targetId: node.id, kind: 'reference', referenceAssetId: 'asset_1' },
      { id: 'last', sourceId: third.id, targetId: node.id, kind: 'reference', referenceAssetId: 'asset_3' },
    ];
    const { stage, card, snapshot } = await openGraph(graph([source, node, third], links));
    fireEvent.click(card(node.id));
    if (method === 'keyboard') {
      fireEvent.click(stage.querySelector('[data-edge-id="first"] .edge-hit')!);
      fireEvent.keyDown(document.body, { key: 'Delete' });
      fireEvent.click(card(node.id));
    } else fireEvent.click(screen.getByRole('button', { name: method === 'chip' ? '移除参考图 1' : '移除输入 1' }));
    expect(screen.getByRole('textbox', { name: '提示词' })).toHaveValue('把 和 @图2 放到 @图1 旁边');
    await waitFor(() => expect(snapshot().edges.map(e => e.id)).toEqual(['last']));
    expect(referenceIds(snapshot().nodes[1])).toEqual(['asset_2', 'asset_3']);
  });

  it('cleans a legacy single derived reference via the single removal button', async () => {
    const node = { ...target, sourceAssetId: 'asset_1', prompt: '@图1 画面' };
    const { card, snapshot } = await openGraph(graph([source, node], [{ id: 'derive', sourceId: source.id, targetId: node.id, kind: 'derive' }]));
    fireEvent.click(card(node.id));
    fireEvent.click(screen.getByRole('button', { name: '移除参考图 1', exact: true }));
    expect(screen.getByRole('textbox', { name: '提示词' })).toHaveValue('画面');
    await waitFor(() => expect(snapshot().edges).toHaveLength(0));
    expect(referenceIds(snapshot().nodes[1])).toEqual([]);
  });

  it('shows a single honest slot in video and batch, and inserts a capsule at the current caret', async () => {
    const node = { ...target, type: 'video' as const, batchAssetIds: ['asset_2', 'asset_3'], prompt: '光影 变换' };
    const { card } = await openGraph(graph([source, node, third]));
    fireEvent.click(card(node.id));
    const prompt = screen.getByRole('textbox', { name: '提示词' }) as HTMLTextAreaElement;
    prompt.setSelectionRange(3, 3);
    await waitFor(() => expect(screen.getByRole('button', { name: '插入 @图1' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '插入 @图1' }));
    expect(prompt).toHaveValue('光影 @图1 变换');
    fireEvent.click(screen.getByRole('button', { name: '引用参考图' }));
    expect(within(screen.getByRole('listbox')).getByRole('option')).toHaveTextContent('首帧图片');
    fireEvent.keyDown(prompt, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '批量', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: '引用参考图' }));
    expect(within(screen.getByRole('listbox')).getByRole('option')).toHaveTextContent('图1 · 当前处理图片');
  });

  it('matches model IDs and allows an empty video to take exactly one linked first frame via the mention picker', async () => {
    const node = { ...newSmartNode({ x: target.x, y: target.y }), id: target.id };
    const { card, snapshot } = await openGraph(graph([source, node]));
    fireEvent.click(card(node.id));
    const prompt = screen.getByRole('textbox', { name: '提示词' });
    await userEvent.type(prompt, '@qwen21_stock_edit');
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /图片 1/ }));
    expect(prompt).toHaveValue('@图1 ');
    await waitFor(() => expect(snapshot().nodes[1]).toMatchObject({ sourceAssetId: 'asset_1', modelId: 'wan22_cinema_i2v' }));
    fireEvent.click(screen.getByRole('button', { name: '引用参考图' }));
    expect(screen.queryByRole('group', { name: '画布中的图片（自动连线）' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('listbox')).getByRole('option')).toHaveTextContent('首帧图片');
  });

  it('preserves shared edges and legacy duplicate slots and protects batch-child or locked edges', () => {
    const alias = { ...third, sourceAssetId: 'asset_1' };
    const node = { ...target, batchAssetIds: ['asset_1', 'asset_1', 'asset_2'], prompt: '@图1 与 @图2 在 @图3 中' };
    const first: CanvasEdge = { id: 'first', sourceId: source.id, targetId: node.id, kind: 'reference', referenceAssetId: 'asset_1' };
    const last: CanvasEdge = { ...first, id: 'last', sourceId: alias.id };
    const doc = graph([source, node, alias], [first, last]);
    const detached = disconnectCanvasEdge(doc, first.id, mockCanvasModels);
    expect(detached.nodes[1]).toBe(node);
    const deduplicated = removeCanvasReferences(detached, node.id, new Set([0]), mockCanvasModels);
    expect(deduplicated.nodes[1]).toMatchObject({ prompt: '与 @图1 在 @图2 中', batchAssetIds: ['asset_1', 'asset_2'] });
    expect(deduplicated.edges).toEqual([last]);
    const locked = graph([source, { ...node, status: 'running' }], [first]);
    expect(disconnectCanvasEdge(locked, first.id, mockCanvasModels)).toBe(locked);
    const batchChild = graph([source, node], [{ ...first, kind: 'batch_child' }]);
    expect(disconnectCanvasEdge(batchChild, first.id, mockCanvasModels)).toBe(batchChild);
  });

  it('removes repeated slots, preserves newlines and handles double-digit mentions independently', () => {
    expect(remapPromptMentionsOnRemove('@图2 @图3 @图20 @图2\n换 @图2 @图2 风格。', 2)).toBe('@图2 @图19\n换 风格。');
    expect(remapPromptMentionsOnRemove('保留 @图1 @图2', 2)).toBe('保留 @图1');
    expect(normalizeMentionPrompt('@图1、@图10 和 @作者')).toBe('图1、图10 和 @作者');
  });
});

describe('infinite canvas entry points and batch execution', () => {
  it('resets a single card count of four when enabling a two-image batch', async () => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const node = routeNode(newSmartNode({ x: 0, y: 0 }), {
      creationMode: 'image', prompt: '批量改图', batchAssetIds: ['asset_1', 'asset_2'],
    }, mockCanvasModels);
    const repo = new CanvasRepository(false);
    repo.cache({ ...newCanvas('batch-count-reset'), nodes: [node] });
    renderWithBackend(<App />, { route: '/canvas/batch-count-reset', adapter });
    const card = within(await screen.findByTestId('canvas-node-image'));
    await userEvent.click(card.getByText('图片', { selector: 'strong' }));
    fireEvent.change(card.getByRole('slider', { name: '生成数量' }), { target: { value: '4' } });
    expect(card.getByRole('button', { name: '生成 (4)', exact: true })).toBeEnabled();
    await userEvent.click(card.getByRole('button', { name: '批量', exact: true }));
    expect(card.getByRole('slider', { name: '每图生成数量' })).toHaveValue('1');
    expect(card.getByText('每图 ×1')).toBeInTheDocument();
    await userEvent.click(card.getByRole('button', { name: '批量生成 (2)', exact: true }));
    await waitFor(() => expect(repo.cached('batch-count-reset')?.canvas.nodes.filter(n => n.jobId)).toHaveLength(2));
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('persists the batch layout, each eight submissions, and the final remainder', async () => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const id = 'batch-save-checkpoints';
    const hub = routeNode(newSmartNode({ x: 0, y: 0 }), {
      batchEnabled: true, batchAssetIds: Array.from({ length: 17 }, (_, i) => `asset_${i + 1}`), prompt: '批量续拍',
    }, mockCanvasModels);
    const repo = new CanvasRepository(false);
    repo.cache({ ...newCanvas(id), nodes: [hub] });
    renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-video'));
    const save = vi.spyOn(CanvasRepository.prototype, 'save');
    await userEvent.click(screen.getByRole('button', { name: '批量生成 (17)' }));
    await waitFor(() => expect(repo.cached(id)?.canvas.nodes.filter(n => n.jobId)).toHaveLength(17));
    expect(submit).toHaveBeenCalledTimes(17);
    const snapshots = save.mock.calls.map(([doc]) => doc.nodes);
    expect(snapshots.map(nodes => nodes.filter(n => n.jobId).length)).toEqual([0, 8, 16, 17]);
    expect(snapshots[0].filter(n => n.status === 'submitting')).toHaveLength(17);
  });

  it('culls offscreen cards and edges while preserving selected and active cards', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600);
    const id = 'canvas-viewport-culling';
    const node = (name: string, x: number, status?: CanvasNode['status']): CanvasNode =>
      ({ ...newNode('image', { x, y: 0 }), id: name, status });
    const near = node('near', 0), buffered = node('buffered', 1400), distant = node('distant', 4000);
    const other = node('other', 4600), running = node('running', 9000, 'running');
    const waiting = node('waiting', 9500, 'waiting_prev');
    const doc = {
      ...newCanvas(id), viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [near, buffered, distant, other, running, waiting, ...Array.from({ length: 26 }, (_, i) => node(`offscreen-${i}`, 10000 + i * 400))],
      edges: [[near, distant], [distant, other], [distant, running]].map(([source, target], i) =>
        ({ id: `cull-edge-${i}`, sourceId: source.id, targetId: target.id, kind: 'derive' as const })),
    };
    new CanvasRepository(false).cache(doc);
    const { container } = renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    const card = (id: string) => container.querySelector(`[data-node-id="${id}"]`);
    await waitFor(() => expect(screen.getAllByTestId('canvas-node-image')).toHaveLength(4));
    expect(card('distant')).toBeNull();
    expect(card('running')).toBeInTheDocument();
    expect(card('waiting')).toBeInTheDocument();
    expect(screen.getAllByTestId('edge-idle')).toHaveLength(1);
    expect(screen.getByTestId('edge-running')).toBeInTheDocument();

    await userEvent.click(card('buffered')!);
    const stage = screen.getByTestId('canvas-stage');
    fireEvent.wheel(stage, { deltaY: -1000, clientX: 0, clientY: 0 });
    expect(card('buffered')).toHaveClass('is-selected');
    const pointer = { pointerId: 51, button: 0, clientY: 0 };
    fireEvent.pointerDown(stage, { ...pointer, clientX: 0 });
    fireEvent.pointerMove(stage, { ...pointer, clientX: -8000 });
    fireEvent.pointerUp(stage, { ...pointer, clientX: -8000 });
    expect(card('buffered')).toBeNull();
    expect(card('distant')).toBeInTheDocument();
    expect(screen.getAllByTestId('edge-idle')).toHaveLength(2);
  });

  it('prunes a selected queued node and its edge directly from the cancellation response', async () => {
    const { adapter, jobs } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    const parent = { ...newNode('image', { x: 0, y: 0 }, 'asset_1'), batchAssetIds: ['asset_1'] };
    const child = { ...newNode('video', { x: 500, y: 0 }, 'asset_1'), jobId: 'queued', status: 'queued' as const };
    const job = queuedVideo(child.jobId);
    jobs.push(job);
    // The list still reports queued, so cleanup must use the successful cancel response.
    vi.mocked(adapter.listJobs).mockResolvedValue([{ ...job }]);
    repo.cache({ ...newCanvas('cancel-node'), nodes: [parent, child], edges: [{ id: 'wire', sourceId: parent.id, targetId: child.id, kind: 'derive' }] });
    renderWithBackend(<App />, { route: '/canvas/cancel-node', adapter });
    const card = await screen.findByTestId('canvas-node-video');
    await userEvent.click(card);
    expect(card).toHaveClass('is-selected');
    expect(screen.getByTestId('edge-queued')).toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: '取消', exact: true }));

    await waitFor(() => expect(card).not.toBeInTheDocument());
    expect(screen.queryByTestId('edge-queued')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '节点操作' })).not.toBeInTheDocument();
    expect(screen.getByTestId('canvas-node-image')).toBeInTheDocument();
    expect(adapter.cancelJob).toHaveBeenCalledWith(child.jobId);
    await waitFor(() => expect(repo.cached('cancel-node')?.canvas).toMatchObject({ nodes: [parent], edges: [] }));
  });
  it.each(['failed request', 'completed job'] as const)('keeps the node and its edge after cancellation returns a %s', async outcome => {
    const { adapter, jobs } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    const parent = { ...newNode('image', { x: 0, y: 0 }), assetId: 'asset_1' };
    const child = { ...newNode('video', { x: 500, y: 0 }), jobId: 'queued', status: 'queued' as const };
    const edge = { id: 'wire', sourceId: parent.id, targetId: child.id, kind: 'derive' as const };
    jobs.push(queuedVideo(child.jobId));
    if (outcome === 'failed request') vi.mocked(adapter.cancelJob).mockRejectedValueOnce(new Error('取消接口不可用'));
    else vi.mocked(adapter.cancelJob).mockImplementationOnce(async () => {
      jobs[0] = { ...jobs[0], status: 'completed', output_asset_ids: ['asset_2'] };
      return jobs[0];
    });
    repo.cache({ ...newCanvas('cancel-race'), nodes: [parent, child], edges: [edge] });
    renderWithBackend(<App />, { route: '/canvas/cancel-race', adapter });
    const card = await screen.findByTestId('canvas-node-video');
    await userEvent.click(card);
    await userEvent.click(within(card).getByRole('button', { name: '取消', exact: true }));

    if (outcome === 'failed request') {
      expect(await screen.findByRole('alert')).toHaveTextContent('取消接口不可用');
      expect(screen.getByTestId('edge-queued')).toBeInTheDocument();
    } else {
      expect(await screen.findByTestId('edge-done')).toBeInTheDocument();
      await waitFor(() => expect(repo.cached('cancel-race')?.canvas.nodes[1]).toMatchObject({ id: child.id, assetId: 'asset_2', status: 'completed' }));
    }
    expect(card).toBeInTheDocument();
    expect(repo.cached('cancel-race')?.canvas.edges).toEqual([edge]);
  });
  it('prunes a node when the job list reports external cancellation and keeps both kinds of existing output', async () => {
    const { adapter, jobs } = fixture(); disposables.push(adapter);
    const publish = observeJobUpdates(adapter);
    const repo = new CanvasRepository(false);
    const parent = { ...newNode('image', { x: 0, y: 0 }), assetId: 'asset_1' };
    const [abandoned, localOutput, remoteOutput] = ['abandoned', 'local-output', 'remote-output'].map((jobId, i) => ({
      ...newNode('video', { x: 500, y: 300 * i }), jobId, status: 'queued' as const, assetId: i === 1 ? 'asset_2' : undefined,
    }));
    const children = [abandoned, localOutput, remoteOutput];
    const edges = children.map(n => ({ id: n.jobId, sourceId: parent.id, targetId: n.id, kind: 'derive' as const }));
    jobs.push(...children.map(n => queuedVideo(n.jobId)));
    repo.cache({ ...newCanvas('external-cancel'), nodes: [parent, ...children], edges });
    renderWithBackend(<App />, { route: '/canvas/external-cancel', adapter });
    const [first] = await screen.findAllByTestId('canvas-node-video');
    await userEvent.click(first);
    expect(first).toHaveClass('is-selected');
    expect(screen.getAllByTestId('edge-queued')).toHaveLength(3);

    await act(async () => {
      jobs.forEach((job, i) => { jobs[i] = { ...job, status: 'cancelled', output_asset_ids: i === 2 ? ['asset_3'] : [] }; });
      publish(jobs[0]);
    });

    await waitFor(() => expect(first).not.toBeInTheDocument());
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(2);
    expect(screen.queryByRole('navigation', { name: '节点操作' })).not.toBeInTheDocument();
    expect(screen.getAllByTestId('edge-cancelled')).toHaveLength(2);
    expect(adapter.cancelJob).not.toHaveBeenCalled();
    await waitFor(() => expect(repo.cached('external-cancel')?.canvas).toMatchObject({
      nodes: [{ id: parent.id, assetId: 'asset_1' }, { id: localOutput.id, assetId: 'asset_2' }, { id: remoteOutput.id, assetId: 'asset_3' }], edges: edges.slice(1),
    }));
  });
  it('asset deletion prunes a mounted canvas and current canvas deletion navigates to the portal', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    const image = { ...newNode('image', { x: 0, y: 0 }), assetId: 'asset_1' };
    const hub = { ...newNode('batch_hub', { x: 500, y: 0 }), batchAssetIds: ['asset_1','asset_2'], sourceAssetId: 'asset_1' };
    repo.cache({ ...newCanvas('delete-current'), nodes: [image, hub], edges: [{ id: 'wire', sourceId: image.id, targetId: hub.id, kind: 'derive' }] });
    renderWithBackend(<App />, { route: '/canvas/delete-current', adapter });
    await screen.findByTestId('canvas-node-image');
    act(() => notifyAssetDeleted({ asset_id: 'asset_1', pruned_canvas_ids: ['another-canvas'] }));
    expect(screen.queryByTestId('canvas-node-image')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('canvas-node-batch_hub')).queryByAltText('输入 #2')).not.toBeInTheDocument();
    expect(document.querySelector('.canvas-edge')).not.toBeInTheDocument();
    await act(async () => { await repo.delete('delete-current'); });
    expect(await screen.findByTestId('creator-page')).toBeInTheDocument();
    expect(screen.queryByTestId('infinite-canvas')).not.toBeInTheDocument();
    expect(repo.cached('delete-current')).toBeNull();
  });
  it('double-click directly selects one unified video node at the world coordinate with one upload action', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    new CanvasRepository(false).cache({ ...newCanvas('quick'), viewport: { x: 40, y: 60, zoom: .5 } });
    renderWithBackend(<App />, { route: '/canvas/quick', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    expect(screen.getByRole('button', { name: '整理布局' })).toBeDisabled();
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 240, clientY: 160 });
    const node = screen.getByTestId('canvas-node-video');
    expect(node).toHaveStyle({ left: '400px', top: '200px' });
    expect(node).toHaveClass('is-selected');
    expect(screen.getAllByLabelText('上传图片')).toHaveLength(1);
    expect(within(node).getByLabelText('上传图片')).toBeInTheDocument();
    expect(within(node).getByRole('button', { name: '从资产库选' })).toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '添加节点' })).not.toBeInTheDocument();
  });
  it.each(['wan22_ti2v_5b', 'minimax_h3_standard'])('silently migrates saved video nodes using %s', async modelId => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    const id = 'legacy-' + modelId;
    const node = { ...newNode('video', { x: 0, y: 0 }), modelId, prompt: '历史镜头', duration: 7 };
    repo.cache({ ...newCanvas(id), nodes: [node] });
    renderWithBackend(<App />, { route: '/canvas/' + id, adapter });
    const card = within(await screen.findByTestId('canvas-node-video'));
    await userEvent.click(card.getByText('视频', { selector: 'strong' }));
    expect(card.queryByLabelText('模型')).toBeNull();
    expect(card.getByRole('button', { name: '参数' })).toHaveTextContent('3:4 · 360P · 7s');
    expect(card.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
    await waitFor(() => expect(repo.cached(id)?.canvas.nodes[0].modelId).toBe('wan22_cinema_i2v'));
    await userEvent.click(card.getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      model_id: 'wan22_cinema_i2v', duration_sec: 7,
    })));
  });

  it('iPad double-tap creates once; native dblclick is deduplicated and pinch, drag, hold and cancellation do not create', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    renderWithBackend(<App />, { route: '/canvas/taps', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    const stage = screen.getByTestId('canvas-stage');
    const tap = (id: number, x: number, y = 50) => {
      fireEvent.pointerDown(stage, { pointerId: id, pointerType: 'touch', button: 0, clientX: x, clientY: y });
      fireEvent.pointerUp(stage, { pointerId: id, pointerType: 'touch', button: 0, clientX: x, clientY: y });
    };
    tap(1, 60); tap(2, 66);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1);
    expect(screen.getByLabelText('上传图片')).toBeInTheDocument();
    fireEvent.doubleClick(stage, { clientX: 66, clientY: 50 });
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1);
    fireEvent.pointerDown(stage, { pointerId: 3, clientX: 100, clientY: 300 });
    fireEvent.pointerDown(stage, { pointerId: 4, clientX: 150, clientY: 300 });
    fireEvent.pointerUp(stage, { pointerId: 4, clientX: 150, clientY: 300 });
    fireEvent.pointerUp(stage, { pointerId: 3, clientX: 100, clientY: 300 });
    tap(5, 100, 300);
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1);
    fireEvent.pointerDown(stage, { pointerId: 6, clientX: 100, clientY: 300 });
    fireEvent.pointerMove(stage, { pointerId: 6, clientX: 130, clientY: 300 });
    fireEvent.pointerMove(stage, { pointerId: 6, clientX: 100, clientY: 300 });
    fireEvent.pointerUp(stage, { pointerId: 6, clientX: 100, clientY: 300 });
    tap(7, 100, 300);
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1);
    fireEvent.pointerDown(stage, { pointerId: 8, clientX: 100, clientY: 300 });
    fireEvent.pointerCancel(stage, { pointerId: 8, clientX: 100, clientY: 300 });
    tap(9, 100, 300);
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1);
    const now = vi.spyOn(performance, 'now'); now.mockReturnValue(1000);
    fireEvent.pointerDown(stage, { pointerId: 10, clientX: 100, clientY: 300 });
    now.mockReturnValue(1400);
    fireEvent.pointerUp(stage, { pointerId: 10, clientX: 100, clientY: 300 });
    tap(11, 100, 300);
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1);
  });

  it.each([
    ['video', 0, false, 'generate_video', 'wan22_cinema_i2v'],
    ['video', 1, false, 'generate_video', 'wan22_cinema_i2v'],
    ['image', 0, false, 'generate_image', 'qwen21_stock_t2i'],
    ['image', 1, false, 'edit_image', 'qwen21_stock_edit'],
    ['image', 2, false, 'generate_image', 'qwen21_stock_t2i'],
    ['video', 2, true, 'generate_video', 'wan22_cinema_i2v'],
    ['image', 2, true, 'edit_image', 'qwen21_stock_edit'],
    ['image', 1, true, 'edit_image', 'qwen21_stock_edit'],
  ] as const)('smart routing %s with %i references, batch=%s submits %s via %s', async (mode, refs, batch, type, model) => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    renderWithBackend(<App />, { route: '/canvas/smart-route', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 300, clientY: 200 });
    const node = screen.getByTestId('canvas-node-video');
    if (refs) {
      await userEvent.upload(within(node).getByLabelText('上传图片'), Array.from({ length: refs }, (_, i) => new File(['img'], `${i}.png`, { type: 'image/png' })));
      await waitFor(() => expect(within(node).getByLabelText('派生下游节点')).toBeEnabled());
      expect(submit).not.toHaveBeenCalled();
      if (refs === 1) expect(within(node).getByRole('img', { name: '图片 1' })).toHaveAttribute('src', 'data:image/png;base64,1');
    }
    if (mode === 'image') await userEvent.click(within(node).getByRole('button', { name: '图片', exact: true }));
    if (batch) await userEvent.click(within(node).getByRole('button', { name: '批量', exact: true }));
    if (mode === 'video') {
      expect(within(node).queryByLabelText('模型')).toBeNull();
      const fast = within(node).getByRole('button', { name: '快速模式' });
      expect(fast).toHaveAttribute('aria-pressed', 'false');
      expect(fast.querySelector('svg')).toBeInTheDocument();
      expect(fast).toHaveTextContent(/^$/);
    } else {
      expect(node.querySelector('.canvas-dock-bar select')).toBeNull();
      await expectCanvasModel(node, model);
    }
    await userEvent.type(within(node).getByLabelText('提示词'), '暖光房间的人物转身');
    await userEvent.click(within(node).getByRole('button', { name: batch ? `批量生成 (${refs})` : '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(batch ? refs : 1));
    expect(submit.mock.calls.every(([tool, input]) => tool === type && input.model_id === model)).toBe(true);
    if (batch) {
      expect(document.querySelectorAll('.canvas-edge')).toHaveLength(refs);
      expect(submit.mock.calls.map(([, input]) => (input as any).source_asset_id)).toEqual(Array.from({ length: refs }, (_, i) => `asset_${i + 1}`));
    } else if (refs >= 2 && mode === 'image') expect(submit.mock.calls[0][1]).toMatchObject({ reference_asset_ids: ['asset_1', 'asset_2'] });
    else if (refs) expect(submit.mock.calls[0][1]).toMatchObject({ source_asset_id: 'asset_1' });
    else if (mode === 'video') expect(submit.mock.calls[0][1]).toMatchObject({ source_asset_id: '' });
  });
  it('uploaded start derives an image/video wire and manual models persist until inputs or mode change', async () => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    renderWithBackend(<App />, { route: '/canvas/smart-inputs', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'));
    const node = screen.getByTestId('canvas-node-video');
    fireEvent.drop(node, { dataTransfer: { files: [1, 2].map(i => new File(['img'], `${i}.png`, { type: 'image/png' })) } });
    await waitFor(() => expect(within(node).getAllByAltText(/输入 #/)).toHaveLength(2));
    expect(within(node).queryByText(/使用第 1 张图作为首帧/)).toBeNull();
    await userEvent.click(within(node).getByRole('button', { name: '图片', exact: true }));
    const panel = await openCanvasParameters(node);
    const folder = within(panel).getByTestId('canvas-model-folder-toggle');
    expect(folder).toHaveAttribute('aria-expanded', 'false');
    expect(within(panel).queryByTestId('canvas-model-folder-list')).toBeNull();
    await userEvent.click(folder);
    let list = within(panel).getByTestId('canvas-model-folder-list');
    expect(within(list).getAllByRole('button')[0]).toHaveTextContent('Qwen Image 2.1 · 原版');
    expect(within(list).queryByRole('button', { name: /Krea/ })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    const reopened = await openCanvasParameters(node);
    const reopenedFolder = within(reopened).getByTestId('canvas-model-folder-toggle');
    expect(reopenedFolder).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(reopenedFolder);
    list = within(reopened).getByTestId('canvas-model-folder-list');
    await userEvent.click(within(list).getByRole('button', { name: modelById('qwen21_stock_t2i').label }));
    expect(reopenedFolder).toHaveAttribute('aria-expanded', 'false');
    await userEvent.keyboard('{Escape}');
    await userEvent.type(within(node).getByLabelText('提示词'), '融合');
    fireEvent.change(within(node).getByRole('slider', { name: '生成数量' }), { target: { value: '2' } });
    await expectCanvasModel(node, 'qwen21_stock_t2i');
    await userEvent.click(within(node).getByLabelText('移除输入 2'));
    await expectCanvasModel(node, 'qwen21_stock_edit');
    fireEvent.click(within(node).getByLabelText('派生下游节点'), { detail: 0 });
    expect(screen.getByRole('button', { name: '图生视频' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '改图 / 生图', exact: true }));
    expect(submit).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.canvas-edge')).toHaveLength(1);
    const child = screen.getAllByTestId('canvas-node-image')[1];
    expect(within(child).getByLabelText('提示词')).toHaveValue('融合');
    expect(within(child).getByRole('slider', { name: /生成数量/ })).toHaveValue('2');
    await expectCanvasModel(child, 'qwen21_stock_edit');
  });
  it('real gateway adapters preserve all multi-reference asset IDs and forward the planning contract', async () => {
    const gateway = new AgentGatewayAdapter();
    const request = vi.spyOn(gateway, 'fetchJson').mockResolvedValue({ ok: true, mode: 'llm', prompts: ['one', 'two', 'three'] });
    const backend = new AgentGatewayBackendAdapter(gateway);
    const plan = { prompt: 'one then two then three', segments: 3, segment_duration_sec: 5 };
    expect(await backend.planVideoChainPrompts(plan)).toMatchObject({ mode: 'llm', prompts: ['one', 'two', 'three'] });
    expect(request).toHaveBeenCalledWith('/api/video-chain/plan-prompts', expect.objectContaining({ method: 'POST', body: JSON.stringify(plan) }));
    vi.spyOn(gateway, 'ensureSession').mockResolvedValue({ workspace: { workspace_id: 'work' }, conversation: { conversation_id: 'conversation' } } as any);
    vi.spyOn(gateway, 'connect').mockImplementation(() => {});
    vi.spyOn(gateway, 'getJob').mockResolvedValue({ job_id: 'multi', tool: 'generate_image', state: 'queued', output_asset_ids: [] } as any);
    const submit = vi.spyOn(gateway, 'submitManualJob').mockResolvedValue({ job_id: 'multi' } as any);
    await backend.submitJob('generate_image', { prompt: '融合', model_id: 'qwen21_stock_t2i', aspect_ratio: '3:4', quality: 'standard', count: 1, reference_asset_ids: ['asset_1', 'asset_2', 'asset_3'] });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ tool: 'generate_image', input: expect.objectContaining({ reference_asset_ids: ['asset_1', 'asset_2', 'asset_3'] }) }));
    const directive = { id: 'video-style', name: 'camera', scope: 'video' as const, apply_mode: 'append' as const, prompt: 'camera move' };
    await backend.submitJob('generate_video', { prompt: 'camera move', user_prompt: '', style_snapshot: directive, model_id: 'wan22_cinema_i2v', source_asset_id: '', aspect_ratio: '3:4', quality: 'fast' });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ tool: 'generate_video', input: expect.objectContaining({ prompt: 'camera move', user_prompt: '', style_snapshot: directive }) }));
  });
  it('canvas image uses the existing LoRA catalog and style packs, persists selection and submits origin and prompt snapshots', async () => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const style = { id: 'style-existing', name: '已有银盐画风', prompt: 'silver grain', scope: 'image' as const, apply_mode: 'append' as const, active: false };
    vi.spyOn(adapter, 'listPromptPresets').mockResolvedValue([style]);
    vi.spyOn(adapter, 'listKreaLoras').mockResolvedValue([{ id: 'existing-lora', display_name: '已有 LoRA', available: true, compatible_models: ['qwen21_stock_t2i'], compatibility_status: { qwen21_stock_t2i: 'PASS' }, default_strength: .7, min_strength: 0, max_strength: 1, strength_step: .05, category: 'Style' } as any]);
    renderWithBackend(<App />, { route: '/canvas/styles', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 300, clientY: 200 });
    await userEvent.click(screen.getByRole('button', { name: '图片', exact: true }));
    const node = screen.getByTestId('canvas-node-image');
    await userEvent.click(within(node).getByTestId('canvas-directive-btn'));
    await userEvent.click(await screen.findByRole('button', { name: style.name }));
    await userEvent.click(within(node).getByRole('button', { name: '参数', exact: true }));
    expect(screen.queryByLabelText('画风包')).toBeNull();
    await userEvent.click(screen.getByLabelText('启用 LoRA'));
    await userEvent.selectOptions(screen.getByLabelText('选择 LoRA'), 'existing-lora');
    await userEvent.keyboard('{Escape}');
    await userEvent.type(within(node).getByLabelText('提示词'), '雨夜');
    await userEvent.click(within(node).getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_image', expect.objectContaining({ source_surface: 'canvas', canvas_id: 'styles', canvas_title: '未命名画布', user_prompt: '雨夜', prompt: 'silver grain\n雨夜', style_snapshot: style, loras: [{ id: 'existing-lora', strength: .7 }] })));
    await waitFor(() => expect(new CanvasRepository(false).cached('styles')?.canvas.nodes[0].loras).toEqual([{ id: 'existing-lora', strength: .7 }]));
    expect(new CanvasRepository(false).cached('styles')?.canvas.nodes[0].stylePack?.name).toBe(style.name);
  });
  it('desktop canvas entry asks for a name and Escape cancels without saving', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    renderWithBackend(<DesktopSidebar activeNav="create" onNavChange={() => {}} onOpenPresets={() => {}} />, { route: '/work', adapter });
    await userEvent.click(screen.getByTestId('nav-canvas'));
    const dialog = screen.getByRole('dialog', { name: '新建画布项目' });
    expect(within(dialog).getByLabelText('项目名称')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(await new CanvasRepository(false).list()).toEqual([]);
  });
  it.each(['/canvas', '/canvas/my-ipad'])('renders plugin route %s with working canvas controls', async route => {
    const { adapter } = fixture(); disposables.push(adapter);
    renderWithBackend(<App />, { route, adapter });
    expect(await screen.findByTestId('infinite-canvas')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 300, clientY: 200 });
    await userEvent.click(screen.getByRole('button', { name: '图片', exact: true }));
    expect(screen.getAllByTestId('canvas-node-image')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '放大' }));
    expect(screen.getByRole('button', { name: '重置缩放' })).toHaveTextContent('120%');
  });
  it('mobile header opens the name dialog when there are no projects', async () => {
    setSavedViewMode('mobile');
    const { adapter } = fixture(); disposables.push(adapter);
    renderWithBackend(<App />, { route: '/work', adapter });
    await waitFor(() => expect(screen.getByTestId('mobile-nav-canvas')).toBeEnabled());
    await userEvent.click(screen.getByTestId('mobile-nav-canvas'));
    expect(screen.getByRole('dialog', { name: '新建画布项目' })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('项目名称'), '平板分镜');
    await userEvent.click(screen.getByRole('button', { name: '创建画布', exact: true }));
    expect(await screen.findByTestId('infinite-canvas')).toBeInTheDocument();
  });
  it('canvas rename and creation sync across mounted project lists; deletion is confirmed', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    repo.cache({ ...newCanvas('project_a'), title: '原始项目' });
    renderWithBackend(<><DesktopSidebar activeNav="create" onNavChange={() => {}} onOpenPresets={() => {}} /><App /></>, { route: '/canvas/project_a', adapter });
    const list = screen.getByTestId('canvas-projects');
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toHaveValue('原始项目'));
    await userEvent.clear(screen.getByLabelText('画布标题'));
    await userEvent.type(screen.getByLabelText('画布标题'), '新版分镜');
    expect(await within(list).findByRole('button', { name: '新版分镜', exact: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '切换画布' }));
    const popover = screen.getByLabelText('画布标题').closest('header')!.nextElementSibling as HTMLElement;
    await userEvent.click(within(popover).getByRole('button', { name: '＋ 新建画布项目' }));
    await userEvent.type(screen.getByLabelText('项目名称'), '第二个项目');
    await userEvent.keyboard('{Enter}');
    expect(await within(list).findByRole('button', { name: '第二个项目', exact: true })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toHaveValue('第二个项目'));
    await userEvent.click(within(list).getByRole('button', { name: '删除画布 新版分镜' }));
    expect(screen.getByRole('dialog', { name: '删除画布' })).toHaveTextContent('确定删除「新版分镜」吗？');
    expect(screen.getByTestId('confirm-dialog-confirm')).toHaveTextContent('删除');
    await userEvent.click(screen.getByTestId('confirm-dialog-cancel'));
    expect(within(list).getByRole('button', { name: '新版分镜', exact: true })).toBeInTheDocument();
    await userEvent.click(within(list).getByRole('button', { name: '删除画布 新版分镜' }));
    await userEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(within(list).queryByRole('button', { name: '新版分镜', exact: true })).not.toBeInTheDocument());
    expect(repo.cached('project_a')).toBeNull();
  });
  it('mobile project picker lists independent saved projects before opening a specific one', async () => {
    setSavedViewMode('mobile');
    const { adapter } = fixture(); disposables.push(adapter);
    new CanvasRepository(false).cache({ ...newCanvas('ipad_project'), title: '平板已有项目' });
    renderWithBackend(<App />, { route: '/work', adapter });
    await waitFor(() => expect(screen.getByTestId('mobile-nav-canvas')).toBeEnabled());
    await userEvent.click(screen.getByTestId('mobile-nav-canvas'));
    const list = await screen.findByTestId('canvas-projects');
    expect(within(list).getAllByRole('button', { name: /新建画布项目/ })).toHaveLength(1);
    expect(within(list).getByRole('button', { name: '＋ 新建画布项目' })).toBeInTheDocument();
    await userEvent.click(within(list).getByRole('button', { name: /平板已有项目/ }));
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toHaveValue('平板已有项目'));
  });
  it.each(['video', 'edit'] as const)('uploads N images + one instruction and fans out N real batch %s requests', async mode => {
    const { adapter, submit, jobs } = fixture(); disposables.push(adapter);
    vi.spyOn(adapter, 'listKreaLoras').mockResolvedValue([{ id: 'ink_wash_style', display_name: 'Ink Wash Style', available: true, compatible_models: ['qwen21_stock_t2i', 'qwen21_stock_edit'], compatibility_status: { qwen21_stock_t2i: 'PASS', qwen21_stock_edit: 'PASS' }, default_strength: .8, min_strength: .5, max_strength: 1.2, strength_step: .05, category: '自定义' } as any]);
    renderWithBackend(<App />, { route: '/canvas', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 300, clientY: 200 });
    // Unified node is created directly; enable batch after importing references.
    const hub = screen.getByTestId('canvas-node-video');
    expect(within(hub).getByRole('button', { name: '批量', exact: true })).toBeDisabled();
    await userEvent.upload(within(hub).getByLabelText('上传图片'), [1, 2, 3].map(i => new File([`image ${i}`], `${i}.png`, { type: 'image/png' })));
    await waitFor(() => expect(within(hub).getAllByAltText(/输入 #/)).toHaveLength(3));
    await userEvent.click(within(hub).getByRole('button', { name: '批量', exact: true }));
    if (mode === 'edit') {
      await userEvent.click(within(hub).getByRole('button', { name: '图片', exact: true }));
      await userEvent.click(within(hub).getByRole('button', { name: '参数', exact: true }));
      const parameters = screen.getByRole('dialog', { name: '节点参数' });
      const toggle = within(parameters).getByLabelText('启用 LoRA');
      await waitFor(() => expect(toggle).toBeEnabled());
      expect(toggle).not.toBeChecked();
      await userEvent.click(toggle);
      expect(toggle).toBeChecked();
      expect(within(parameters).getByLabelText('选择 LoRA')).toHaveValue('ink_wash_style');
      await userEvent.keyboard('{Escape}');
      expect(within(hub).getByRole('button', { name: '参数', exact: true })).toHaveTextContent('3:4 · LoRA');
      await userEvent.click(within(hub).getByRole('button', { name: '视频', exact: true }));
      await userEvent.click(within(hub).getByRole('button', { name: '图片', exact: true }));
      expect(within(hub).getByRole('button', { name: '参数', exact: true })).toHaveTextContent('3:4 · LoRA');
    }
    await waitFor(() => expect(within(hub).getAllByAltText(/输入 #/)).toHaveLength(3));
    await userEvent.type(within(hub).getByLabelText('提示词'), '镜头缓缓推进');
    await userEvent.click(within(hub).getByRole('button', { name: '批量生成 (3)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    expect(screen.getAllByTestId(`canvas-node-${mode === 'video' ? 'video' : 'image'}`)).toHaveLength(4);
    expect(screen.getAllByTestId('edge-queued')).toHaveLength(3);
    expect(jobs.map(j => (j.input as { source_asset_id: string }).source_asset_id)).toEqual(['asset_1', 'asset_2', 'asset_3']);
    expect(jobs.every(j => j.type === (mode === 'video' ? 'generate_video' : 'edit_image') && j.input.prompt === '镜头缓缓推进')).toBe(true);
    if (mode === 'video') expect(jobs[0].input).toMatchObject({ quality: 'standard', resolution: '360p', duration_sec: 5, aspect_ratio: '3:4' });
    else expect(jobs[0].input).toMatchObject({ edit_mode: 'full', model_id: 'qwen21_stock_edit' });
    if (mode === 'edit') {
      expect(jobs.every(j => JSON.stringify((j.input as any).loras) === JSON.stringify([{ id: 'ink_wash_style', strength: .8 }]))).toBe(true);
      await waitFor(() => {
        const saved = new CanvasRepository(false).cached(jobs[0].input.canvas_id!)?.canvas;
        expect(saved?.nodes.filter(n => n.type === 'image')).toHaveLength(4);
        expect(saved?.nodes.every(n => n.loras?.[0]?.id === 'ink_wash_style')).toBe(true);
      });
    }
    await waitFor(() => expect(within(hub).getByRole('status')).toHaveTextContent('已完成 0/3 · 3 排队中'));
    await userEvent.click(within(hub).getByRole('button', { name: '取消剩余排队' }));
    await waitFor(() => expect(adapter.cancelJob).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getAllByTestId(`canvas-node-${mode === 'video' ? 'video' : 'image'}`)).toEqual([hub]));
    expect(screen.queryByTestId('edge-queued')).not.toBeInTheDocument();
    expect(screen.queryByTestId('edge-cancelled')).not.toBeInTheDocument();
  });
  it('asset library supports multiple existing images and drop accepts multiple local files', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    renderWithBackend(<App />, { route: '/canvas', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 300, clientY: 200 });
    // Unified node is created directly; enable batch after importing references.
    const hub = screen.getByTestId('canvas-node-video');
    await userEvent.click(within(hub).getByRole('button', { name: '从资产库选' }));
    const modal = await screen.findByRole('dialog', { name: '资产库多选' });
    await userEvent.click(within(modal).getByRole('button', { name: '选择 图片 1' }));
    await userEvent.click(within(modal).getByRole('button', { name: '选择 图片 2' }));
    await userEvent.click(within(modal).getByRole('button', { name: '导入 (2)' }));
    expect(within(hub).getAllByAltText(/输入 #/)).toHaveLength(2);
    fireEvent.drop(hub, { dataTransfer: { files: [new File(['x'], 'x.png', { type: 'image/png' }), new File(['y'], 'y.png', { type: 'image/png' })] } });
    await waitFor(() => expect(within(hub).getAllByAltText(/输入 #/)).toHaveLength(4));
    await userEvent.click(within(hub).getByRole('button', { name: '移除输入 1' }));
    expect(within(hub).getAllByAltText(/输入 #/)).toHaveLength(3);
  });
  it('cancel during sequential submission cancels the in-flight response and never submits remaining children', async () => {
    const { adapter, jobs, submit } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    const hub = { ...newNode('batch_hub', { x: 0, y: 0 }, 'asset_1'), prompt: 'move', batchAssetIds: ['asset_1', 'asset_2', 'asset_3'] };
    repo.cache({ ...newCanvas('default'), nodes: [hub] });
    let resolve!: (job: Job) => void;
    submit.mockImplementationOnce(() => new Promise<Job>(r => { resolve = r; }));
    renderWithBackend(<App />, { route: '/canvas', adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-batch_hub'));
    await userEvent.click(screen.getByRole('button', { name: '批量生成 (3)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(3);
    await userEvent.click(screen.getByRole('button', { name: '取消剩余排队' }));
    expect(screen.queryByTestId('canvas-node-video')).not.toBeInTheDocument();
    await waitFor(() => expect(repo.cached('default')?.canvas).toMatchObject({ nodes: [hub], edges: [] }));
    const lateJob = queuedVideo('late_job');
    jobs.push(lateJob);
    await act(async () => { resolve(lateJob); });
    await waitFor(() => expect(adapter.cancelJob).toHaveBeenCalledWith('late_job'));
    expect(lateJob.status).toBe('cancelled');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('canvas-node-batch_hub')).toBeInTheDocument();
    expect(screen.queryByTestId('canvas-node-video')).not.toBeInTheDocument();
    expect(repo.cached('default')?.canvas).toMatchObject({ nodes: [hub], edges: [] });
  });
  it('restores nodes, viewport and live jobs after reload', async () => {
    const { adapter, jobs } = fixture(); disposables.push(adapter);
    const node = { ...newNode('video', { x: 24, y: 36 }, 'asset_1'), status: 'queued' as const, jobId: 'restored_job' };
    jobs.push({ job_id: 'restored_job', status: 'running', type: 'generate_video', input: { prompt: 'run' } as JobInput, progress: 25, output_asset_ids: [], created_at: '', updated_at: '' });
    const canvas = { ...newCanvas('restored'), viewport: { x: 42, y: 56, zoom: .75 }, nodes: [node] };
    new CanvasRepository(false).cache(canvas);
    renderWithBackend(<App />, { route: '/canvas/restored', adapter });
    expect(await screen.findByTestId('canvas-node-video')).toHaveClass('is-busy');
    expect(screen.getByRole('button', { name: '重置缩放' })).toHaveTextContent('75%');
    await waitFor(() => expect(JSON.parse(localStorage.getItem('stagedesk_canvas_v1:restored')!).canvas.nodes[0].status).toBe('running'));
  });
  it('tracks two touch pointers under the global page-zoom blocker and returns cleanly to one-finger pan', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    const removeBlocker = installPinchZoomBlock();
    try {
      renderWithBackend(<App />, { route: '/canvas', adapter });
      await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
      const stage = screen.getByTestId('canvas-stage');
      fireEvent.pointerDown(stage, { pointerId: 11, pointerType: 'touch', clientX: 100, clientY: 200 });
      fireEvent.pointerDown(stage, { pointerId: 12, pointerType: 'touch', clientX: 200, clientY: 200 });
      fireEvent.pointerMove(stage, { pointerId: 12, pointerType: 'touch', clientX: 300, clientY: 220 });
      expect(screen.getByRole('button', { name: '重置缩放' })).toHaveTextContent('200%');
      fireEvent.pointerUp(stage, { pointerId: 12, clientX: 300, clientY: 220 });
      fireEvent.pointerMove(stage, { pointerId: 11, clientX: 140, clientY: 240 });
      fireEvent.pointerUp(stage, { pointerId: 11, clientX: 140, clientY: 240 });
      await waitFor(() => expect(JSON.parse(localStorage.getItem('stagedesk_canvas_v1:default')!).canvas.viewport.zoom).toBe(2));
      expect(JSON.parse(localStorage.getItem('stagedesk_canvas_v1:default')!).canvas.viewport.x).toBeGreaterThan(0);
    } finally { removeBlocker(); }
  });
  it('drags nodes in world coordinates and supports keyboard derivation into a source-bound real request', async () => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const source = { ...newNode('image', { x: 0, y: 0 }), assetId: 'asset_1' };
    new CanvasRepository(false).cache({ ...newCanvas('default'), viewport: { x: 0, y: 0, zoom: .5 }, nodes: [source] });
    renderWithBackend(<App />, { route: '/canvas', adapter });
    const node = await screen.findByTestId('canvas-node-image');
    const header = node.querySelector('header')!;
    fireEvent.pointerDown(header, { pointerId: 1, clientX: 50, clientY: 40 });
    fireEvent.pointerMove(screen.getByTestId('canvas-stage'), { pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerUp(screen.getByTestId('canvas-stage'), { pointerId: 1, clientX: 100, clientY: 60 });
    expect(node).toHaveStyle({ left: '100px', top: '40px' });
    const port = within(node).getByRole('button', { name: '派生下游节点' });
    await waitFor(() => expect(port).toBeEnabled());
    fireEvent.click(port, { detail: 0 });
    await userEvent.click(screen.getByRole('button', { name: '图生视频' }));
    const child = screen.getByTestId('canvas-node-video');
    await userEvent.type(within(child).getByLabelText('提示词'), '流动的光');
    await userEvent.click(within(child).getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({ source_asset_id: 'asset_1', prompt: '流动的光' })));
    expect(screen.getByTestId('edge-queued')).toBeInTheDocument();
  });
  it('reads the actual /api/models catalog contract and saves a titled canvas through PUT', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    adapter.capabilities = { ...adapter.capabilities, real_jobs: true };
    const saved: CanvasDocument[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/models') return Response.json({ ok: true, catalog: [{ model_id: 'krea2_turbo', display_name: '真实目录 Krea', mode: 'image', available: true }] });
      if (path === '/api/generation-status') return Response.json({ ok: true, active: [], device: null });
      if (init?.method === 'PUT') { const canvas = JSON.parse(init.body as string); saved.push(canvas); return Response.json({ ok: true, canvas }); }
      if (path === '/api/canvases') return Response.json({ ok: true, canvases: [] });
      return Response.json({ message: 'not found' }, { status: 404 });
    });
    renderWithBackend(<App />, { route: '/canvas', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 300, clientY: 200 });
    await userEvent.click(screen.getByRole('button', { name: '图片', exact: true }));
    const panel = await openCanvasParameters(screen.getByTestId('canvas-node-image'));
    await userEvent.click(within(panel).getByTestId('canvas-model-folder-toggle'));
    expect(within(panel).getByRole('button', { name: '真实目录 Krea' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    const title = screen.getByLabelText('画布标题');
    await userEvent.clear(title); await userEvent.type(title, 'PC 与 iPad');
    await waitFor(() => expect(saved.at(-1)?.title).toBe('PC 与 iPad'), { timeout: 2000 });
    expect(screen.getByText('已同步')).toBeInTheDocument();
  });
});

describe('transmission edges and geometry', () => {
  it('prunes a complete cancelled branch and preserves outputs, batch parents, uploads and ancestors of live nodes', () => {
    const node = (id: string, patch: Partial<CanvasNode> = {}): CanvasNode => ({
      ...newNode('video', { x: 0, y: 0 }), id, status: 'cancelled', ...patch,
    });
    const completed = node('completed', { assetId: 'video_1', status: 'completed' });
    const hub = node('hub', { type: 'batch_hub' });
    const upload = node('upload', { type: 'image', smart: true, batchEnabled: false, batchAssetIds: ['uploaded'] });
    const waiting = node('waiting', { sourceAssetId: 'tail-frame', status: 'waiting_prev' });
    const merged = node('merged', { chainRole: 'merged' });
    const upstream = node('upstream');
    const middle = node('middle');
    const live = node('live', { status: 'queued' });
    const edges = [
      [completed, waiting], [waiting, merged], [hub, waiting],
      [upstream, middle], [middle, live], [hub, upload],
    ].map(([source, target], i) => ({ id: `edge_${i}`, sourceId: source.id, targetId: target.id, kind: 'derive' as const }));
    const nodes = [completed, hub, upload, waiting, merged, upstream, middle, live];
    const canvas = { ...newCanvas('prune-cancelled'), nodes, edges };
    const pruned = pruneCancelledNodes(canvas, new Set(nodes.filter(n => n !== live).map(n => n.id)));

    expect(pruned.nodes).toEqual([completed, hub, upload, upstream, middle, live]);
    expect(pruned.edges).toEqual(edges.slice(3));
    expect(canvas.nodes).toHaveLength(8);
    expect(canvas.edges).toHaveLength(6);
    expect(pruneCancelledNodes(pruned, [completed.id, hub.id, upload.id, upstream.id])).toBe(pruned);
  });
  it.each(['idle', 'queued', 'running', 'completed', 'failed', 'cancelled'] as const)('renders SVG effects only for running edges (%s)', status => {
    const a = newNode('image', { x: 10, y: 10 }), b = { ...newNode('video', { x: 600, y: 30 }), status };
    const document = { ...newCanvas('default'), nodes: [a, { ...b, status: status === 'idle' ? undefined : status }], edges: [{ id: 'test_edge', sourceId: a.id, targetId: b.id, kind: 'derive' as const }] };
    render(<CanvasEdgeLayer document={document} phases={{}} />);
    const edge = screen.getByTestId(`edge-${status === 'completed' ? 'done' : status}`);
    if (status === 'running') {
      expect(edge.querySelector('filter feGaussianBlur')).toBeInTheDocument();
      expect(edge.querySelector('mask animate')).toBeInTheDocument();
      expect(screen.getByTestId('transmission-layers')).toBeInTheDocument();
      expect(screen.getByTestId('transmission-layers').querySelectorAll('animateMotion')).toHaveLength(2);
      expect(screen.getByTestId('transmission-layers').querySelectorAll('.edge-aura')).toHaveLength(2);
    } else {
      expect(edge.querySelector('defs, filter, mask, animate, animateMotion')).toBeNull();
      expect(edge.children).toHaveLength(2);
      expect(edge.firstElementChild).toHaveClass('edge-track');
      expect(edge.lastElementChild).toHaveClass('edge-hit');
    }
  });
  it('flashes on running → completed transition then settles', async () => {
    const a = newNode('image', { x: 0, y: 0 }), b = { ...newNode('video', { x: 600, y: 0 }), status: 'running' as const };
    const document: CanvasDocument = { ...newCanvas('default'), nodes: [a, b], edges: [{ id: 'e', sourceId: a.id, targetId: b.id, kind: 'derive' }] };
    const view = render(<CanvasEdgeLayer document={document} />);
    view.rerender(<CanvasEdgeLayer document={{ ...document, nodes: [a, { ...b, status: 'completed' }] }} />);
    expect(screen.getByTestId('edge-done')).toHaveClass('completed-flash');
    expect(screen.getByTestId('edge-done').querySelector('.edge-flash')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('edge-done')).not.toHaveClass('completed-flash'), { timeout: 1500 });
    expect(screen.getByTestId('edge-done').querySelector('defs')).toBeNull();
  });
  it.each([[1, 1, 1], [2, 1, 2], [3, 2, 2], [4, 2, 2], [5, 3, 2], [6, 3, 2], [7, 3, 3], [9, 3, 3], [12, 4, 3], [16, 4, 4]])('lays out %i children in a compact %i by %i grid', (count, cols, rows) => {
    const hub = { ...newNode('batch_hub', { x: 0, y: 0 }), batchAssetIds: Array.from({ length: count }, (_, i) => `a${i}`) };
    const children = fanOut({ ...newCanvas('grid'), nodes: [hub] }, hub).nodes;
    expect(new Set(children.map(n => n.x)).size).toBe(cols);
    expect(new Set(children.map(n => n.y)).size).toBe(rows);
    expect(children[0].x).toBe(NODE_WIDTH + 104);
    expect(Math.min(...children.map(n => n.y)) + Math.max(...children.map(n => n.y))).toBe(hub.y * 2);
    if (cols > 1) expect(children[1].x - children[0].x).toBe(NODE_WIDTH + 28);
    if (rows > 1) expect(children[cols].y - children[0].y).toBe(NODE_HEIGHT + 24);
  });
  it('nudges a colliding grid locally instead of sending it far to the right', () => {
    const hub = { ...newNode('batch_hub', { x: 0, y: 0 }), batchAssetIds: ['a', 'b', 'c', 'd'] };
    const obstacle = newNode('image', { x: NODE_WIDTH + 104, y: -144 });
    const children = fanOut({ ...newCanvas('collision'), nodes: [hub, obstacle] }, hub).nodes;
    expect(children[0].x).toBe(NODE_WIDTH + 104 + 368);
    expect(children[0].y).toBe(-144);
    expect(children.every(n => n.x >= obstacle.x + NODE_WIDTH || n.x + NODE_WIDTH <= obstacle.x || n.y >= obstacle.y + NODE_HEIGHT || n.y + NODE_HEIGHT <= obstacle.y)).toBe(true);
  });
  it('anchors cursor zoom and two-finger pinch with centroid translation, clamped to 25–200%', () => {
    const view = { x: 0, y: 0, zoom: 1 };
    expect(zoomAt(view, { x: 100, y: 100 }, 2)).toEqual({ x: -100, y: -100, zoom: 2 });
    expect(pinchViewport(view, [{ x: 0, y: 0 }, { x: 100, y: 0 }], [{ x: 10, y: 20 }, { x: 210, y: 20 }])).toEqual({ x: 10, y: 20, zoom: 2 });
    expect(zoomAt(view, { x: 0, y: 0 }, .01).zoom).toBe(.25);
    expect(zoomAt(view, { x: 0, y: 0 }, 100).zoom).toBe(2);
  });
  it('cancels only non-terminal jobs in the selected batch, preserving completed output IDs', async () => {
    const { adapter, jobs } = fixture(); disposables.push(adapter);
    const statuses = ['completed', 'running', 'queued', 'failed', 'cancelled'] as const;
    const nodes: CanvasNode[] = statuses.map((status, i) => ({ ...newNode('video', { x: i * 500, y: 0 }), batchId: 'batch', jobId: `j_${i}`, status, assetId: status === 'completed' ? 'output' : undefined }));
    await cancelBatch(adapter, nodes, new Set(['batch']));
    expect(adapter.cancelJob).toHaveBeenCalledTimes(2);
    expect(adapter.cancelJob).toHaveBeenCalledWith('j_1'); expect(adapter.cancelJob).toHaveBeenCalledWith('j_2');
    expect(nodes[0].assetId).toBe('output'); expect(jobs).toHaveLength(0);
    expect(active('completed')).toBe(false);
  });
});

describe('canvas asset deletion during vision QC', () => {
  const canvas = ensureCanvasRefCodes({
    ...newCanvas('qc-retry'), revision: 1,
    nodes: [
      { ...newNode('stage3d', { x: 0, y: 0 }), id: 'stage', refCode: 'S04' },
      { ...newNode('image', { x: 320, y: 0 }), id: 'shot', refCode: 'I64', assetId: 'asset_1',
        status: 'completed', pipelineId: 'pipeline', pipelineState: 'qc_pending' },
      { ...newNode('video', { x: 640, y: 0 }), id: 'video', refCode: 'V16', modelId: CAMERA_VIDEO_MODEL_ID,
        status: 'waiting_upstream', pipelineId: 'pipeline', pipelineState: 'waiting_upstream' },
    ],
    edges: [
      { id: 'stage-to-shot', sourceId: 'stage', targetId: 'shot', kind: 'reference', slotIndex: 0 },
      { id: 'shot-to-video', sourceId: 'shot', targetId: 'video', kind: 'reference', slotIndex: 0 },
    ],
  });
  const [stage, shot, video] = canvas.nodes;

  it('shows director retry counts and renders an isolated rejected image as a 废片 card', () => {
    const media = asset(1);
    const props = { selected: false, assets: { [media.asset_id]: media }, models: mockCanvasModels, submitting: false,
      zoom: 1, flashing: false, onPatch: vi.fn(), onSelect: vi.fn(), onGenerate: vi.fn(), onCancel: vi.fn(),
      onCancelBatch: vi.fn(), onUpload: vi.fn(), onLibrary: vi.fn(), onRemove: vi.fn(), onPreview: vi.fn(),
      onDownload: vi.fn(), onBatch: vi.fn(), onDerive: vi.fn() };
    const retry: CanvasNode = { ...shot, assetId: undefined, status: 'waiting_upstream', pipelineState: 'waiting_upstream',
      qcState: 'retrying', qcRetries: 1 };
    const view = render(<CanvasNodeCard {...props} node={retry} />);
    expect(screen.getByRole('status')).toHaveTextContent('质检重抽 (1/3)');
    view.rerender(<CanvasNodeCard {...props} node={{ ...retry, status: 'queued', pipelineState: 'running',
      qcRetries: 2, qcDirectorIntervened: true }} />);
    expect(view.container.querySelector('.canvas-progress')).toHaveTextContent('导演调优重抽排队 (2/3)');

    const rejected: CanvasNode = { ...newNode('image', { x: 320, y: 312 }), refCode: 'I65', assetId: media.asset_id,
      agentRole: 'rejected', status: 'completed', pipelineState: 'completed', qcState: 'failed_paused', autopilotQc: false };
    expect(validCanvas({ ...canvas, nodes: [...canvas.nodes, rejected] })).toBe(true);
    view.rerender(<CanvasNodeCard {...props} node={rejected} />);
    expect(screen.getByText('废片')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '预览图片' })).toBeInTheDocument();
  });

  it.each<[string, Partial<CanvasNode>]>([
    ['running', { pipelineState: 'running' }],
    ['qc_pending', { pipelineState: 'qc_pending' }],
    ['waiting_upstream', { pipelineState: 'waiting_upstream' }],
    ['upscaling', { pipelineState: 'upscaling' }],
    ['retrying without a pipeline ID', { pipelineId: undefined, pipelineState: undefined, qcState: 'retrying' }],
    ['checking without a pipeline ID', { pipelineId: undefined, pipelineState: undefined, qcState: 'checking' }],
  ])('clears only the retired output and preserves both connections while %s', (_state, patch) => {
    const currentShot = { ...shot, ...patch };
    const pruned = pruneCanvasAsset({ ...canvas, nodes: [stage, currentShot, video] }, 'asset_1');
    expect(pruned.nodes).toEqual([stage, { ...currentShot, assetId: undefined }, video]);
    expect(pruned.edges).toEqual(canvas.edges);
  });

  it('keeps stale nodes and edges intact without PUT while fetching the server-handled retry', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    adapter.capabilities = { ...adapter.capabilities, real_jobs: true };
    vi.spyOn(AgentGatewayAdapter.prototype, 'connect').mockImplementation(() => {});
    const updated: CanvasDocument = { ...canvas, revision: 2, nodes: [stage, {
      ...shot, assetId: undefined, status: 'waiting_upstream', pipelineState: 'waiting_upstream', qcState: 'retrying',
    }, video] };
    const writes: CanvasDocument[] = [];
    let reads = 0;
    let finishRefresh!: () => void;
    const refresh = new Promise<void>(resolve => { finishRefresh = resolve; });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === `/api/canvases/${canvas.id}`) {
        if (init?.method === 'PUT') {
          const saved = JSON.parse(String(init.body));
          writes.push(saved);
          return Response.json({ canvas: saved });
        }
        if (++reads === 1) return Response.json({ canvas });
        await refresh;
        return Response.json({ canvas: updated });
      }
      if (path === '/api/canvases') return Response.json({ canvases: [] });
      if (path === '/api/models') return Response.json({ catalog: mockCanvasModels });
      return Response.json({ ok: true, active: [] });
    });
    const { container } = renderWithBackend(<App />, { route: `/canvas/${canvas.id}`, adapter });
    const expectConnections = () => {
      expect(screen.getByTestId('canvas-node-image')).toHaveAttribute('data-node-id', shot.id);
      expect(screen.getByTestId('canvas-node-video')).toHaveAttribute('data-node-id', video.id);
      for (const edge of canvas.edges) expect(container.querySelector(`[data-edge-id="${edge.id}"]`)).toBeInTheDocument();
    };
    await screen.findByText('已同步');
    expectConnections();

    act(() => notifyAssetDeleted({ asset_id: 'asset_1', pruned_canvas_ids: [canvas.id] }));
    expectConnections();
    expect(reads).toBe(2);
    // Force the normal dirty-document flush while the newer revision is still in flight.
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(writes).toEqual([]);

    await act(async () => { finishRefresh(); });
    expectConnections();
    const cached = new CanvasRepository(false).cached(canvas.id);
    expect(cached).toMatchObject({ pending: false, canvas: { revision: 2, edges: canvas.edges } });
    expect(cached?.canvas.nodes[1]).toMatchObject({ id: shot.id, qcState: 'retrying' });
    expect(cached?.canvas.nodes[1].assetId).toBeUndefined();
    expect(writes).toEqual([]);
  });
});

describe('canvas backend and offline persistence', () => {
  it('round-trips through adapter and restores exact geometry, edges and job IDs', async () => {
    const gateway = new AgentGatewayAdapter('http://test');
    let stored: CanvasDocument | undefined;
    vi.spyOn(gateway, 'fetchJson').mockImplementation(async (_path, init) => {
      if (init?.method === 'PUT') stored = JSON.parse(init.body as string);
      if (!stored) throw new Error('404');
      return { canvas: stored } as never;
    });
    const repo = new CanvasRepository(true, gateway);
    const node = { ...newNode('video', { x: -80, y: 64 }), jobId: 'live', count: 4, status: 'queued' as const };
    const doc = { ...newCanvas('remote'), nodes: [node], viewport: { x: 5, y: -8, zoom: .6 } };
    expect(await repo.save(doc)).toBe(true);
    localStorage.clear();
    expect((await repo.load('remote')).canvas).toEqual(doc);
    expect(gateway.fetchJson).toHaveBeenCalledWith('/api/canvases/remote', expect.objectContaining({ method: 'PUT' }));
  });
  it('falls back to localStorage on backend errors and uploads unsynced changes after recovery', async () => {
    const gateway = new AgentGatewayAdapter('http://test');
    const fetch = vi.spyOn(gateway, 'fetchJson').mockRejectedValue(new Error('offline'));
    const repo = new CanvasRepository(true, gateway);
    const doc = { ...newCanvas('offline'), title: '断网仍保留' };
    expect(await repo.save(doc)).toBe(false);
    expect((await repo.load('offline')).canvas).toEqual(doc);
    fetch.mockResolvedValue({ canvas: doc });
    expect(await repo.save(doc)).toBe(true);
    expect(repo.cached('offline')?.pending).toBe(false);
  });
  it('deletes only the requested canvas via DELETE and preserves other canvas documents', async () => {
    const gateway = new AgentGatewayAdapter('http://test');
    const request = vi.spyOn(gateway, 'fetchJson').mockResolvedValue({ ok: true });
    const repo = new CanvasRepository(true, gateway);
    repo.cache(newCanvas('remove_me'));
    repo.cache(newCanvas('keep_me'));
    await repo.delete('remove_me');
    expect(request).toHaveBeenCalledWith('/api/canvases/remove_me?delete_assets=1', expect.objectContaining({ method: 'DELETE' }));
    expect(repo.cached('remove_me')).toBeNull();
    expect(repo.cached('keep_me')).not.toBeNull();
  });
  it('failed remote deletion keeps the local canvas available and reports failure', async () => {
    const gateway = new AgentGatewayAdapter('http://test');
    vi.spyOn(gateway, 'fetchJson').mockRejectedValue(new Error('offline'));
    const repo = new CanvasRepository(true, gateway);
    repo.cache(newCanvas('keep_offline'));
    await expect(repo.delete('keep_offline')).rejects.toThrow('offline');
    expect(repo.cached('keep_offline')).not.toBeNull();
  });
  it('backend list is authoritative, prunes ghost cache, and uses local data only offline', async () => {
    const gateway = new AgentGatewayAdapter('http://test');
    const request = vi.spyOn(gateway, 'fetchJson');
    const repo = new CanvasRepository(true, gateway);
    repo.cache(newCanvas('ghost'));
    repo.cache({ ...newCanvas('live'), title: 'stale title' });
    const remote = [{ id: 'live', title: 'Server title', updated_at: '2026-01-01', node_count: 7 }];
    request.mockResolvedValue({ canvases: remote });
    expect(await repo.list()).toEqual(remote);
    expect(repo.cached('ghost')).toBeNull();
    request.mockRejectedValue(new TypeError('offline'));
    expect((await repo.list()).map(c => c.id)).toEqual(['live']);
    request.mockRejectedValue(Object.assign(new Error('HTTP 500'), { status: 500 }));
    await expect(repo.list()).rejects.toThrow('HTTP 500');
    request.mockResolvedValue({ canvases: [] });
    expect(await repo.list()).toEqual([]);
    expect(repo.cached('live')).toBeNull();
  });
  it('newer unsynced local changes survive an older server snapshot', async () => {
    const gateway = new AgentGatewayAdapter('http://test');
    const server = { ...newCanvas('shared'), updated_at: '2026-01-01T00:00:00Z' };
    vi.spyOn(gateway, 'fetchJson').mockResolvedValue({ canvas: server });
    const repo = new CanvasRepository(true, gateway);
    const local = { ...server, title: '断网编辑', updated_at: '2026-11-29T00:00:00Z' };
    repo.cache(local);
    expect(await repo.load('shared')).toEqual({ canvas: local, synced: false });
  });
  it('a full browser cache does not block server reads or successful remote writes', async () => {
    const gateway = new AgentGatewayAdapter('http://test');
    const doc = newCanvas('quota');
    vi.spyOn(gateway, 'fetchJson').mockResolvedValue({ canvas: doc });
    const repo = new CanvasRepository(true, gateway);
    vi.spyOn(repo, 'cache').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    expect(await repo.load('quota')).toEqual({ canvas: doc, synced: true });
    expect(await repo.save(doc)).toBe(true);
  });
});

describe('media frames and floating node controls', () => {
  it('regular image references appear in the bottom input bar and open their exact image', async () => {
    const source = { ...asset(1), thumb_url: '/thumb/reference.png' };
    const node = { ...newNode('video', { x: 0, y: 0 }), sourceAssetId: source.asset_id };
    const onPreview = vi.fn();
    render(<CanvasNodeCard node={node} selected assets={{ [source.asset_id]: source }} models={mockCanvasModels} submitting={false} zoom={1} flashing={false} onPatch={vi.fn()} onSelect={vi.fn()} onGenerate={vi.fn()} onCancel={vi.fn()} onCancelBatch={vi.fn()} onUpload={vi.fn()} onLibrary={vi.fn()} onRemove={vi.fn()} onPreview={onPreview} onDownload={vi.fn()} onBatch={vi.fn()} onDerive={vi.fn()} />);
    const dock = within(screen.getByLabelText('节点创作控制'));
    expect(dock.getByAltText('参考图')).toHaveAttribute('src', source.thumb_url);
    await userEvent.click(dock.getByRole('button', { name: '预览参考图' }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(node.id, source);
  });
  it.each([
    ['image', 'click'], ['image', 'drag'], ['video', 'click'], ['video', 'drag'],
  ] as const)('completed %s output is available for %s only while selected', async (kind, interaction) => {
    const { adapter, images } = fixture(); disposables.push(adapter);
    const media = { ...asset(1), kind };
    images[0] = media;
    vi.spyOn(adapter, 'extractVideoLastFrame').mockResolvedValue(asset(2));
    const node = { ...newNode(kind, { x: 0, y: 0 }), assetId: media.asset_id, status: 'completed' as const };
    new CanvasRepository(false).cache({ ...newCanvas('selected-port'), viewport: { x: 0, y: 0, zoom: 1 }, nodes: [node] });
    renderWithBackend(<App />, { route: '/canvas/selected-port', adapter });
    const card = await screen.findByTestId(`canvas-node-${kind}`);
    await waitFor(() => expect(card.querySelector(kind === 'image' ? 'img' : 'video')).toHaveAttribute('src', media.url));
    const stage = screen.getByTestId('canvas-stage');
    const inputPort = card.querySelector('.canvas-input-port');
    expect(inputPort).toBeInTheDocument();
    expect(card.querySelector('[data-port]')).not.toBeInTheDocument();

    const start = { pointerId: 42, button: 0, clientX: NODE_WIDTH, clientY: 148 };
    const end = { ...start, clientX: 500 };
    fireEvent.pointerDown(stage, start);
    fireEvent.pointerMove(stage, end);
    expect(screen.queryByTestId('drag-wire')).not.toBeInTheDocument();
    fireEvent.pointerUp(stage, end);
    expect(stage.querySelector('.canvas-wire-menu')).not.toBeInTheDocument();

    await userEvent.click(card);
    const port = within(card).getByRole('button', { name: '派生下游节点' });
    expect(port).toBeVisible();
    expect(port).toBeEnabled();
    expect(port).toHaveClass('canvas-output-port');
    expect(port).toHaveTextContent('＋');
    expect(card.querySelector('.canvas-control-output, .canvas-control-input')).not.toBeInTheDocument();
    if (interaction === 'click') await userEvent.click(port);
    else {
      fireEvent.pointerDown(port, start);
      const blank = { ...end, clientX: 900 };
      fireEvent.pointerMove(stage, blank);
      expect(screen.getByTestId('drag-wire')).toBeInTheDocument();
      fireEvent.pointerUp(stage, blank);
    }
    await userEvent.click(screen.getByRole('button', { name: kind === 'image' ? '图生视频' : '尾帧续拍' }));
    await waitFor(() => expect(stage.querySelectorAll('.canvas-edge')).toHaveLength(1));

    await userEvent.click(card);
    expect(within(card).getByRole('button', { name: '派生下游节点' })).toBeVisible();
    await userEvent.click(stage);
    expect(card.querySelector('[data-port]')).not.toBeInTheDocument();
    expect(inputPort).toBeInTheDocument();
    expect(stage.querySelectorAll('.canvas-edge')).toHaveLength(1);
  });
  it.each(['image', 'video'] as const)('%s derive menus omit cancel and dismiss on blank mouse/touch pointerdown, click and Escape', async kind => {
    const { adapter, images } = fixture(); disposables.push(adapter);
    const media = { ...asset(1), kind };
    images[0] = media;
    const node = { ...newNode(kind, { x: 0, y: 0 }), assetId: media.asset_id, status: 'completed' as const };
    new CanvasRepository(false).cache({ ...newCanvas('dismiss'), nodes: [node] });
    renderWithBackend(<App />, { route: '/canvas/dismiss', adapter });
    const card = await screen.findByTestId(`canvas-node-${kind}`);
    const stage = screen.getByTestId('canvas-stage');
    for (const action of ['mouse', 'touch', 'click', 'Escape']) {
      await userEvent.click(card);
      const port = within(card).getByLabelText('派生下游节点');
      await waitFor(() => expect(port).toBeEnabled());
      fireEvent.click(port, { detail: 0 });
      const menu = document.querySelector('.canvas-wire-menu') as HTMLElement;
      expect(menu).toBeInTheDocument();
      expect(within(menu).queryByRole('button', { name: '取消' })).not.toBeInTheDocument();
      if (action === 'Escape') fireEvent.keyDown(within(menu).getAllByRole('button')[0], { key: 'Escape' });
      else if (action === 'click') fireEvent.click(stage);
      else {
        fireEvent.pointerDown(stage, { pointerId: 99, pointerType: action, button: 0, clientX: 900, clientY: 600 });
        expect(document.querySelector('.canvas-wire-menu')).not.toBeInTheDocument();
        fireEvent.pointerUp(stage, { pointerId: 99, pointerType: action, button: 0, clientX: 900, clientY: 600 });
      }
      expect(document.querySelector('.canvas-wire-menu')).not.toBeInTheDocument();
    }
  });
  it.each(['image', 'video', 'batch_hub'] as const)('%s keeps unselected media pure and selection exposes real dual bars and one parameter popover', async type => {
    const media = { ...asset(1), kind: type === 'video' ? 'video' as const : 'image' as const };
    const node = { ...newNode(type, { x: 100, y: 120 }), assetId: type === 'batch_hub' ? undefined : media.asset_id, jobId: type === 'batch_hub' ? undefined : 'done', status: 'completed' as const, prompt: '光影', batchAssetIds: type === 'batch_hub' ? [media.asset_id] : [], agentNote: '仅供智能体使用的注释', noteSource: 'vision' as const };
    const props = { node, assets: { [media.asset_id]: media }, models: mockCanvasModels, submitting: false, zoom: 1, flashing: false, onPatch: vi.fn(), onSelect: vi.fn(), onGenerate: vi.fn(), onCancel: vi.fn(), onCancelBatch: vi.fn(), onUpload: vi.fn(), onLibrary: vi.fn(), onRemove: vi.fn(), onPreview: vi.fn(), onDownload: vi.fn(), onBatch: vi.fn(), onDerive: vi.fn() };
    const view = render(<CanvasNodeCard {...props} selected={false} />);
    expect(screen.queryByLabelText('提示词')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '节点操作' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('模型')).not.toBeInTheDocument();
    expect(view.container.querySelector('.canvas-agent-note')).toBeNull();
    view.rerender(<CanvasNodeCard {...props} selected />);
    expect(screen.queryByText(node.agentNote)).toBeNull();
    expect(view.container.querySelector('.canvas-media')).not.toHaveClass('has-agent-note');
    expect(screen.getByRole('navigation', { name: '节点操作' })).toHaveClass('canvas-node-action-strip');
    expect(screen.getByLabelText('节点创作控制')).toHaveClass('canvas-node-controls');
    expect(screen.getByLabelText('提示词')).toHaveValue('光影');
    const countSelector = within(screen.getByLabelText('节点创作控制')).getByRole('slider', { name: type === 'batch_hub' ? '每图生成数量' : '生成数量' });
    expect(countSelector).toHaveAttribute('min', '1');
    expect(countSelector).toHaveAttribute('max', '4');
    expect(countSelector).toHaveValue('1');
    fireEvent.change(countSelector, { target: { value: '4' } });
    expect(props.onPatch).toHaveBeenCalledWith(node.id, { count: 4 });
    expect(screen.queryByLabelText('画幅比例')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '参数', exact: true }));
    const popover = screen.getByRole('dialog', { name: '节点参数' });
    expect(within(popover).getByLabelText('画幅比例')).toBeInTheDocument();
    expect(popover.closest('[data-node-id]')).toBeNull();
    if (type !== 'image') {
      expect(within(popover).getByLabelText('分辨率')).toBeInTheDocument();
      expect(within(popover).getByLabelText('时长')).toBeInTheDocument();
    }
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    if (type !== 'batch_hub') {
      await userEvent.click(screen.getByRole('button', { name: '保存', exact: true }));
      expect(props.onDownload).toHaveBeenCalledWith(media);
      expect(within(screen.getByRole('navigation', { name: '节点操作' })).queryByRole('button', { name: '放大', exact: true })).not.toBeInTheDocument();
      fireEvent.doubleClick(document.querySelector('.canvas-media img, .canvas-media video')!);
      expect(props.onPreview).toHaveBeenCalledWith(node.id, media);
      props.onPreview.mockClear();
      const element = document.querySelector('.canvas-media img, .canvas-media video')!;
      for (const pointerId of [11, 12]) {
        fireEvent.pointerDown(element, { pointerId, pointerType: 'touch', button: 0, clientX: 50, clientY: 50 });
        fireEvent.pointerUp(element, { pointerId, pointerType: 'touch', button: 0, clientX: 50, clientY: 50 });
      }
      fireEvent.doubleClick(element);
      expect(props.onPreview).toHaveBeenCalledExactlyOnceWith(node.id, media);
      props.onPreview.mockClear();
      // A movement of exactly 24px invalidates a tap even if the pointer returns.
      for (const pointerId of [13, 14]) {
        fireEvent.pointerDown(element, { pointerId, pointerType: 'touch', button: 0, clientX: 50, clientY: 50 });
        fireEvent.pointerMove(element, { pointerId, clientX: 74, clientY: 50 });
        fireEvent.pointerUp(element, { pointerId, clientX: 50, clientY: 50 });
      }
      expect(props.onPreview).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: '重试', exact: true }));
      expect(props.onGenerate).toHaveBeenCalledOnce();
    }
    await userEvent.click(screen.getByRole('button', { name: '删除节点' }));
    expect(props.onRemove).toHaveBeenCalledOnce();
  });
  it.each(['image', 'video'] as const)('%s single delete immediately removes its frame and purges its generated asset without confirmation', async type => {
    const { adapter, images } = fixture(); disposables.push(adapter);
    const purge = vi.fn(async () => {});
    Object.assign(adapter, { changeAssetLibrary: purge });
    const node = { ...newNode(type, { x: 0, y: 0 }), assetId: images[0].asset_id, jobId: 'producer', status: 'completed' as const };
    new CanvasRepository(false).cache({ ...newCanvas('delete-one'), nodes: [node] });
    renderWithBackend(<App />, { route: '/canvas/delete-one', adapter });
    const card = await screen.findByTestId(`canvas-node-${type}`);
    await waitFor(() => expect(card.querySelector('img,video')).not.toBeNull());
    await userEvent.click(within(card).getByRole('button', { name: '移除节点' }));
    expect(screen.queryByTestId(`canvas-node-${type}`)).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(purge).toHaveBeenCalledWith(images[0].asset_id, 'retire', { canvasId: 'delete-one', nodeId: node.id, jobId: 'producer' }));
    expect(new CanvasRepository(false).cached('delete-one')?.canvas.nodes).toHaveLength(0);
  });
  it.each(['uncached', 'smart-import', 'finished-hub'] as const)('%s deletion retires generated media and saves pruned downstream references without adapter events', async variant => {
    const { adapter, images } = fixture(); disposables.push(adapter);
    const purge = vi.fn(async () => {}); Object.assign(adapter, { changeAssetLibrary: purge });
    if (variant === 'uncached') vi.mocked(adapter.getAsset).mockResolvedValue(null);
    const node = variant === 'smart-import'
      ? { ...newSmartNode({ x: 0, y: 0 }), batchAssetIds: [images[0].asset_id] }
      : { ...newNode(variant === 'finished-hub' ? 'batch_hub' : 'image', { x: 0, y: 0 }), assetId: images[0].asset_id };
    const downstream = { ...newNode('video', { x: 600, y: 0 }), sourceAssetId: images[0].asset_id, batchAssetIds: [images[0].asset_id, images[1].asset_id] };
    const duplicate = { ...newNode('image', { x: 1200, y: 0 }), assetId: images[0].asset_id };
    const repo = new CanvasRepository(false);
    repo.cache({ ...newCanvas('delete-derived'), nodes: [node, downstream, duplicate], edges: [{ id: 'derive', sourceId: node.id, targetId: downstream.id, kind: 'derive' }] });
    renderWithBackend(<App />, { route: '/canvas/delete-derived', adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    const card = document.querySelector<HTMLElement>(`[data-node-id="${node.id}"]`)!;
    await userEvent.click(within(card).getByRole('button', { name: '移除节点' }));
    await waitFor(() => expect(purge).toHaveBeenCalledWith(images[0].asset_id, 'retire', expect.any(Object)));
    await waitFor(() => {
      const saved = repo.cached('delete-derived')!.canvas;
      expect(saved.nodes.map(n => n.id)).toEqual([downstream.id]);
      expect(saved.nodes[0].sourceAssetId).toBeUndefined();
      expect(saved.nodes[0].batchAssetIds).toEqual([images[1].asset_id]);
      expect(saved.edges).toEqual([]);
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 750)); });
    expect(repo.cached('delete-derived')!.canvas.nodes.map(n => n.id)).toEqual([downstream.id]);
  });
  it('batch thumbnail detach and removing an uploaded image never purge the reference input', async () => {
    const { adapter, images } = fixture(); disposables.push(adapter);
    images[0].source = 'upload';
    const purge = vi.fn(async () => {}); Object.assign(adapter, { changeAssetLibrary: purge });
    const hub = { ...newNode('batch_hub', { x: 0, y: 0 }), batchAssetIds: ['asset_1'] };
    const image = { ...newNode('image', { x: 500, y: 0 }), assetId: 'asset_1' };
    new CanvasRepository(false).cache({ ...newCanvas('refs'), nodes: [hub, image] });
    renderWithBackend(<App />, { route: '/canvas/refs', adapter });
    const card = await screen.findByTestId('canvas-node-batch_hub');
    await userEvent.click(card);
    await userEvent.click(within(card).getByRole('button', { name: '移除输入 1' }));
    expect(within(card).queryByAltText('输入 #1')).not.toBeInTheDocument();
    const frame = screen.getByTestId('canvas-node-image');
    await waitFor(() => expect(frame.querySelector('img')).not.toBeNull());
    await userEvent.click(within(frame).getByRole('button', { name: '移除节点' }));
    expect(purge).not.toHaveBeenCalled();
  });
});


describe('media double gestures and ratio defaults', () => {
  it('image, edit, video and both batch modes start at 3:4', () => {
    for (const type of ['image', 'video', 'batch_hub'] as const) expect(newNode(type, { x: 0, y: 0 }).aspectRatio).toBe('3:4');
    expect(newNode('image', { x: 0, y: 0 }, 'source').aspectRatio).toBe('3:4');
    for (const batchMode of ['video', 'edit'] as const) {
      const hub = { ...newNode('batch_hub', { x: 0, y: 0 }), batchMode, batchAssetIds: ['source'] };
      expect(fanOut({ ...newCanvas('ratio'), nodes: [hub] }, hub).nodes.every(node => node.aspectRatio === '3:4')).toBe(true);
    }
  });
  it.each(['image', 'video'] as const)('%s opens Lightbox on desktop double click and iPad double tap without creating nodes', async kind => {
    const { adapter, images } = fixture(); disposables.push(adapter);
    images[0] = { ...images[0], kind, thumb_url: '/thumb/canvas.png', poster_url: kind === 'video' ? '/api/assets/video/poster' : undefined };
    const node = { ...newNode(kind, { x: 0, y: 0 }), assetId: images[0].asset_id, status: 'completed' as const };
    new CanvasRepository(false).cache({ ...newCanvas('gesture'), nodes: [node] });
    renderWithBackend(<App />, { route: '/canvas/gesture', adapter });
    const card = await screen.findByTestId(`canvas-node-${kind}`);
    await waitFor(() => expect(card.querySelector('img,video')).not.toBeNull());
    const media = card.querySelector('img,video')!;
    if (kind === 'video') {
      expect(media).toHaveAttribute('poster', images[0].poster_url);
      expect(media).toHaveAttribute('preload', 'none');
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
      fireEvent.mouseEnter(media);
      expect(play).not.toHaveBeenCalled();
      play.mockRestore();
    } else {
      expect(media).toHaveAttribute('src', images[0].thumb_url);
      expect(media).toHaveAttribute('loading', 'lazy');
      expect(media).toHaveAttribute('decoding', 'async');
      fireEvent.error(media);
      expect(media).toHaveAttribute('src', images[0].url);
    }
    fireEvent.doubleClick(media);
    expect(screen.getByTestId(`lightbox-${kind}`)).toHaveAttribute('src', images[0].url);
    expect(screen.queryByText('点击空白处或按 ESC 关闭')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('feed-viewer')).getAllByRole('button')).toHaveLength(1);
    if (kind === 'video') {
      const video = screen.getByTestId('lightbox-video') as HTMLVideoElement;
      expect(video).not.toHaveAttribute('controls');
      expect(video.autoplay && video.loop && video.playsInline && video.muted).toBe(true);
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 416 });
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 544 });
      fireEvent.loadedMetadata(video);
      expect(video.style.width).toBe(`min(100vw, ${416 / 544 * 100}dvh)`);
      const play = vi.spyOn(video, 'play').mockResolvedValue();
      const pause = vi.spyOn(video, 'pause').mockImplementation(() => {});
      fireEvent.click(video);
      expect(play).toHaveBeenCalledOnce();
      Object.defineProperty(video, 'paused', { configurable: true, value: false });
      fireEvent.click(video);
      expect(pause).toHaveBeenCalledOnce();
      expect(screen.getByTestId('feed-viewer')).toBeInTheDocument();
      play.mockRestore(); pause.mockRestore();
    }

    fireEvent.click(screen.getByTestId('feed-viewer'));
    for (const pointerId of [1, 2]) {
      fireEvent.pointerDown(media, { pointerId, pointerType: 'touch', button: 0, clientX: 50, clientY: 50 });
      fireEvent.pointerUp(media, { pointerId, pointerType: 'touch', button: 0, clientX: 52, clientY: 52 });
    }
    expect(screen.getByTestId(`lightbox-${kind}`)).toBeInTheDocument();
    fireEvent.doubleClick(media);
    expect(screen.getAllByTestId('feed-viewer')).toHaveLength(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getAllByTestId(`canvas-node-${kind}`)).toHaveLength(1);
  });
});

describe('count-aware canvas execution', () => {
  it.each(['image', 'edit', 'video'] as const)('%s submits four independent FIFO jobs and reuses an empty card in a 2 by 2 grid', async mode => {
    const { adapter, submit, jobs } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    const upstream = { ...newNode('image', { x: -600, y: 0 }), assetId: 'asset_1' };
    const node = { ...newNode(mode === 'video' ? 'video' : 'image', { x: 0, y: 0 }, mode === 'edit' ? 'asset_1' : undefined), prompt: '四种光影' };
    repo.cache({ ...newCanvas('draw'), nodes: mode === 'edit' ? [upstream, node] : [node], edges: mode === 'edit' ? [{ id: 'source', sourceId: upstream.id, targetId: node.id, kind: 'derive' }] : [] });
    renderWithBackend(<App />, { route: '/canvas/draw', adapter });
    const card = (await screen.findAllByTestId(`canvas-node-${node.type}`)).find(el => el.getAttribute('data-node-id') === node.id)!;
    await userEvent.click(card);
    fireEvent.change(screen.getByRole('slider', { name: '生成数量' }), { target: { value: '4' } });
    expect(screen.queryByRole('dialog', { name: '节点参数' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '生成 (4)', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(repo.cached('draw')?.canvas.nodes.filter(n => n.jobId)).toHaveLength(4));
    const saved = repo.cached('draw')!.canvas;
    const cards = saved.nodes.filter(n => n.id !== upstream.id && (mode !== 'edit' || n.id !== node.id));
    expect(cards).toHaveLength(4);
    expect(new Set(cards.map(n => n.x)).size).toBe(2);
    expect(new Set(cards.map(n => n.y)).size).toBe(2);
    expect(saved.nodes.find(n => n.id === node.id)).toMatchObject({ x: 0, y: 0, count: 4 });
    expect(new Set(cards.map(n => n.jobId)).size).toBe(4);
    expect(jobs.map(j => j.type)).toEqual(Array(4).fill(mode === 'edit' ? 'edit_image' : mode === 'video' ? 'generate_video' : 'generate_image'));
    if (mode === 'edit') {
      expect(saved.edges.filter(e => e.sourceId === node.id)).toHaveLength(4);
      expect(jobs.every(j => (j.input as { source_asset_id?: string }).source_asset_id === 'asset_1')).toBe(true);
    }
    expect(jobs.every(j => !('seed' in j.input))).toBe(true);
  });
  it.each([1, 4])('preserves a finished derived card and connects %i fresh variants from its output', async count => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    const upstream = { ...newNode('image', { x: -500, y: 0 }), assetId: 'asset_1' };
    const original = { ...newNode('image', { x: 0, y: 0 }, 'asset_1'), assetId: 'asset_2', jobId: 'old', status: 'completed' as const, prompt: '新变体', count };
    repo.cache({ ...newCanvas('more'), nodes: [upstream, original], edges: [{ id: 'e', sourceId: upstream.id, targetId: original.id, kind: 'derive' }] });
    renderWithBackend(<App />, { route: '/canvas/more', adapter });
    await screen.findAllByTestId('canvas-node-image');
    await userEvent.click(document.querySelector(`[data-node-id="${original.id}"]`)!);
    await userEvent.click(screen.getByRole('button', { name: count === 1 ? '生成' : '生成 (4)', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(count));
    await waitFor(() => expect(repo.cached('more')?.canvas.nodes.filter(n => n.jobId && n.jobId !== 'old')).toHaveLength(count));
    const saved = repo.cached('more')!.canvas;
    expect(saved.nodes.find(n => n.id === original.id)).toMatchObject(original);
    expect(saved.edges.filter(e => e.sourceId === upstream.id)).toHaveLength(1);
    expect(saved.edges.filter(e => e.sourceId === original.id)).toHaveLength(count);
    const fresh = saved.nodes.filter(n => n.id !== original.id && n.id !== upstream.id);
    expect(Math.min(...fresh.map(n => n.x))).toBe(NODE_WIDTH + 104);
  });
  it('fans out two inputs times two variations with aggregate progress and real job bindings', async () => {
    const { adapter, submit, jobs } = fixture(); disposables.push(adapter);
    const publish = observeJobUpdates(adapter);
    const repo = new CanvasRepository(false);
    const hub = { ...newNode('batch_hub', { x: 0, y: 0 }, 'asset_1'), prompt: '动起来', batchAssetIds: ['asset_1', 'asset_2'], count: 2 };
    repo.cache({ ...newCanvas('multi-batch'), nodes: [hub] });
    renderWithBackend(<App />, { route: '/canvas/multi-batch', adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-batch_hub'));
    await userEvent.click(screen.getByRole('button', { name: '批量生成 (2×2)', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(repo.cached('multi-batch')?.canvas.nodes.filter(n => n.jobId)).toHaveLength(4));
    const saved = repo.cached('multi-batch')!.canvas;
    expect(saved.edges.filter(e => e.sourceId === hub.id)).toHaveLength(4);
    expect(jobs.map(j => (j.input as { source_asset_id?: string }).source_asset_id)).toEqual(['asset_1', 'asset_1', 'asset_2', 'asset_2']);
    expect(screen.getByLabelText('批量状态')).toHaveTextContent('已完成 0/4');
    await act(async () => {
      jobs[0] = { ...jobs[0], status: 'completed', output_asset_ids: ['asset_3'] };
      publish(jobs[0]);
    });
    await waitFor(() => expect(screen.getByLabelText('批量状态')).toHaveTextContent('已完成 1/4 · 3 排队中'));
    await userEvent.click(screen.getByRole('button', { name: '取消剩余排队' }));
    await waitFor(() => expect(adapter.cancelJob).toHaveBeenCalledTimes(3));
    expect(adapter.cancelJob).not.toHaveBeenCalledWith(jobs[0].job_id);
    await waitFor(() => expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1));
    expect(screen.getByTestId('canvas-node-batch_hub')).toBeInTheDocument();
    expect(screen.getByTestId('edge-done')).toBeInTheDocument();
    expect(screen.queryByTestId('edge-queued')).not.toBeInTheDocument();
    expect(screen.queryByTestId('edge-cancelled')).not.toBeInTheDocument();
    const finished = saved.nodes.find(n => n.jobId === jobs[0].job_id)!;
    await waitFor(() => expect(repo.cached('multi-batch')?.canvas).toMatchObject({
      nodes: [hub, { id: finished.id, status: 'completed', assetId: 'asset_3' }],
      edges: saved.edges.filter(e => e.targetId === finished.id),
    }));
  });
});


describe('canvas sibling Lightbox', () => {
  it('groups exact parent sets in reading order regardless of edge order and duplicate edges', () => {
    const parentA = newNode('image', { x: 0, y: 0 });
    const parentB = newNode('image', { x: 0, y: 480 });
    const left = newNode('image', { x: 480, y: 12 });
    const right = newNode('image', { x: 960, y: 0 });
    const below = newNode('image', { x: 400, y: 400 });
    const unrelated = newNode('image', { x: 480, y: 480 });
    const edges = [[parentA, left], [parentB, left], [parentB, right], [parentA, right], [parentB, right], [parentA, below], [parentB, below], [parentA, unrelated]]
      .map(([source, target], i) => ({ id: String(i), sourceId: source.id, targetId: target.id, kind: 'derive' as const }));
    const doc = { ...newCanvas('preview-parents'), nodes: [below, right, left, unrelated, parentA, parentB], edges };
    expect(siblingPreviewNodes(doc, right.id)).toEqual([left, right, below]);
    expect(siblingPreviewNodes(doc, parentA.id)).toEqual([parentA]);
    expect(siblingPreviewNodes(doc, 'unknown')).toEqual([]);
  });

  it('swipes across sibling outputs with only the original download control and preserves backdrop clicks', async () => {
    const { adapter, images } = fixture(); disposables.push(adapter);
    const download = vi.spyOn(downloads, 'downloadAsset').mockResolvedValue();
    const parent = { ...newNode('image', { x: 0, y: 0 }), assetId: images[2].asset_id };
    const children = images.slice(0, 2).map((image, index) => ({
      ...newNode('image', { x: 480 + index * 480, y: 0 }), assetId: image.asset_id, status: 'completed' as const,
    }));
    const edges = children.map(node => ({ id: node.id, sourceId: parent.id, targetId: node.id, kind: 'derive' as const }));
    new CanvasRepository(false).cache({ ...newCanvas('sibling-preview'), nodes: [parent, ...children.slice().reverse()], edges });
    renderWithBackend(<App />, { route: '/canvas/sibling-preview', adapter });
    const first = await screen.findByAltText(images[0].title);
    await screen.findByAltText(images[1].title);
    fireEvent.doubleClick(first);
    const viewer = screen.getByTestId('feed-viewer');
    const image = () => within(viewer).getByTestId('lightbox-image');
    const save = within(viewer).getByRole('button', { name: '下载原文件' });
    expect(within(viewer).getAllByRole('button')).toEqual([save]);
    expect(viewer.textContent).toBe('下载原文件');
    expect(viewer.querySelectorAll('*')).toHaveLength(4);
    expect(image()).toHaveAttribute('draggable', 'false');

    swipePreview(viewer, -84);
    fireEvent.click(viewer);
    expect(image()).toHaveAttribute('src', images[1].url);
    fireEvent.click(save);
    expect(download).toHaveBeenCalledExactlyOnceWith(images[1]);
    swipePreview(image(), 84);
    fireEvent.click(image());
    expect(image()).toHaveAttribute('src', images[0].url);
    swipePreview(viewer, -58, 90);
    fireEvent.click(viewer);
    expect(image()).toHaveAttribute('src', images[0].url);

    for (const [key, index] of [['ArrowLeft', 0], ['ArrowRight', 1], ['ArrowRight', 1], ['ArrowLeft', 0]] as const) {
      fireEvent.keyDown(viewer, { key });
      expect(image()).toHaveAttribute('src', images[index].url);
    }
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      expect(fireEvent.wheel(viewer, { deltaX: 40, deltaY: 50 })).toBe(true);
      expect(image()).toHaveAttribute('src', images[0].url);
      expect(fireEvent.wheel(viewer, { deltaX: 40, deltaY: 5 })).toBe(false);
      expect(image()).toHaveAttribute('src', images[1].url);
      fireEvent.wheel(viewer, { deltaX: -40, deltaY: 5 });
      expect(image()).toHaveAttribute('src', images[1].url);
      clock.mockReturnValue(1320);
      fireEvent.wheel(viewer, { deltaX: -40, deltaY: 5 });
      expect(image()).toHaveAttribute('src', images[0].url);
    } finally {
      clock.mockRestore();
    }
    fireEvent.click(image().parentElement!);
    expect(screen.queryByTestId('feed-viewer')).not.toBeInTheDocument();

    fireEvent.click(first.closest('button')!);
    act(() => notifyAssetDeleted({ asset_id: images[0].asset_id, pruned_canvas_ids: ['sibling-preview'] }));
    expect(screen.getByTestId('lightbox-image')).toHaveAttribute('src', images[1].url);
    act(() => notifyAssetDeleted({ asset_id: images[1].asset_id, pruned_canvas_ids: ['sibling-preview'] }));
    expect(screen.queryByTestId('feed-viewer')).not.toBeInTheDocument();
  });
});

describe('canvas video tail-frame chaining', () => {
  function chainFixture(id: string, nodes: CanvasNode[], edges: CanvasDocument['edges'] = []) {
    const f = fixture(); disposables.push(f.adapter);
    const repo = new CanvasRepository(false);
    repo.cache({ ...newCanvas(id), nodes, edges });
    const videos: Asset[] = [1, 2, 3].map(i => ({ ...asset(i + 10), asset_id: `video_${i}`, kind: 'video', url: `/mock-video-${i}.mp4` }));
    f.images.push(...videos);
    const extract = vi.spyOn(f.adapter, 'extractVideoLastFrame').mockImplementation(async id => ({ ...asset(99), asset_id: `frame_${id}`, source: 'upload' }));
    const merge = vi.spyOn(f.adapter, 'concatVideos').mockResolvedValue({ ...videos[0], asset_id: 'merged_video' });
    const publish = observeJobUpdates(f.adapter);
    const complete = async (index: number, status: Job['status'] = 'completed') => {
      await act(async () => { f.jobs[index] = { ...f.jobs[index], status, output_asset_ids: status === 'completed' ? [`video_${index + 1}`] : [], error: status === 'failed' ? '采样失败' : undefined }; publish(f.jobs[index]); });
    };
    return { ...f, repo, extract, merge, complete, videos };
  }
  it('swipes completed relay videos by chain index and consumes the click after a swipe', async () => {
    const nodes = [1, 2, 3].map(i => ({
      ...newNode('video', { x: (3 - i) * 480, y: 0 }), chainId: 'preview-relay', chainIndex: i,
      chainRole: 'segment' as const, chainState: 'completed' as const, status: 'completed' as const, assetId: `video_${i}`,
    }));
    const { adapter, videos } = chainFixture('relay-preview', [nodes[2], nodes[0], nodes[1]]);
    renderWithBackend(<App />, { route: '/canvas/relay-preview', adapter });
    const cards = await screen.findAllByTestId('canvas-node-video');
    const first = () => cards[1].querySelector('video');
    await waitFor(() => expect(cards.map(card => card.querySelector('video')).filter(Boolean)).toHaveLength(3));
    fireEvent.doubleClick(first()!);
    const video = () => screen.getByTestId<HTMLVideoElement>('lightbox-video');
    const original = video();
    expect(original).toHaveAttribute('src', videos[0].url);
    swipePreview(original, -90);
    expect(video()).not.toBe(original);
    expect(video()).toHaveAttribute('src', videos[1].url);
    const play = vi.spyOn(video(), 'play').mockResolvedValue();
    fireEvent.click(video());
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(video());
    expect(play).toHaveBeenCalledOnce();

    for (const [dx, index] of [[-90, 2], [-90, 2], [90, 1], [90, 0]]) {
      swipePreview(video(), dx);
      fireEvent.click(screen.getByTestId('feed-viewer'));
      expect(video()).toHaveAttribute('src', videos[index].url);
    }
    fireEvent.keyDown(video(), { key: 'Escape' });
    expect(screen.queryByTestId('feed-viewer')).not.toBeInTheDocument();
  });
  it.each([3.5, 5, 7, 15, 20, 30])('duration %ss maps to the requested single-shot or 5s relay count', sec => {
    expect(segmentCountForDuration(sec)).toBe(sec <= 7 ? 1 : Math.ceil(sec / 5));
  });
  it.each([15, 20, 30])('%ss compact relay avoids existing cards and its own segments', duration => {
    const start = { ...newNode('video', { x: 0, y: 0 }), prompt: '接力', duration };
    const obstacle = newNode('image', { x: 444, y: 0 });
    const result = videoRelay({ ...newCanvas('layout-chain'), nodes: [start, obstacle] }, start);
    expect(result.nodes.filter(n => n.chainRole === 'segment')).toHaveLength(duration / 5);
    expect(result.nodes.filter(n => n.chainRole === 'merged')).toHaveLength(1);
    expect(result.edges).toHaveLength(duration / 5);
    const { cols, rows } = gridDimensions(duration / 5 + 1);
    expect(new Set(result.nodes.map(n => n.x)).size).toBe(cols);
    expect(new Set(result.nodes.map(n => n.y)).size).toBe(rows);
    const placed = [obstacle, ...result.nodes];
    for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) {
      expect(Math.abs(placed[i].x - placed[j].x) >= NODE_WIDTH + 28 || Math.abs(placed[i].y - placed[j].y) >= NODE_HEIGHT + 24).toBe(true);
    }
  });
  it.each(['click', 'drag'])('completed video output supports %s and tail-frame continuation submits the PNG, never its upstream MP4', async interaction => {
    const source = { ...newNode('video', { x: 0, y: 0 }), status: 'completed' as const, assetId: 'video_1', prompt: '继续前进', duration: 7, fast: false, resolution: '480p' as const };
    const { adapter, extract, submit, repo } = chainFixture(`tail-${interaction}`, [source]);
    renderWithBackend(<App />, { route: `/canvas/tail-${interaction}`, adapter });
    const card = await screen.findByTestId('canvas-node-video');
    await userEvent.click(card);
    const port = within(card).getByLabelText('派生下游节点');
    await waitFor(() => expect(port).toBeEnabled());
    if (interaction === 'click') fireEvent.click(port, { detail: 0 });
    else {
      fireEvent.pointerDown(port, { pointerId: 42, button: 0, clientX: 340, clientY: 148 });
      fireEvent.pointerMove(screen.getByTestId('canvas-stage'), { pointerId: 42, clientX: 500, clientY: 148 });
      expect(screen.getByTestId('drag-wire')).toBeInTheDocument();
      fireEvent.pointerUp(screen.getByTestId('canvas-stage'), { pointerId: 42, clientX: 500, clientY: 148 });
    }
    expect(screen.queryByRole('button', { name: '合成完整视频' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '尾帧续拍' }));
    await waitFor(() => expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(2));
    expect(extract).toHaveBeenCalledExactlyOnceWith('video_1');
    const child = screen.getAllByTestId('canvas-node-video')[1];
    expect(within(child).getByAltText('来源图片')).toBeInTheDocument();
    const dock = within(within(child).getByLabelText('节点创作控制'));
    expect(dock.getByAltText('尾帧')).toHaveAttribute('src', asset(99).url);
    await userEvent.click(dock.getByRole('button', { name: '预览尾帧' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(child).getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({ source_asset_id: 'frame_video_1', duration_sec: 5, resolution: '480p', quality: 'standard' })));
    await waitFor(() => expect(repo.cached(`tail-${interaction}`)?.canvas.edges).toHaveLength(2));
    expect(repo.cached(`tail-${interaction}`)?.canvas.nodes[1].sourceAssetId).toBe('frame_video_1');
  });
  it('manual merge follows ordered ancestry even when nodes and edges are stored out of order', async () => {
    const nodes = [1, 2, 3].map(i => ({ ...newNode('video', { x: (i - 1) * 444, y: 0 }), status: 'completed' as const, assetId: `video_${i}`, prompt: '接力' }));
    const edges = [{ id: 'b', sourceId: nodes[1].id, targetId: nodes[2].id, kind: 'derive' as const }, { id: 'a', sourceId: nodes[0].id, targetId: nodes[1].id, kind: 'derive' as const }];
    const { adapter, merge, repo } = chainFixture('manual-merge', [nodes[2], nodes[0], nodes[1]], edges);
    renderWithBackend(<App />, { route: '/canvas/manual-merge', adapter });
    await screen.findAllByTestId('canvas-node-video');
    const card = document.querySelector(`[data-node-id="${nodes[2].id}"]`)! as HTMLElement;
    await userEvent.click(card);
    await waitFor(() => expect(within(card).getByLabelText('派生下游节点')).toBeEnabled());
    fireEvent.click(within(card).getByLabelText('派生下游节点'), { detail: 0 });
    await userEvent.click(screen.getByRole('button', { name: '合成完整视频' }));
    await waitFor(() => expect(merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ asset_ids: ['video_1', 'video_2', 'video_3'], canvas_id: 'manual-merge' })));
    await waitFor(() => expect(repo.cached('manual-merge')?.canvas.nodes.find(n => n.assetId === 'merged_video')).toBeDefined());
    expect(repo.cached('manual-merge')?.canvas.edges).toHaveLength(3);
  });
  it('15s selection creates three editable segments and a final result, then automatically relays and merges once', async () => {
    const start = { ...newNode('video', { x: 0, y: 0 }), prompt: '第一段', count: 4 };
    const { adapter, submit, extract, merge, complete, repo } = chainFixture('auto-relay', [start]);
    const planner = vi.spyOn(adapter, 'planVideoChainPrompts').mockResolvedValue({ ok: true, mode: 'llm', prompts: ['开场抬手', '承接抬手转身', '承接转身走开'] });
    renderWithBackend(<App />, { route: '/canvas/auto-relay', adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-video'));
    await userEvent.click(screen.getByRole('button', { name: '参数', exact: true }));
    await userEvent.selectOptions(screen.getByLabelText('时长'), '15');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: /接力开关/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('slider', { name: /生成数量/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '生成 15s (3段)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(4);
    expect(planner).toHaveBeenCalledExactlyOnceWith({ prompt: '第一段', segments: 3, segment_duration_sec: 5 });
    expect(screen.getAllByText('智能拆镜')).toHaveLength(3);
    await waitFor(() => expect(repo.cached('auto-relay')?.canvas.nodes.slice(0, 3).map(n => n.prompt)).toEqual(['开场抬手', '承接抬手转身', '承接转身走开']));
    expect(screen.getByText('完整成片 (15s)')).toBeInTheDocument();
    expect(screen.getAllByTestId('edge-queued')).toHaveLength(3);
    const second = screen.getAllByTestId('canvas-node-video')[1];
    fireEvent.drop(second, { dataTransfer: { files: [new File(['image'], 'unrelated.png', { type: 'image/png' })] } });
    expect(adapter.uploadAsset).not.toHaveBeenCalled();
    await userEvent.click(second);
    expect(within(second).getByLabelText('提示词')).toBeEnabled();
    expect(within(within(second).getByLabelText('节点创作控制')).getByText('等待上段尾帧')).toBeInTheDocument();
    await userEvent.clear(within(second).getByLabelText('提示词'));
    await userEvent.type(within(second).getByLabelText('提示词'), '第二段专属运镜');
    await complete(0);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(extract).toHaveBeenNthCalledWith(1, 'video_1');
    const dock = within(within(second).getByLabelText('节点创作控制'));
    expect(dock.queryByText('等待上段尾帧')).not.toBeInTheDocument();
    expect(dock.getByAltText('尾帧')).toHaveAttribute('src', asset(99).url);
    expect(submit).toHaveBeenNthCalledWith(2, 'generate_video', expect.objectContaining({ prompt: '第二段专属运镜', source_asset_id: 'frame_video_1', duration_sec: 5 }));
    await complete(1);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    expect(extract).toHaveBeenNthCalledWith(2, 'video_2');
    await complete(2);
    await waitFor(() => expect(merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ asset_ids: ['video_1', 'video_2', 'video_3'], canvas_id: 'auto-relay' })));
    await waitFor(() => expect(repo.cached('auto-relay')?.canvas.nodes[3].assetId).toBe('merged_video'));
    expect(repo.cached('auto-relay')?.canvas.nodes.every(n => n.chainState === 'completed')).toBe(true);
    expect(submit.mock.calls.every(([, input]) => (input as any).duration_sec === 5)).toBe(true);
  });
  it('uploaded unified parent survives three 15s generations with connected, disjoint grid chains', async () => {
    const start = newSmartNode({ x: 0, y: 0 });
    const { adapter, submit, repo } = chainFixture('repeat-relay', [start]);
    renderWithBackend(<App />, { route: '/canvas/repeat-relay', adapter });
    const card = await screen.findByTestId('canvas-node-video');
    await userEvent.click(card);
    await userEvent.upload(within(card).getByLabelText('上传图片'), new File(['image'], 'photo.png', { type: 'image/png' }));
    await waitFor(() => expect(within(card).getByLabelText('派生下游节点')).toBeEnabled());
    await userEvent.type(within(card).getByLabelText('提示词'), '人物转身');
    await userEvent.click(within(card).getByRole('button', { name: '参数' }));
    await userEvent.selectOptions(screen.getByLabelText('时长'), '15');
    await userEvent.click(within(card).getByRole('button', { name: '参数' }));
    let snapshot: CanvasNode | undefined;
    for (let run = 1; run <= 3; run++) {
      await userEvent.click(within(card).getByRole('button', { name: '生成 15s (3段)' }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(run));
      await waitFor(() => expect(repo.cached('repeat-relay')?.canvas.nodes).toHaveLength(1 + run * 4));
      const doc = repo.cached('repeat-relay')!.canvas;
      const parent = doc.nodes.find(n => n.id === start.id)!;
      snapshot ??= structuredClone(parent);
      expect(parent).toEqual(snapshot);
      expect(parent).toMatchObject({ batchAssetIds: ['asset_1'], sourceAssetId: 'asset_1' });
      expect(parent.chainId).toBeUndefined();
      expect(parent.jobId).toBeUndefined();
      expect(doc.edges.filter(e => e.sourceId === parent.id)).toHaveLength(run);
      for (const edge of doc.edges.filter(e => e.sourceId === parent.id)) {
        const group = doc.nodes.filter(n => n.chainId === doc.nodes.find(n => n.id === edge.targetId)!.chainId);
        expect(group.map(n => n.chainIndex)).toEqual([1, 2, 3, 4]);
        expect(group.map(n => n.chainRole)).toEqual(['segment', 'segment', 'segment', 'merged']);
        expect(group[0].x).toBeGreaterThanOrEqual(parent.x + NODE_WIDTH + 104);
        expect(group[0].x).toBeLessThanOrEqual(parent.x + NODE_WIDTH + 104 + 736);
        expect(new Set(group.map(n => n.y)).size).toBe(2);
        expect(new Set(group.map(n => n.x)).size).toBe(2);
        group.slice(1).forEach((n, i) => expect(doc.edges.some(e => e.sourceId === group[i].id && e.targetId === n.id)).toBe(true));
      }
      expectSeparated(doc.nodes);
      expect(screen.getAllByText('完整成片 (15s)')).toHaveLength(run);
      await waitFor(() => expect(within(card).getByRole('button', { name: '生成 15s (3段)' })).toBeEnabled());
      expect(within(card).getByLabelText('派生下游节点')).toBeEnabled();
    }
  });

  it.each(['offline', 'malformed'] as const)('15s generation still uses continuity prompts with an %s planner', async failure => {
    const start = { ...newNode('video', { x: 0, y: 0 }), prompt: '暖光房间的女孩抬手，然后转身，最后走向门口', duration: 15 };
    const { adapter, submit, repo } = chainFixture(`plan-${failure}`, [start]);
    const planner = vi.spyOn(adapter, 'planVideoChainPrompts');
    if (failure === 'offline') planner.mockRejectedValue(new Error('Offline'));
    else planner.mockResolvedValue({ ok: true, mode: 'llm', prompts: ['wrong count'] });
    renderWithBackend(<App />, { route: `/canvas/plan-${failure}`, adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-video'));
    await userEvent.click(screen.getByRole('button', { name: '生成 15s (3段)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(screen.getAllByText('分段承接')).toHaveLength(3);
    const planned = repo.cached(`plan-${failure}`)!.canvas.nodes.filter(n => n.chainRole === 'segment');
    expect(planned).toHaveLength(3);
    expect(planned[0].prompt).toContain('抬手');
    expect(planned[1].prompt).toMatch(/承接上一画面.*转身/);
    expect(planned[2].prompt).toMatch(/承接上一画面.*走向门口/);
    expect(planned[1].prompt).not.toContain('抬手');
  });
  it.each(['canvas', 'job list'] as const)('relay cancellation from the %s removes the unfinished branch and keeps the completed video', async source => {
    const start = { ...newNode('video', { x: 0, y: 0 }), prompt: '接力', duration: 15 };
    const { adapter, submit, complete, extract, merge, repo } = chainFixture('cancel-relay', [start]);
    renderWithBackend(<App />, { route: '/canvas/cancel-relay', adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-video'));
    await userEvent.click(screen.getByRole('button', { name: '生成 15s (3段)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await complete(0);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    if (source === 'canvas') {
      const third = screen.getAllByTestId('canvas-node-video')[2];
      await userEvent.click(third);
      await userEvent.click(within(third).getByRole('button', { name: '取消', exact: true }));
      await waitFor(() => expect(adapter.cancelJob).toHaveBeenCalledWith('job_1'));
    } else {
      await waitFor(() => expect(repo.cached('cancel-relay')?.canvas.nodes[1].jobId).toBe('job_1'));
      await complete(1, 'cancelled');
    }
    const retained = { nodes: [{ id: start.id, assetId: 'video_1', status: 'completed', chainState: 'cancelled' }], edges: [] };
    await waitFor(() => expect(repo.cached('cancel-relay')?.canvas).toMatchObject(retained));
    // Even a late completion cannot resume the stopped relay.
    await complete(1);
    expect(repo.cached('cancel-relay')?.canvas).toMatchObject(retained);
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1);
    expect(document.querySelector('.canvas-edge')).not.toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(2); expect(extract).toHaveBeenCalledTimes(1); expect(merge).not.toHaveBeenCalled();
  });
  it('failure pauses the relay and retry resumes from that segment with its latest prompt', async () => {
    const start = { ...newNode('video', { x: 0, y: 0 }), prompt: '接力', duration: 15 };
    const { adapter, submit, complete, repo } = chainFixture('retry-relay', [start]);
    renderWithBackend(<App />, { route: '/canvas/retry-relay', adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-video'));
    await userEvent.click(screen.getByRole('button', { name: '生成 15s (3段)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await complete(0, 'failed');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('采样失败'));
    await waitFor(() => expect(repo.cached('retry-relay')?.canvas.nodes[0].chainState).toBe('paused'));
    expect(submit).toHaveBeenCalledTimes(1);
    await userEvent.clear(screen.getByLabelText('提示词'));
    await userEvent.type(screen.getByLabelText('提示词'), '修正提示词');
    await userEvent.click(screen.getByRole('button', { name: '重试', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit).toHaveBeenLastCalledWith('generate_video', expect.objectContaining({ prompt: '修正提示词', duration_sec: 5 }));
  });
  it('cancel while last-frame extraction is in flight never submits the next segment', async () => {
    const start = { ...newNode('video', { x: 0, y: 0 }), prompt: '接力', duration: 15 };
    const { adapter, submit, complete, extract, merge, repo } = chainFixture('cancel-extract', [start]);
    let release!: (asset: Asset) => void;
    extract.mockImplementationOnce(() => new Promise<Asset>(resolve => { release = resolve; }));
    renderWithBackend(<App />, { route: '/canvas/cancel-extract', adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-video'));
    await userEvent.click(screen.getByRole('button', { name: '生成 15s (3段)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await complete(0);
    await waitFor(() => expect(extract).toHaveBeenCalledTimes(1));
    const second = screen.getAllByTestId('canvas-node-video')[1];
    await userEvent.click(second);
    await userEvent.click(within(second).getByRole('button', { name: '取消', exact: true }));
    const retained = { nodes: [{ id: start.id, assetId: 'video_1', status: 'completed', chainState: 'cancelled' }], edges: [] };
    await waitFor(() => expect(repo.cached('cancel-extract')?.canvas).toMatchObject(retained));
    await act(async () => release(asset(99)));
    expect(repo.cached('cancel-extract')?.canvas).toMatchObject(retained);
    expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(1);
    expect(document.querySelector('.canvas-edge')).not.toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(merge).not.toHaveBeenCalled();
  });
  it('cancel while submitting captures and cancels the late job response without starting descendants', async () => {
    const start = { ...newNode('video', { x: 0, y: 0 }), prompt: '接力', duration: 15 };
    const { adapter, submit, jobs, merge, repo } = chainFixture('cancel-submit-relay', [start]);
    let release!: (job: Job) => void;
    submit.mockImplementationOnce(() => new Promise<Job>(resolve => { release = resolve; }));
    renderWithBackend(<App />, { route: '/canvas/cancel-submit-relay', adapter });
    await userEvent.click(await screen.findByTestId('canvas-node-video'));
    await userEvent.click(screen.getByRole('button', { name: '生成 15s (3段)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: '取消', exact: true }));
    await waitFor(() => expect(repo.cached('cancel-submit-relay')?.canvas).toMatchObject({ nodes: [], edges: [] }));
    const job = queuedVideo('late-relay');
    jobs.push(job);
    await act(async () => release(job));
    await waitFor(() => expect(adapter.cancelJob).toHaveBeenCalledWith('late-relay'));
    expect(job.status).toBe('cancelled');
    expect(repo.cached('cancel-submit-relay')?.canvas).toMatchObject({ nodes: [], edges: [] });
    expect(screen.queryByTestId('canvas-node-video')).not.toBeInTheDocument();
    expect(document.querySelector('.canvas-edge')).not.toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(merge).not.toHaveBeenCalled();
  });
  it('an interrupted merge recovers as retryable failure and retries only concatenation', async () => {
    const chainId = 'recovered-chain';
    const nodes: CanvasNode[] = [1, 2, 3, 4].map(i => ({ ...newNode('video', { x: (i - 1) * 444, y: 0 }), chainId, chainIndex: i, chainTotal: 3, chainDuration: 15, chainState: 'running', chainRole: i === 4 ? 'merged' : 'segment', prompt: '接力', status: i === 4 ? 'running' : 'completed', assetId: i < 4 ? `video_${i}` : undefined }));
    const { adapter, submit, merge, repo } = chainFixture('recovered-merge', nodes);
    renderWithBackend(<App />, { route: '/canvas/recovered-merge', adapter });
    await screen.findAllByTestId('canvas-node-video');
    const final = screen.getAllByTestId('canvas-node-video')[3];
    await userEvent.click(final);
    await waitFor(() => expect(within(final).getByRole('alert')).toHaveTextContent('上次提交被中断'));
    await userEvent.click(within(final).getByRole('button', { name: '重试', exact: true }));
    await waitFor(() => expect(merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ asset_ids: ['video_1', 'video_2', 'video_3'] })));
    expect(submit).not.toHaveBeenCalled();
    await waitFor(() => expect(repo.cached('recovered-merge')?.canvas.nodes[3].assetId).toBe('merged_video'));
  });
  it('ancestry rejects ambiguous branches and cycles instead of silently concatenating a wrong chain', () => {
    const a = { ...newNode('video', { x: 0, y: 0 }), status: 'completed' as const, assetId: 'a' }, b = { ...newNode('video', { x: 444, y: 0 }), status: 'completed' as const, assetId: 'b' };
    expect(orderedVideoChain({ ...newCanvas('cycle'), nodes: [a, b], edges: [{ id: 'ab', sourceId: a.id, targetId: b.id, kind: 'derive' }, { id: 'ba', sourceId: b.id, targetId: a.id, kind: 'derive' }] }, b.id)).toEqual([]);
  });
});


function expectSeparated(nodes: CanvasNode[]) {
  let overlap: [string, string] | null = null;
  outer: for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
    const a = nodes[i], b = nodes[j];
    if (!(a.x + NODE_WIDTH + 24 <= b.x || b.x + NODE_WIDTH + 24 <= a.x
      || a.y + NODE_HEIGHT + 24 <= b.y || b.y + NODE_HEIGHT + 24 <= a.y)) {
      overlap = [a.id, b.id]; break outer;
    }
  }
  expect(overlap).toBeNull();
}

describe('image batch summaries', () => {
  it.each([25, 5])('keeps the multiplier in parameters for a %i-image batch', async size => {
    const { adapter } = fixture(); disposables.push(adapter);
    const id = 'large-batch-count';
    const ids = Array.from({ length: size }, (_, i) => `asset_${i + 1}`);
    const canvas = newCanvas(id);
    const doc = size === 25 ? {
      ...canvas,
      nodes: ids.map((assetId, i) => ({ ...newNode('image', { x: i * 400, y: 0 }), batchId: 'summary-batch', assetId, status: 'completed' as const })),
    } : {
      ...canvas,
      nodes: [routeNode(newSmartNode({ x: 0, y: 0 }), { batchEnabled: true, batchAssetIds: ids }, mockCanvasModels)],
    };
    const repo = new CanvasRepository(false);
    repo.cache(doc);
    renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    const article = size === 25 ? (await screen.findByText('批量汇总')).closest('article')! : await screen.findByTestId('canvas-node-video');
    await userEvent.click(article);
    const card = within(article);
    expect(card.getByRole('button', { name: `批量生成 (${size})`, exact: true })).toBeInTheDocument();
    expect(card.queryByRole('slider', { name: /生成数量/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('每图张数')).not.toBeInTheDocument();
    await userEvent.click(card.getByRole('button', { name: '参数' }));
    const count = within(screen.getByTestId('canvas-parameters')).getByLabelText('每图张数');
    expect(count).toHaveValue('1');
    await userEvent.selectOptions(count, '4');
    expect(card.getByRole('button', { name: `批量生成 (${size}×4=${size * 4})`, exact: true })).toBeInTheDocument();
  });

  it.each(['video', 'image'] as const)('summarizes batch A and submits its outputs as batch B in %s mode', async mode => {
    const { adapter, submit, jobs, images } = fixture(); disposables.push(adapter);
    const publish = observeJobUpdates(adapter);
    const repo = new CanvasRepository(false);
    const id = 'batch-summary-pipeline';
    const hub = routeNode(newSmartNode({ x: 0, y: 0 }), {
      prompt: '完成 A', creationMode: 'image', batchEnabled: true, batchAssetIds: images.map(a => a.asset_id),
    }, mockCanvasModels);
    repo.cache({ ...newCanvas(id), nodes: [hub] });
    renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    const hubCard = await screen.findByTestId('canvas-node-image');
    await userEvent.click(hubCard);
    await userEvent.click(within(hubCard).getByRole('button', { name: '批量生成 (3)' }));
    await waitFor(() => expect(within(hubCard).getByRole('status')).toHaveTextContent('3 排队中'));
    expect(jobs.map(job => job.type)).toEqual(['edit_image', 'edit_image', 'edit_image']);

    const outputs = [asset(11), asset(12), asset(13)];
    images.push(...outputs);
    const outputIds = outputs.map(a => a.asset_id);
    await act(async () => {
      jobs[0] = { ...jobs[0], status: 'running' }; publish(jobs[0]);
      for (const i of [2, 1]) {
        jobs[i] = { ...jobs[i], status: 'completed', output_asset_ids: [outputIds[i]] }; publish(jobs[i]);
      }
    });
    expect(within(hubCard).getByRole('status')).toHaveTextContent('已完成 2/3 · 1 运行中');
    expect(screen.queryByText('批量汇总')).not.toBeInTheDocument();
    await act(async () => {
      jobs[0] = { ...jobs[0], status: 'completed', output_asset_ids: [outputIds[0]] }; publish(jobs[0]);
    });
    const summaryCard = (await screen.findByText('批量汇总')).closest('article')!;
    expect(hubCard).toHaveClass('is-selected');
    expect(summaryCard).not.toHaveClass('is-selected');
    await waitFor(() => expect(within(summaryCard).getAllByAltText(/输入 #/).map(img => img.getAttribute('src'))).toEqual(outputs.map(a => a.url)));
    await waitFor(() => expect(repo.cached(id)?.canvas.nodes.some(n => n.summaryOfBatchId)).toBe(true));
    const saved = repo.cached(id)!.canvas;
    const summary = saved.nodes.find(n => n.summaryOfBatchId)!;
    const children = saved.nodes.filter(n => n.batchId === summary.summaryOfBatchId);
    expect(summary).toMatchObject({ smart: true, batchEnabled: true, creationMode: 'image', batchAssetIds: outputIds, modelId: 'qwen21_stock_edit' });
    expect(children.map(n => n.batchSummarized)).toEqual([true, true, true]);
    expect(saved.edges.filter(e => e.targetId === summary.id)).toEqual(children.map(n => ({
      id: expect.any(String), kind: 'reference', sourceId: n.id, targetId: summary.id,
    })));
    expect(summary.x).toBe(Math.max(...children.map(n => n.x)) + NODE_WIDTH + FAN_OUT_ANCHOR);
    expect(summary.y).toBe((Math.min(...children.map(n => n.y)) + Math.max(...children.map(n => n.y))) / 2);
    expectSeparated(saved.nodes);

    await userEvent.click(screen.getByRole('button', { name: '整理布局' }));
    await waitFor(() => expect(repo.cached(id)?.canvas.updated_at).not.toBe(saved.updated_at));
    const arranged = repo.cached(id)!.canvas;
    expect(arranged.nodes.find(n => n.id === summary.id)!.x).toBe(
      Math.max(...arranged.nodes.filter(n => n.batchId === summary.summaryOfBatchId).map(n => n.x)) + NODE_WIDTH + FAN_OUT_ANCHOR,
    );
    expectSeparated(arranged.nodes);

    await userEvent.click(summaryCard);
    const controls = within(summaryCard);
    expect(controls.getByRole('button', { name: '批量', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(controls.getByRole('button', { name: '图片', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(controls.getByRole('button', { name: mode === 'video' ? '视频' : '图片', exact: true }));
    await userEvent.type(controls.getByLabelText('提示词'), '开始 B');
    await userEvent.click(controls.getByRole('button', { name: '批量生成 (3)' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(6));
    expect(submit.mock.calls.slice(3).map(([type, input]) => [type, (input as { source_asset_id?: string }).source_asset_id, input.prompt])).toEqual(
      outputIds.map(outputId => [mode === 'video' ? 'generate_video' : 'edit_image', outputId, '开始 B']),
    );
    await waitFor(() => expect(controls.getByRole('status')).toHaveTextContent('3 排队中'));

    const nextOutputs: Asset[] = [21, 22, 23].map(i => ({ ...asset(i), kind: mode }));
    images.push(...nextOutputs);
    await act(async () => {
      for (const [i, output] of nextOutputs.entries()) {
        jobs[i + 3] = { ...jobs[i + 3], status: 'completed', output_asset_ids: [output.asset_id] }; publish(jobs[i + 3]);
      }
    });
    await waitFor(() => {
      const nodes = repo.cached(id)!.canvas.nodes;
      expect(nodes.filter(n => n.status === 'completed')).toHaveLength(6);
      expect(nodes.filter(n => n.summaryOfBatchId)).toHaveLength(mode === 'image' ? 2 : 1);
      if (mode === 'image') expect(nodes.at(-1)?.batchAssetIds).toEqual(nextOutputs.map(a => a.asset_id));
    });
  });

  it.each([0, 1, 2])('cancelling the remainder of four images with %i outputs only summarizes two or more', async completedCount => {
    const { adapter, images, jobs } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false);
    const id = 'batch-summary-cancellation';
    const hub = routeNode(newSmartNode({ x: 0, y: 0 }), {
      batchEnabled: true, creationMode: 'image', batchAssetIds: ['asset_3'],
    }, mockCanvasModels);
    const doc = { ...newCanvas(id), nodes: [hub] };
    const group = fanOut(doc, { ...hub, count: 4 });
    const children = group.nodes.map((node, i) => {
      const jobId = `child-${i}`, outputId = i < completedCount ? images[i].asset_id : undefined;
      const status = outputId ? 'completed' : 'queued';
      jobs.push({ ...queuedVideo(jobId), type: 'edit_image', status, output_asset_ids: outputId ? [outputId] : [] });
      return { ...node, jobId, status, assetId: outputId };
    });
    repo.cache({ ...doc, nodes: [hub, ...children], edges: group.edges });
    renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    await userEvent.click((await screen.findAllByTestId('canvas-node-image'))[0]);
    expect(screen.queryByText('批量汇总')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '取消剩余排队' }));
    await waitFor(() => {
      expect(adapter.cancelJob).toHaveBeenCalledTimes(4 - completedCount);
      const nodes = repo.cached(id)!.canvas.nodes;
      expect(nodes.filter(n => n.batchId).map(n => [n.id, n.status, n.assetId])).toEqual(
        children.slice(0, completedCount).map(n => [n.id, 'completed', n.assetId]),
      );
      expect(nodes.filter(n => n.summaryOfBatchId).map(n => n.batchAssetIds)).toEqual(completedCount === 2 ? [['asset_1', 'asset_2']] : []);
    });
  });

  it('deletes a summary with one remaining reference, retaining both outputs and the summary markers across reload', async () => {
    const { adapter, images } = fixture(); disposables.push(adapter);
    const retire = vi.fn(async () => {});
    Object.assign(adapter, { changeAssetLibrary: retire });
    const repo = new CanvasRepository(false);
    const id = 'batch-summary-delete';
    const children = images.slice(0, 2).map((image, i) => ({
      ...newNode('image', { x: i * 400, y: 0 }), batchId: 'batch-a', status: 'completed' as const, assetId: image.asset_id,
    }));
    repo.cache({ ...newCanvas(id), nodes: children });
    const firstRender = renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    const card = (await screen.findByText('批量汇总')).closest('article')!;
    await userEvent.click(card);
    const controls = within(card);
    await userEvent.click(controls.getByRole('button', { name: '移除输入 1' }));
    expect(controls.getAllByAltText(/输入 #/)).toHaveLength(1);
    await userEvent.click(controls.getByRole('button', { name: '移除节点' }));
    await waitFor(() => {
      const saved = repo.cached(id)!.canvas;
      expect(saved.edges).toEqual([]);
      expect(saved.nodes).toMatchObject(children.map(({ id, assetId, status }) => ({
        id, assetId, status, batchSummarized: true,
      })));
    });
    expect(retire).not.toHaveBeenCalled();
    firstRender.unmount();
    renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    const title = screen.getByLabelText('画布标题');
    await waitFor(() => expect(title).toBeEnabled());
    fireEvent.change(title, { target: { value: '删除汇总后的画布' } });
    await waitFor(() => expect(repo.cached(id)?.canvas.title).toBe('删除汇总后的画布'));
    expect(screen.queryByText('批量汇总')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('canvas-node-image')).toHaveLength(2);
    expect(retire).not.toHaveBeenCalled();
  });

  it('waits for non-image batch members and counts only distinct completed image assets in reading order', () => {
    const batchId = 'mixed-batch';
    const node = (x: number, y: number, assetId: string): CanvasNode => ({
      ...newNode('image', { x, y }), batchId, status: 'completed', assetId,
    });
    const lower = node(0, 320, 'lower'), right = node(400, 0, 'right'), left = node(0, 20, 'left');
    const duplicate = node(400, 320, 'left');
    const video: CanvasNode = { ...newNode('video', { x: 800, y: 0 }), batchId, status: 'waiting_prev' };
    const doc = { ...newCanvas('mixed-summary'), nodes: [lower, duplicate, right, left, video] };
    expect(createBatchSummaryNodes(doc, mockCanvasModels)).toEqual({ doc, created: [] });
    video.status = 'queued';
    expect(createBatchSummaryNodes(doc, mockCanvasModels)).toEqual({ doc, created: [] });
    video.status = 'failed';
    const blocker = newNode('image', { x: video.x + NODE_WIDTH + FAN_OUT_ANCHOR, y: 160 });
    const result = createBatchSummaryNodes({ ...doc, nodes: [...doc.nodes, blocker] }, mockCanvasModels);
    expect(result.created).toHaveLength(1);
    expect(result.created[0].batchAssetIds).toEqual(['left', 'right', 'lower']);
    expect(result.doc.edges.map(e => e.sourceId)).toEqual([left.id, right.id, lower.id, duplicate.id]);
    expect(result.doc.nodes.find(n => n.id === video.id)?.batchSummarized).toBe(true);
    expect(doc.nodes.every(n => n.batchSummarized === undefined)).toBe(true);
    expectSeparated(result.doc.nodes);
    expect(createBatchSummaryNodes(result.doc, mockCanvasModels)).toEqual({ doc: result.doc, created: [] });
    const oneOutput = { ...doc, nodes: [left, duplicate, { ...right, status: 'failed' as const }] };
    expect(createBatchSummaryNodes(oneOutput, mockCanvasModels)).toEqual({ doc: oneOutput, created: [] });
  });
});

describe('compact grid arrangement and framing', () => {
  it.each([[0, 0, 0], [-1, 0, 0], [8, 3, 3], [10, 4, 3], [13, 4, 4], [17, 5, 4], [26, 5, 6]])('gridDimensions(%i) returns %i by %i', (count, cols, rows) => {
    expect(gridDimensions(count)).toEqual({ cols, rows });
  });

  it('manual completed video chains wrap every three cards and avoid occupied destinations', () => {
    const first = { ...newNode('video', { x: 0, y: 0 }), status: 'completed' as const, assetId: 'v0' };
    const doc = { ...newCanvas('manual-wrap'), nodes: [first], edges: [] } as CanvasDocument;
    for (let i = 1; i <= 7; i++) {
      const source = doc.nodes[i - 1];
      const point = layoutChainNextNode(doc, source);
      if (i === 1) expect(point).toEqual({ x: 444, y: 0 });
      if (i === 2) expect(point).toEqual({ x: 812, y: 0 });
      if (i === 3) expect(point).toEqual({ x: 0, y: 288 });
      if (i === 6) expect(point).toEqual({ x: 0, y: 576 });
      const next = { ...newNode('video', point), status: 'completed' as const, assetId: `v${i}` };
      doc.nodes.push(next); doc.edges.push({ id: `e${i}`, sourceId: source.id, targetId: next.id, kind: 'derive' });
      expectSeparated(doc.nodes);
    }
    const source = doc.nodes[2], obstacle = newNode('image', { x: 0, y: 288 });
    const prefix = { ...doc, nodes: [...doc.nodes.slice(0, 3), obstacle], edges: doc.edges.slice(0, 2) };
    const next = newNode('video', layoutChainNextNode(prefix, source));
    expect(next.x).toBe(368); expect(next.y).toBe(288);
    expectSeparated([...prefix.nodes, next]);
  });

  it.each([0, 1, 2])('edges returning %i columns use a cubic curve and share the animation path', offset => {
    const source = newNode('video', { x: offset * 368, y: 0 });
    const target = { ...newNode('video', { x: 0, y: 288 }), status: 'running' as const };
    const startX = source.x + NODE_WIDTH, path = edgePath(source, target);
    expect(path).toMatch(/^M [\d.]+ [\d.]+ C [\d.]+ [\d.]+, -[\d.]+ [\d.]+, 0 [\d.]+$/);
    expect(path).not.toMatch(/\b[HVQ]\b|NaN|undefined/);
    const [, , x1, y1, x2, y2] = path.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    expect(x1 - startX).toBeCloseTo(offset ? 180 : 174.24);
    expect(-x2).toBeCloseTo(offset ? 180 : 174.24);
    expect(y1 - PORT_Y).toBeCloseTo(46.08);
    expect(PORT_Y + 288 - y2).toBeCloseTo(46.08);
    const doc = { ...newCanvas('edge-wrap'), nodes: [source, target], edges: [{ id: 'wrap', sourceId: source.id, targetId: target.id, kind: 'derive' as const }] };
    const { container } = render(<CanvasEdgeLayer document={doc} disconnectableEdge="wrap" />);
    container.querySelectorAll('path').forEach(p => expect(p).toHaveAttribute('d', path));
    container.querySelectorAll('animateMotion').forEach(p => expect(p).toHaveAttribute('path', path));
    expect(container.querySelector('foreignObject')).toHaveAttribute('x', String(startX / 2 - 16));
    expect(container.querySelector('foreignObject')).toHaveAttribute('y', String(PORT_Y + 144 - 16));
    const forward = { ...target, x: source.x + 444, y: source.y };
    expect(edgePath(source, forward)).toBe(bezier({ x: source.x + NODE_WIDTH, y: 148 }, { x: forward.x, y: 148 }));
  });

  it('arranges chain blocks, ordinary siblings, joins, branches and disconnected communities without mutating state', () => {
    const parent = newNode('image', { x: 500, y: -1000 });
    const relay = videoRelay({ ...newCanvas('relay'), nodes: [parent] }, { ...parent, type: 'video', duration: 30, assetId: 'reference' });
    const children = Array.from({ length: 6 }, (_, i) => newNode('image', { x: i * 600, y: 200 }));
    const downstream = children.map((n, i) => newNode('image', { x: i * 600, y: 400 }));
    const isolated = newNode('image', { x: 0, y: 3000 });
    const doc: CanvasDocument = { ...newCanvas('mixed-layout'), nodes: [parent, ...relay.nodes, ...children, ...downstream, isolated], edges: [...relay.edges,
      ...children.map((n, i) => ({ id: `child${i}`, sourceId: parent.id, targetId: n.id, kind: 'derive' as const })),
      ...downstream.map((n, i) => ({ id: `down${i}`, sourceId: children[i].id, targetId: n.id, kind: 'derive' as const })),
      { id: 'join', sourceId: relay.nodes[6].id, targetId: downstream[5].id, kind: 'derive' }] };
    const snapshot = structuredClone(doc), result = autoLayoutCanvas(doc);
    expect(doc).toEqual(snapshot); expect(result.edges).toBe(doc.edges); expect(result.viewport).toBe(doc.viewport);
    expect(result.nodes.map(({ x: _x, y: _y, ...n }) => n)).toEqual(doc.nodes.map(({ x: _x, y: _y, ...n }) => n));
    expectSeparated(result.nodes);
    const chain = result.nodes.filter(n => n.chainId);
    expect(new Set(chain.map(n => n.x)).size).toBe(3); expect(new Set(chain.map(n => n.y)).size).toBe(3);
    const siblings = result.nodes.filter(n => children.some(c => c.id === n.id));
    expect(new Set(siblings.map(n => n.x)).size).toBe(3); expect(new Set(siblings.map(n => n.y)).size).toBe(2);
    expect(chain[0].x).toBe(result.nodes[0].x + 444);
    expect(result.nodes.at(-1)!.y).toBe(Math.max(...result.nodes.slice(0, -1).map(n => n.y + NODE_HEIGHT)) + 56);
    expect(autoLayoutCanvas(result)).toEqual(result);
  });

  it('handles cycles and ignores dangling edges while preserving every node', () => {
    const nodes = [newNode('image', { x: 0, y: 0 }), newNode('image', { x: 0, y: 0 })];
    const doc: CanvasDocument = { ...newCanvas('cyclic-layout'), nodes, edges: [
      { id: 'ab', sourceId: nodes[0].id, targetId: nodes[1].id, kind: 'derive' },
      { id: 'ba', sourceId: nodes[1].id, targetId: nodes[0].id, kind: 'derive' },
      { id: 'missing', sourceId: 'missing', targetId: nodes[1].id, kind: 'derive' }] };
    expectSeparated(autoLayoutCanvas(doc).nodes);
    expect(autoLayoutCanvas(doc).nodes).toHaveLength(2);
    const empty = newCanvas('empty');
    expect(autoLayoutCanvas(empty)).toBe(empty);
  });

  it('the arrange button compacts a stretched relay and fits it immediately', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    const start = { ...newNode('video', { x: 0, y: 0 }), duration: 30 };
    const group = videoRelay({ ...newCanvas('arrange-ui'), nodes: [start] }, start);
    const nodes = group.nodes.map((n, i) => ({ ...n, x: i * 444, y: 0, chainState: 'paused' as const }));
    const repo = new CanvasRepository(false);
    repo.cache({ ...newCanvas('arrange-ui'), nodes, edges: group.edges });
    renderWithBackend(<App />, { route: '/canvas/arrange-ui', adapter });
    const button = await screen.findByRole('button', { name: '整理布局' });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    await waitFor(() => expect(repo.cached('arrange-ui')?.canvas.nodes[3].x).toBe(0));
    const saved = repo.cached('arrange-ui')!.canvas;
    expectSeparated(saved.nodes); expect(saved.viewport.zoom).toBeLessThan(1);
    expect(saved.nodes.every(n => n.chainState === 'paused')).toBe(true);
    for (const node of saved.nodes) {
      expect(node.x * saved.viewport.zoom + saved.viewport.x).toBeGreaterThanOrEqual(49);
      expect((node.x + NODE_WIDTH) * saved.viewport.zoom + saved.viewport.x).toBeLessThanOrEqual(951);
      expect(node.y * saved.viewport.zoom + saved.viewport.y).toBeGreaterThanOrEqual(99);
      expect((node.y + NODE_HEIGHT) * saved.viewport.zoom + saved.viewport.y).toBeLessThanOrEqual(721);
    }
  });

  it.each(['cards', 'batch', 'relay', 'visible', 'pan'] as const)('multi-node %s generation frames only clipped groups and never zooms in', async mode => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const original = { ...newNode(mode === 'cards' || mode === 'visible' || mode === 'pan' ? 'image' : 'video', { x: mode === 'pan' ? 2000 : 0, y: 0 }), prompt: '生成', count: 4,
      ...(mode === 'batch' ? { batchEnabled: true, batchAssetIds: ['asset_1', 'asset_2'] } : {}), ...(mode === 'relay' ? { duration: 15 } : {}) };
    vi.spyOn(adapter, 'planVideoChainPrompts').mockResolvedValue({ ok: true, mode: 'fallback', prompts: ['一', '二', '三'] });
    const viewport = mode === 'visible' || mode === 'pan' ? { x: 200, y: 200, zoom: .4 } : { x: 800, y: 500, zoom: 1 };
    const repo = new CanvasRepository(false), id = `frame-${mode}`;
    repo.cache({ ...newCanvas(id), nodes: [original], viewport });
    renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    await userEvent.click(await screen.findByTestId(`canvas-node-${original.type}`));
    await userEvent.click(screen.getByRole('button', { name: mode === 'relay' ? '生成 15s (3段)' : mode === 'batch' ? '批量生成 (2×4)' : '生成 (4)', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    await waitFor(() => expect(repo.cached(id)!.canvas.nodes.length).toBeGreaterThan(1));
    const saved = repo.cached(id)!.canvas;
    if (mode === 'visible') expect(saved.viewport).toEqual(viewport);
    else {
      expect(saved.viewport).not.toEqual(viewport); expect(saved.viewport.zoom).toBeLessThanOrEqual(viewport.zoom);
      if (mode === 'pan') expect(saved.viewport.zoom).toBe(.4);
      expect(saved.viewport.zoom).toBeGreaterThanOrEqual(.25);
      for (const node of saved.nodes) {
        expect(node.x * saved.viewport.zoom + saved.viewport.x).toBeGreaterThanOrEqual(49);
        expect((node.x + NODE_WIDTH) * saved.viewport.zoom + saved.viewport.x).toBeLessThanOrEqual(951);
        expect(node.y * saved.viewport.zoom + saved.viewport.y).toBeGreaterThanOrEqual(99);
        expect((node.y + NODE_HEIGHT) * saved.viewport.zoom + saved.viewport.y).toBeLessThanOrEqual(721);
      }
    }
  });
});

describe('preserved reference parents and repeated group placement', () => {
  it.each([
    ['video', 1, 1, false], ['image', 1, 1, false], ['image', 2, 1, false],
    ['video', 1, 4, false], ['image', 1, 4, false], ['image', 2, 4, false],
    ['video', 2, 2, true],
  ] as const)('%s with %i uploads, count %i, batch %s preserves the parent across three generations', async (mode, refs, count, batch) => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const repo = new CanvasRepository(false), id = 'preserve-upload';
    repo.cache(newCanvas(id));
    renderWithBackend(<App />, { route: `/canvas/${id}`, adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 100, clientY: 100 });
    const card = screen.getByTestId('canvas-node-video');
    await userEvent.upload(within(card).getByLabelText('上传图片'), Array.from({ length: refs }, (_, i) => new File(['img'], `${i}.png`, { type: 'image/png' })));
    await waitFor(() => expect(within(card).getByLabelText('派生下游节点')).toBeEnabled());
    if (mode === 'image') await userEvent.click(within(card).getByRole('button', { name: '图片', exact: true }));
    if (batch) await userEvent.click(within(card).getByRole('button', { name: '批量', exact: true }));
    fireEvent.change(within(card).getByRole('slider', { name: /生成数量/ }), { target: { value: String(count) } });
    await userEvent.type(within(card).getByLabelText('提示词'), '暖光下转身');
    const parentId = card.getAttribute('data-node-id')!;
    const expectedCount = batch ? refs * count : count;
    let snapshot: CanvasNode | undefined;
    for (let run = 1; run <= 3; run++) {
      await userEvent.click(within(card).getByRole('button', { name: batch ? `批量生成 (${refs}×${count})` : count > 1 ? `生成 (${count})` : '生成', exact: true }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(run * expectedCount));
      await waitFor(() => expect(repo.cached(id)?.canvas.nodes.filter(n => n.jobId)).toHaveLength(run * expectedCount));
      const saved = repo.cached(id)!.canvas, parent = saved.nodes.find(n => n.id === parentId)!;
      snapshot ??= structuredClone(parent);
      expect(parent).toEqual(snapshot);
      expect(parent.jobId).toBeUndefined();
      expect(parent.batchAssetIds).toHaveLength(refs);
      expect(saved.edges.filter(e => e.sourceId === parentId)).toHaveLength(run * expectedCount);
      expectSeparated(saved.nodes);
      expect(Math.min(...saved.nodes.filter(n => n.id !== parentId).map(n => n.x))).toBe(parent.x + NODE_WIDTH + 104);
      await waitFor(() => expect(within(card).getByLabelText('派生下游节点')).toBeEnabled());
    }
  });

  it.each([1, 4, 12])('places %i-card groups for 30 rounds without overlap or unbounded rightward drift', count => {
    const parent = { ...newSmartNode({ x: 0, y: 0 }), batchAssetIds: ['asset_1'] };
    const doc = { ...newCanvas('dense'), nodes: [parent] };
    // More than the former bounded search range, including an obstacle inside the group's rectangle.
    doc.nodes.push(newNode('image', { x: 444, y: -2000 }));
    for (let run = 0; run < 30; run++) {
      const points = layoutFanOutNodes(doc, parent, count);
      const width = Math.max(...points.map(p => p.x)) - points[0].x + NODE_WIDTH;
      expect(points[0].x).toBeLessThanOrEqual(444 + Math.max(736, width + 28));
      doc.nodes.push(...points.map(p => newNode('image', p)));
      expectSeparated(doc.nodes);
    }
  });

  it('manual output-port derivations from one uploaded parent never overlap', async () => {
    const { adapter } = fixture(); disposables.push(adapter);
    const parent = { ...newSmartNode({ x: 0, y: 0 }), batchAssetIds: ['asset_1'] };
    const repo = new CanvasRepository(false);
    repo.cache({ ...newCanvas('manual-repeat'), nodes: [parent] });
    renderWithBackend(<App />, { route: '/canvas/manual-repeat', adapter });
    const card = await screen.findByTestId('canvas-node-video');
    for (let run = 1; run <= 3; run++) {
      await userEvent.click(card);
      await userEvent.click(within(card).getByLabelText('派生下游节点'));
      await userEvent.click(screen.getByRole('button', { name: '图生视频' }));
      await waitFor(() => expect(document.querySelectorAll('[data-node-id]')).toHaveLength(run + 1));
    }
    await waitFor(() => expect(repo.cached('manual-repeat')?.canvas.nodes).toHaveLength(4));
    expectSeparated(repo.cached('manual-repeat')!.canvas.nodes);
  });
});

describe('directive routing and four-priority group placement', () => {
  const at = (x: number, y: number) => newNode('image', { x, y });
  const docWith = (nodes: CanvasNode[]) => ({ ...newCanvas('priorities'), nodes });
  it('keeps a clear original location, then uses column two and three before going above', () => {
    const points = [{ x: 0, y: 0 }];
    expect(placeNodeGroup(docWith([]), points)).toEqual(points);
    expect(placeNodeGroup(docWith([at(0, 0)]), points)).toEqual([{ x: 368, y: 0 }]);
    expect(placeNodeGroup(docWith([at(0, 0), at(368, 0)]), points)).toEqual([{ x: 736, y: 0 }]);
    expect(placeNodeGroup(docWith([at(0, 0), at(368, 0), at(736, 0)]), points)).toEqual([{ x: 0, y: -288 }]);
  });
  it('tries the right of each upper row, then a second upper row, then falls below', () => {
    const row = (y: number) => [0, 368, 736].map(x => at(x, y));
    const base = row(0), points = [{ x: 0, y: 0 }];
    expect(placeNodeGroup(docWith([...base, at(0, -288)]), points)).toEqual([{ x: 368, y: -288 }]);
    expect(placeNodeGroup(docWith([...base, ...row(-288)]), points)).toEqual([{ x: 0, y: -576 }]);
    const blocked = [...base, ...row(-288), ...row(-576)];
    expect(placeNodeGroup(docWith(blocked), points)).toEqual([{ x: 0, y: 288 }]);
    expect(placeNodeGroup(docWith([...blocked, at(0, 288)]), points)).toEqual([{ x: 368, y: 288 }]);
  });
  it('uses obstacle edges, safe gaps and exclusion while preserving an irregular group shape', () => {
    const blocker = at(10, 0), points = [{ x: 0, y: 0 }, { x: 368, y: 288 }, { x: 0, y: 576 }];
    expect(placeNodeGroup(docWith([blocker]), points, blocker.id)).toEqual(points);
    const shifted = placeNodeGroup(docWith([blocker]), points);
    expect(shifted[0]).toEqual({ x: 378, y: 0 });
    expect(shifted.map(p => ({ x: p.x - shifted[0].x, y: p.y - shifted[0].y }))).toEqual(points);
    expectSeparated([blocker, ...shifted.map(p => at(p.x, p.y))]);
  });
  it.each(['image', 'edit', 'video'] as const)('%s exposes a dock directive and submits directive-only with matching snapshot', async mode => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const image = await adapter.createPromptPreset({ name: '旧改图指令', prompt: ' image directive ', scope: 'edit', apply_mode: 'replace', active: false });
    await adapter.createPromptPreset({ name: '通用图片指令', prompt: 'all directive', scope: 'all', apply_mode: 'append', active: false });
    const video = await adapter.createPromptPreset({ name: '视频运镜指令', prompt: ' video directive ', scope: 'video', apply_mode: 'append', active: false });
    renderWithBackend(<App />, { route: '/canvas/directive-' + mode, adapter });
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 300, clientY: 200 });
    if (mode === 'edit') await userEvent.upload(screen.getByLabelText('上传图片'), new File(['x'], 'source.png', { type: 'image/png' }));
    if (mode !== 'video') await userEvent.click(screen.getByRole('button', { name: '图片', exact: true }));
    const trigger = screen.getByTestId('canvas-directive-btn');
    expect(trigger.closest('.canvas-dock-bar')).not.toBeNull();
    expect(screen.queryByTestId('canvas-parameters')).toBeNull();
    await userEvent.click(trigger);
    const menu = await screen.findByTestId('canvas-directive-menu');
    const directive = mode === 'video' ? video : image;
    expect(within(menu).queryByText(mode === 'video' ? image.name : video.name)).toBeNull();
    if (mode !== 'video') expect(within(menu).getByText('通用图片指令')).toBeInTheDocument();
    await userEvent.click(within(menu).getByText(directive.name));
    expect(trigger).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledWith(mode === 'edit' ? 'edit_image' : mode === 'video' ? 'generate_video' : 'generate_image', expect.objectContaining({ prompt: directive.prompt.trim(), user_prompt: '', [mode === 'edit' ? 'preset_snapshot' : 'style_snapshot']: expect.objectContaining({ id: directive.id }) }));
  });
  it('route changes drop mismatched directives and submit ignores an incompatible saved snapshot', async () => {
    const { adapter, submit } = fixture(); disposables.push(adapter);
    const image = { id: 'saved', name: 'image', scope: 'all' as const, apply_mode: 'append' as const, prompt: 'image prompt' };
    const node = { ...newSmartNode({ x: 0, y: 0 }), creationMode: 'image' as const, type: 'image' as const, prompt: 'user', stylePack: image };
    const video = routeNode(node, { creationMode: 'video' }, mockCanvasModels);
    expect(video.stylePack).toBeNull();
    expect(routeNode({ ...video, stylePack: { ...image, scope: 'video' } }, { creationMode: 'image' }, mockCanvasModels).stylePack).toBeNull();
    await submitNode(adapter, { ...video, stylePack: image });
    expect(submit.mock.calls[0][1]).toMatchObject({ prompt: 'user', style_snapshot: null });
  });
});

it('canvas management opens the matching tab and refreshes new directives without remounting', async () => {
  const { adapter } = fixture(); disposables.push(adapter);
  renderWithBackend(<App />, { route: '/canvas/manage-directives', adapter });
  await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
  fireEvent.doubleClick(screen.getByTestId('canvas-stage'));
  await userEvent.click(screen.getByTestId('canvas-directive-btn'));
  await userEvent.click(within(await screen.findByTestId('canvas-directive-menu')).getByText('管理指令'));
  const modal = await screen.findByTestId('desktop-presets-modal');
  expect(within(modal).getByRole('button', { name: '视频指令', exact: true })).toHaveClass('is-active');
  await userEvent.click(within(modal).getByTestId('preset-add-new-btn'));
  await userEvent.type(within(modal).getByLabelText('指令名称'), '新增运镜');
  await userEvent.type(within(modal).getByLabelText(/指令内容/), '缓慢推进');
  await userEvent.click(within(modal).getByRole('button', { name: '保存', exact: true }));
  await within(modal).findByText('新增运镜');
  await userEvent.click(within(modal).getByLabelText('关闭窗口'));
  await userEvent.click(screen.getByTestId('canvas-directive-btn'));
  expect(await within(screen.getByTestId('canvas-directive-menu')).findByText('新增运镜')).toBeInTheDocument();
});

it('drops the removed legacy canvas LoRA and keeps manual enable/disable through mode changes and reload', async () => {
  const { adapter, submit } = fixture(); disposables.push(adapter);
  vi.spyOn(adapter, 'listKreaLoras').mockResolvedValue([{
    id: 'ink_wash_style', display_name: 'Ink Wash Style', available: true,
    compatible_models: ['qwen21_stock_t2i'], compatibility_status: { qwen21_stock_t2i: 'PASS' },
    default_strength: .8, min_strength: .2, max_strength: 1.5, strength_step: .05, category: '自定义',
  } as any]);
  const repo = new CanvasRepository(false);
  const canvasId = 'canvas-lora-migration';
  repo.cache({ ...newCanvas(canvasId), nodes: [routeNode(newSmartNode({ x: 200, y: 100 }), {
    creationMode: 'image', prompt: 'mountain lake',
  }, mockCanvasModels)] });
  const cached = repo.cached(canvasId)!.canvas;
  cached.nodes[0].loras = [{ id: 'qwen21_fix', strength: 1 }];
  repo.cache(cached);
  const open = () => renderWithBackend(<App />, { route: '/canvas/' + canvasId, adapter });
  const first = open();
  const node = await screen.findByTestId('canvas-node-image');
  fireEvent.click(node);
  await waitFor(() => expect(within(node).getByRole('button', { name: '参数' })).not.toHaveTextContent('LoRA'));
  const panel = await openCanvasParameters(node);
  const toggle = within(panel).getByLabelText('启用 LoRA');
  expect(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(toggle).toBeChecked();
  expect(within(panel).getByLabelText('选择 LoRA')).toHaveValue('ink_wash_style');
  expect(within(panel).getByLabelText('LoRA Strength')).toHaveValue('0.8');
  await userEvent.click(toggle);
  await userEvent.selectOptions(within(panel).getByLabelText('画幅比例'), '1:1');
  expect(within(panel).getByLabelText('启用 LoRA')).not.toBeChecked();
  await userEvent.keyboard('{Escape}');
  await userEvent.click(within(node).getByRole('button', { name: '视频', exact: true }));
  await userEvent.click(within(node).getByRole('button', { name: '图片', exact: true }));
  await waitFor(() => expect(repo.cached(canvasId)?.canvas.nodes[0]).toMatchObject({ loraDisabled: true, loras: [] }));
  first.unmount();

  open();
  const restored = await screen.findByTestId('canvas-node-image');
  fireEvent.click(restored);
  const restoredPanel = await openCanvasParameters(restored);
  expect(within(restoredPanel).getByLabelText('启用 LoRA')).not.toBeChecked();
  await userEvent.keyboard('{Escape}');
  await userEvent.click(within(restored).getByRole('button', { name: '生成', exact: true }));
  await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_image', expect.objectContaining({ loras: [] })));
});

it('shares workbench preferences with new canvas cards and retains canvas edits across reopen', async () => {
  const { adapter } = fixture(); disposables.push(adapter);
  const workspace = (await adapter.getWorkspace()).workspace_id;
  const image = await adapter.createPromptPreset({ name: '画布色彩', prompt: 'muted colors', scope: 'image', apply_mode: 'append', active: false });
  const video = await adapter.createPromptPreset({ name: '推镜指令', prompt: 'dolly forward', scope: 'video', apply_mode: 'append', active: false });
  const qwen = 'qwen21_stock_t2i';
  const loraId = 'ink_wash_style';
  vi.spyOn(adapter, 'listKreaLoras').mockResolvedValue([{
    id: loraId, display_name: 'Ink Wash Style', available: true,
    compatible_models: [qwen], compatibility_status: { [qwen]: 'PASS' },
    min_strength: .5, max_strength: 2, strength_step: .05, default_strength: .8,
  } as any]);
  updateLastUsedConfig(workspace, {
    mode: 'image',
    image: { modelId: qwen, aspectRatio: '16:9', quality: 'standard', count: 3, loraEnabled: true, loraId, loraStrength: 1.25, directiveId: image.id, prompt: 'Workbench image' },
    video: { aspectRatio: '9:16', resolution: '720p', duration: 20, fast: false, count: 4, directiveId: video.id, prompt: 'Workbench video' },
  });
  const open = () => renderWithBackend(<App />, { route: '/canvas/shared-config', adapter });
  const view = open();
  await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
  fireEvent.doubleClick(screen.getByTestId('canvas-stage'));
  const first = screen.getByTestId('canvas-node-image');
  expect(within(first).getByLabelText('提示词')).toHaveValue('Workbench image');
  expect(within(first).getByRole('slider', { name: /生成数量/ })).toHaveValue('3');
  expect(within(first).getByTestId('canvas-directive-btn')).toHaveTextContent(image.name);
  const panel = await openCanvasParameters(first);
  expect(within(panel).getByLabelText('画幅比例')).toHaveValue('16:9');
  expect(within(panel).getByTestId('canvas-model-folder-toggle')).toHaveTextContent(modelById(qwen).shortLabel);
  expect(within(panel).getByLabelText('LoRA Strength')).toHaveValue('1.25');
  await userEvent.click(within(panel).getByLabelText('启用 LoRA'));
  await userEvent.selectOptions(within(panel).getByLabelText('画幅比例'), '1:1');
  await userEvent.keyboard('{Escape}');
  fireEvent.change(within(first).getByLabelText('提示词'), { target: { value: 'Canvas image' } });
  await userEvent.click(within(first).getByRole('button', { name: '视频', exact: true }));
  expect(within(first).getByLabelText('提示词')).toHaveValue('Canvas image');
  const secondClickAt = performance.now() + 501;
  const clock = vi.spyOn(performance, 'now').mockReturnValue(secondClickAt);
  try {
    fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 720, clientY: 100 });
  } finally {
    clock.mockRestore();
  }
  const second = screen.getAllByTestId('canvas-node-video')[1];
  expect(within(second).getByLabelText('提示词')).toHaveValue('Workbench video');
  expect(within(second).getByTestId('canvas-directive-btn')).toHaveTextContent(video.name);
  expect(within(second).getByTestId('video-fast-toggle')).toHaveAttribute('aria-pressed', 'false');
  const videoPanel = await openCanvasParameters(second);
  expect(within(videoPanel).getByLabelText('画幅比例')).toHaveValue('9:16');
  expect(within(videoPanel).getByLabelText('分辨率')).toHaveValue('720p');
  expect(within(videoPanel).getByLabelText('时长')).toHaveValue('20');
  expect(within(videoPanel).queryByTestId('canvas-model-folder-toggle')).toBeNull();
  await userEvent.keyboard('{Escape}');

  fireEvent.change(within(second).getByLabelText('提示词'), { target: { value: '' } });
  expect(loadLastUsedConfig(workspace)).toMatchObject({
    mode: 'video',
    image: { modelId: qwen, editModelId: 'qwen21_stock_edit', loraEnabled: false, loraId, loraStrength: 1.25, aspectRatio: '1:1', prompt: 'Canvas image' },
    video: { modelId: 'wan22_cinema_i2v', directiveId: video.id, prompt: '', duration: 20, count: 4 },
  });
  await waitFor(() => expect(new CanvasRepository(false).cached('shared-config')?.canvas.nodes[1].prompt).toBe(''));
  view.unmount();
  const reopened = open();
  await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
  fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 1100, clientY: 100 });
  const third = screen.getAllByTestId('canvas-node-video')[2];
  expect(within(third).getByLabelText('提示词')).toHaveValue('');
  await userEvent.click(within(third).getByRole('button', { name: '图片', exact: true }));
  expect(within(third).getByLabelText('提示词')).toHaveValue('Canvas image');
  const restored = await openCanvasParameters(third);
  expect(within(restored).getByLabelText('启用 LoRA')).not.toBeChecked();
  expect(within(restored).getByLabelText('画幅比例')).toHaveValue('1:1');

  reopened.unmount();
  setSavedViewMode('mobile');
  const workbench = renderWithBackend(<App />, { route: '/work', adapter });
  await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('1:1'));
  expect(screen.getByTestId('count-chip')).toHaveTextContent('1');
  expect(screen.getByTestId('composer-input')).toHaveValue('');
  fireEvent.change(screen.getByTestId('composer-input'), { target: { value: 'Back from workbench' } });
  await userEvent.click(screen.getByTestId('composer-submit'));
  await waitFor(() => expect(loadLastUsedConfig(workspace).image.prompt).toBe('Back from workbench'));
  expect(screen.getByTestId('composer-input')).toHaveValue('');
  expect(loadLastUsedConfig(workspace).image.count).toBe(3);
  workbench.unmount();

  open();
  await waitFor(() => expect(screen.getByLabelText('画布标题')).toBeEnabled());
  fireEvent.doubleClick(screen.getByTestId('canvas-stage'), { clientX: 1200, clientY: 100 });
  const latest = screen.getAllByTestId('canvas-node-image').at(-1)!;
  expect(within(latest).getByLabelText('提示词')).toHaveValue('Back from workbench');
  expect(within(latest).getByRole('slider', { name: /生成数量/ })).toHaveValue('3');
});

it('hides image/batch mode buttons on a completed video node and triggers Nomos 2x upscale', async () => {
  const { adapter, images, submit } = fixture(); disposables.push(adapter);
  images.push({
    asset_id: 'video_asset_1',
    title: '视频 1',
    kind: 'video',
    url: 'https://example.com/v.mp4',
    created_at: '2026-11-29T00:00:00Z',
    source: 'mock',
  });
  const repo = new CanvasRepository(false);
  const canvasId = 'canvas-video-upscale-btn';
  repo.cache({
    ...newCanvas(canvasId),
    nodes: [{
      ...newNode('video', { x: 180, y: 120 }, 'asset_1'),
      modelId: 'wan22_cinema_i2v',
      status: 'completed',
      assetId: 'video_asset_1',
      prompt: 'Real-time eating',
    }],
  });
  renderWithBackend(<App />, { route: '/canvas/' + canvasId, adapter });
  const videoNode = await screen.findByTestId('canvas-node-video');
  fireEvent.click(videoNode);
  expect(within(videoNode).queryByRole('button', { name: '图片', exact: true })).not.toBeInTheDocument();
  expect(within(videoNode).queryByRole('button', { name: '批量', exact: true })).not.toBeInTheDocument();
  const upscaleBtn = await within(videoNode).findByRole('button', { name: '2× 超分', exact: true });
  await userEvent.click(upscaleBtn);
  await waitFor(() => expect(submit).toHaveBeenCalledWith('upscale', expect.objectContaining({
    source_asset_id: 'video_asset_1',
    scale: 2,
    kind: 'video',
  })));
  await waitFor(() => expect(screen.getAllByTestId('canvas-node-video')).toHaveLength(2));
  const upscaleCard = screen.getAllByTestId('canvas-node-video')[1];
  expect(within(upscaleCard).getByText('视频超分')).toBeInTheDocument();
});

it('submits canvas motion and cinema quality and preserves both in batch and relay children', async () => {
  const user = userEvent.setup();
  const { adapter, submit } = fixture(); disposables.push(adapter);
  const id = 'canvas-cinema-motion';
  const cinema = { ...newNode('video', { x: 180, y: 120 }, 'asset_1'),
    modelId: 'wan22_cinema_i2v', fast: false, prompt: '挥刀后迅速转身' };
  const doc = { ...newCanvas(id), nodes: [cinema] };
  const repo = new CanvasRepository(false);
  repo.cache(doc);
  renderWithBackend(<App />, { route: '/canvas/' + id, adapter });
  const card = await screen.findByTestId('canvas-node-video');
  fireEvent.click(card);
  const params = await openCanvasParameters(card);
  const motion = within(params).getByTestId('canvas-video-motion-select');
  const quality = within(params).getByTestId('canvas-video-quality-select');
  expect(motion).toHaveValue('1.15');
  expect(quality).toHaveValue('standard');
  await user.selectOptions(motion, '1.3');
  await user.selectOptions(quality, 'hd');
  expect(within(card).getByRole('button', { name: '参数' })).toHaveTextContent('动感 · 高精');
  await user.keyboard('{Escape}');
  await user.click(within(card).getByRole('button', { name: '生成', exact: true }));
  await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
    model_id: cinema.modelId, motion_amplitude: 1.3, quality: 'hd', source_asset_id: 'asset_1',
  })));

  const configured = { ...cinema, motionAmplitude: 1.3, quality: 'hd' as const, duration: 15 };
  const batch = fanOut(doc, { ...configured, batchEnabled: true, batchAssetIds: ['asset_1', 'asset_2'] });
  const relay = videoRelay(doc, configured);
  expect(batch.nodes).toHaveLength(2);
  expect(relay.nodes.filter(node => node.chainRole === 'segment')).toHaveLength(3);
  for (const child of [...batch.nodes, ...relay.nodes]) {
    expect(child).toMatchObject({ motionAmplitude: 1.3, quality: 'hd' });
  }
});

it('passes cinematic settings through the gateway adapter in both directions', async () => {
  const gateway = new AgentGatewayAdapter();
  const backend = new AgentGatewayBackendAdapter(gateway, undefined, { skipGateway: false });
  vi.spyOn(gateway, 'ensureSession').mockResolvedValue({ workspace: { workspace_id: 'work' }, conversation: { conversation_id: 'session' } } as never);
  vi.spyOn(gateway, 'connect').mockImplementation(() => {});
  const request = vi.spyOn(gateway, 'fetchJson').mockResolvedValue({ job_id: 'cinema' });
  const input = { model_id: 'wan22_cinema_i2v', source_asset_id: 'frame', quality: 'hd', motion_amplitude: 1.3,
    aspect_ratio: '16:9', prompt: '挥刀' } as const;
  vi.spyOn(gateway, 'getJob').mockResolvedValue({ job_id: 'cinema', tool: 'generate_video', status: 'queued', output_asset_ids: [],
    request_snapshot: { version: 1, mode: 'video', ...input, high_steps: 6 } as Job['request_snapshot'] });
  const job = await backend.submitJob('generate_video', input);
  expect(JSON.parse(String(request.mock.lastCall?.[1]?.body))).toMatchObject({ tool: 'generate_video', input });
  expect(job.input).toMatchObject(input);
  expect(job.request_snapshot).toMatchObject({ quality: 'hd', motion_amplitude: 1.3, high_steps: 6 });
});
