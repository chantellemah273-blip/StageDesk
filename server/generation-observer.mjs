import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

export function nodePhase(type = '') {
  if (/Loader/.test(type)) return 'loading';
  if (/Sampler/.test(type)) return 'sampling';
  if (/Decode|TrimVideoLatent/.test(type)) return 'decoding';
  if (/Save|Combine|CreateVideo/.test(type)) return 'saving';
  if (/Encode|ImageToVideo|WanVaceToVideo/.test(type)) return 'encoding';
  return 'preparing';
}

export function inferGraphTotalSteps(graph = {}) {
  if (!graph || typeof graph !== 'object') return null;
  const raw =
    graph.sample_high?.inputs?.steps ??
    graph.sample_low?.inputs?.steps ??
    graph.sample?.inputs?.steps ??
    graph.scheduler?.inputs?.steps ??
    null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function applyNodeProgress(record, graph, nodeId, value, max) {
  const activeNode = nodeId || record.current_node || null;
  const nodeDef = activeNode && graph ? graph[activeNode] : null;
  const cls = nodeDef?.class_type || '';
  const stepVal = Number(value) || 0;
  const maxVal = Number(max) || 0;

  if (/Decode/.test(cls)) {
    record.phase = 'decoding';
    record.step = stepVal;
    record.total = maxVal > 0 ? maxVal : record.total;
    return;
  }

  if (/Wan22ImageToVideoLatent|WanVaceToVideo/.test(cls)) {
    record.phase = 'encoding';
    record.step = stepVal;
    record.total = maxVal > 0 ? maxVal : record.total;
    return;
  }

  record.phase = 'sampling';
  const startAt = Number(nodeDef?.inputs?.start_at_step);
  const declaredSteps = Number(nodeDef?.inputs?.steps);
  if (Number.isFinite(startAt) && Number.isFinite(declaredSteps) && declaredSteps > 0) {
    record.step = Math.min(declaredSteps, startAt + stepVal);
    record.total = declaredSteps;
    return;
  }

  record.step = stepVal;
  record.total = maxVal > 0 ? maxVal : record.total;
}

export function applyComfyEvent(record, graph, message, expectedPromptId = null) {
  if (!message || typeof message !== 'object') return false;
  const { type, data } = message;
  if (data?.prompt_id && expectedPromptId && data.prompt_id !== expectedPromptId) return false;

  if (type === 'executing') {
    if (data?.node) {
      record.current_node = data.node;
      const nextPhase = nodePhase(graph?.[data.node]?.class_type || '');
      if (nextPhase === 'decoding' || nextPhase === 'saving') {
        record.step = 0;
        record.total = null;
      }
      record.phase = nextPhase;
    }
    return false;
  }

  if (type === 'progress' && data) {
    if (data.node) record.current_node = data.node;
    applyNodeProgress(record, graph, data.node, data.value, data.max);
    return false;
  }

  if (type === 'progress_state' && data?.nodes && typeof data.nodes === 'object') {
    const runningNode = Object.values(data.nodes).find(entry => entry && entry.state === 'running');
    if (runningNode) {
      const nodeId = runningNode.node_id || runningNode.display_node_id || null;
      if (nodeId) record.current_node = nodeId;
      if (Number(runningNode.max) > 0 && Number(runningNode.value) > 0) {
        applyNodeProgress(record, graph, nodeId, runningNode.value, runningNode.max);
      } else if (nodeId) {
        record.phase = nodePhase(graph?.[nodeId]?.class_type || '');
      }
    }
    return false;
  }

  if (type === 'execution_success') {
    record.phase = 'completed';
    return true;
  }
  if (type === 'execution_error' || type === 'execution_interrupted') {
    record.phase = type === 'execution_error' ? 'failed' : 'cancelled';
    return true;
  }
  return false;
}

// Optional telemetry never participates in scheduling or job persistence.
export class GenerationObserver {
  constructor(base) { this.base = base; this.runs = new Map(); this.gpuAt = 0; this.gpu = null; }

  async watch(job, graph = null, opts = {}) {
    if (opts.skipIfTracked && this.runs.has(job.job_id)) return;
    let resolvedGraph = graph;
    if (!resolvedGraph && job.prompt_id) {
      resolvedGraph = await this.fetchLiveGraphForPrompt(job.prompt_id).catch(() => null);
    }
    const record = {
      job_id: job.job_id,
      model_id: job.request?.model_id,
      model_name: job.model_name,
      phase: opts.initialPhase || 'preparing',
      started_at: job.started_at || job.created_at || new Date().toISOString(),
      step: 0,
      total: inferGraphTotalSteps(resolvedGraph),
      current_node: null
    };
    this.runs.set(job.job_id, record);
    while (this.runs.size > 50) {
      const first = this.runs.keys().next().value;
      this.runs.get(first)?.socket?.close();
      this.runs.delete(first);
    }
    const socket = new WebSocket(this.base.replace(/^http/, 'ws') + '/ws?clientId=' + encodeURIComponent('aigc-' + job.job_id));
    const timeout = setTimeout(() => socket.close(), 60 * 60 * 1000); timeout.unref?.();
    record.socket = socket;
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return;
      try {
        const parsed = JSON.parse(event.data);
        const terminal = applyComfyEvent(record, resolvedGraph, parsed, job.prompt_id);
        if (terminal) socket.close();
      } catch { /* Telemetry cannot make a render fail. */ }
    });
    socket.addEventListener('error', () => { record.phase = 'running'; socket.close(); });
    socket.addEventListener('close', () => { clearTimeout(timeout); record.socket = null; });
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 800); timer.unref?.();
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }

  async attachRecovered(job) {
    return this.watch(job, null, {
      skipIfTracked: true,
      initialPhase: job.status === 'running' ? 'running' : 'preparing'
    });
  }

  async fetchLiveGraphForPrompt(promptId) {
    const res = await fetch(this.base + '/queue');
    if (!res.ok) return null;
    const queue = await res.json();
    const entries = [...(queue.queue_running || []), ...(queue.queue_pending || [])];
    const hit = entries.find(item => item?.[1] === promptId);
    return hit?.[2] && typeof hit[2] === 'object' ? hit[2] : null;
  }

  stop(id) { this.runs.get(id)?.socket?.close(); this.runs.delete(id); }
  close() { for (const run of this.runs.values()) run.socket?.close(); this.runs.clear(); }

  async device() {
    if (Date.now() - this.gpuAt < 5000) return this.gpu;
    if (this.gpuPending) return this.gpuPending;
    this.gpuPending = (async () => {
      try {
        const { stdout } = await run('nvidia-smi', ['--query-gpu=name,memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 3000 });
        const [name, used, total, utilization] = stdout.trim().split(',').map(part => part.trim());
        this.gpu = { name, memory_used_mb: Number(used), memory_total_mb: Number(total), utilization: Number(utilization) };
      } catch { this.gpu = null; }
      this.gpuAt = Date.now(); return this.gpu;
    })();
    try { return await this.gpuPending; } finally { this.gpuPending = null; }
  }

  async status() {
    const active = [...this.runs.values()].filter(record => !['completed', 'failed', 'cancelled'].includes(record.phase));
    return { device: await this.device(), active: active.map(({ socket, current_node, ...record }) => record) };
  }
}
