
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { CAMERA_VIDEO_MODEL_ID, CONTROL_VIDEO_MODEL_ID, MUX_VIDEO_MODEL_ID, S2V_VIDEO_MODEL_ID, SPEECH_MODEL_ID } from '../src/config/creationModels';
import { CanvasPage } from '../src/modules/canvas/CanvasPage';
import { mockCanvasModels, type CanvasModelOption } from '../src/modules/canvas/CanvasNodeCard';
import { ensureCanvasRefCodes, newCanvas, newNode, normalizeCanvasVideoModel, normalizeRefCode, type CanvasDocument } from '../src/modules/canvas/canvasModel';
import { pruneCanvasAsset, validCanvas } from '../src/modules/canvas/canvasRepository';
import { mergeCanvasUpdate, type DirectorConfig } from '../src/modules/canvas/canvasAgentExecutor';
import type { Asset } from '../src/types/domain';
import { renderWithBackend } from './utils';

const asset = { asset_id: 'director-fixture-image', title: '港口', kind: 'image' as const, url: 'data:image/png;base64,AA==', created_at: '', source: 'mock' };
const privateNote = '港口定妆内部注释';
const oldDoc = (id = 'director-fixture') => ({
  ...newCanvas(id), revision: 1,
  nodes: [{ ...newNode('image', { x: 70, y: 100 }), id: 'legacy-image', status: 'completed' as const, assetId: asset.asset_id,
    agentNote: privateNote, agentRole: 'anchor' as const, noteSource: 'vision' as const },
    { ...newNode('video', { x: 455, y: 100 }), id: 'legacy-video' }],
});
const configFixture: DirectorConfig = {
  provider: 'deepseek', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash', reasoning_effort: 'high',
  auto_execute: true, vision_auto_caption: true, has_api_key: true, api_key_masked: 'sk-****0000',
  active_style_skill: null,
  style_skills: [{ id: 'creamy-cn-aesthetic', name: '奶油国漫', summary: '20步厚涂 · 东方清冷治愈审美' }],
  models: [
    { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', vision: true, efforts: ['none', 'low', 'high', 'max'] },
    { id: 'local-qwen', label: '本地 Qwen3.6', vision: false, efforts: ['none'] },
  ],
};
const assets = new Set<MockBackendAdapter>();
let fixtureId = 0;
beforeEach(() => {
  localStorage.clear();
  vi.stubEnv('VITE_AGENT_GATEWAY_URL', 'http://127.0.0.1:1');
});
afterEach(async () => {
  cleanup();
  // Unmount can schedule a final save. Let it use the fixture's transport.
  await new Promise(resolve => setTimeout(resolve, 0));
  assets.forEach(a => a.dispose()); assets.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
});

function testGateway(styleSkills = configFixture.style_skills, includeStage = false, seed?: (canvas: CanvasDocument) => CanvasDocument,
  fixtures: { assets?: Asset[]; catalog?: CanvasModelOption[] } = {}) {
  const adapter = new MockBackendAdapter({ seedJobs: false, enableStorage: false, useNetworkLatency: false });
  adapter.capabilities = { ...adapter.capabilities, real_jobs: true };
  assets.add(adapter);
  vi.spyOn(adapter, 'getAsset').mockImplementation(async id => id === asset.asset_id ? asset : fixtures.assets?.find(item => item.asset_id === id) ?? null);
  vi.spyOn(adapter, 'listJobs').mockResolvedValue([]);
  let canvas: CanvasDocument = oldDoc('director-fixture-' + ++fixtureId);
  if (includeStage) canvas = { ...canvas, nodes: [...canvas.nodes, { ...newNode('stage3d', { x: 70, y: 425 }), id: 'director-stage' }] };
  if (seed) canvas = seed(canvas);
  let config = structuredClone({ ...configFixture, style_skills: styleSkills });
  let error: string | undefined;
  const dispatched: Record<string, unknown>[] = [], configWrites: Record<string, unknown>[] = [], configTests: Record<string, unknown>[] = [];
  const canvasWrites: CanvasDocument[] = [];
  const submitted = vi.fn(), retirement = vi.fn();
  const manualSubmit = vi.spyOn(adapter, 'submitJob').mockImplementation(async (type, input) => ({
    job_id: 'manual-job', type, input, status: 'queued', progress: 0, output_asset_ids: [], created_at: '', updated_at: '',
  }));
  const stats = { created: 3, updated: 0, rerun: 0, deleted: 0, cancelled: 0, memoryUpdated: false, gpuJobCount: 3, pipelineCount: 2, links: 2 };
  function execute() {
    const anchor = { ...newNode('image', { x: 850, y: 100 }), id: 'anchor', refCode: 'I02', status: 'queued' as const, pipelineState: 'running' as const, jobId: 'root-job', pipelineId: 'p1' };
    const shot = { ...newNode('image', { x: 1240, y: 100 }), id: 'shot', refCode: 'I03', status: 'waiting_upstream' as const, pipelineState: 'waiting_upstream' as const, pipelineId: 'p1' };
    const video = { ...newNode('video', { x: 1630, y: 100 }), id: 'final', refCode: 'V02', status: 'waiting_upstream' as const, pipelineState: 'waiting_upstream' as const, pipelineId: 'p1' };
    canvas = ensureCanvasRefCodes(canvas);
    canvas = { ...canvas, nodes: [...canvas.nodes, anchor, shot, video],
      edges: [{ id: 'edge1', sourceId: 'anchor', targetId: 'shot', kind: 'reference', slotIndex: 0 },
        { id: 'edge2', sourceId: 'shot', targetId: 'final', kind: 'reference', slotIndex: 0 }], revision: (canvas.revision ?? 0) + 1 };
    submitted(anchor.id);
    return { reply: '已新增三个节点。定妆任务已入队，其余节点等待上游完成。', requiresConfirmation: false,
      plan: [], stats, canvas, touched_node_ids: ['anchor', 'shot', 'final'] };
  }
  const remote = vi.fn(async (request: string | URL | Request, options?: RequestInit) => {
    const url = new URL(request instanceof Request ? request.url : String(request), 'http://127.0.0.1');
    const method = options?.method ?? 'GET';
    const body = typeof options?.body === 'string' ? JSON.parse(options.body) : null;
    const path = url.pathname;
    if (path === '/api/canvases') return Response.json({ canvases: [{ id: canvas.id, title: canvas.title, updated_at: canvas.updated_at, node_count: canvas.nodes.length }] });
    if (path === '/api/canvases/' + canvas.id) {
      if (method === 'PUT') {
        canvasWrites.push(body);
        canvas = { ...ensureCanvasRefCodes(body), revision: (canvas.revision ?? 0) + 1, updated_at: new Date().toISOString() };
      }
      return Response.json({ canvas });
    }
    if (path === '/api/models') return Response.json({ catalog: fixtures.catalog ?? mockCanvasModels });
    if (path === '/api/canvas-agent/test') {
      configTests.push(body);
      return Response.json({ ok: true, message: '模型连接成功' });
    }
    if (path === '/api/canvas-agent/config') {
      if (method === 'PUT') { configWrites.push(body); config = { ...config, ...body }; }
      return Response.json({ config });
    }
    if (path.endsWith('/agent/dispatch')) {
      dispatched.push(body);
      const frame = error ? { type: 'error', code: 'OFFLINE', message: error }
        : !body.auto_execute ? { type: 'result', requiresConfirmation: true, plan_id: 'approve', reply: '将创建三个节点。', plan: [{ index: 0, label: '新建 I02' }], stats }
        : { type: 'result', ...execute(), reasoning_content: 'PRIVATE_REASONING', tool_calls: [{ name: 'PRIVATE_TOOL' }] };
      const cases = ['data: ' + JSON.stringify({ type: 'status', text: '正在审视画布…' }) + '\n\n', 'data: ' + JSON.stringify(frame) + '\n\n'];
      return new Response(new ReadableStream({ start(controller) {
        const encoder = new TextEncoder();
        for (const line of cases) { controller.enqueue(encoder.encode(line.slice(0, 13))); controller.enqueue(encoder.encode(line.slice(13))); }
        controller.close();
      } }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    }
    if (path.endsWith('/agent/execute')) return Response.json(execute());
    if (path.endsWith('/agent/remove')) {
      const node = canvas.nodes.find(node => node.id === body.node_id);
      if (node?.assetId) retirement(node.assetId);
      canvas = { ...canvas, nodes: canvas.nodes.filter(node => node.id !== body.node_id), revision: (canvas.revision ?? 0) + 1 };
      return Response.json({ canvas, requiresConfirmation: false, plan: [], reply: '已移除节点。' });
    }
    return Response.json({ ok: true, active: [] });
  });
  vi.stubGlobal('fetch', remote);
  renderWithBackend(<Routes><Route path="/canvas/:canvasId" element={<CanvasPage />} /></Routes>,
    { route: '/canvas/' + canvas.id, adapter });
  return { dispatched, configWrites, configTests, canvasWrites, submitted, retirement, manualSubmit, get canvas() { return canvas; }, fail: (message: string) => { error = message; } };
}

const speechAsset: Asset = { asset_id: 'speech-wav', kind: 'audio', title: '第一句.wav',
  url: '/api/assets/speech-wav/file', created_at: '', source: 'gateway' };
const videoAsset: Asset = { asset_id: 'source-video', kind: 'video', title: '分镜.mp4',
  url: '/api/assets/source-video/file', created_at: '', source: 'gateway' };
const speechCatalog: CanvasModelOption[] = [
  ...mockCanvasModels.map(model => model.model_id === S2V_VIDEO_MODEL_ID
    ? { ...model, available: true, capabilities: { speech_driven: true } } : model),
  { model_id: SPEECH_MODEL_ID, display_name: 'Qwen3 · 台词', mode: 'audio', available: true },
  { model_id: MUX_VIDEO_MODEL_ID, display_name: '音画合流', mode: 'audio', available: true, hidden: true },
];

describe('Option B 画布', () => {
  it('merges the server speech fields and A counter alongside local layout edits', () => {
    const speech = { ...newNode('audio', { x: 0, y: 0 }), id: 'speech', speakerName: '阿遥' };
    const base = ensureCanvasRefCodes({ ...newCanvas('speech-merge'), nodes: [speech] });
    const local = { ...base, nodes: [{ ...base.nodes[0], x: 50, voiceInstruct: '旧音色草稿' }] };
    const remote = { ...base, nodes: [{ ...base.nodes[0], voiceInstruct: '低声且清晰', speakerName: '阿宛',
      language: 'Japanese', assetId: 'ready-wav', status: 'completed' as const }],
      refCounters: { I: 0, V: 0, B: 0, A: 4 } };
    const result = mergeCanvasUpdate(base, local, remote);
    expect(result.nodes[0]).toMatchObject({ x: 50, refCode: 'A01', voiceInstruct: '低声且清晰',
      speakerName: '阿宛', language: 'Japanese', assetId: 'ready-wav', status: 'completed', pipelineKind: 'speech_tts' });
    expect(result.refCounters?.A).toBe(4);
  });

  it('loads a director document with WAV playback, separate audio tracks and a mux node', async () => {
    const f = testGateway(undefined, false, canvas => {
      const [frame, video] = canvas.nodes;
      const speech = { ...newNode('audio', { x: 70, y: 420 }), id: 'line', refCode: 'A01', status: 'completed' as const,
        assetId: speechAsset.asset_id, speakerName: '阿遥', voiceInstruct: '平静、略带沙哑', prompt: '潮水快到了。' };
      const shot = { ...video, refCode: 'V01', modelId: S2V_VIDEO_MODEL_ID, assetId: videoAsset.asset_id,
        status: 'completed' as const, sourceAssetId: asset.asset_id, audioAssetId: 'previous-speech-output' };
      const mux = { ...newNode('video', { x: 830, y: 100 }, videoAsset.asset_id), id: 'mux', refCode: 'V02',
        modelId: MUX_VIDEO_MODEL_ID, pipelineKind: 'video_mux' as const, audioAssetId: speechAsset.asset_id };
      return { ...canvas, nodes: [frame, speech, shot, mux], refCounters: { A: 1, I: 1, V: 2, B: 0 },
        edges: [
          { id: 'line-to-shot', sourceId: 'line', targetId: shot.id, kind: 'reference', role: 'audio_track', referenceAssetId: speechAsset.asset_id },
          { id: 'line-to-mux', sourceId: 'line', targetId: 'mux', kind: 'reference', role: 'audio_track', referenceAssetId: speechAsset.asset_id },
          { id: 'video-to-mux', sourceId: shot.id, targetId: 'mux', kind: 'derive', referenceAssetId: videoAsset.asset_id },
        ] };
    }, { assets: [speechAsset, videoAsset], catalog: speechCatalog });
    expect(validCanvas(f.canvas)).toBe(true);
    const speech = await screen.findByTestId('canvas-node-audio');
    const player = await within(speech).findByLabelText('A01 台词试听');
    expect(player.tagName).toBe('AUDIO');
    expect(player).toHaveAttribute('controls');
    expect(player).toHaveAttribute('preload', 'metadata');
    expect(player).toHaveAttribute('src', speechAsset.url);
    expect(within(speech).getByText('阿遥')).toBeVisible();
    expect(within(speech).getByText('平静、略带沙哑')).toHaveAttribute('title', '平静、略带沙哑');
    expect(within(speech).getByText('潮水快到了。')).toBeVisible();
    const [video, mux] = await screen.findAllByTestId('canvas-node-video');
    expect(within(video).getByText('对口型 · A01')).toBeVisible();
    expect(video.querySelector('video')?.muted).toBe(false);
    expect(within(mux).getByText('音画合流')).toBeVisible();
    expect(within(mux).getByText('配台词 · A01')).toBeVisible();
    expect(document.querySelector('[data-edge-id="line-to-shot"]')).toHaveAttribute('data-edge-role', 'audio_track');
    const pruned = pruneCanvasAsset(f.canvas, speechAsset.asset_id);
    expect(pruned.nodes.some(node => node.type === 'audio')).toBe(false);
    expect(pruned.nodes.every(node => !node.audioAssetId)).toBe(true);
    expect(pruned.edges.some(edge => edge.role === 'audio_track')).toBe(false);
    fireEvent.click(mux);
    const merge = within(mux).getByRole('button', { name: '合流台词' });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    await waitFor(() => expect(f.manualSubmit).toHaveBeenCalledWith('mux_video_audio', expect.objectContaining({
      video_asset_id: videoAsset.asset_id, audio_asset_id: speechAsset.asset_id, canvas_id: f.canvas.id, source_surface: 'canvas',
    })));
  });

  it('edits and submits a speech draft and links a ready Axx before generating S2V', async () => {
    const f = testGateway(undefined, false, canvas => ({
      ...canvas, nodes: [
        canvas.nodes[0],
        { ...canvas.nodes[1], sourceAssetId: asset.asset_id, prompt: '阿遥抬头说话', duration: 15 },
        { ...newNode('audio', { x: 70, y: 420 }), id: 'anchor-line', status: 'completed', assetId: speechAsset.asset_id, prompt: '潮水快到了。' },
        { ...newNode('audio', { x: 455, y: 420 }), id: 'speech-draft' },
      ],
    }), { assets: [speechAsset], catalog: speechCatalog });
    const [anchor, speech] = await screen.findAllByTestId('canvas-node-audio');
    await within(anchor).findByLabelText('A01 台词试听');
    const video = await screen.findByTestId('canvas-node-video');
    fireEvent.click(video);
    fireEvent.click(within(video).getByRole('button', { name: '参数' }));
    const panel = within(await screen.findByTestId('canvas-parameters'));
    const picker = panel.getByRole('combobox', { name: '视频模型' });
    await waitFor(() => expect(within(picker).getByRole('option', { name: 'Wan 2.2 · 对口型' })).toBeEnabled());
    fireEvent.change(picker, { target: { value: S2V_VIDEO_MODEL_ID } });
    expect(panel.queryByRole('combobox', { name: '时长' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(within(video).getByRole('alert')).toHaveTextContent('需连接已就绪的台词节点');
    expect(within(video).getByRole('button', { name: '生成', exact: true })).toBeDisabled();

    fireEvent.click(anchor);
    fireEvent.click(within(anchor).getByRole('button', { name: '连接台词' }));
    fireEvent.click(screen.getByRole('button', { name: 'V01 · 对口型' }));
    expect(within(video).getByText('对口型 · A01')).toBeVisible();
    fireEvent.click(video);
    fireEvent.click(within(video).getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(f.manualSubmit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      source_asset_id: asset.asset_id, audio_asset_id: speechAsset.asset_id, model_id: S2V_VIDEO_MODEL_ID,
    })));
    expect(f.manualSubmit.mock.lastCall?.[1]).not.toHaveProperty('duration_sec');

    expect(screen.queryByRole('button', { name: /新建台词节点/ })).toBeNull();
    fireEvent.click(speech);
    const card = within(speech);
    expect(card.getByRole('button', { name: 'A02' })).toBeVisible();
    fireEvent.change(card.getByRole('textbox', { name: '台词正文' }), { target: { value: '我们现在就走。' } });
    fireEvent.change(card.getByRole('textbox', { name: '音色设定' }), { target: { value: '轻声，语速稍快' } });
    fireEvent.change(card.getByRole('textbox', { name: '说话人' }), { target: { value: '阿遥' } });
    fireEvent.click(anchor);
    fireEvent.click(within(anchor).getByRole('button', { name: '连接台词' }));
    fireEvent.click(screen.getByRole('button', { name: 'A02 · 音色克隆' }));
    expect(card.getByText('音色克隆 · A01')).toBeVisible();
    fireEvent.click(speech);
    fireEvent.click(card.getByRole('button', { name: '生成台词' }));
    await waitFor(() => expect(f.manualSubmit).toHaveBeenCalledWith('generate_speech', expect.objectContaining({
      text: '我们现在就走。', voice_instruct: '轻声，语速稍快', speaker_name: '阿遥', language: 'Chinese',
      model_id: SPEECH_MODEL_ID, ref_audio_asset_id: speechAsset.asset_id, canvas_id: f.canvas.id,
    })));
  });
});

describe('画布导演', () => {
  it('automatically routes a painted first frame and linked Stage3D camera into a manual camera job', async () => {
    const f = testGateway(undefined, true, canvas => ({
      ...canvas,
      nodes: canvas.nodes.map(node => node.id === 'legacy-video' ? {
        ...node, sourceAssetId: asset.asset_id, batchAssetIds: [asset.asset_id], prompt: 'dolly forward',
        duration: 15, cameraPreset: 'push_in', cameraSpeed: 0.8,
      } : node),
      edges: [
        { id: 'painted-frame', sourceId: 'legacy-image', targetId: 'legacy-video', kind: 'reference',
          referenceAssetId: asset.asset_id, slotIndex: 0 },
        { id: 'stage-camera', sourceId: 'director-stage', targetId: 'legacy-video', kind: 'reference', role: 'control_video' },
      ],
    }));
    const stage = f.canvas.nodes.find(node => node.type === 'stage3d')!;
    const shot = f.canvas.nodes.find(node => node.type === 'video')!;
    const offlineCamera = mockCanvasModels.map(model => model.model_id === CAMERA_VIDEO_MODEL_ID ? { ...model, available: false } : model);
    expect(stage.stage3dSpec?.controlMode).toBe('pose');
    expect(normalizeCanvasVideoModel(shot, offlineCamera, stage).modelId).toBe(CONTROL_VIDEO_MODEL_ID);
    expect(normalizeCanvasVideoModel({ ...shot, sourceAssetId: undefined, batchAssetIds: [] }, mockCanvasModels, stage).modelId)
      .toBe(CONTROL_VIDEO_MODEL_ID);

    const element = await screen.findByTestId('canvas-node-video');
    fireEvent.click(element);
    const video = within(element);
    expect(await video.findByText('3D 运镜 · S01')).toBeVisible();
    await userEvent.click(video.getByRole('button', { name: '参数' }));
    const panel = within(await screen.findByTestId('canvas-parameters'));
    expect(panel.getByRole('combobox', { name: '视频模型' })).toHaveValue(CAMERA_VIDEO_MODEL_ID);
    expect(panel.getByRole('option', { name: 'Wan 2.2 · 3D 运镜' })).toBeEnabled();
    expect(panel.getByRole('combobox', { name: '时长' })).toHaveValue('5');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(video.getByRole('button', { name: '生成', exact: true }));
    await waitFor(() => expect(f.manualSubmit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      source_asset_id: asset.asset_id, model_id: CAMERA_VIDEO_MODEL_ID, duration_sec: 5, camera_spec: stage.stage3dSpec?.camera,
      camera_preset: 'push_in', camera_speed: 0.8, source_surface: 'canvas', canvas_id: f.canvas.id,
    })));
    expect(f.manualSubmit.mock.lastCall?.[1]).not.toHaveProperty('control_video_asset_id');
  });
  it('completes an @S01 stage reference and sends it to the director', async () => {
    const f = testGateway(undefined, true);
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    const prompt = screen.getByRole('textbox', { name: '导演任务' });
    await userEvent.type(prompt, '@s1');
    await userEvent.click(await screen.findByRole('option', { name: /S01.*3D 舞台/ }));
    expect(prompt).toHaveValue('@S01 ');
    await userEvent.type(prompt, '查看舞台构图');
    fireEvent.submit(prompt.closest('form')!);
    await waitFor(() => expect(f.dispatched.at(-1)?.task).toBe('@S01 查看舞台构图'));
  });
  it('lists the three current models and applies each model’s supported reasoning levels', async () => {
    const f = testGateway();
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    await userEvent.click(await screen.findByRole('button', { name: '导演模型与推理设置' }));
    expect(screen.getByRole('switch', { name: '偏爽直出模式' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '直出模式说明' })).toBeNull();
    expect(screen.queryByText(/开启后直接编排/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^模型/ }));
    const list = screen.getByRole('group', { name: '模型列表' });
    expect(within(list).getAllByRole('button').map(button => button.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(within(list).getByRole('button', { name: 'DeepSeek-V4.1-Flash' })).toBeVisible();
    fireEvent.pointerDown(screen.getByRole('slider', { name: '推理等级' }), { pointerType: 'touch' });
    expect(screen.queryByRole('group', { name: '模型列表' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^模型/ }));
    const reopened = screen.getByRole('group', { name: '模型列表' });
    await userEvent.click(within(reopened).getByRole('button', { name: '本地 Qwen3.6' }));
    await waitFor(() => expect(f.configWrites.at(-1)).toEqual({ model: 'local-qwen', reasoning_effort: 'none' }));
    expect(screen.getByRole('slider', { name: '推理等级' })).toBeDisabled();
  });

  it('persists the Skill selection and sends it with dispatch, including switching back to general', async () => {
    const f = testGateway();
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    const trigger = await screen.findByRole('button', { name: '导演模型与推理设置' });
    const skill = await screen.findByRole('button', { name: '风格 Skill' });
    expect(skill).toHaveTextContent('Skill');
    await userEvent.click(trigger);
    expect(screen.getByLabelText('派单设置')).toBeVisible();
    await userEvent.click(skill);
    expect(screen.queryByLabelText('派单设置')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /通用.*不叠加预设风格/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(skill);
    expect(screen.queryByRole('group', { name: '风格 Skill 列表' })).not.toBeInTheDocument();
    await userEvent.click(skill);
    await userEvent.click(screen.getByRole('button', { name: /奶油国漫.*东方清冷治愈审美/ }));
    await waitFor(() => expect(f.configWrites.at(-1)).toEqual({ active_style_skill: 'creamy-cn-aesthetic' }));
    expect(skill).toHaveTextContent('奶油国漫');
    expect(skill).toHaveAttribute('data-active', 'true');
    expect(trigger).toHaveTextContent(/^V4\.1-Flash · 深度$/);
    expect(screen.queryByRole('group', { name: '风格 Skill 列表' })).not.toBeInTheDocument();
    const input = screen.getByRole('textbox', { name: '导演任务' });
    await userEvent.type(input, '画晨光定妆照');
    await userEvent.click(screen.getByRole('button', { name: '提交导演任务' }));
    await screen.findByText('+3 节点');
    expect(f.dispatched[0]).toMatchObject({ active_style_skill: 'creamy-cn-aesthetic' });
    await userEvent.click(skill);
    expect(screen.getByRole('button', { name: /奶油国漫.*东方清冷治愈审美/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: /通用.*不叠加预设风格/ }));
    await waitFor(() => expect(f.configWrites.at(-1)).toEqual({ active_style_skill: null }));
    expect(skill).toHaveTextContent('Skill');
    expect(skill).toHaveAttribute('data-active', 'false');
    f.fail('模拟派单停止');
    await userEvent.type(input, '改用通用风格');
    await userEvent.click(screen.getByRole('button', { name: '提交导演任务' }));
    await screen.findByText('模拟派单停止');
    expect(f.dispatched[1]).toMatchObject({ active_style_skill: null });
  });

  it('shows the installed creamy Skill fallback when the mock style list is empty', async () => {
    testGateway([]);
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    await userEvent.click(await screen.findByRole('button', { name: '风格 Skill' }));
    expect(screen.getByRole('button', { name: /奶油国漫.*东方清冷治愈审美/ })).toBeVisible();
  });

  it('migrates old nodes and inserts a permanent citation by clicking its badge', async () => {
    testGateway();
    const image = await screen.findByRole('button', { name: 'I01' });
    expect(screen.getByRole('button', { name: 'V01' })).toBeInTheDocument();
    expect(normalizeRefCode('@i001')).toBe('I01');
    await userEvent.click(image);
    expect(screen.getByRole('complementary', { name: '画布导演' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: '导演任务' })).toHaveValue('@I01 ');
    await userEvent.click(screen.getByRole('button', { name: '收起画布导演' }));
    expect(screen.queryByRole('complementary', { name: '画布导演' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '画布导演' })).toBeVisible();
  });

  it('hides internal notes and tabs while canvas saves retain the agent metadata', async () => {
    const f = testGateway();
    const card = (await screen.findByRole('button', { name: 'I01' })).closest('article')!;
    expect(card.querySelector('.canvas-agent-note')).toBeNull();
    expect(card.querySelector('.canvas-media')).not.toHaveClass('has-agent-note');
    expect(card).not.toHaveTextContent(privateNote);
    const title = screen.getByRole('textbox', { name: '画布标题' });
    fireEvent.change(title, { target: { value: '新标题' } });
    await waitFor(() => expect(f.canvasWrites.at(-1)?.nodes[0]).toMatchObject({
      agentNote: privateNote, agentRole: 'anchor', noteSource: 'vision',
    }));
    await userEvent.click(screen.getByRole('button', { name: '画布导演' }));
    const drawer = screen.getByRole('complementary', { name: '画布导演' });
    expect(within(drawer).queryByRole('button', { name: /^(记忆|规则)$/ })).toBeNull();
    expect(drawer).not.toHaveTextContent(/独立无状态派单|共享画布与项目记忆/);
  });

  it('dismisses both popups from empty space and exempts the reference badge and toolbar', async () => {
    testGateway();
    const badge = await screen.findByRole('button', { name: 'I01' });
    const card = badge.closest('article')!;
    await userEvent.click(card);
    await userEvent.click(screen.getByRole('button', { name: '画布导演' }));
    const drawer = screen.getByRole('complementary', { name: '画布导演' });
    const model = await screen.findByRole('button', { name: '导演模型与推理设置' });
    const connection = screen.getByRole('button', { name: '连接设置' });
    await userEvent.click(model);
    expect(screen.getByRole('slider', { name: '推理等级' })).toBeVisible();
    fireEvent.pointerDown(drawer.querySelector('.director-flow')!);
    expect(screen.queryByRole('slider', { name: '推理等级' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '风格 Skill' }));
    expect(screen.getByRole('group', { name: '风格 Skill 列表' })).toBeVisible();
    fireEvent.pointerDown(drawer.querySelector('.director-flow')!, { pointerType: 'touch' });
    expect(screen.queryByRole('group', { name: '风格 Skill 列表' })).toBeNull();
    await userEvent.click(connection);
    expect(await screen.findByLabelText('Base URL')).toBeVisible();
    fireEvent.pointerDown(drawer.querySelector('.director-flow')!);
    expect(screen.queryByLabelText('Base URL')).toBeNull();
    await userEvent.click(model);
    await userEvent.click(badge);
    expect(drawer).toBeVisible();
    expect(screen.queryByRole('slider', { name: '推理等级' })).toBeNull();
    const input = screen.getByRole('textbox', { name: '导演任务' });
    expect(input).toHaveValue('@I01 ');
    await userEvent.click(within(card).getByRole('button', { name: '✦ 引用' }));
    expect(drawer).toBeVisible();
    expect((input as HTMLTextAreaElement).value.match(/@I01/g)).toHaveLength(2);
    await userEvent.click(connection);
    fireEvent.pointerDown(screen.getByTestId('canvas-stage'));
    expect(drawer).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '画布导演' }));
    expect(screen.queryByLabelText('Base URL')).toBeNull();
    fireEvent.pointerDown(document.querySelector('.canvas-topbar')!);
    expect(screen.queryByRole('complementary', { name: '画布导演' })).toBeNull();
  });

  it('uses Escape to close inner layers before the drawer and keeps connection actions functional', async () => {
    const f = testGateway();
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    const drawer = screen.getByRole('complementary', { name: '画布导演' });
    const input = screen.getByRole('textbox', { name: '导演任务' });
    await userEvent.type(input, '@');
    expect(screen.getByRole('listbox')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    const model = await screen.findByRole('button', { name: '导演模型与推理设置' });
    await userEvent.click(model);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(model).toHaveAttribute('aria-expanded', 'false');
    expect(drawer).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: '连接设置' }));
    expect(screen.getByLabelText('API Key')).toHaveAttribute('type', 'password');
    await userEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('模型连接成功')).toBeVisible();
    expect(f.configTests.at(-1)).toMatchObject({ model: 'deepseek-flash' });
    await userEvent.click(screen.getByRole('checkbox', { name: '上传图自动视觉注释' }));
    await waitFor(() => expect(f.configWrites.at(-1)).toEqual({ vision_auto_caption: false }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByLabelText('Base URL')).toBeNull();
    expect(drawer).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(drawer).not.toBeInTheDocument();
  });

  it('persists all four slider levels, sends the actual switch, and waits for confirmation before queuing', async () => {
    const f = testGateway();
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    await userEvent.click(await screen.findByRole('button', { name: '导演模型与推理设置' }));
    const slider = screen.getByRole('slider', { name: '推理等级' });
    for (const [position, value, fill] of [[0, 'none', '0%'], [1, 'low', '33.33%'], [2, 'high', '66.66%'], [3, 'max', '100%']] as const) {
      fireEvent.change(slider, { target: { value: String(position) } });
      await waitFor(() => expect(f.configWrites.at(-1)?.reasoning_effort).toBe(value));
      expect(slider.closest('.director-effort-track')).toHaveAttribute('data-effort', value);
      expect((slider.closest('.director-effort-track') as HTMLElement).style.getPropertyValue('--effort-pct')).toBe(fill);
    }
    const toggle = screen.getByRole('switch', { name: '偏爽直出模式' });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    await waitFor(() => expect(f.configWrites.at(-1)?.auto_execute).toBe(false));
    await userEvent.click(screen.getByRole('button', { name: '导演模型与推理设置' }));
    await userEvent.type(screen.getByRole('textbox', { name: '导演任务' }), '先安排三步分镜');
    await userEvent.click(screen.getByRole('button', { name: '提交导演任务' }));
    expect(await screen.findByRole('button', { name: '确认执行' })).toBeEnabled();
    expect(f.dispatched[0]).toMatchObject({ auto_execute: false, reasoning_effort: 'max', task: '先安排三步分镜', model: 'deepseek-flash' });
    expect(f.submitted).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => expect(f.submitted).toHaveBeenCalledWith('anchor'));
  });

  it('applies a direct three-step DAG, hides provider internals, and uses the guarded node removal endpoint', async () => {
    const f = testGateway();
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    await screen.findByRole('button', { name: '导演模型与推理设置' });
    await userEvent.type(screen.getByRole('textbox', { name: '导演任务' }), '定妆到分镜再到视频');
    await userEvent.click(screen.getByRole('button', { name: '提交导演任务' }));
    expect(await screen.findByText('+3 节点')).toBeInTheDocument();
    expect(screen.getByText('2 连线')).toBeInTheDocument();
    expect(f.canvas.edges.map(edge => [edge.sourceId, edge.targetId, edge.slotIndex])).toEqual([['anchor', 'shot', 0], ['shot', 'final', 0]]);
    expect(f.submitted.mock.calls).toEqual([['anchor']]);
    expect(document.body.textContent).not.toMatch(/PRIVATE_REASONING|PRIVATE_TOOL|reasoning_content|tool_calls/);
    expect(await screen.findByText('等待上游 I02', { selector: '[role=status]' })).toBeInTheDocument();
    const original = screen.getByRole('button', { name: 'I01' }).closest('article')!;
    await userEvent.click(within(original).getByRole('button', { name: '移除节点' }));
    await waitFor(() => expect(f.retirement).toHaveBeenCalledWith(asset.asset_id));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'I01' })).not.toBeInTheDocument());
  });

  it('retains the draft when dispatch fails', async () => {
    const f = testGateway();
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    await screen.findByRole('button', { name: '导演模型与推理设置' });
    const task = screen.getByRole('textbox', { name: '导演任务' });
    f.fail('模型连接失败，请重试');
    await userEvent.type(task, '帮我设计港口分镜');
    await userEvent.click(screen.getByRole('button', { name: '提交导演任务' }));
    expect(await screen.findByText('模型连接失败，请重试')).toBeVisible();
    expect(task).toHaveValue('帮我设计港口分镜');
    await act(async () => { await userEvent.click(screen.getByRole('button', { name: '重试', exact: true })); });
    expect(f.dispatched).toHaveLength(2);
  });

  it('merges remote completion and newly created nodes with local drag coordinates', () => {
    const base = ensureCanvasRefCodes(oldDoc());
    const local = { ...base, nodes: base.nodes.map(node => ({ ...node, x: node.x + 100 })) };
    const remote = { ...base, revision: 3, nodes: [...base.nodes.map(node => ({ ...node, status: 'completed' as const, assetId: 'new-output' })),
      { ...newNode('image', { x: 777, y: 777 }), id: 'remote-new', refCode: 'I02' }] };
    const merged = mergeCanvasUpdate(base, local, remote);
    expect(merged.nodes[0]).toMatchObject({ x: 170, status: 'completed', assetId: 'new-output' });
    expect(merged.nodes[2]).toMatchObject({ id: 'remote-new', refCode: 'I02' });
    expect(merged.revision).toBe(3);
  });

  it('toggles Autopilot mode via the top-right composer icon, illuminates the ambient canvas glow and sends autopilot_mode on dispatch', async () => {
    const f = testGateway();
    const canvasRoot = await screen.findByTestId('infinite-canvas');
    expect(canvasRoot).not.toHaveAttribute('data-autopilot');
    expect(screen.queryByTestId('canvas-autopilot-ambient')).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: '画布导演' }));
    const toggle = await screen.findByRole('button', { name: '托管模式' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(toggle);
    await waitFor(() => expect(f.configWrites.at(-1)).toEqual({ autopilot_mode: true }));
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(canvasRoot).toHaveAttribute('data-autopilot', 'true');
    expect(screen.getByTestId('canvas-autopilot-ambient')).toBeInTheDocument();
    const input = screen.getByRole('textbox', { name: '导演任务' });
    expect(input).toHaveAttribute('placeholder', expect.stringContaining('剧情'));
    await userEvent.type(input, '女主在初雪咖啡馆重逢男主');
    await userEvent.click(screen.getByRole('button', { name: '提交导演任务' }));
    await screen.findByText('+3 节点');
    expect(f.dispatched[0]).toMatchObject({ autopilot_mode: true });
    await userEvent.click(toggle);
    await waitFor(() => expect(f.configWrites.at(-1)).toEqual({ autopilot_mode: false }));
    expect(canvasRoot).not.toHaveAttribute('data-autopilot');
    expect(screen.queryByTestId('canvas-autopilot-ambient')).not.toBeInTheDocument();
  });
});
