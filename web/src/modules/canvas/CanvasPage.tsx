import { loadLastUsedConfig, syncGatewayPreferences, updateLastUsedConfig, type LastUsedCreationConfig } from '../../utils/creationPrefs';
import { fallbackVideoChainPlan } from '../../utils/videoChainPrompts';
import { AUDIO_VIDEO_MODEL_ID, CAMERA_VIDEO_MODEL_ID, getModelCapabilities, maxVideoReferenceImages, MUX_VIDEO_MODEL_ID, S2V_VIDEO_MODEL_ID, VIDEO_UPSCALE_MODEL_ID } from '../../config/creationModels';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useBackend } from '../../context/BackendContext';
import { useJobs } from '../../hooks/useJobs';
import { useGenerationStatus, type ActiveGenerationRun } from '../../hooks/useGenerationStatus';
import type { Asset, Job, KreaLoraRegistryEntry, PromptPreset } from '../../types/domain';
import { Lightbox } from '../../components/common/Lightbox';
import { ThumbImage } from '../../components/common/ThumbImage';
import { downloadAsset } from '../../utils/download';
import { useCanvasProjects } from './useCanvasProjects';
import { pruneCanvasAsset, subscribeCanvasChanges } from './canvasRepository';
import { subscribeAssetDeletions } from '../../utils/assetChanges';
import { CanvasProjectList } from './CanvasProjectList';
import { NewCanvasProjectDialog } from './NewCanvasProjectDialog';
import { canReuseNode, active, isBatchNode, mediaMode, referenceIds, outputAssetId, normalizeCanvasVideoModel, routeNode, newSmartNode, segmentCountForDuration, cancelBatch, fanOut, orderedVideoChain, videoRelay, generationCount, layoutFanOutNodes, newCanvas, newNode, NODE_HEIGHT, NODE_WIDTH, PORT_Y, pinchViewport, submitNode, terminal, uid, zoomAt, type CanvasDocument, type CanvasNode, type Point } from './canvasModel';
import { CanvasEdgeLayer } from './CanvasEdgeLayer';
import { canvasDirective, canvasLoraSelection, migrateCanvasLora, autoLayoutCanvas, createBatchSummaryNodes, layoutChainNextNode, pruneCancelledNodes, siblingPreviewNodes } from './canvasModel';
import { canConnectNodes, canvasInputLocked, connectCanvasNodes, disconnectCanvasEdge, edgeReferenceAssetId, hasImageReferenceLimit, IMAGE_REFERENCE_LIMIT, MAX_IMAGE_REFERENCES, placeNodeGroup, removeCanvasReferences, videoReferenceLimit, type CanvasEdge } from './canvasModel';
import { CanvasNodeCard, mockCanvasModels, type CanvasModelOption } from './CanvasNodeCard';
import { Stage3DNodeCard } from './Stage3DNodeCard';
import { CanvasDirectorDrawer } from './CanvasDirectorDrawer';
import { CanvasTimelineEditor } from './CanvasTimelineEditor';
import { TimelineIcon } from './TimelineIcon';
import { collectUltimateTimelineSources, pruneTimelineAsset } from './timelineModel';
import { CanvasAgentExecutor, mergeCanvasUpdate, type DirectorResult } from './canvasAgentExecutor';
import { canvasAudioBinding, canvasControlBinding, canvasMuxVideoId, CONTROL_INPUT_OFFSET, controlOutputAssetId, distillPromptNote, ensureCanvasRefCodes,
  isCanvasVideoAudio, isCanvasVideoMux, pipelineWaiting, readyAudioId, speechInputError, videoModelInputError } from './canvasModel';
import type { CanvasMentionCandidate } from './CanvasPromptInput';
import { DesktopPresetsModal } from '../../components/desktop/DesktopPresetsModal';
import './canvas.css';

const message = (error: unknown) => error instanceof Error ? error.message : '操作失败';
const jobOutputId = (job?: Job) => job?.output_asset_ids.find(id => !job.retired_output_asset_ids?.includes(id));
const noActiveRuns: ActiveGenerationRun[] = [];
type Gesture =
  | { kind: 'pan'; last: Point }
  | { kind: 'node'; last: Point; nodeId: string }
  | { kind: 'wire'; last: Point; start: Point; nodeId: string; moved?: boolean };

export function CanvasPage() {
  const { canvasId = 'default' } = useParams();
  return <CanvasWorkspace key={canvasId} id={canvasId} />;
}

function CanvasWorkspace({ id }: { id: string }) {
  const adapter = useBackend();
  const real = !!adapter.capabilities?.real_jobs;
  const { repository } = useCanvasProjects();
  const director = useMemo(() => new CanvasAgentExecutor(repository.gateway, id), [repository, id]);
  const [autopilot, setAutopilot] = useState(false);
  const [citation, setCitation] = useState<{ code: string; nonce: string }>();
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [directorOpen, setDirectorOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const projectTrigger = useRef<HTMLButtonElement>(null);
  const projectPopover = useRef<HTMLDivElement>(null);
  const wireMenu = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const [doc, setDoc] = useState<CanvasDocument>(() => newCanvas(id));
  const current = useRef(doc);
  const remoteBase = useRef<CanvasDocument | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const [synced, setSynced] = useState(false);
  const [localSaved, setLocalSaved] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string>();
  const [assets, setAssets] = useState<Record<string, Asset>>({});
  const [loras, setLoras] = useState<KreaLoraRegistryEntry[]>([]);
  const [directivesTab, setDirectivesTab] = useState<'image' | 'video' | null>(null);
  const [stylePacks, setStylePacks] = useState<PromptPreset[]>([]);
  const preferencesWorkspace = useRef<string | undefined>(undefined);
  const lastUsed = useRef<LastUsedCreationConfig | null>(null);
  if (!lastUsed.current) lastUsed.current = loadLastUsedConfig();
  const pendingPreferences = useRef<Parameters<typeof updateLastUsedConfig>[1][]>([]);
  useEffect(() => {
    let alive = true;
    void adapter.getWorkspace().then(async workspace => {
      const workspaceId = workspace.workspace_id;
      if (alive) preferencesWorkspace.current = workspaceId;
      for (const change of pendingPreferences.current) {
        updateLastUsedConfig(workspaceId, change, adapter);
      }
      pendingPreferences.current = [];
      if (!alive) return;
      lastUsed.current = loadLastUsedConfig(workspaceId);
      await syncGatewayPreferences(workspaceId, adapter);
      if (alive) lastUsed.current = loadLastUsedConfig(workspaceId);
    }).catch(() => {});
    return () => { alive = false; preferencesWorkspace.current = undefined; };
  }, [adapter]);

  function rememberPreferences(change: Parameters<typeof updateLastUsedConfig>[1]) {
    const workspaceId = preferencesWorkspace.current;
    if (!workspaceId) pendingPreferences.current.push(change);
    lastUsed.current = updateLastUsedConfig(workspaceId, change, adapter);
  }

  function currentPreferences(): LastUsedCreationConfig {
    return preferencesWorkspace.current ? loadLastUsedConfig(preferencesWorkspace.current) : lastUsed.current ?? loadLastUsedConfig();
  }
  const [catalogError, setCatalogError] = useState('');
  useEffect(() => {
    let alive = true;
    const reportError = (e: unknown) => { if (alive) setCatalogError('风格目录加载失败：' + message(e)); };
    void adapter.listKreaLoras().then(list => { if (alive) setLoras(list); }).catch(reportError);
    void adapter.listPromptPresets().then(list => { if (alive) setStylePacks(list); }).catch(reportError);
    return () => { alive = false; };
  }, [adapter]);
  const [models, setModels] = useState<CanvasModelOption[]>(real ? [] : mockCanvasModels);
  const [library, setLibrary] = useState<{ nodeId: string; assets: Asset[]; selected: string[]; next: number | null } | null>(null);
  const [libraryBusy, setLibraryBusy] = useState(false);
  const [preview, setPreview] = useState<{ asset: Asset; items: Asset[] } | null>(null);
  const [wire, setWire] = useState<{ sourceId: string; point: Point; targetId?: string; control?: boolean; audio?: boolean } | null>(null);
  const [menu, setMenu] = useState<{ sourceId: string; point: Point; screen: Point; moved?: boolean } | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string>();
  const [hoveredReference, setHoveredReference] = useState<string>();
  const suppressStageClick = useRef(false);
  const deleted = useRef(false);
  const [submitting, setSubmitting] = useState<Set<string>>(new Set());
  const submittingRef = useRef(new Set<string>());
  const submittingGroups = useRef(new Set<string>());
  const stoppedBatches = useRef(new Set<string>());
  const relayLocks = useRef(new Set<string>());
  const stoppedChains = useRef(new Set<string>());
  const mediaLocks = useRef(new Set<string>());
  const stage = useRef<HTMLDivElement>(null);
  const focusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | null>(null);
  const space = useRef(false);
  const tap = useRef<{ id: number; start: Point; at: number; travel: number } | null>(null);
  const lastTap = useRef<{ point: Point; at: number } | null>(null);
  const lastDouble = useRef(-Infinity);
  const suppressDouble = useRef(false);
  const dirty = useRef(false);
  const saveChain = useRef(Promise.resolve());
  const mounted = useRef(true);
  const { jobs, refresh, error: jobsError } = useJobs();
  const [recoveredJobs, setRecoveredJobs] = useState<Record<string, Job>>({});
  const jobMap = useMemo(() => new Map([...Object.values(recoveredJobs), ...jobs].map(j => [j.job_id, j])), [jobs, recoveredJobs]);
  const latestJobs = useRef(jobMap);
  latestJobs.current = jobMap;
  const { nodes: documentNodes, edges } = doc;
  const timelineSources = useMemo(() => collectUltimateTimelineSources({ nodes: documentNodes, edges }, assets), [documentNodes, edges, assets]);
  const jobIds = useMemo(() => documentNodes.map(n => n.jobId).join('|'), [documentNodes]);
  const busy = useMemo(() => documentNodes.some(n => active(n.status)), [documentNodes]);
  const runtime = useGenerationStatus(busy);
  const runs = runtime.active.length ? runtime.active : noActiveRuns;
  const runtimeMap = useMemo(() => new Map(runs.map(run => [run.job_id, run])), [runs]);
  const phases = useMemo(() => Object.fromEntries(runs.map(run => [run.job_id, run.phase])), [runs]);
  const [flashes, setFlashes] = useState<Set<string>>(new Set());

  function update(transform: (d: CanvasDocument) => CanvasDocument) {
    const before = current.current;
    const result = transform(before);
    if (result === before) return;
    const timestamp = Math.max(Date.now(), (Date.parse(before.updated_at) || 0) + 1);
    const changed = { ...result, updated_at: new Date(timestamp).toISOString() };
    const sameNodes = result.nodes === before.nodes || (result.nodes.length === before.nodes.length
      && result.nodes.every((node, index) => node.id === before.nodes[index].id && node.refCode === before.nodes[index].refCode));
    const next = sameNodes && before.refCounters ? changed : ensureCanvasRefCodes(changed, before);
    current.current = next;
    dirty.current = true;
    if (mounted.current) { setDoc(next); setSynced(false); setLocalSaved(false); }
  }
  function adoptLoadedCanvas(canvas: CanvasDocument, synced: boolean) {
    if (synced) remoteBase.current = canvas;
    const nodes = canvas.nodes.map(node => migrateCanvasLora(normalizeCanvasVideoModel(node)));
    const indexed = ensureCanvasRefCodes(canvas);
    const migrated = indexed !== canvas || nodes.some((node, i) => node !== canvas.nodes[i]);
    current.current = ensureCanvasRefCodes(migrated
      ? { ...canvas, nodes, updated_at: new Date(Math.max(Date.now(), (Date.parse(canvas.updated_at) || 0) + 1)).toISOString() }
      : canvas);
    dirty.current = migrated || !synced;
    setDoc(current.current);
    setSynced(!dirty.current);
  }
  function reconcileRemote(remote: CanvasDocument, base = remoteBase.current) {
    if (!mounted.current || deleted.current) return;
    const local = current.current;
    if (remote.revision !== undefined && remoteBase.current?.revision !== undefined
      && remote.revision <= remoteBase.current.revision) return;
    if (remote.revision === undefined && remote.updated_at <= local.updated_at) return;
    remote = ensureCanvasRefCodes(remote);
    const next = dirty.current && base ? mergeCanvasUpdate(base, local, remote) : remote;
    remoteBase.current = remote;
    current.current = next;
    dirty.current = next !== remote;
    setDoc(next); setSynced(!dirty.current);
    setSelected(selected => next.nodes.some(node => node.id === selected) ? selected : undefined);
    try { repository.cache(next, dirty.current); setLocalSaved(true); } catch { setLocalSaved(false); }
  }
  function fitModelSettings(next: CanvasNode) {
    const supported = getModelCapabilities(next.modelId);
    const selection = canvasLoraSelection(next, loras);
    if (loras.length) next.loras = selection ? [selection] : [];
    if (supported.supportedAspectRatios?.includes(next.aspectRatio) === false) next.aspectRatio = supported.supportedAspectRatios[0];
    if (supported.supportedResolutions?.includes(next.resolution) === false) next.resolution = supported.supportedResolutions[0];
    return next;
  }
  function updateReferences(nodeId: string, transform: (d: CanvasDocument) => CanvasDocument) {
    update(d => {
      const next = transform(d);
      if (next === d) return d;
      const before = d.nodes.find(n => n.id === nodeId);
      return { ...next, nodes: next.nodes.map(n => n.id === nodeId && n.modelId !== before?.modelId ? fitModelSettings({ ...n }) : n) };
    });
  }
  function patch(nodeId: string, value: Partial<CanvasNode>, userAction = false) {
    const node = current.current.nodes.find(n => n.id === nodeId);
    if (!node) return;
    if (value.noteSource === 'user') {
      update(d => ({ ...d, nodes: d.nodes.map(n => n.id === nodeId ? { ...n, ...value } : n) }));
      return;
    }
    const preferences = userAction && value.creationMode && value.creationMode !== mediaMode(node) ? currentPreferences() : undefined;
    const next = routeNode(node, value, models, preferences, stylePacks, loras.length ? loras : undefined);
    const switchedToImage = value.creationMode === 'image' && mediaMode(node) === 'video';
    if (switchedToImage) { delete next.controlVideoAssetId; delete next.audioAssetId; delete next.videoModelExplicit; }
    update(d => ({ ...d, nodes: d.nodes.map(n => n.id === nodeId
      ? next.modelId !== node.modelId || value.modelId ? fitModelSettings(next) : next
      : n), edges: switchedToImage ? d.edges.filter(e => e.targetId !== nodeId || (e.role !== 'control_video' && e.role !== 'audio_track')) : d.edges }));
    if (userAction && !isCanvasVideoAudio(next)) rememberNodeSettings(next, value);
  }

  function rememberNodeSettings(node: CanvasNode, changed: Partial<CanvasNode>, generating = false) {
    const mode = mediaMode(node);
    if (mode === 'audio' || node.modelId === S2V_VIDEO_MODEL_ID) return;
    const modelChanged = changed.modelId !== undefined;
    const capabilities = getModelCapabilities(node.modelId);
    const loraChanged = changed.loraDisabled !== undefined || changed.loras !== undefined;
    const modelPreference = generating && node.imageModelId
      ? { modelId: node.imageModelId, ...(node.editModelId && { editModelId: node.editModelId }) }
      : modelChanged && (referenceIds(node).length === 1 || isBatchNode(node)
        ? { editModelId: node.modelId } : { modelId: node.modelId });
    const shared = {
      ...(changed.aspectRatio !== undefined && { aspectRatio: node.aspectRatio }),
      ...(changed.count !== undefined && { count: generationCount(node.count) }),
      ...(changed.prompt !== undefined && { prompt: node.prompt }),
      ...(changed.stylePack !== undefined && { directiveId: node.stylePack?.id ?? null }),
    };
    const change = mode === 'video' ? {
      video: {
        ...shared,
        ...(changed.resolution !== undefined && { resolution: node.resolution }),
        ...(changed.duration !== undefined && !node.chainId && (!generating || !isBatchNode(node)) && { duration: node.duration }),
        ...(changed.fast !== undefined && { fast: node.fast }),
        ...(changed.motionAmplitude !== undefined && capabilities.videoMotionAmplitude && { videoMotionAmplitude: node.motionAmplitude }),
        ...(changed.quality !== undefined && capabilities.videoCinemaQuality && { videoCinemaQuality: node.quality === 'hd' ? 'hd' as const : 'standard' as const }),
      },
    } : {
      image: {
        ...shared,
        ...(changed.quality !== undefined && { quality: node.quality }),
        ...modelPreference,
        ...(loraChanged && {
          loraEnabled: !node.loraDisabled,
          ...(changed.loras?.[0] && { loraId: changed.loras[0].id, loraStrength: changed.loras[0].strength }),
        }),
      },
    };
    const fields = 'image' in change ? change.image : change.video;
    if (changed.creationMode || generating || Object.keys(fields ?? {}).length) {
      rememberPreferences({ mode, ...change });
    }
  }

  function persist() {
    if (deleted.current) return Promise.resolve();
    saveChain.current = saveChain.current.catch(() => {}).then(async () => {
      if (deleted.current) return;
      for (let attempt = 0; attempt < 3; attempt++) {
        const snapshot = current.current;
        let saved: CanvasDocument | undefined;
        let success = false;
        try { success = await repository.save(snapshot, remote => { saved = remote; }); }
        catch (error) {
          if ((error as { code?: string }).code !== 'CANVAS_REVISION_CONFLICT' || attempt === 2) throw error;
          reconcileRemote(await repository.remoteCanvas(id));
          if (!dirty.current) return;
          continue;
        }
        if (saved) {
          if (!mounted.current || deleted.current || (remoteBase.current?.revision ?? 0) > (saved.revision ?? 0)) return;
          const next = current.current === snapshot ? ensureCanvasRefCodes(saved) : mergeCanvasUpdate(snapshot, current.current, saved);
          remoteBase.current = saved;
          current.current = next;
          dirty.current = current.current !== saved && current.current.updated_at !== saved.updated_at;
          setDoc(next); setSynced(!dirty.current); setLocalSaved(true);
          if (dirty.current) { try { repository.cache(next, true); } catch { setLocalSaved(false); } }
        } else if (mounted.current && current.current.updated_at === snapshot.updated_at) {
          dirty.current = !success;
          setSynced(success);
          setLocalSaved(repository.cached(id)?.canvas.updated_at === snapshot.updated_at || success);
        }
        return;
      }
    }).catch(e => { if (mounted.current) setError(message(e)); });
    return saveChain.current;
  }
  async function prepareDirector() {
    if (dirty.current || !remoteBase.current) await persist();
    else await saveChain.current;
    if (dirty.current || !remoteBase.current) throw new Error('请先同步画布，再执行导演操作');
    return { canvas: current.current, workspace_id: preferencesWorkspace.current };
  }
  function applyDirectorResult(result: Pick<DirectorResult, 'canvas' | 'touched_node_ids' | 'created_node_ids' | 'organized'>) {
    if (!result.canvas) return;
    reconcileRemote(result.canvas);
    if (pointers.current.size || !result.touched_node_ids?.length) return;
    const ids = new Set(result.created_node_ids?.length ? result.created_node_ids : result.touched_node_ids);
    if (result.organized) update(autoLayoutCanvas);
    else if (result.created_node_ids?.length) update(doc => {
      // A local drag may have moved an existing node into the new group's space.
      const placed = doc.nodes.filter(node => !ids.has(node.id));
      let moved = false;
      const next = doc.nodes.map(node => {
        if (!ids.has(node.id)) return node;
        const [at] = placeNodeGroup({ ...doc, nodes: placed }, [node]);
        const replacement = at.x === node.x && at.y === node.y ? node : { ...node, ...at };
        placed.push(replacement);
        moved ||= replacement !== node;
        return replacement;
      });
      return moved ? { ...doc, nodes: next } : doc;
    });
    focusDirectorNodes([...ids], true);
  }
  function focusDirectorNodes(ids: string[], onlyIfClipped = false) {
    const target = stage.current;
    if (target) {
      target.dataset.directorFocus = 'true';
      clearTimeout(focusTimer.current);
      focusTimer.current = setTimeout(() => { delete target.dataset.directorFocus; }, 280);
    }
    const targets = new Set(ids);
    fitBounds(current.current.nodes.filter(node => targets.has(node.id)), { onlyIfClipped, rightInset: 385 });
  }
  async function resumePipeline(nodeId: string) {
    try {
      await prepareDirector();
      applyDirectorResult(await director.resume(nodeId));
    } catch (error) { setError(message(error)); }
  }

  function pruneCancelled(targetIds: Iterable<string>, draft = current.current) {
    const next = pruneCancelledNodes(draft, targetIds);
    if (next === current.current || deleted.current) return;
    update(() => next);
    if (next !== draft) {
      if (mounted.current) setSelected(id => next.nodes.some(n => n.id === id) ? id : undefined);
      void persist();
    }
  }

  useEffect(() => subscribeCanvasChanges(change => {
    if ('deleted' in change && change.deleted === id) {
      deleted.current = true; dirty.current = false; navigate('/work', { replace: true });
    }
  }), [id, navigate]);
  useEffect(() => {
    let alive = true;
    const unsubscribe = subscribeAssetDeletions(({ asset_id, pruned_canvas_ids }) => {
      if (pruned_canvas_ids?.includes(id)) {
        update(before => {
          const timeline = pruneTimelineAsset(before.timeline, asset_id);
          return timeline === before.timeline ? before : { ...before, timeline };
        });
        if (real) void repository.remoteCanvas(id).then(canvas => { if (alive) reconcileRemote(canvas); }).catch(() => {});
      } else {
        const before = current.current;
        const next = pruneCanvasAsset(before, asset_id);
        if (JSON.stringify(next) !== JSON.stringify(before)) update(() => next);
      }
      setAssets(previous => { const next = { ...previous }; delete next[asset_id]; return next; });
      setPreview(previous => {
        if (!previous) return null;
        const index = previous.items.findIndex(item => item.asset_id === asset_id);
        if (index < 0) return previous;
        const items = previous.items.filter(item => item.asset_id !== asset_id);
        const asset = previous.asset.asset_id === asset_id ? items[index] ?? items[index - 1] : previous.asset;
        return asset ? { asset, items } : null;
      });
      setLibrary(previous => previous ? { ...previous, assets: previous.assets.filter(a => a.asset_id !== asset_id), selected: previous.selected.filter(id => id !== asset_id) } : null);
    });
    return () => { alive = false; unsubscribe(); };
  }, [id, real, repository]);

  useEffect(() => {
    let alive = true;
    mounted.current = true;
    void repository.load(id).then(({ canvas, synced: remote }) => {
      if (!alive) return;
      adoptLoadedCanvas({ ...canvas, nodes: canvas.nodes.map(n => ({ ...n, ...(n.type === 'batch_hub' ? { smart: true, batchEnabled: n.batchEnabled ?? true } : {}), count: generationCount(n.count), delay: 0, ...(!n.pipelineId && (n.status === 'submitting' || (n.chainRole === 'merged' && n.status === 'running')) && !n.jobId ? { status: 'failed' as const, error: '上次提交被中断，请先核对工作台任务后重试。' } : {}) })) }, remote);
      setReady(true);
      setLocalSaved(!dirty.current && !!repository.cached(id));
    }).catch(e => { if (alive) setError(message(e)); });
    if (real) void repository.gateway.fetchJson<{ catalog: CanvasModelOption[] }>('/api/models').then(result => { if (alive) setModels(result.catalog ?? []); }).catch(e => { if (alive) setError(`模型列表：${message(e)}`); });
    return () => { alive = false; mounted.current = false; clearTimeout(focusTimer.current); if (dirty.current) void persist(); };
  }, [id, repository, real]);

  useEffect(() => {
    if (!ready || !real) return;
    let live = true;
    const reload = () => {
      void repository.remoteCanvas(id).then(canvas => { if (live) reconcileRemote(canvas); }).catch(() => {});
    };
    const off = repository.gateway.subscribe(event => {
      if (event.type === 'gateway.subscribed' || (event.type === 'canvas.updated' && event.data.canvas_id === id
        && Number(event.data.revision) > (current.current.revision ?? 0))) reload();
    });
    repository.gateway.connect({});
    window.addEventListener('focus', reload);
    return () => { live = false; off(); repository.gateway.disconnect(); window.removeEventListener('focus', reload); };
  }, [ready, real, id, repository]);

  useEffect(() => {
    if (!ready || !dirty.current) return;
    const localTimer = setTimeout(() => {
      if (submittingGroups.current.size) return;
      try { repository.cache(current.current); setLocalSaved(true); }
      catch { setLocalSaved(false); setError('浏览器存储已满，请保持页面打开并恢复后端连接'); }
    }, 120);
    const timer = setTimeout(() => { if (dirty.current && !submittingGroups.current.size) void persist(); }, 650);
    return () => { clearTimeout(localTimer); clearTimeout(timer); };
  }, [doc, ready]);
  useEffect(() => {
    if (!ready) return;
    // Retry offline writes, and adopt remote edits while this device is idle.
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden' || pointers.current.size || submittingRef.current.size) return;
      if (dirty.current) { void persist(); return; }
      if (real) {
        void repository.remoteCanvas(id).then(canvas => reconcileRemote(canvas)).catch(() => {});
        return;
      }
      void repository.load(id).then(result => {
        if (mounted.current && !dirty.current && result.synced && result.canvas.updated_at > current.current.updated_at) {
          adoptLoadedCanvas(result.canvas, true);
        }
      });
    }, 15000);
    const flush = () => { if (dirty.current) { repository.cache(current.current); void persist(); } };
    window.addEventListener('pagehide', flush);
    return () => { clearInterval(timer); window.removeEventListener('pagehide', flush); };
  }, [ready, repository, id, real]);

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    const ids = doc.nodes.filter(n => n.jobId && (!jobMap.has(n.jobId) || (active(n.status) && terminal(jobMap.get(n.jobId)?.status)))).map(n => n.jobId!);
    const poll = async () => {
      const result: Record<string, Job> = {};
      for (const jobId of ids) {
        try { const j = await adapter.getJob(jobId); if (j) result[jobId] = j; } catch { /* Existing job error remains visible; retry next poll. */ }
      }
      if (alive && Object.keys(result).length) setRecoveredJobs(previous => ({ ...previous, ...result }));
    };
    void poll();
    const timer = setInterval(() => { void poll(); }, 2500);
    return () => { alive = false; clearInterval(timer); };
  }, [ready, adapter, jobIds, jobs]);

  useEffect(() => {
    if (!ready) return;
    const draft = current.current;
    const completed: string[] = [];
    const cancelled: string[] = [];
    const cancelledChains = new Set<string>();
    const nodes = draft.nodes.map(n => {
      if (n.pipelineId) return n;
      const j = n.jobId ? jobMap.get(n.jobId) : undefined;
      const outputId = jobOutputId(j);
      if ((j?.status === 'cancelled' || (!n.jobId && n.status === 'cancelled')) && !outputId && !n.assetId) {
        cancelled.push(n.id);
        if (n.chainId && (n.chainState === 'running' || n.chainState === 'paused') && !stoppedChains.current.has(n.chainId)) {
          cancelledChains.add(n.chainId);
        }
      }
      if (!j || (n.status === j.status && (!outputId || n.assetId === outputId) && n.error === j.error)) return n;
      if (n.status === 'running' && j.status === 'completed') completed.push(n.id);
      return { ...n, status: j.status, assetId: outputId || n.assetId, error: j.error,
        ...(n.pipelineKind === 'video_upscale' ? {
          upscaleState: j.status === 'completed' ? 'completed' as const : j.status === 'failed' || j.status === 'cancelled' ? undefined : n.upscaleState,
        } : {}) };
    });
    pruneCancelled(cancelled, nodes.some((n, i) => n !== draft.nodes[i]) ? { ...draft, nodes } : draft);
    for (const chainId of cancelledChains) void cancelRelay(chainId);
    if (completed.length) {
      setFlashes(new Set(completed));
      const timer = setTimeout(() => setFlashes(new Set()), 800);
      return () => clearTimeout(timer);
    }
  }, [ready, jobMap]);
  useEffect(() => {
    if (!ready || submitting.size > 0) return;
    const { doc: nextDoc, created } = createBatchSummaryNodes(current.current, models);
    if (created.length) update(() => nextDoc);
  }, [ready, documentNodes, edges, models, submitting.size]);
  useEffect(() => {
    if (!ready) return;
    const chains = new Set(doc.nodes.filter(n => n.chainId && n.chainState === 'running').map(n => n.chainId!));
    for (const chainId of chains) {
      if (stoppedChains.current.has(chainId)) continue;
      const nodes = current.current.nodes.filter(n => n.chainId === chainId).sort((a, b) => a.chainIndex! - b.chainIndex!);
      if (nodes.some(n => n.status === 'failed' || n.status === 'cancelled')) {
        update(d => ({ ...d, nodes: d.nodes.map(n => n.chainId === chainId ? { ...n, chainState: 'paused' } : n) }));
        continue;
      }
      const next = nodes.find(n => n.status !== 'completed');
      if (next?.status === 'waiting_prev' && !relayLocks.current.has(chainId)) void runRelayNode(next.id);
    }
  }, [ready, documentNodes, jobMap]);
  useEffect(() => {
    if (!ready || (!edges.some(edge => edge.role) && !documentNodes.some(node =>
      node.type === 'video' && (node.controlVideoAssetId || node.cameraSpec || node.cameraPreset)))) return;
    update(d => {
      const byId = new Map(d.nodes.map(node => [node.id, node]));
      const bindings = new Map(d.edges.filter(edge => edge.role === 'control_video').map(edge => [edge.targetId, edge]));
      const refreshedFrames = new Map<string, Map<string, string>>();
      const edges = d.edges.map(edge => {
        if (!edge.role) return edge;
        const source = byId.get(edge.sourceId);
        const target = byId.get(edge.targetId);
        if (!target || canvasInputLocked(target) || submittingRef.current.has(target.id)) return edge;
        if (edge.role === 'control_video') {
          const controlId = controlOutputAssetId(source) ?? null;
          return edge.referenceAssetId === controlId ? edge : { ...edge, referenceAssetId: controlId };
        }
        if (source?.type !== 'stage3d' || !source.stage3dBakeHash || !source.assetId || !edge.referenceAssetId || source.assetId === edge.referenceAssetId) return edge;
        const replacements = refreshedFrames.get(target.id) ?? new Map();
        replacements.set(edge.referenceAssetId, source.assetId);
        refreshedFrames.set(target.id, replacements);
        return { ...edge, referenceAssetId: source.assetId };
      });
      const nodes = d.nodes.map(node => {
        const replacements = refreshedFrames.get(node.id);
        if (replacements) node = { ...node, sourceAssetId: node.sourceAssetId && (replacements.get(node.sourceAssetId) ?? node.sourceAssetId),
          batchAssetIds: node.batchAssetIds.map(id => replacements.get(id) ?? id) };
        if (mediaMode(node) !== 'video' || canvasInputLocked(node) || submittingRef.current.has(node.id)) return node;
        const edge = bindings.get(node.id);
        const source = edge ? byId.get(edge.sourceId) : undefined;
        const assetId = edge ? controlOutputAssetId(source) : node.controlVideoAssetId;
        if (!edge && !assetId && !node.cameraSpec && !node.cameraPreset) return node;
        const bound = assetId === node.controlVideoAssetId ? node : { ...node, controlVideoAssetId: assetId };
        const routed = normalizeCanvasVideoModel(bound, models, source);
        return routed.modelId === node.modelId ? routed : fitModelSettings(routed);
      });
      return nodes.every((node, i) => node === d.nodes[i]) && edges.every((edge, i) => edge === d.edges[i]) ? d : { ...d, nodes, edges };
    });
  }, [ready, models, documentNodes, edges, submitting]);
  const assetIds = useMemo(() => [...new Set([
    ...documentNodes.flatMap(n => [n.assetId, n.sourceAssetId, n.controlVideoAssetId, n.audioAssetId, ...n.batchAssetIds]),
    ...(doc.timeline?.clips.map(clip => clip.assetId) ?? []),
  ].filter(Boolean))].sort().join('|'), [documentNodes, doc.timeline?.clips]);
  useEffect(() => {
    let alive = true;
    const { nodes, viewport } = current.current;
    const cx = ((stage.current?.clientWidth ?? 0) / 2 - viewport.x) / viewport.zoom;
    const cy = ((stage.current?.clientHeight ?? 0) / 2 - viewport.y) / viewport.zoom;
    const distance = (node: CanvasNode) => Math.hypot(node.x + NODE_WIDTH / 2 - cx, node.y + NODE_HEIGHT / 2 - cy);
    const ordered = [...nodes].sort((a, b) => distance(a) - distance(b));
    const ids = [...new Set([
      ...ordered.flatMap(n => [n.assetId, n.sourceAssetId, n.controlVideoAssetId, n.audioAssetId, ...n.batchAssetIds]),
      ...(current.current.timeline?.clips.map(clip => clip.assetId) ?? []),
    ])]
      .filter((id): id is string => !!id && !assets[id]);
    let cursor = 0;
    async function load() {
      while (alive && cursor < ids.length) {
        const id = ids[cursor++];
        for (let attempt = 0; alive && attempt < 3; attempt++) {
          try {
            const asset = await adapter.getAsset(id);
            if (alive && asset) setAssets(previous => ({ ...previous, [id]: asset }));
            break;
          } catch (error) {
            if ((error as { status?: number })?.status === 404 || attempt === 2) break;
            await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
          }
        }
      }
    }
    for (let worker = 0; worker < Math.min(ids.length, 4); worker++) void load();
    return () => { alive = false; };
  }, [adapter, assetIds]);
  useEffect(() => {
    if (!projectsOpen && !menu) return;
    function dismiss(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (projectsOpen && !projectPopover.current?.contains(target) && !projectTrigger.current?.contains(target)) setProjectsOpen(false);
      if (menu && !wireMenu.current?.contains(target)) setMenu(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      setProjectsOpen(false);
      setMenu(null);
    }
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [projectsOpen, menu]);
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const measure = () => {
      const w = element.clientWidth, h = element.clientHeight;
      setStageSize(previous => previous.w === w && previous.h === h ? previous : { w, h });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMenu(null); setSelectedEdge(undefined); }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (!(event.target as Element)?.closest?.('input,textarea,select,[contenteditable]') && edgeKeyboardAction.current()) event.preventDefault();
        return;
      }
      if ((event.target as Element)?.closest?.('input,textarea,select,button,a,[contenteditable]')) return;
      if (event.code === 'Space') { space.current = true; event.preventDefault(); }
      if (event.key === 'Escape') { setMenu(null); setPreview(null); setLibrary(null); setWire(null); gesture.current = null; }
    };
    const up = () => { space.current = false; };
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', up);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', up); };
  }, []);
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if ((event.target as HTMLElement).closest('textarea,select,.canvas-thumbnail-grid,.canvas-node-controls')) return;
      event.preventDefault();
      const r = element.getBoundingClientRect();
      update(d => ({ ...d, viewport: zoomAt(d.viewport, { x: event.clientX - r.left, y: event.clientY - r.top }, d.viewport.zoom * Math.exp(-event.deltaY * .0015)) }));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [ready]);

  const screenPoint = (e: { clientX: number; clientY: number }) => { const r = stage.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const worldPoint = (p: Point) => { const v = current.current.viewport; return { x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom }; };
  function connectionCheck(sourceId: string, targetId: string) {
    return submittingRef.current.has(targetId)
      ? { ok: false as const, reason: '目标节点正在提交或处理素材' }
      : canConnectNodes(current.current, sourceId, targetId, assets);
  }
  function wireTarget(point: Point) {
    const nodes = current.current.nodes;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i], x = point.x - node.x, y = point.y - node.y;
      if ((x >= 0 && x <= NODE_WIDTH && y >= 0 && y <= NODE_HEIGHT) || Math.hypot(x, y - PORT_Y) <= 20
        || (mediaMode(node) === 'video' && Math.hypot(x, y - PORT_Y - CONTROL_INPUT_OFFSET) <= 14)) return node;
    }
  }
  const selectNode = useCallback((nodeId?: string) => {
    setSelected(nodeId); setSelectedEdge(undefined); setHoveredReference(undefined);
  }, []);
  const selectEdge = useCallback((edgeId: string) => {
    selectNode(); setSelectedEdge(edgeId); setMenu(null);
  }, [selectNode]);
  function disconnectEdge(edgeId: string): boolean {
    const edge = current.current.edges.find(item => item.id === edgeId);
    const target = edge && current.current.nodes.find(node => node.id === edge.targetId);
    if (!edge || edge.kind === 'batch_child' || !target || submittingRef.current.has(target.id) || canvasInputLocked(target)) return false;
    updateReferences(target.id, d => disconnectCanvasEdge(d, edgeId, models));
    setSelectedEdge(undefined);
    return true;
  }
  const edgeKeyboardAction = useRef<() => boolean>(() => false);
  const latestDisconnect = useRef(disconnectEdge);
  useLayoutEffect(() => {
    latestDisconnect.current = disconnectEdge;
    edgeKeyboardAction.current = () => !!selectedEdge && disconnectEdge(selectedEdge);
  });
  const onDisconnectEdge = useCallback((edgeId: string) => latestDisconnect.current(edgeId), []);

  async function dropWire(sourceId: string, targetId: string) {
    const check = connectionCheck(sourceId, targetId);
    if (!check.ok) { setError(check.reason); return; }
    if (check.role !== 'reference_image') {
      const edge: CanvasEdge = { id: uid(), sourceId, targetId, kind: 'reference',
        role: check.role === 'voice_anchor' ? undefined : check.role };
      updateReferences(targetId, d => connectCanvasNodes(d, edge, check.assetId, models));
      setError('');
      return;
    }
    const edge: CanvasEdge = { id: uid(), sourceId, targetId, kind: check.asset.kind === 'video' ? 'derive' : 'reference' };
    if (current.current.nodes.find(node => node.id === sourceId)?.type === 'stage3d') edge.role = 'reference_image';
    if (check.asset.kind === 'image') {
      updateReferences(targetId, d => connectCanvasNodes(d, edge, check.asset.asset_id, models));
      setError('');
      return;
    }
    submittingRef.current.add(targetId); setSubmitting(new Set(submittingRef.current));
    try {
      const frame = await adapter.extractVideoLastFrame(check.asset.asset_id);
      if (!mounted.current || deleted.current) return;
      // Recheck the graph and source after awaiting extraction. A concurrent gesture could change either.
      const latest = canConnectNodes(current.current, sourceId, targetId, assets);
      if (!latest.ok) throw new Error(latest.reason);
      if (latest.role !== 'reference_image' || latest.asset.asset_id !== check.asset.asset_id || frame.kind !== 'image' || frame.missing) throw new Error('视频尾帧已不可用');
      setAssets(previous => ({ ...previous, [frame.asset_id]: frame }));
      updateReferences(targetId, d => connectCanvasNodes(d, edge, frame.asset_id, models));
      setError('');
    } catch (e) { if (mounted.current && !deleted.current) setError(message(e)); }
    finally { submittingRef.current.delete(targetId); if (mounted.current) setSubmitting(new Set(submittingRef.current)); }
  }
  function pointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    delete e.currentTarget.dataset.directorFocus;
    if (!ready || e.button === 2) return;
    suppressStageClick.current = false;
    const p = screenPoint(e), target = e.target as HTMLElement;
    if (target.closest('[data-edge-id],[data-edge-disconnect]')) {
      tap.current = null; lastTap.current = null; suppressDouble.current = true;
      return;
    }
    const empty = !target.closest('[data-node-id],button,a,input,textarea,select,label,video');
    if (!pointers.current.size) {
      suppressDouble.current = !empty || e.button !== 0 || space.current;
      tap.current = !suppressDouble.current ? { id: e.pointerId, start: p, at: performance.now(), travel: 0 } : null;
      if (!tap.current) lastTap.current = null;
    }
    const derive = target.closest<HTMLElement>('[data-derive-source]');
    const control = target.closest('button,a,input,textarea,select,label,video,.canvas-node-controls');
    // Native controls own their first pointer, so opening a select cannot leave
    // an uncaptured touch in the gesture map after its OS popup consumes pointerup.
    if (!pointers.current.size && !derive && e.button !== 1 && !space.current && control) return;
    pointers.current.set(e.pointerId, p);
    if (pointers.current.size >= 2) {
      tap.current = null; lastTap.current = null; suppressDouble.current = true;
      e.currentTarget.setPointerCapture?.(e.pointerId); gesture.current = null; setWire(null); setMenu(null); return;
    }
    if (derive?.dataset.deriveSource) {
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const sourceId = derive.dataset.deriveSource;
      gesture.current = { kind: 'wire', nodeId: sourceId, last: p, start: p };
      setWire({ sourceId, point: worldPoint(p) }); setMenu(null); return;
    }
    if (e.button !== 1 && !space.current && target.closest('button,a,input,textarea,select,label,video,.canvas-node-controls')) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const node = target.closest<HTMLElement>('[data-node-id]');
    if (node?.dataset.nodeId && e.button !== 1 && !space.current) { selectNode(node.dataset.nodeId); gesture.current = { kind: 'node', nodeId: node.dataset.nodeId, last: p }; }
    else { gesture.current = { kind: 'pan', last: p }; selectNode(); setMenu(null); }
  }
  function pointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(e.pointerId)) return;
    const before = [...pointers.current.values()].slice(0, 2), p = screenPoint(e);
    pointers.current.set(e.pointerId, p);
    if (tap.current?.id === e.pointerId) tap.current.travel = Math.max(tap.current.travel, Math.hypot(p.x - tap.current.start.x, p.y - tap.current.start.y));
    if (pointers.current.size >= 2) {
      const after = [...pointers.current.values()].slice(0, 2);
      update(d => ({ ...d, viewport: pinchViewport(d.viewport, before, after) })); return;
    }
    const g = gesture.current;
    if (!g) return;
    const dx = p.x - g.last.x, dy = p.y - g.last.y;
    if (g.kind === 'wire') {
      g.moved ||= Math.hypot(p.x - g.start.x, p.y - g.start.y) >= 6;
      const point = worldPoint(p), target = g.moved ? wireTarget(point) : undefined;
      const check = target && connectionCheck(g.nodeId, target.id);
      const snap = check && check.ok;
      const control = snap && check.role === 'control_video';
      const audio = snap && (check.role === 'audio_track' || check.role === 'voice_anchor');
      const end = snap && target ? { x: target.x, y: target.y + PORT_Y + (control ? CONTROL_INPUT_OFFSET : 0) } : point, targetId = snap ? target?.id : undefined;
      setWire(previous => previous?.sourceId === g.nodeId && previous.targetId === targetId && previous.point.x === end.x && previous.point.y === end.y
        && previous.control === control && previous.audio === audio ? previous : { sourceId: g.nodeId, point: end, targetId, control, audio });
    }
    else if (g.kind === 'pan') update(d => ({ ...d, viewport: { ...d.viewport, x: d.viewport.x + dx, y: d.viewport.y + dy } }));
    else update(d => ({ ...d, nodes: d.nodes.map(n => n.id === g.nodeId ? { ...n, x: n.x + dx / d.viewport.zoom, y: n.y + dy / d.viewport.zoom } : n) }));
    g.last = p;
  }
  function pointerUp(e: ReactPointerEvent<HTMLDivElement>, cancelled = false) {
    if (!pointers.current.has(e.pointerId)) return;
    const g = gesture.current;
    const candidate = tap.current, now = performance.now(), p = screenPoint(e);
    const travel = candidate ? Math.max(candidate.travel, Math.hypot(p.x - candidate.start.x, p.y - candidate.start.y)) : Infinity;
    if (!cancelled && candidate?.id === e.pointerId && pointers.current.size === 1 && travel < 12 && now - candidate.at < 300) {
      const previous = lastTap.current;
      if (previous && now - previous.at < 340 && Math.hypot(p.x - previous.point.x, p.y - previous.point.y) < 32) {
        lastTap.current = null; lastDouble.current = now; addNode(worldPoint(p));
      } else lastTap.current = { point: p, at: now };
    } else { lastTap.current = null; suppressDouble.current = true; }
    tap.current = null;
    if (g?.kind === 'wire' && !cancelled) {
      const point = worldPoint(p), moved = g.moved || Math.hypot(p.x - g.start.x, p.y - g.start.y) >= 6;
      const target = moved ? wireTarget(point) : undefined;
      // Pointer capture retargets the browser's ensuing click to the stage.
      // A fresh pointerdown clears this even when a platform emits no click.
      suppressStageClick.current = true;
      if (target) void dropWire(g.nodeId, target.id);
      else setMenu({ sourceId: g.nodeId, point, screen: p, moved });
    }
    pointers.current.delete(e.pointerId);
    gesture.current = null; setWire(null);
    if (pointers.current.size === 1) gesture.current = { kind: 'pan', last: [...pointers.current.values()][0] };
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }
  function wireDropPosition(selection: NonNullable<typeof menu>) {
    return placeNodeGroup(current.current, [{ x: selection.point.x, y: selection.point.y - PORT_Y }])[0];
  }
  function addDerived(mode: 'video' | 'image', batchEnabled = false) {
    const source = current.current.nodes.find(n => n.id === menu?.sourceId);
    const asset = assets[outputAssetId(source) ?? ''];
    if (!menu || !source || asset?.kind !== 'image' || asset.missing) return;
    const at = menu.moved ? wireDropPosition(menu) : layoutFanOutNodes(current.current, source, 1)[0];
    const node = fitModelSettings(routeNode(
      newSmartNode(at, { ...currentPreferences(), mode }, stylePacks, loras.length ? loras : undefined),
      { batchEnabled, batchAssetIds: [asset.asset_id] }, models,
    ));
    update(d => ({ ...d, nodes: [...d.nodes, node], edges: [...d.edges,
      { id: uid(), sourceId: source.id, targetId: node.id, kind: 'derive', referenceAssetId: asset.asset_id }] }));
    selectNode(node.id); setMenu(null); setError('');
  }
  async function addUpscale(nodeId: string) {
    const graph = current.current;
    const source = graph.nodes.find(node => node.id === nodeId);
    const asset = assets[outputAssetId(source) ?? ''];
    if (!source || source.type !== 'video' || source.status !== 'completed' || source.pipelineKind === 'video_upscale'
      || submittingRef.current.has(nodeId) || asset?.kind !== 'video' || asset.missing) return;
    if (real && !models.some(model => model.model_id === VIDEO_UPSCALE_MODEL_ID && model.available)) {
      setError('Nomos 2× 视频超分模型未就绪');
      return;
    }
    const at = layoutFanOutNodes(graph, source, 1)[0];
    const node: CanvasNode = {
      ...newNode('video', at),
      pipelineKind: 'video_upscale',
      modelId: VIDEO_UPSCALE_MODEL_ID,
      autopilotUpscale: false,
      sourceAssetId: asset.asset_id,
      rawVideoAssetId: asset.asset_id,
      batchAssetIds: [asset.asset_id],
      aspectRatio: source.aspectRatio,
      duration: asset.duration_sec ?? source.chainDuration ?? source.duration,
      agentNote: 'Nomos 2× 极速超分',
      status: 'submitting',
      upscaleState: 'running',
    };
    update(d => ({
      ...d,
      nodes: [...d.nodes, node],
      edges: [...d.edges, { id: uid(), sourceId: source.id, targetId: node.id, kind: 'derive', referenceAssetId: asset.asset_id }],
    }));
    selectNode(node.id);
    setMenu(null);
    setError('');
    fitBounds([source, node], { onlyIfClipped: true });
    submittingRef.current.add(node.id);
    setSubmitting(new Set(submittingRef.current));
    try {
      const job = await submitNode(adapter, node, current.current);
      const outputId = jobOutputId(job);
      patch(node.id, {
        jobId: job.job_id,
        status: job.status,
        assetId: outputId || undefined,
        error: job.error,
        upscaleState: job.status === 'completed' ? 'completed' : job.status === 'failed' || job.status === 'cancelled' ? undefined : 'running',
      });
      await persist();
      await refresh();
    } catch (e) {
      patch(node.id, { status: 'failed', error: message(e), upscaleState: undefined });
    } finally {
      submittingRef.current.delete(node.id);
      if (mounted.current) setSubmitting(new Set(submittingRef.current));
    }
  }
  function addAudio(nodeId: string) {
    const source = current.current.nodes.find(node => node.id === nodeId);
    const asset = assets[outputAssetId(source) ?? ''];
    if (!source || source.type !== 'video' || source.status !== 'completed' || isCanvasVideoAudio(source)
      || submittingRef.current.has(nodeId) || asset?.kind !== 'video' || asset.missing) return;
    const at = layoutFanOutNodes(current.current, source, 1)[0];
    const node: CanvasNode = {
      ...newNode('video', at, asset.asset_id),
      pipelineKind: 'video_audio', modelId: AUDIO_VIDEO_MODEL_ID, autopilotUpscale: false,
      batchAssetIds: [asset.asset_id], duration: asset.duration_sec ?? source.chainDuration ?? source.duration,
      aspectRatio: source.aspectRatio, agentNote: '44kHz 视频配音',
    };
    update(d => ({ ...d, nodes: [...d.nodes, node], edges: [...d.edges,
      { id: uid(), sourceId: source.id, targetId: node.id, kind: 'derive', referenceAssetId: asset.asset_id }] }));
    selectNode(node.id); setMenu(null); setError('');
    fitBounds([source, node], { onlyIfClipped: true });
  }
  function addMux(nodeId: string) {
    const graph = current.current;
    const source = graph.nodes.find(node => node.id === nodeId);
    const asset = assets[outputAssetId(source) ?? ''];
    if (!source || source.status !== 'completed' || asset?.kind !== 'video' || asset.missing
      || !models.some(model => model.model_id === MUX_VIDEO_MODEL_ID && model.available)) return;
    const audio = canvasAudioBinding(graph, source);
    const node: CanvasNode = { ...newNode('video', layoutFanOutNodes(graph, source, 1)[0], asset.asset_id),
      modelId: MUX_VIDEO_MODEL_ID, pipelineKind: 'video_mux', batchAssetIds: [asset.asset_id],
      aspectRatio: source.aspectRatio, resolution: source.resolution, duration: asset.duration_sec ?? source.duration,
      audioAssetId: audio.assetId };
    update(d => {
      const next: CanvasDocument = { ...d, nodes: [...d.nodes, node], edges: [...d.edges,
        { id: uid(), sourceId: source.id, targetId: node.id, kind: 'derive', referenceAssetId: asset.asset_id }] };
      return audio.source ? connectCanvasNodes(next, { id: uid(), sourceId: audio.source.id, targetId: node.id, kind: 'reference', role: 'audio_track' }, audio.assetId, models) : next;
    });
    selectNode(node.id); setMenu(null); setError('');
    fitBounds([source, node], { onlyIfClipped: true });
  }
  function addNode(at: Point, type?: 'image' | 'video' | 'audio' | 'stage3d') {
    const node = type === 'stage3d' || type === 'audio' ? newNode(type, at)
      : newSmartNode(at, { ...currentPreferences(), ...(type && { mode: type }) }, stylePacks, loras.length ? loras : undefined);
    update(d => ({ ...d, nodes: [...d.nodes, type && type !== 'stage3d' ? fitModelSettings(node) : node] }));
    selectNode(node.id); setMenu(null);
  }

  function applyCancellationResult(nodeId: string, result: Job) {
    const node = current.current.nodes.find(n => n.id === nodeId);
    if (!node || deleted.current || (node.jobId && node.jobId !== result.job_id)) return;
    const known = latestJobs.current.get(result.job_id);
    const job = known && (known.status === 'completed' || jobOutputId(known)) ? known : result;
    const assetId = jobOutputId(job) ?? node.assetId;
    patch(nodeId, { jobId: job.job_id, status: job.status, assetId, error: job.error });
    if (job.status === 'cancelled' && !assetId) pruneCancelled([nodeId]);
  }
  async function cancelNodeJob(nodeId: string, jobId: string, submitted?: Job) {
    const known = latestJobs.current.get(jobId);
    const terminalJob = terminal(known?.status) ? known : terminal(submitted?.status) ? submitted : undefined;
    try {
      const result = terminalJob ?? await adapter.cancelJob(jobId);
      const job = result ?? submitted;
      if (job) applyCancellationResult(nodeId, job);
      if (submitted && (!result || active(result.status)) && mounted.current && !deleted.current) setError('任务未取消');
    } catch (e) {
      if (submitted) applyCancellationResult(nodeId, submitted);
      if (mounted.current && !deleted.current) setError(`取消失败：${message(e)}`);
    }
  }
  async function cancelNode(node: CanvasNode) {
    if (real && node.pipelineId) {
      try {
        const result = await director.cancel([node.id]);
        reconcileRemote(result.canvas);
        if (result.warnings.length) setError(result.warnings.join('。'));
      } catch (error) { setError(message(error)); }
      return;
    }
    if (node.chainId) await cancelRelay(node.chainId);
    else if (node.jobId) {
      await cancelNodeJob(node.id, node.jobId);
      await refresh();
    }
  }
  function chainLive(chainId: string) {
    return mounted.current && !deleted.current && !stoppedChains.current.has(chainId) && current.current.nodes.some(n => n.chainId === chainId && n.chainState === 'running');
  }
  function pauseRelay(chainId: string, nodeId: string, error: unknown) {
    update(d => ({ ...d, nodes: d.nodes.map(n => n.chainId !== chainId ? n : { ...n, chainState: 'paused', ...(n.id === nodeId ? { status: 'failed', error: message(error) } : {}) }) }));
  }
  async function runRelayNode(nodeId: string) {
    const initial = current.current.nodes.find(n => n.id === nodeId);
    const chainId = initial?.chainId;
    if (!initial || !chainId || !chainLive(chainId) || relayLocks.current.has(chainId)) return;
    const siblings = current.current.nodes.filter(n => n.chainId === chainId).sort((a, b) => a.chainIndex! - b.chainIndex!);
    const before = siblings.filter(n => n.chainRole === 'segment' && n.chainIndex! < initial.chainIndex!);
    if (before.some(n => n.status !== 'completed' || !n.assetId)) return;
    relayLocks.current.add(chainId);
    patch(nodeId, { status: 'submitting', error: undefined });
    try {
      await persist();
      if (!chainLive(chainId)) return;
      if (initial.chainRole === 'merged') {
        patch(nodeId, { status: 'running' });
        const asset = await adapter.concatVideos({ asset_ids: before.map(n => n.assetId!), canvas_id: id, canvas_title: current.current.title, prompt: initial.prompt });
        if (deleted.current || stoppedChains.current.has(chainId) || !current.current.nodes.some(n => n.chainId === chainId && n.chainState === 'running')) return;
        if (mounted.current) setAssets(a => ({ ...a, [asset.asset_id]: asset }));
        update(d => ({ ...d, nodes: d.nodes.map(n => n.chainId !== chainId ? n : { ...n, chainState: 'completed', ...(n.id === nodeId ? { status: 'completed', assetId: asset.asset_id } : {}) }) }));
      } else {
        if (before.length) {
          const frame = await adapter.extractVideoLastFrame(before[before.length - 1].assetId!);
          if (!chainLive(chainId)) return;
          setAssets(a => ({ ...a, [frame.asset_id]: frame }));
          patch(nodeId, { sourceAssetId: frame.asset_id });
        }
        // Read after extraction, so edits to a waiting segment are used verbatim.
        const node = current.current.nodes.find(n => n.id === nodeId);
        if (!node || !chainLive(chainId)) return;
        if (!node.prompt.trim() && !node.stylePack?.prompt?.trim()) throw new Error('请填写本段提示词后重试');
        await persist();
        if (!chainLive(chainId)) return;
        const job = await submitNode(adapter, { ...node, duration: 5, count: 1 }, current.current);
        if (stoppedChains.current.has(chainId) || !current.current.nodes.some(n => n.chainId === chainId && n.chainState === 'running')) {
          await cancelNodeJob(nodeId, job.job_id, job);
        } else if (!deleted.current) {
          patch(nodeId, { jobId: job.job_id, status: job.status, assetId: job.output_asset_ids[0], error: job.error });
        }
        if (!deleted.current) await refresh();
      }
    } catch (e) { if (chainLive(chainId)) pauseRelay(chainId, nodeId, e); }
    finally { relayLocks.current.delete(chainId); if (chainLive(chainId)) update(d => ({ ...d })); void persist(); }
  }
  async function cancelRelay(chainId: string) {
    stoppedChains.current.add(chainId);
    const running = current.current.nodes.filter(n => n.chainId === chainId && n.jobId && active(n.status));
    update(d => ({ ...d, nodes: d.nodes.map(n => n.chainId === chainId ? { ...n, chainState: 'cancelled' } : n) }));
    await Promise.all(running.map(node => cancelNodeJob(node.id, node.jobId!)));
    const abandoned = current.current.nodes.filter(n => {
      if (n.chainId !== chainId || n.assetId || n.status === 'completed') return false;
      const job = n.jobId ? latestJobs.current.get(n.jobId) : undefined;
      return job?.status !== 'completed' && !jobOutputId(job) && (!n.jobId || n.status === 'cancelled' || !active(job?.status ?? n.status));
    });
    pruneCancelled(abandoned.map(n => n.id));
    await refresh();
  }
  async function videoAction(action: 'continue' | 'merge') {
    const selection = menu;
    const source = current.current.nodes.find(n => n.id === selection?.sourceId);
    if (!selection || !source?.assetId || source.status !== 'completed' || mediaLocks.current.has(source.id)) return;
    mediaLocks.current.add(source.id); setMenu(null);
    try {
      const chain = orderedVideoChain(current.current, source.id);
      if (action === 'merge' && chain.length < 2) throw new Error('请先完成上游视频链');
      const asset = action === 'continue' ? await adapter.extractVideoLastFrame(source.assetId) : await adapter.concatVideos({ asset_ids: chain.map(n => n.assetId!), canvas_id: id, canvas_title: current.current.title, prompt: source.prompt });
      if (!mounted.current || deleted.current || !current.current.nodes.some(n => n.id === source.id)) return;
      setAssets(a => ({ ...a, [asset.asset_id]: asset }));
      const at = selection.moved ? wireDropPosition(selection) : action === 'continue' ? layoutChainNextNode(current.current, source) : layoutFanOutNodes(current.current, source, 1)[0];
      const node: CanvasNode = { ...newNode('video', at), prompt: source.prompt, modelId: source.modelId, aspectRatio: source.aspectRatio, resolution: source.resolution, fast: source.fast,
        motionAmplitude: source.motionAmplitude, quality: source.quality,
        ...(action === 'continue' ? { sourceAssetId: asset.asset_id, duration: 5 } : { assetId: asset.asset_id, status: 'completed', chainRole: 'merged', chainDuration: chain.reduce((sum, n) => sum + n.duration, 0) }) };
      update(d => ({ ...d, nodes: [...d.nodes, node], edges: [...d.edges, { id: uid(), sourceId: source.id, targetId: node.id, kind: 'derive',
        ...(action === 'continue' ? { referenceAssetId: asset.asset_id } : {}) }] }));
      selectNode(node.id); await persist();
    } catch (e) { setError(message(e)); }
    finally { mediaLocks.current.delete(source.id); }
  }
  async function generate(nodeId: string) {
    if (submittingRef.current.has(nodeId)) return;
    const inputNode = current.current.nodes.find(n => n.id === nodeId);
    if (inputNode?.type === 'stage3d') return;
    const binding = inputNode && canvasControlBinding(current.current, inputNode);
    const controlId = binding?.assetId && !assets[binding.assetId]?.missing ? binding.assetId : undefined;
    const original = inputNode && { ...inputNode, controlVideoAssetId: controlId, stylePack: canvasDirective(inputNode, stylePacks) };
    if (!original || active(original.status) || original.status === 'waiting_prev' || pipelineWaiting(original)) return;
    const audio = isCanvasVideoAudio(original);
    const speech = original.type === 'audio';
    const mux = isCanvasVideoMux(original);
    const speechVideo = original.modelId === S2V_VIDEO_MODEL_ID;
    const upscale = original.pipelineKind === 'video_upscale';
    const fixedNode = audio || speech || speechVideo || upscale;
    const audioBinding = fixedNode ? canvasAudioBinding(current.current, original) : undefined;
    const audioId = readyAudioId(audioBinding?.assetId, assets);
    if (speech || mux || speechVideo) {
      if (!models.some(model => model.model_id === original.modelId && model.available)) { setError('模型未就绪'); return; }
      if (speech) {
        const error = speechInputError(original, !!audioBinding?.linked, audioId);
        if (error) { setError(error); return; }
        Object.assign(original, { sourceAssetId: audioId, batchAssetIds: audioId ? [audioId] : [] });
      } else {
        if (!audioId) { setError('需连接已就绪的台词节点'); return; }
        original.audioAssetId = audioId;
      }
      if (mux) {
        const videoId = canvasMuxVideoId(current.current, original);
        const video = assets[videoId ?? ''];
        if (!videoId || video?.kind !== 'video' || video.missing) { setError('音画合流需要已就绪的源视频'); return; }
        Object.assign(original, { sourceAssetId: videoId, batchAssetIds: [videoId] });
      }
    }
    const camera = original.modelId === CAMERA_VIDEO_MODEL_ID;
    if (audio && !mux) {
      if (canvasInputLocked(original)) return;
      const sourceId = original.sourceAssetId || referenceIds(original)[0];
      if (!sourceId || assets[sourceId]?.missing || (assets[sourceId] && assets[sourceId].kind !== 'video')) {
        setError('请先选择一段源视频再配音'); return;
      }
    } else if (!mux && !upscale && !original.prompt.trim() && !original.stylePack?.prompt?.trim()) return;
    const firstFrame = assets[referenceIds(original)[0]];
    const videoError = mediaMode(original) === 'video' && !audio && !upscale ? videoModelInputError(original, controlId, binding?.source, audioId)
      || (speechVideo && (firstFrame?.kind !== 'image' || firstFrame.missing) ? '对口型需要一张可用的首帧图片' : '') : '';
    if (videoError) { setError(videoError); return; }
    if (hasImageReferenceLimit(original) && referenceIds(original).length > MAX_IMAGE_REFERENCES) { setError(IMAGE_REFERENCE_LIMIT); return; }
    const note = distillPromptNote(original.prompt, original.stylePack?.name || '画布生成节点');
    if (!audio && (!original.noteSource || (original.noteSource === 'prompt' && original.agentNote !== note))) {
      Object.assign(original, { agentNote: note,
        noteSource: 'prompt', noteUpdatedAt: new Date().toISOString() });
      update(d => ({ ...d, nodes: d.nodes.map(n => n.id === nodeId ? { ...n, agentNote: original.agentNote, noteSource: original.noteSource, noteUpdatedAt: original.noteUpdatedAt } : n) }));
    }
    const multiFrameVideo = mediaMode(original) === 'video' && maxVideoReferenceImages(original.modelId) > 1;
    if (real && (original.pipelineId || (!fixedNode && !multiFrameVideo && current.current.edges.some(edge => edge.slotIndex !== undefined && (edge.sourceId === nodeId || edge.targetId === nodeId))))) {
      submittingRef.current.add(nodeId); setSubmitting(new Set(submittingRef.current));
      try {
        const context = await prepareDirector();
        const result = await director.rerun(nodeId, context.workspace_id);
        applyDirectorResult(result);
        if (result.warnings?.length) setError(result.warnings.join('。'));
      } catch (error) { setError(message(error)); }
      finally { submittingRef.current.delete(nodeId); if (mounted.current) setSubmitting(new Set(submittingRef.current)); }
      return;
    }
    const mode = mediaMode(original);
    const savedCount = mode === 'audio' ? 1 : currentPreferences()[mode].count;
    const count = generationCount(original.count);
    const rememberCount = !isBatchNode(original) && !original.chainId && !(count === 4 && savedCount === 8);
    if (!fixedNode) rememberNodeSettings(original, {
      ...(rememberCount && { count }),
      prompt: original.prompt, aspectRatio: original.aspectRatio, ...(original.stylePack || !original.directiveId ? { stylePack: original.stylePack ?? null } : {}),
      quality: original.quality, resolution: original.resolution, duration: original.duration, fast: original.fast,
      motionAmplitude: original.motionAmplitude,
    }, true);
    if (original.chainId && !original.assetId) {
      if (relayLocks.current.has(original.chainId) || current.current.nodes.some(n => n.chainId === original.chainId && active(n.status))) return;
      stoppedChains.current.delete(original.chainId);
      update(d => ({ ...d, nodes: d.nodes.map(n => n.chainId !== original.chainId ? n : { ...n, chainState: 'running', ...(n.chainIndex! >= original.chainIndex! ? { status: 'waiting_prev', jobId: undefined, assetId: undefined, error: undefined } : {}) }) }));
      return;
    }
    if (!fixedNode && !isBatchNode(original) && mode === 'video' && original.duration > 7) {
      submittingRef.current.add(nodeId); setSubmitting(new Set(submittingRef.current));
      try {
        const input = { prompt: original.prompt, segments: segmentCountForDuration(original.duration), segment_duration_sec: 5 };
        let plan = fallbackVideoChainPlan(input);
        // Bound even a custom adapter: old/offline gateways must not block generation.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([adapter.planVideoChainPrompts(input), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('PLANNER_TIMEOUT')), 5500); })]);
          if (result.prompts.length === input.segments && result.prompts.every(p => typeof p === 'string' && p.trim()) && ['llm', 'fallback'].includes(result.mode)) plan = result;
        } catch { /* Deterministic plan already prepared. */ }
        finally { clearTimeout(timer); }
        if (!mounted.current || deleted.current || !current.current.nodes.some(n => n.id === nodeId)) return;
        const group = videoRelay(current.current, original);
        group.nodes.forEach((n, i) => { if (n.chainRole === 'segment') { n.prompt = plan.prompts[i]; n.promptPlanMode = plan.mode; } });
        update(d => ({ ...d, nodes: [...d.nodes.map(n => n.id === group.nodes[0].id ? group.nodes[0] : n), ...group.nodes.filter(n => n.id !== original.id)], edges: [...d.edges, ...group.edges] }));
        fitBounds([original, ...group.nodes], { onlyIfClipped: true });
      } finally { submittingRef.current.delete(nodeId); if (mounted.current) setSubmitting(new Set(submittingRef.current)); }
      return;
    }
    submittingRef.current.add(nodeId); setSubmitting(new Set(submittingRef.current));
    let batchId: string | undefined;
    let grouped = false;
    try {
      let nodes: CanvasNode[];
      if (fixedNode) nodes = [original];
      else if (isBatchNode(original)) {
        if (!referenceIds(original).length) return;
        const group = fanOut(current.current, original); batchId = group.batchId; nodes = group.nodes;
        update(d => ({ ...d, nodes: [...d.nodes, ...group.nodes], edges: [...d.edges, ...group.edges] }));
      } else {
        const refs = referenceIds(original);
        const source = refs[0] ?? (mode === 'image' ? original.assetId : undefined);
        const count = camera ? 1 : generationCount(original.count);
        if (count === 1 && canReuseNode(original)) nodes = [{ ...original, sourceAssetId: source }];
        else {
          const reuse = canReuseNode(original);
          const positions = layoutFanOutNodes(current.current, original, count, reuse);
          nodes = positions.map((position, index) => ({ ...original, ...position,
            id: reuse && index === 0 ? original.id : uid(), count: 1, sourceAssetId: source,
            summaryOfBatchId: undefined, batchSummarized: undefined,
            assetId: undefined, jobId: undefined, batchId: undefined, chainId: undefined, chainRole: undefined, chainState: undefined, status: 'submitting' as const, error: undefined, delay: index * 40 }));
          const siblings = nodes.filter(n => n.id !== original.id);
          const inbound = current.current.edges.filter(e => e.targetId === original.id);
          const upstream: CanvasEdge[] = reuse ? inbound : [{ id: uid(), sourceId: original.id, targetId: original.id, kind: 'derive', referenceAssetId: source }];
          if (!reuse) upstream.push(...inbound.filter(edge => edge.role === 'control_video' || edge.role === 'audio_track'));
          if (!reuse && refs.length > 1) {
            const nodeMap = new Map(current.current.nodes.map(n => [n.id, n]));
            upstream.push(...inbound.filter(e => e.kind !== 'batch_child').flatMap(e => {
              const ref = edgeReferenceAssetId(e, nodeMap.get(e.sourceId), original);
              return ref && refs.includes(ref) ? [{ ...e, referenceAssetId: ref }] : [];
            }));
            // Keep the parent lineage without binding its edge to an unrelated first slot.
            const output = outputAssetId(original);
            upstream[0] = { ...upstream[0], referenceAssetId: output && refs.includes(output) ? output : null };
          }
          if (!upstream.length && source) {
            const sourceNode = current.current.nodes.find(n => n.id !== original.id && n.assetId === source);
            if (sourceNode) upstream.push({ id: uid(), sourceId: sourceNode.id, targetId: original.id, kind: 'derive' });
          }
          if (upstream.some(e => e.kind === 'batch_child')) {
            batchId = uid();
            nodes.forEach(n => { n.batchId = batchId; });
          }
          update(d => ({ ...d, nodes: [...d.nodes.map(n => reuse && n.id === original.id ? { ...nodes[0], count: original.count } : n), ...siblings],
            edges: [...d.edges, ...siblings.flatMap(n => upstream.map(e => ({ ...e, id: uid(), targetId: n.id })))] }));
        }
      }
      grouped = nodes.length > 1;
      if (grouped) submittingGroups.current.add(nodeId);
      try {
        if (grouped) {
          fitBounds([original, ...nodes], { onlyIfClipped: true });
          await persist();
        }
        for (const [index, node] of nodes.entries()) {
          if (batchId && stoppedBatches.current.has(batchId)) {
            pruneCancelled(nodes.slice(index).map(n => n.id));
            break;
          }
          if (!grouped) {
            patch(node.id, { status: 'submitting', error: undefined, sourceAssetId: node.sourceAssetId,
              ...(fixedNode && { jobId: undefined }),
              ...((speech || mux) && { batchAssetIds: node.batchAssetIds }),
              ...((mux || speechVideo) && { audioAssetId: node.audioAssetId }) });
            await persist();
            if (batchId && stoppedBatches.current.has(batchId)) break;
          }
          try {
            const selection = canvasLoraSelection(node, loras);
            const input = { ...node, loras: selection ? [selection] : [] };
            if (multiFrameVideo) {
              input.batchAssetIds = await Promise.all(referenceIds(node).map(async (id, slot) => {
                if (slot === 0 || !id) return id;
                const asset = assets[id] ?? await adapter.getAsset(id);
                return asset?.kind === 'image' && !asset.missing ? id : '';
              }));
            }
            const job = await submitNode(adapter, input, current.current, binding?.source);
            if (batchId && stoppedBatches.current.has(batchId)) {
              await cancelNodeJob(node.id, job.job_id, job);
              continue;
            }
            patch(node.id, { jobId: job.job_id, status: job.status, assetId: jobOutputId(job) || node.assetId, error: job.error,
              ...(upscale ? { upscaleState: job.status === 'completed' ? 'completed' as const : job.status === 'failed' || job.status === 'cancelled' ? undefined : 'running' as const } : {}) });
            if (!grouped) await persist();
          } catch (e) { patch(node.id, { status: 'failed', error: message(e) }); }
          if (grouped && (index + 1) % 8 === 0 && index + 1 < nodes.length) await persist();
        }
      } finally {
        if (grouped) {
          await persist();
          submittingGroups.current.delete(nodeId);
        }
      }
      await refresh();
    } catch (e) { setError(message(e)); }
    finally { submittingRef.current.delete(nodeId); if (mounted.current) setSubmitting(new Set(submittingRef.current)); if (!grouped) void persist(); }
  }
  async function cancelHub(hubId: string) {
    if (real && current.current.nodes.find(node => node.id === hubId)?.pipelineId) {
      const hub = current.current.nodes.find(node => node.id === hubId);
      if (hub) await cancelNode(hub);
      return;
    }
    const childIds = new Set(current.current.edges.filter(e => e.sourceId === hubId && e.kind === 'batch_child').map(e => e.targetId));
    const nodes = current.current.nodes.filter(n => childIds.has(n.id));
    const batchIds = new Set(nodes.map(n => n.batchId).filter((b): b is string => !!b));
    batchIds.forEach(b => stoppedBatches.current.add(b));
    pruneCancelled(nodes.filter(n => n.status === 'submitting' && !n.jobId).map(n => n.id));
    try { await cancelBatch(adapter, nodes, batchIds, jobId => latestJobs.current.get(jobId), applyCancellationResult); }
    catch (e) { setError(message(e)); }
    finally { await refresh(); }
  }
  async function removeNode(node: CanvasNode) {
    if (active(node.status) || (node.chainId && node.chainState === 'running') || submittingRef.current.has(node.id)) return;
    submittingRef.current.add(node.id);
    if (real) {
      try {
        await prepareDirector();
        const result = await director.remove(node.id);
        if (result.canvas) reconcileRemote(result.canvas);
        if (result.warnings?.length) setError(result.warnings.join('。'));
      } catch (error) { setError('删除失败：' + message(error)); }
      finally { submittingRef.current.delete(node.id); }
      return;
    }
    const assetId = node.summaryOfBatchId ? undefined : node.assetId || (node.smart || node.type === 'batch_hub' ? node.batchAssetIds.length === 1 ? node.batchAssetIds[0] : undefined : undefined);
    // Remove the frame immediately. Uploaded inputs are detached, never purged.
    const snapshot = current.current;
    update(d => ({ ...d, nodes: d.nodes.filter(n => n.id !== node.id), edges: d.edges.filter(e => e.sourceId !== node.id && e.targetId !== node.id) }));
    setSelected(undefined);
    try {
      await persist();
      const asset = assetId ? assets[assetId] ?? await adapter.getAsset(assetId) : undefined;
      if (assetId && asset?.source !== 'upload') {
        if (!adapter.changeAssetLibrary) throw new Error('当前后端不支持删除作品');
        await adapter.changeAssetLibrary(assetId, 'retire', { canvasId: id, nodeId: node.id, jobId: node.jobId });
        // Also prune directly: adapters need not emit an event (e.g. local/test adapters).
        update(d => pruneCanvasAsset(d, assetId));
        setAssets(previous => { const next = { ...previous }; delete next[assetId]; return next; });
      }
    } catch (e) {
      // Keep edits made during the request; restore only this failed deletion.
      update(d => ({ ...d, nodes: d.nodes.some(n => n.id === node.id) ? d.nodes : [...d.nodes, node], edges: [...d.edges, ...snapshot.edges.filter(e => (e.sourceId === node.id || e.targetId === node.id) && !d.edges.some(existing => existing.id === e.id))] }));
      setError(`删除失败：${message(e)}`);
    } finally { submittingRef.current.delete(node.id); void persist(); }
  }
  function referenceImportLimit(node: CanvasNode) {
    if (hasImageReferenceLimit(node)) return { max: MAX_IMAGE_REFERENCES, error: IMAGE_REFERENCE_LIMIT };
    const max = maxVideoReferenceImages(node.modelId);
    if (mediaMode(node) === 'video' && !isBatchNode(node) && max > 1) return { max, error: videoReferenceLimit(max) };
  }
  async function upload(nodeId: string, files: File[]) {
    const target = current.current.nodes.find(n => n.id === nodeId);
    if (!target || canvasInputLocked(target) || submittingRef.current.has(nodeId)) return;
    submittingRef.current.add(nodeId); setSubmitting(new Set(submittingRef.current));
    let firstUpload: string | undefined;
    try {
      for (const file of files) {
        if (!file.type.startsWith('image/')) continue;
        const before = current.current.nodes.find(n => n.id === nodeId);
        if (!before) return;
        const limit = referenceImportLimit(before);
        if (limit && referenceIds(before).length >= limit.max) { setError(limit.error); break; }
        const asset = await adapter.uploadAsset(file, 'image');
        if (!mounted.current || deleted.current) return;
        firstUpload ??= asset.asset_id;
        setAssets(previous => ({ ...previous, [asset.asset_id]: asset }));
        const node = current.current.nodes.find(n => n.id === nodeId);
        if (node) appendReferences(node, [asset.asset_id]);
      }
    } catch (e) { setError(`上传失败：${message(e)}`); }
    finally {
      submittingRef.current.delete(nodeId);
      if (mounted.current) setSubmitting(new Set(submittingRef.current));
      const saved = persist();
      if (real && firstUpload) {
        const assetId = firstUpload;
        void saved.then(() => { if (!dirty.current) return director.caption(nodeId, assetId); }).catch(() => {});
      }
    }
  }
  function appendReferences(node: CanvasNode, ids: string[]) {
    const refs = referenceIds(node);
    const limit = referenceImportLimit(node);
    const space = limit ? Math.max(0, limit.max - refs.length) : ids.length;
    if (limit && ids.length > space) setError(limit.error);
    if (space && ids.length) patch(node.id, { smart: true, batchAssetIds: [...refs, ...ids.slice(0, space)] });
  }
  async function openLibrary(nodeId: string) {
    setLibraryBusy(true);
    try {
      const page = adapter.listAssetPage ? await adapter.listAssetPage({ kind: 'image' }, 0) : { assets: await adapter.listAssets({ kind: 'image' }), next_offset: null };
      setLibrary({ nodeId, assets: page.assets, next: page.next_offset, selected: [] });
    } catch (e) { setError(message(e)); }
    finally { setLibraryBusy(false); }
  }
  async function moreAssets() {
    if (!library || library.next === null) return;
    setLibraryBusy(true);
    try {
      const page = await adapter.listAssetPage!({ kind: 'image' }, library.next);
      setLibrary(previous => previous ? { ...previous, assets: [...previous.assets, ...page.assets], next: page.next_offset } : null);
    } catch (e) { setError(message(e)); } finally { setLibraryBusy(false); }
  }
  function fit() {
    const nodes = current.current.nodes;
    if (!nodes.length) { update(d => ({ ...d, viewport: { x: 80, y: 120, zoom: 1 } })); return; }
    fitBounds(nodes);
  }
  function fitBounds(nodes: CanvasNode[], { onlyIfClipped = false, rightInset = 0 }: { onlyIfClipped?: boolean; rightInset?: number } = {}) {
    if (!nodes.length) return;
    const x = Math.min(...nodes.map(n => n.x)), y = Math.min(...nodes.map(n => n.y));
    const width = Math.max(...nodes.map(n => n.x + NODE_WIDTH)) - x, height = Math.max(...nodes.map(n => n.y + NODE_HEIGHT)) - y;
    const widthAvailable = stage.current?.clientWidth || 1000;
    const w = widthAvailable > 720 ? widthAvailable - rightInset : widthAvailable;
    const h = stage.current?.clientHeight || 800;
    const view = current.current.viewport;
    if (onlyIfClipped && x * view.zoom + view.x >= 50 && (x + width) * view.zoom + view.x <= w - 50
      && y * view.zoom + view.y >= 100 && (y + height) * view.zoom + view.y <= h - 80) return;
    const zoom = Math.max(.25, Math.min(onlyIfClipped ? view.zoom : 1, (w - 100) / width, (h - 180) / height));
    update(d => ({ ...d, viewport: { zoom, x: (w - width * zoom) / 2 - x * zoom, y: 100 + (h - 180 - height * zoom) / 2 - y * zoom } }));
  }
  const rendered = useMemo(() => ({
    edges,
    nodes: runtimeMap.size ? documentNodes.map(n => n.jobId && runtimeMap.has(n.jobId) && n.status !== 'running' && !terminal(n.status)
      ? { ...n, status: 'running' as const } : n) : documentNodes,
  }), [edges, documentNodes, runtimeMap]);
  const { aggregateByNodeId, inheritedLastFrameIds } = useMemo(() => {
    const nodeMap = new Map(rendered.nodes.map(node => [node.id, node]));
    const childrenByNodeId = new Map<string, Set<string>>();
    const inheritedLastFrameIds = new Set<string>();
    for (const { sourceId, targetId, kind } of rendered.edges) {
      const source = nodeMap.get(sourceId);
      if (kind === 'derive' && source?.type === 'video' && source.status === 'completed') inheritedLastFrameIds.add(targetId);
      if (kind !== 'batch_child' || !nodeMap.has(targetId)) continue;
      let children = childrenByNodeId.get(sourceId);
      if (!children) childrenByNodeId.set(sourceId, children = new Set());
      children.add(targetId);
    }
    const aggregateByNodeId = new Map<string, string>();
    for (const [id, children] of childrenByNodeId) {
      let completed = 0, running = 0, queued = 0, failed = false;
      for (const childId of children) {
        const status = nodeMap.get(childId)?.status;
        if (status === 'completed') completed++;
        else if (status === 'running') running++;
        else if (status === 'queued' || status === 'submitting') queued++;
        else if (status === 'failed') failed = true;
      }
      aggregateByNodeId.set(id, `已完成 ${completed}/${children.size}${running ? ` · ${running} 运行中` : ''}${queued ? ` · ${queued} 排队中` : ''}${failed ? ' · 有任务失败' : ''}`);
    }
    return { aggregateByNodeId, inheritedLastFrameIds };
  }, [rendered]);
  const visibleIds = useMemo(() => {
    if (rendered.nodes.length <= 30 || stageSize.w <= 0 || stageSize.h <= 0) return undefined;
    const { x, y, zoom } = doc.viewport;
    const left = -x / zoom - 800, top = -y / zoom - 800;
    const right = (stageSize.w - x) / zoom + 800, bottom = (stageSize.h - y) / zoom + 800;
    return new Set(rendered.nodes.filter(n => n.id === selected || active(n.status) || n.status === 'waiting_prev'
      || (n.x <= right && n.x + NODE_WIDTH >= left && n.y <= bottom && n.y + NODE_HEIGHT >= top)).map(n => n.id));
  }, [rendered.nodes, stageSize, doc.viewport, selected]);
  const download = (asset: Asset) => { void downloadAsset(asset).catch(e => setError(`下载失败：${message(e)}`)); };
  function openPreview(node: CanvasNode, asset: Asset) {
    if (asset.asset_id !== outputAssetId(node)) {
      setPreview({ asset, items: [asset] });
      return;
    }
    const items = new Map<string, Asset>();
    for (const sibling of siblingPreviewNodes(current.current, node.id)) {
      const id = outputAssetId(sibling);
      const item = id === asset.asset_id ? asset : id ? assets[id] : undefined;
      if (item && !item.missing) items.set(item.asset_id, item);
    }
    items.set(asset.asset_id, asset);
    setPreview({ asset, items: [...items.values()] });
  }
  function mentionCandidates(targetId: string): CanvasMentionCandidate[] {
    const graph = current.current;
    const target = graph.nodes.find(n => n.id === targetId);
    if (!target || canvasInputLocked(target) || submittingRef.current.has(targetId) || isBatchNode(target)) return [];
    const refs = referenceIds(target);
    if (refs.length >= (mediaMode(target) === 'video' ? maxVideoReferenceImages(target.modelId) : MAX_IMAGE_REFERENCES)) return [];
    const modelNames = new Map(models.map(model => [model.model_id, model.display_name]));
    return graph.nodes.flatMap(source => {
      const asset = assets[outputAssetId(source) ?? ''];
      const check = canConnectNodes(graph, source.id, targetId, assets);
      if (asset?.kind !== 'image' || asset.missing || refs.includes(asset.asset_id) || !check.ok || check.role !== 'reference_image') return [];
      return [{ sourceId: source.id, asset, modelId: source.modelId, model: modelNames.get(source.modelId) ?? source.modelId,
        label: source.type === 'stage3d' ? '3D 舞台' : source.summaryOfBatchId ? '批量汇总' : isBatchNode(source) ? '批量' : mediaMode(source) === 'video' ? '视频' : '图片' }];
    });
  }
  function connectMention(targetId: string, sourceId: string, insert: (index: number) => string): boolean {
    const check = connectionCheck(sourceId, targetId);
    const target = current.current.nodes.find(n => n.id === targetId);
    if (!check.ok) { setError(check.reason); return false; }
    if (!target || check.role !== 'reference_image' || check.asset.kind !== 'image' || isBatchNode(target)) return false;
    const refs = referenceIds(target);
    if (mediaMode(target) === 'video' && refs.length >= maxVideoReferenceImages(target.modelId)) return false;
    const assetId = check.asset.asset_id;
    if (refs.includes(assetId)) return false;
    const prompt = insert(refs.length + 1);
    updateReferences(targetId, d => {
      const connected = connectCanvasNodes(d, { id: uid(), sourceId, targetId, kind: 'reference',
        ...(d.nodes.some(node => node.id === sourceId && node.type === 'stage3d') ? { role: 'reference_image' as const } : {}) }, assetId, models);
      return { ...connected, nodes: connected.nodes.map(n => n.id === targetId ? { ...n, prompt } : n) };
    });
    rememberNodeSettings({ ...target, prompt }, { prompt });
    setError('');
    return true;
  }
  function removeReference(nodeId: string, index: number) {
    const node = current.current.nodes.find(n => n.id === nodeId);
    if (!node || canvasInputLocked(node) || submittingRef.current.has(nodeId)) return;
    updateReferences(nodeId, d => removeCanvasReferences(d, nodeId, new Set([index]), models));
    setHoveredReference(undefined);
  }
  const selectedTarget = rendered.nodes.find(n => n.id === selected);
  const pipelineParents = useMemo(() => {
    const refs = new Map(documentNodes.map(node => [node.id, node.refCode]));
    const parents = new Map<string, string[]>();
    for (const edge of edges) if (edge.slotIndex !== undefined && refs.get(edge.sourceId)) {
      const codes = parents.get(edge.targetId) ?? [];
      codes.push(refs.get(edge.sourceId)!);
      parents.set(edge.targetId, codes);
    }
    return parents;
  }, [documentNodes, edges]);
  const highlightedEdges = useMemo(() => {
    if (!hoveredReference || !selectedTarget) return undefined;
    const nodes = new Map(rendered.nodes.map(n => [n.id, n]));
    return new Set(rendered.edges.filter(e => e.targetId === selectedTarget.id
      && edgeReferenceAssetId(e, nodes.get(e.sourceId), selectedTarget) === hoveredReference).map(e => e.id));
  }, [rendered, selectedTarget, hoveredReference]);
  const cardActions = {
    patch, generate, addUpscale, addAudio, addMux, cancelNode, cancelHub, upload, openLibrary, openPreview, removeNode, libraryBusy, download,
    mentionCandidates, connectMention, removeReference, resumePipeline,
  };
  const latestCardActions = useRef(cardActions);
  useLayoutEffect(() => { latestCardActions.current = cardActions; });
  // Stable props during gestures. Event handlers read the latest committed actions.
  const cardHandlers = useMemo(() => {
    const findNode = (nodeId: string) => current.current.nodes.find(n => n.id === nodeId);
    return {
      onSelect: selectNode,
      onPatch: (nodeId: string, patch: Partial<CanvasNode>) => latestCardActions.current.patch(nodeId, patch, true),
      onAgentReference: (code: string) => setCitation({ code, nonce: uid() }),
      onResumePipeline: (nodeId: string) => { void latestCardActions.current.resumePipeline(nodeId); },
      onGenerate: (nodeId: string) => { void latestCardActions.current.generate(nodeId); },
      onAddUpscale: (nodeId: string) => { void latestCardActions.current.addUpscale(nodeId); },
      onAddAudio: (nodeId: string) => latestCardActions.current.addAudio(nodeId),
      onAddMux: (nodeId: string) => latestCardActions.current.addMux(nodeId),
      onCancel: (nodeId: string) => { const node = findNode(nodeId); if (node) void latestCardActions.current.cancelNode(node); },
      onCancelBatch: (nodeId: string) => { void latestCardActions.current.cancelHub(nodeId); },
      onUpload: (nodeId: string, files: File[]) => { void latestCardActions.current.upload(nodeId, files); },
      onLibrary: (nodeId: string) => { if (!latestCardActions.current.libraryBusy) void latestCardActions.current.openLibrary(nodeId); },
      onPreview: (nodeId: string, asset: Asset) => { const node = findNode(nodeId); if (node) latestCardActions.current.openPreview(node, asset); },
      onDownload: (asset: Asset) => latestCardActions.current.download(asset),
      onRemove: (nodeId: string) => { const node = findNode(nodeId); if (node) void latestCardActions.current.removeNode(node); },
      onRemoveReference: (nodeId: string, index: number) => latestCardActions.current.removeReference(nodeId, index),
      getMentionCandidates: (nodeId: string) => latestCardActions.current.mentionCandidates(nodeId),
      onConnectMention: (nodeId: string, sourceId: string, insert: (index: number) => string) => latestCardActions.current.connectMention(nodeId, sourceId, insert),
      onHoverReference: setHoveredReference,
      onBatch: (nodeId: string) => {
        const node = findNode(nodeId);
        if (!node || node.modelId === S2V_VIDEO_MODEL_ID) return;
        const refs = referenceIds(node);
        latestCardActions.current.patch(nodeId, {
          smart: true, batchEnabled: !isBatchNode(node), batchAssetIds: refs.length ? refs : node.assetId ? [node.assetId] : [],
        });
      },
      onDerive: (nodeId: string) => {
        const node = findNode(nodeId);
        if (!node) return;
        const { zoom, x, y } = current.current.viewport;
        const point = { x: node.x + NODE_WIDTH + 90, y: node.y + PORT_Y };
        suppressStageClick.current = false;
        setMenu({ sourceId: nodeId, point, screen: { x: point.x * zoom + x, y: point.y * zoom + y } });
      },
    };
  }, [selectNode]);
  const pickedEdge = selectedEdge ? edges.find(edge => edge.id === selectedEdge) : undefined;
  const pickedTarget = pickedEdge && rendered.nodes.find(node => node.id === pickedEdge.targetId);
  const menuSource = menu && doc.nodes.find(node => node.id === menu.sourceId);
  const speechTargets = menuSource?.type === 'audio'
    ? doc.nodes.filter(node => connectionCheck(menuSource.id, node.id).ok) : [];
  const muxAvailable = real && models.some(model => model.model_id === MUX_VIDEO_MODEL_ID && model.available);
  const upscaleAvailable = !real || models.some(model => model.model_id === VIDEO_UPSCALE_MODEL_ID && model.available);
  const disconnectableEdge = pickedEdge && pickedEdge.kind !== 'batch_child' && pickedTarget && !canvasInputLocked(pickedTarget) && !submitting.has(pickedTarget.id) ? pickedEdge.id : undefined;
  return <main className="infinite-canvas" data-testid="infinite-canvas" data-autopilot={autopilot ? 'true' : undefined}>
    {autopilot && <div className="canvas-autopilot-ambient" data-testid="canvas-autopilot-ambient" aria-hidden="true" />}
    <div ref={stage} className="canvas-stage" data-testid="canvas-stage" style={{ backgroundSize: `${24 * doc.viewport.zoom}px ${24 * doc.viewport.zoom}px`, backgroundPosition: `${doc.viewport.x}px ${doc.viewport.y}px` }} onClick={e => {
      if (suppressStageClick.current) { suppressStageClick.current = false; return; }
      if (!(e.target as Element).closest('[data-edge-id],[data-edge-disconnect],[data-node-id],button,a,input,textarea,select,label,video')) setMenu(null);
    }} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={e => pointerUp(e)} onPointerCancel={e => pointerUp(e, true)} onDoubleClick={e => { if (ready && !suppressDouble.current && performance.now() - lastDouble.current > 500 && !(e.target as HTMLElement).closest('[data-edge-id],[data-edge-disconnect],[data-node-id],button,input,textarea,select')) { lastDouble.current = performance.now(); addNode(worldPoint(screenPoint(e))); } }}>
      <div className="canvas-transform" style={{ transform: `translate3d(${doc.viewport.x}px, ${doc.viewport.y}px, 0) scale(${doc.viewport.zoom})` }}>
        <CanvasEdgeLayer document={rendered} selected={selected} phases={phases} wire={wire} visibleIds={visibleIds}
          selectedEdge={selectedEdge} disconnectableEdge={disconnectableEdge} highlightedEdges={highlightedEdges}
          onSelectEdge={selectEdge} onDisconnectEdge={onDisconnectEdge} />
        {rendered.nodes.map(node => {
          if (visibleIds && !visibleIds.has(node.id)) return null;
          const isSelected = node.id === selected;
          const run = node.jobId ? runtimeMap.get(node.jobId) : undefined;
          const startedAt = run?.started_at ?? (node.jobId ? jobMap.get(node.jobId)?.started_at : undefined);
          const { x, y, zoom } = doc.viewport;
          const inViewport = stageSize.w > 0 && stageSize.h > 0
            && node.x * zoom + x < stageSize.w && (node.x + NODE_WIDTH) * zoom + x > 0
            && node.y * zoom + y < stageSize.h && (node.y + NODE_HEIGHT) * zoom + y > 0;
          if (node.type === 'stage3d') return <Stage3DNodeCard key={node.id} node={node} assets={assets} selected={isSelected}
            inViewport={inViewport} onSelect={cardHandlers.onSelect} onPreview={cardHandlers.onPreview}
            onRemove={cardHandlers.onRemove} onAgentReference={real ? cardHandlers.onAgentReference : undefined} />;
          const binding = mediaMode(node) === 'video' ? canvasControlBinding(doc, node) : undefined;
          const audioBinding = node.type === 'audio' || node.type === 'video' ? canvasAudioBinding(doc, node) : undefined;
          return <CanvasNodeCard inViewport={inViewport} key={node.id} node={node} selected={isSelected} connectTarget={wire?.targetId === node.id} zoom={isSelected ? doc.viewport.zoom : 1}
            assets={assets} models={models} loras={loras} stylePacks={stylePacks} catalogError={catalogError}
            runtime={run} startedAt={startedAt} aggregate={aggregateByNodeId.get(node.id)}
            inheritedLastFrame={inheritedLastFrameIds.has(node.id)} submitting={submitting.has(node.id)} flashing={flashes.has(node.id)}
            onManageDirectives={setDirectivesTab} {...cardHandlers} onAgentReference={real ? cardHandlers.onAgentReference : undefined}
            controlBindingId={binding?.assetId ?? null} controlSource={binding?.source}
            audioBindingId={audioBinding?.assetId} audioSource={audioBinding?.source} audioLinked={audioBinding?.linked}
            muxVideoId={isCanvasVideoMux(node) ? canvasMuxVideoId(doc, node) : undefined}
            onAddUpscale={upscaleAvailable ? cardHandlers.onAddUpscale : undefined}
            onAddMux={muxAvailable ? cardHandlers.onAddMux : undefined}
            pipelineParents={pipelineParents.get(node.id)?.join('、')} />;
        })}
      </div>
      {ready && !doc.nodes.length && <div className="canvas-empty"><span>✧</span><h1>让想象，自由连接</h1></div>}
    </div>
    {ready && real && <CanvasDirectorDrawer api={director} canvas={doc} assets={assets} selectedId={selected} citation={citation}
      beforeDispatch={prepareDirector} onResult={applyDirectorResult}
      onLocate={focusDirectorNodes} onAutopilotChange={setAutopilot} open={directorOpen} onOpenChange={setDirectorOpen} />}
    <header className="canvas-topbar canvas-glass"><Link to="/work">← 工作台</Link><span className="canvas-divider" /><button ref={projectTrigger} aria-label="切换画布" aria-expanded={projectsOpen} disabled={submitting.size > 0 || !ready} onClick={() => setProjectsOpen(!projectsOpen)}>▧ 项目 ▾</button><input aria-label="画布标题" value={doc.title} maxLength={160} disabled={!ready} onChange={e => update(d => ({ ...d, title: e.target.value }))} /><span className="canvas-sync" role="status">{!ready ? '加载中…' : !real ? (localSaved ? 'Mock · 本机保存' : 'Mock · 保存中…') : synced ? '已同步' : localSaved ? '本机已保存 · 等待同步' : '保存中…'}</span></header>
    {projectsOpen && <div ref={projectPopover} className="canvas-project-popover canvas-glass"><CanvasProjectList showCreate={true} onCreate={() => { setProjectsOpen(false); setCreatingProject(true); }} onOpen={nextId => { setProjectsOpen(false); void persist().then(() => navigate(`/canvas/${nextId}`)); }} /></div>}
    {creatingProject && <NewCanvasProjectDialog onClose={() => setCreatingProject(false)} onCreated={canvas => { setCreatingProject(false); void persist().then(() => navigate(`/canvas/${canvas.id}`)); }} />}
    <nav className="canvas-zoom canvas-glass" aria-label="画布缩放"><button aria-label="缩小" disabled={!ready} onClick={() => update(d => ({ ...d, viewport: zoomAt(d.viewport, { x: (stage.current?.clientWidth ?? 1000) / 2, y: (stage.current?.clientHeight ?? 800) / 2 }, d.viewport.zoom / 1.2) }))}>−</button><button aria-label="重置缩放" disabled={!ready} onClick={() => update(d => ({ ...d, viewport: zoomAt(d.viewport, { x: (stage.current?.clientWidth ?? 1000) / 2, y: (stage.current?.clientHeight ?? 800) / 2 }, 1) }))}>{Math.round(doc.viewport.zoom * 100)}%</button><button aria-label="放大" disabled={!ready} onClick={() => update(d => ({ ...d, viewport: zoomAt(d.viewport, { x: (stage.current?.clientWidth ?? 1000) / 2, y: (stage.current?.clientHeight ?? 800) / 2 }, d.viewport.zoom * 1.2) }))}>＋</button><button disabled={!ready} onClick={fit}>适应视图</button><button disabled={!ready || !doc.nodes.length} onClick={() => { update(autoLayoutCanvas); fit(); }}>整理布局</button></nav>
    {ready && <nav className="canvas-right-dock" aria-label="画布工具" hidden={directorOpen}>
      {real && <button type="button" className="canvas-director-launch" aria-label="画布导演" aria-expanded={directorOpen}
        onClick={() => setDirectorOpen(true)}><TimelineIcon name="director" /></button>}
      <button type="button" className="canvas-timeline-launch" aria-label="剪辑预览台" aria-expanded={timelineOpen}
        data-active={!!doc.timeline?.clips.length} onClick={() => { setProjectsOpen(false); setMenu(null); setTimelineOpen(true); }}>
        <TimelineIcon name="timeline" />
        {timelineSources.length > 0 && <span className="canvas-dock-count" aria-hidden="true">{timelineSources.length}</span>}
      </button>
    </nav>}
    {timelineOpen && <CanvasTimelineEditor canvasId={id} canvasTitle={doc.title} timeline={doc.timeline} assets={assets} sources={timelineSources}
      adapter={adapter} onChange={timeline => update(d => ({ ...d, timeline }))}
      onExport={asset => setAssets(previous => ({ ...previous, [asset.asset_id]: asset }))}
      onClose={() => { setTimelineOpen(false); if (dirty.current) void persist(); }} />}
    {menu && menuSource && <div ref={wireMenu} className="canvas-wire-menu canvas-glass" style={{ left: Math.max(8, Math.min(menu.screen.x, (stage.current?.clientWidth ?? 1000) - 180)), top: Math.max(80, Math.min(menu.screen.y, (stage.current?.clientHeight ?? 800) - 196)) }}>
      {menuSource.type === 'audio' ? <>
        <span>{speechTargets.length ? '连接台词到' : '画布上暂无可连接的台词或视频节点'}</span>
        {speechTargets.map(node => <button key={node.id} onClick={() => { setMenu(null); void dropWire(menuSource.id, node.id); }}>
          {node.refCode} · {node.type === 'audio' ? '音色克隆' : node.modelId === S2V_VIDEO_MODEL_ID ? '对口型' : '配台词'}
        </button>)}
      </> : assets[outputAssetId(menuSource) ?? '']?.kind === 'video' ? <>
        <span>从这段视频继续</span><button onClick={() => { void videoAction('continue'); }}>尾帧续拍</button>
        {orderedVideoChain(doc, menu.sourceId).length >= 2 && <button onClick={() => { void videoAction('merge'); }}>合成完整视频</button>}
      </> : <>
        <span>从这张图片继续</span><button onClick={() => addDerived('video')}>图生视频</button>
        <button onClick={() => addDerived('image')}>改图 / 生图</button><button onClick={() => addDerived('image', true)}>批量任务</button>
      </>}
    </div>}
    {(error || jobsError) && <div className="canvas-error canvas-glass" role="alert"><span>{error || jobsError}</span>{error && <button onClick={() => setError('')}>关闭</button>}</div>}
    {library && <div className="canvas-modal-backdrop"><section className="canvas-library canvas-glass" role="dialog" aria-modal="true" aria-label="资产库多选"><header><h2>选择图片</h2><button onClick={() => setLibrary(null)}>关闭</button></header><div className="canvas-library-grid">{library.assets.filter(a => a.kind === 'image' && !a.missing).map(asset => <button key={asset.asset_id} aria-label={`选择 ${asset.title}`} aria-pressed={library.selected.includes(asset.asset_id)} onClick={() => setLibrary(previous => previous ? { ...previous, selected: previous.selected.includes(asset.asset_id) ? previous.selected.filter(i => i !== asset.asset_id) : [...previous.selected, asset.asset_id] } : null)}><ThumbImage src={asset.thumb_url ?? asset.url} fallbackSrc={asset.url} alt={asset.title} /><span>{library.selected.includes(asset.asset_id) ? '✓ ' : ''}{asset.title}</span></button>)}</div>{!library.assets.length && <p>资产库中暂无图片</p>}<footer>{library.next !== null && <button disabled={libraryBusy} onClick={() => { void moreAssets(); }}>{libraryBusy ? '加载中…' : '加载更多'}</button>}<button className="canvas-primary" disabled={!library.selected.length} onClick={() => {
      const imported = Object.fromEntries(library.assets.map(a => [a.asset_id, a])); setAssets(a => ({ ...a, ...imported }));
      const target = current.current.nodes.find(n => n.id === library.nodeId);
      if (target && !canvasInputLocked(target) && !submittingRef.current.has(target.id)) appendReferences(target, library.selected);
      setLibrary(null);
    }}>导入 ({library.selected.length})</button></footer></section></div>}
    <DesktopPresetsModal open={directivesTab !== null} initialTab={directivesTab ?? 'image'} onClose={() => setDirectivesTab(null)} onPresetsChanged={() => { void adapter.listPromptPresets().then(setStylePacks).catch(e => setCatalogError(message(e))); }} />
    <Lightbox asset={preview?.asset ?? null} items={preview?.items} onNavigate={next => setPreview(prev => prev ? { ...prev, asset: next } : null)} onClose={() => setPreview(null)} onSave={download} saveLabel="下载原文件" />
  </main>;
}
