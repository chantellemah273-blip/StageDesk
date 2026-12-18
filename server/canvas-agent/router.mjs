
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ConfigStore, modelSettings } from './config-store.mjs';
import { complete, sanitizeAssistantReply } from './deepseek-client.mjs';
import { fail, object, writeJson } from './memory-store.mjs';
import { dispatchDirector } from './orchestrator.mjs';
import { normalizeJournalEntry } from './journal-store.mjs';
import { CanvasPipelineRunner, findAssemblyMergeNode, syncAssemblyPlaceholder } from './pipeline-runner.mjs';
import { isPrimaryShotVideo, pending, validatePlan } from './plan-validator.mjs';
import { normalizeRefCode } from './ref-codes.mjs';
import { loadAutopilotSkill, loadSkills, loadStyleSkills } from './skill-loader.mjs';
import { createCaptioner } from './vision-captioner.mjs';
import { diagnoseQcFailureWithDirector } from './vision-qc.mjs';
import { retireProjectAssets } from '../project-assets.mjs';
import { convertBlockingWorkbenchDraft } from '../stage3d-spec.mjs';

const idPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const PLAN_TTL = 15 * 60000;
const infrastructureError = /\b(?:LIVE_GENERATION_DISABLED|COMFY_OFFLINE|COMFY_UNAVAILABLE|ECONNREFUSED|FETCH_FAILED|fetch failed|MODEL_WEIGHTS_MISSING)\b/i;
const failure = error => ({
  code: error.status ? error.code : 'CANVAS_DIRECTOR_ERROR',
  message: error.status ? error.message : '画布导演操作失败，请检查网关后重试',
});

function launchErrorText(error) {
  const message = String(error?.message ?? error ?? '').trim();
  const code = error?.code ?? error?.cause?.code;
  return (code && !message.includes(code) ? `${code}: ${message}` : message).slice(0, 500);
}

class DirectorPipelineRunner extends CanvasPipelineRunner {
  constructor({ mapInput, ...options }) {
    const launch = new AsyncLocalStorage();
    super({ ...options, mapInput(tool, input) {
      try { return mapInput(tool, input); }
      catch (error) {
        const context = launch.getStore();
        if (context) context.error = launchErrorText(error);
        throw error;
      }
    } });
    this.launch = launch;
  }
  run(id, job) {
    // Each canvas advance handles one submission at a time and may run alongside other canvases.
    return this.launch.run({}, () => super.run(id, job));
  }
  async submitJob(...args) {
    const context = this.launch.getStore();
    if (context) context.error = undefined;
    try { return await super.submitJob(...args); }
    catch (error) {
      if (context) context.error = launchErrorText(error);
      throw error;
    }
  }
  failNode(id, nodeId, error) {
    const context = this.launch.getStore();
    const message = error ?? (context?.error || undefined);
    if (context) context.error = undefined;
    return super.failNode(id, nodeId, message);
  }
}

function beatDurationSeconds(text) {
  const match = String(text ?? '').match(/(\d+(?:\.\d+)?)\s*秒/);
  const value = match ? Number(match[1]) : 5;
  return Number.isFinite(value) && value >= 2 && value <= 30 ? value : 5;
}

function beatHeadline(text, fallbackTitle) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  const first = cleaned.split(/[。！？]/)[0] || cleaned;
  const chars = Array.from(first);
  const clipped = chars.slice(0, 44).join('') + (chars.length > 44 ? '…' : '');
  return /^第\s*\d+\s*[镜幕]/.test(clipped) ? clipped : `${fallbackTitle}：${clipped}`;
}

function formatContinuationOverview(beats, live, executionSummary) {
  const primaryVideos = live.filter(isPrimaryShotVideo);
  const act1Seconds = primaryVideos.reduce((sum, node) => sum + (Number(node.duration) || 5), 0) || 5;
  const totalSeconds = Math.round((act1Seconds + beats.reduce((sum, beat) => sum + beatDurationSeconds(beat), 0)) * 10) / 10;
  const totalActs = 1 + beats.length;
  const act1Note = primaryVideos[0]?.agentNote || live.find(node => node.agentRole === 'storyboard')?.agentNote || '核心资产与开场镜头';
  const lines = [
    `已自主规划共 ${totalActs} 幕（约 ${totalSeconds} 秒），先执行第 1 幕，跑完后自动看图接力续拍后续 ${beats.length} 幕：`,
    `• 第 1 幕（进行中，${act1Seconds} 秒）：${Array.from(act1Note).slice(0, 40).join('')}`,
    ...beats.map((beat, index) => `• ${beatHeadline(beat, `第 ${index + 2} 幕`)}`),
  ];
  if (executionSummary) lines.push(executionSummary);
  return lines.join('\n');
}

function directorActions(actions) {
  if (!Array.isArray(actions)) return actions;
  return actions.map(action => {
    if (action?.type !== 'update_node' || action.auto_run !== true) return action;
    const { ref, auto_run, ...settings } = action;
    return { ...settings, type: 'rerun_nodes', refs: [ref], strategy: 'in_place' };
  });
}

export function createCanvasAgentRouter({ canvasStore, aigcSvc, events, openIndex, mapInput, readBody, getPresets, getLoras, registerJob,
  configStore = new ConfigStore(), fetchImpl, projectAssetOptions = {}, videoOptions = {}, runnerOptions = {} }) {
  const memoryStore = canvasStore.memory;
  const journalStore = canvasStore.journal;
  const runner = new DirectorPipelineRunner({ canvasStore, aigcSvc, events, openIndex, mapInput, registerJob, videoOptions,
    configStore, journalStore, fetchImpl, projectAssetOptions, ...runnerOptions });
  const caption = createCaptioner({ canvasStore, runner, configStore, openIndex, fetchImpl, previewOptions: videoOptions });
  const approvals = new Map();
  let active = 0;
  const catalog = async () => (await aigcSvc.models?.().catch(() => null))?.catalog ?? [];
  if (!runner.onQcDirectorRepair) {
    runner.onQcDirectorRepair = async (_canvasId, payload) => {
      try {
        const styles = await loadStyleSkills();
        const config = await configStore.read(styles);
        if (!config?.api_key || config.model === 'local-qwen') return null;
        const styleSkill = styles.find(style => style.id === config.active_style_skill);
        return await diagnoseQcFailureWithDirector({ ...payload, config, styleSkill, catalog: await catalog(),
          options: { ...videoOptions, assetExists: (id, type) => runner.asset(id, type) }, fetchImpl });
      } catch { return null; }
    };
  }
  const settingsFor = async (id, workspace) => {
    if (workspace !== undefined && (typeof workspace !== 'string' || !idPattern.test(workspace))) throw fail(400, 'INVALID_WORKSPACE', '工作空间无效');
    const [models, loras, presets, memory] = await Promise.all([
      catalog(), getLoras?.().catch(() => []) ?? [], getPresets?.(workspace) ?? [], memoryStore.read(id),
    ]);
    return { catalog: models, loras, presets, memory, workspace, assetExists: (assetId, type) => runner.asset(assetId, type) };
  };
  const queue = () => {
    const rows = aigcSvc.activeGpuRows?.() ?? [];
    return { queued: rows.filter(row => row.status === 'queued').length, running: rows.filter(row => row.status !== 'queued').length };
  };
  const jobBusy = id => {
    const index = openIndex();
    try {
      const row = index.db.prepare('SELECT state,status FROM jobs WHERE job_id=?').get(id);
      return !!row && ['queued', 'submitting', 'running', 'persisting', 'unknown'].includes(row.status || row.state);
    } finally { index.close(); }
  };
  const json = (res, status, result) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
  };
  function excerpt(reply, key) {
    if (key && key.length > 8) return String(reply ?? '').split(key).join('••••');
    return reply;
  }
  function preview(validated, reply) {
    return { reply, plan: validated.previews, stats: validated.stats, warnings: validated.warnings,
      requiresConfirmation: validated.requiresConfirmation, breakerReason: validated.breakerReason };
  }
  async function apply(id, raw, settings, { expected, confirmed = false, recordJournal = false, confirmLaunch,
    consumeContinuation, publishReason = 'director_applied' } = {}) {
    let validated, previous, retirement;
    const saved = await canvasStore.patch(id, async doc => {
      previous = doc;
      if (expected !== undefined && expected !== (doc.revision ?? 0)) throw fail(409, 'CANVAS_REVISION_CONFLICT', '画布已更新，请重新派单确认');
      // Re-read memory under the same lock the user editor uses.
      settings = { ...settings, memory: await memoryStore.read(id) };
      validated = validatePlan(raw, doc, { ...settings, jobBusy });
      if (validated.requiresConfirmation && !confirmed) return;
      if (!consumeContinuation && !validated.touched.length && !validated.deleted.length && !validated.memory) return;
      const next = validated.doc;
      if (consumeContinuation) {
        if (!validated.touched.length) throw fail(422, 'DIRECTOR_CONTINUATION_EMPTY', '续拍未生成任何画布节点');
        const pipelineId = validated.launches.length ? validated.pipelineId : undefined;
        if (runner.stopped || !consumeContinuation(next, pipelineId)) {
          throw fail(409, 'DIRECTOR_CONTINUATION_CHANGED', '续拍队列已变更');
        }
      } else if (validated.continuationBeats?.length) {
        validated.doc.directorContinuation = {
          beats: validated.continuationBeats,
          pipelineId: validated.pipelineId,
          workspaceId: settings.workspace ?? null,
          styleSkillId: settings.styleSkill?.id ?? null,
          autopilot: !!settings.autopilot,
          act: 1,
          maxActs: 8,
          updatedAt: new Date().toISOString(),
        };
      } else if (validated.isPureRerun) {
        if (validated.doc.directorContinuation && validated.launches.length) {
          validated.doc.directorContinuation = {
            ...validated.doc.directorContinuation,
            pipelineId: validated.pipelineId,
            updatedAt: new Date().toISOString(),
          };
        }
      } else if (validated.launches.length) {
        delete validated.doc.directorContinuation;
      }
      const existingIds = new Set(doc.nodes.map(node => node.id));
      const created = next.nodes.filter(node => !existingIds.has(node.id));
      const autoAssemble = settings.autopilot === true && created.filter(isPrimaryShotVideo).length >= 2
        && !created.some(node => node.pipelineKind === 'video_merge');
      const updatedAt = new Date().toISOString();
      const previousMerge = findAssemblyMergeNode(next);
      const launched = new Set(validated.launches);
      for (const node of next.nodes) {
        if (node.autoAssembly && node.id !== previousMerge?.id && launched.has(node.id)) delete node.autoAssembly;
      }
      if (consumeContinuation) {
        const earlier = next.directorAssembly?.pipelineIds ?? [doc.directorContinuation?.pipelineId];
        next.directorAssembly = { enabled: true, pipelineIds: [...new Set([...earlier, validated.pipelineId].filter(Boolean))],
          mergeNodeId: previousMerge?.id, completedMergeNodeId: null, updatedAt };
      } else if (validated.continuationBeats?.length || autoAssemble) {
        next.directorAssembly = { enabled: true, pipelineIds: [validated.pipelineId], completedMergeNodeId: null, updatedAt };
      } else if (validated.isPureRerun) {
        const assembly = next.directorAssembly;
        const scoped = new Set(assembly?.pipelineIds);
        const rerunsAssembly = doc.nodes.some(node => launched.has(node.id) && (node.id === previousMerge?.id || scoped.has(node.pipelineId)));
        if (assembly?.enabled && rerunsAssembly) {
          const rerunsFinalOnly = validated.launches.length === 1 && validated.launches[0] === previousMerge?.id;
          const wasTerminal = doc.nodes.some(node => node.id === previousMerge?.id && ['completed', 'failed'].includes(node.status));
          if (previousMerge && (rerunsFinalOnly || wasTerminal)) {
            previousMerge.autoAssembly = true;
            if (!rerunsFinalOnly) Object.assign(previousMerge, { status: 'waiting_upstream', pipelineState: 'waiting_upstream',
              assetId: undefined, error: undefined, pipelineClaim: undefined });
            if (!validated.touched.includes(previousMerge.id)) validated.touched.push(previousMerge.id);
          }
          Object.assign(assembly, { pipelineIds: [...new Set([...assembly.pipelineIds, validated.pipelineId])],
            mergeNodeId: previousMerge?.id, completedMergeNodeId: null, updatedAt });
        }
      } else if (validated.launches.length) {
        delete next.directorAssembly;
      }
      if (previousMerge?.autoAssembly && pending(previousMerge) && findAssemblyMergeNode(next)?.id !== previousMerge.id) {
        Object.assign(previousMerge, { status: 'cancelled', pipelineState: 'failed', error: '整片拼接已由新的派单取代' });
        if (!validated.touched.includes(previousMerge.id)) validated.touched.push(previousMerge.id);
      }
      if (syncAssemblyPlaceholder(next)) {
        const mergeId = next.directorAssembly.mergeNodeId;
        if (!validated.touched.includes(mergeId)) validated.touched.push(mergeId);
      }
      return next;
    }, async canvas => {
      if (validated.memory) {
        const existingRefs = new Set(canvas.nodes.map(node => node.refCode));
        const memory = validated.memory;
        for (const entity of memory.entities) {
          entity.ref_nodes = entity.ref_nodes.filter(ref => existingRefs.has(ref));
          if (!existingRefs.has(entity.voice_anchor_ref)) delete entity.voice_anchor_ref;
        }
        memory.milestones = memory.milestones.filter(item => existingRefs.has(item.node_ref));
        await writeJson(memoryStore.file(id), memory).catch(() => {
          validated.stats.memoryUpdated = false;
          validated.warnings.push('创作设定保存失败');
        });
      }
      if (validated.deleted.length) {
        const index = openIndex();
        try {
          retirement = retireProjectAssets(index, await canvasStore.documents(), { ...projectAssetOptions, canvasId: id, removedNodes: validated.deleted });
        } catch {
          validated.warnings.push('已移除节点，关联作品清理未全部完成');
        } finally { index.close(); }
      }
    });
    if (validated.requiresConfirmation && !confirmed) return { validated, revision: saved.revision ?? 0 };
    runner.publish(saved, previous, publishReason);
    for (const asset_id of retirement?.deleted_asset_ids ?? []) events?.publish('asset.deleted', { asset_id, data: { asset_id, pruned_canvas_ids: [] } });
    if (retirement?.skipped_shared_asset_ids?.length) validated.warnings.push('已保留共享或受保护的作品');
    if (validated.preemptJobIds?.length) {
      let preempted = 0;
      for (const jobId of validated.preemptJobIds) {
        try {
          const cancelled = await aigcSvc.cancel(jobId);
          if (['cancelled', 'cancelling'].includes(cancelled?.status)) preempted++;
        } catch { /* Best-effort preemption before advancing the fresh pipeline. */ }
      }
      validated.stats.preempted = preempted;
    }
    if (validated.cancellations.length) {
      const result = await runner.cancel(id, validated.cancellations);
      validated.warnings.push(...result.warnings);
      validated.stats.cancelled = result.stopped.length;
    }
    let jobs = [];
    if (validated.launches.length) {
      try { jobs = await runner.advance(id); }
      catch { validated.warnings.push('画布已保存，正在后台同步队列'); }
    }
    const canvas = await canvasStore.load(id);
    const previousIds = new Set(previous.nodes.map(node => node.id));
    const authored = new Set(validated.touched);
    const launches = new Set(validated.launches);
    const pipelines = new Set(validated.doc.nodes.filter(node => launches.has(node.id)).map(node => node.pipelineId));
    const created = canvas.nodes.filter(node => !previousIds.has(node.id) && (authored.has(node.id) || pipelines.has(node.pipelineId)));
    const createdIds = new Set(created.map(node => node.id));
    const touched = new Set([...authored, ...validated.cancellations, ...createdIds]);
    const previousEdges = new Set(previous.edges.map(edge => edge.id));
    const authoredEdges = new Set(validated.doc.edges.map(edge => edge.id));
    const links = canvas.edges.filter(edge => !previousEdges.has(edge.id) && (authoredEdges.has(edge.id) || createdIds.has(edge.targetId))).length;
    const live = canvas.nodes.filter(node => touched.has(node.id));
    const queued = live.filter(node => node.jobId && ['queued', 'running', 'submitting'].includes(node.status));
    const inPipeline = node => launches.has(node.id) || pipelines.has(node.pipelineId);
    const scheduled = live.filter(inPipeline);
    const newlyQueued = queued.filter(inPipeline);
    const failed = scheduled.filter(node => node.status === 'failed');
    const codes = (created.length ? created : live).slice(0, 5).map(node => node.refCode);
    const deletedRefs = validated.deleted.slice(0, 5).map(node => node.refCode).join('、');
    const cascadedRefs = (validated.cascadedRefs ?? []).slice(0, 5).join('、');
    const summary = [
      created.length ? '已新增 ' + created.length + ' 个节点' + (codes.length ? '（' + codes.join('、') + '）' : '') : '',
      validated.stats.preempted ? '已截断 ' + validated.stats.preempted + ' 个进行中的旧任务' : '',
      newlyQueued.length ? newlyQueued.length + ' 个生成任务已按优先级入队' : '',
      cascadedRefs ? '受影响的下游（' + cascadedRefs + '）已重新排队等待新结果'
        : scheduled.some(n => n.pipelineState === 'waiting_upstream') ? '下游会在参考就绪后自动推进' : '',
      failed.length ? failed.length + ' 个任务未提交成功' : '',
      validated.stats.deleted ? '已移除 ' + validated.stats.deleted + ' 个节点（' + deletedRefs + '）' : '',
      validated.stats.cancelled ? '已取消 ' + validated.stats.cancelled + ' 个任务' : '',
      validated.stats.updated ? '已更新 ' + validated.stats.updated + ' 个节点' : '',
      validated.stats.arranged ? '已整理 ' + validated.stats.arranged + ' 个节点的布局' : '',
      validated.stats.memoryUpdated ? '已记录这次创作设定' : '',
    ].filter(Boolean);
    const resultText = summary.length ? summary.join('，') + '。' : validated.organize
      ? '已整理并保存当前画布的节点位置，可以在画布上查看连线和排布。' : raw.reply || '当前画布无需执行新的操作。';
    const detail = validated.deleted.length && retirement ? '已按剩余引用检查相关素材，共清理 ' + retirement.deleted_asset_ids.length + ' 个专属作品。'
      : newlyQueued.length ? '可在画布节点上查看生成进度。' : validated.stats.memoryUpdated ? '后续会沿用这次设定。' : '';
    const hasContinuation = validated.continuationBeats?.length > 0;
    const replyText = hasContinuation
      ? formatContinuationOverview(validated.continuationBeats, live, resultText)
      : (resultText.length < 30 ? resultText + detail : resultText);
    const result = { ...preview(validated, sanitizeAssistantReply(replyText, hasContinuation ? { creative: true, limit: 600 } : undefined)),
      requiresConfirmation: false, canvas, jobs, touched_node_ids: [...touched], active_node_ids: queued.map(n => n.id),
      created_node_ids: [...createdIds], organized: validated.organize,
      stats: { ...validated.stats, created: created.length, links },
    };
    await confirmLaunch?.(result, scheduled);
    if (recordJournal) {
      const deletedCodes = validated.deleted.map(node => node.refCode);
      const historicalRefs = [...saved.nodes.map(node => node.refCode), ...deletedCodes];
      const actualRefs = [...live.map(node => node.refCode), ...deletedCodes];
      const fallback = summary.length ? summary.join('，') + '。' : validated.organize ? '整理画布布局。' : '';
      const persistedRefs = new Map(saved.nodes.map(node => [node.id, node.refCode]));
      const resolvedRefs = new Map(validated.doc.nodes.map(node => [node.refCode, persistedRefs.get(node.id)]));
      for (const ref of deletedCodes) resolvedRefs.set(ref, ref);
      const draft = (validated.memory && !validated.stats.memoryUpdated) || (validated.cancellations.length > validated.stats.cancelled)
        ? null : normalizeJournalEntry(validated.journalEntry, { resolveRef: value => resolvedRefs.get(normalizeRefCode(value)) });
      if (draft || fallback) {
        await journalStore.append(id, { ...draft, summary: draft?.summary || fallback,
          touched_refs: [...actualRefs, ...(draft?.touched_refs ?? [])] }, { historicalRefs }).catch(error => {
          if (!['CANVAS_NOT_FOUND', 'CANVAS_DELETED'].includes(error.code)) console.warn('[CANVAS_JOURNAL_SAVE_FAILED]');
        });
      }
    }
    return result;
  }
  function issueApproval(id, raw, settings, revision, validated, reply) {
    for (const [key, value] of approvals) if (value.expires <= Date.now()) approvals.delete(key);
    if (approvals.size >= 100) approvals.delete(approvals.keys().next().value);
    const plan_id = randomUUID();
    approvals.set(plan_id, { id, raw, settings, revision, allowed: new Set(validated.previews.map(item => item.index)), expires: Date.now() + PLAN_TTL });
    return { plan_id, ...preview(validated, reply) };
  }
  if (!runner.onContinueAct) {
    runner.onContinueAct = async (canvasId, { beat, act, remaining, meta = {} }, consumeContinuation) => {
      if (runner.stopped) return;
      active++;
      try {
        const doc = await canvasStore.load(canvasId);
        const styles = await loadStyleSkills();
        const stored = await configStore.read(styles);
        const overrides = {
          ...(meta.styleSkillId ? { active_style_skill: meta.styleSkillId } : {}),
          autopilot_mode: !!meta.autopilot,
        };
        const config = modelSettings(stored, overrides, styles);
        const styleSkill = styles.find(style => style.id === config.active_style_skill);
        const autopilotSkill = config.autopilot_mode ? await loadAutopilotSkill() : '';
        const context = await settingsFor(canvasId, meta.workspaceId ?? undefined);
        const draftSettings = { ...context, autoExecute: true, autopilot: !!config.autopilot_mode, styleSkill, jobBusy };
        const journal = await journalStore.recent(canvasId, 8).catch(() => []);
        const continuationTask = [
          `【自动分幕接力 · 第 ${act} 幕${remaining > 0 ? `（本幕之后还有 ${remaining} 幕待续）` : '（最后一幕）'}】`,
          '上一幕所有资产与分镜均已渲染完成。请先用 view_nodes 查看本作品已生成的角色立绘、场景资产以及上一镜最终画面（最多 4 张），确认画风、服化道、光线与上一镜收尾状态后，严格承接继续制作本幕镜头：',
          beat,
          '仅按画布当前实际编号复用明确属于本作品的角色、场景 Ixx 与所需台词音频 Axx。严禁跨作品复用同画布无关旧短片的历史台词 Axx 或旧角色资产。若本片为无台词短片，严禁创建 qwen3_tts、wan22_s2v 或 video_audio_mux。',
          '本幕只建脚本指定、尚未铺到画布上的镜头与音画链路，直接提交并自动入队，勿再填写 continuation_beats。',
          '自然动作优先用 wan22_cinema_i2v 单张动作起始态精绘首帧。露脸开口必须用 wan22_s2v，需拟音则串接 mmaudio_v2a 和 video_audio_mux。全片只允许台词和真实物理环境音效，严禁 BGM、转场特效和 orbit 高速甩镜（camera_speed ≤ 1.2）。遵守 480p 防糊片美学，尾帧勿引 Sxx 白模图。',
          ...(remaining === 0 ? ['最后一幕与此前各镜的音画和 2× 超分完成后，系统会自动硬切拼接全片。'] : []),
        ].join('\n');
        let committedNodes = 0;
        await dispatchDirector({
          config, task: continuationTask, selected: [], doc, skills: await loadSkills(), journal, ...context,
          styleSkill, autopilotSkill, openIndex, queue, fetchImpl, previewOptions: videoOptions,
          async commitPlanDraft(plan, { reply }) {
            if (runner.stopped) return;
            if (config.api_key?.length > 8 && JSON.stringify(plan.actions)?.includes(config.api_key)) {
              throw fail(422, 'DIRECTOR_INVALID_CONTENT', '导演返回了敏感信息，请重试');
            }
            const { continuation_beats: _ignored, ...restPlan } = plan;
            const nextRaw = { ...restPlan, actions: directorActions(plan.actions), reply: excerpt(reply, config.api_key) };
            if (config.api_key && JSON.stringify(nextRaw.journal_entry)?.includes(config.api_key)) delete nextRaw.journal_entry;
            if (Array.isArray(nextRaw.actions) && !nextRaw.actions.length) return;
            const result = await apply(canvasId, nextRaw, draftSettings, { confirmed: true, recordJournal: true,
              consumeContinuation, publishReason: 'director_continuation_applied' });
            committedNodes += result.created_node_ids.length + result.touched_node_ids.length;
            return { result };
          },
        });
        if (committedNodes === 0) throw fail(422, 'DIRECTOR_CONTINUATION_EMPTY', '续拍未生成任何画布节点');
      } catch (error) {
        console.warn('[DIRECTOR_CONTINUATION_ERROR]', error?.code || 'UNKNOWN', error?.message || error);
        await journalStore.append(canvasId, {
          summary: `自动分幕接力第 ${act} 幕未能自动续拍：${error?.message || '派单失败'}`,
          next_hint: '可直接向导演发送“继续下一幕”手动接力',
        }).catch(() => {});
        throw error;
      } finally {
        active--;
      }
    };
  }

  return Object.assign(async function routeAgent(req, res, url) {
    const global = /^\/api\/canvas-agent\/(config|test|skills)$/.exec(url.pathname);
    const scoped = /^\/api\/canvases\/([\w-]{1,64})\/(memory|journal\/append|agent\/(?:dispatch|execute|caption|remove|cancel|rerun)|pipeline\/resume)$/.exec(url.pathname);
    const bake = /^\/api\/canvases\/([\w-]{1,64})\/nodes\/([\w-]{1,64})\/stage3d-bake$/.exec(url.pathname);
    const importDraft = url.pathname === '/api/stage3d/import-blocking-draft';
    if (!global && !scoped && !bake && !importDraft) return false;
    const id = scoped?.[1] ?? bake?.[1], action = global?.[1] ?? scoped?.[2], method = req.method;
    try {
      if (method !== 'GET' && req.headers['sec-fetch-site'] === 'cross-site') {
        throw fail(403, 'DIRECTOR_ORIGIN', '请从工作台页面发起导演操作');
      }
      if (bake && method === 'POST') json(res, 200, { ok: true, ...await runner.bakeStage3DFromRequest(id, bake[2], await readBody(req)) });
      else if (importDraft && method === 'POST') json(res, 200, { ok: true, stage3dSpec: convertBlockingWorkbenchDraft(await readBody(req)) });
      else if (action === 'config' && method === 'GET') json(res, 200, { ok: true, config: await configStore.publicConfig() });
      else if (action === 'config' && method === 'PUT') json(res, 200, { ok: true, config: await configStore.update(await readBody(req)) });
      else if (action === 'skills' && method === 'GET') json(res, 200, { ok: true, skills: await loadSkills() });
      else if (action === 'test' && method === 'POST') {
        const styles = await loadStyleSkills();
        const config = modelSettings(await configStore.read(styles), await readBody(req), styles);
        await complete(config, [{ role: 'user', content: '请只回复 OK。' }], { ...videoOptions, fetchImpl, timeout: 15000, maxTokens: 64 });
        json(res, 200, { ok: true, message: '模型连接成功' });
      } else if (action === 'memory' && method === 'GET') {
        const memory = await canvasStore.serialize(id, async () => { await canvasStore.load(id); return memoryStore.read(id); });
        json(res, 200, { ok: true, memory });
      } else if (action === 'memory' && method === 'PUT') {
        const body = await readBody(req);
        const result = await memoryStore.applyPatch(id, body.memory ?? body, { byAgent: false });
        json(res, 200, { ok: true, memory: result.memory });
      } else if (action === 'journal/append' && method === 'POST') {
        const entry = await readBody(req);
        await journalStore.append(id, entry, { secret: (await configStore.read()).api_key });
        json(res, 200, { ok: true });
      } else if (action === 'pipeline/resume' && method === 'POST') {
        json(res, 200, { ok: true, ...await runner.resume(id, await readBody(req)) });
      } else if (action === 'agent/caption' && method === 'POST') {
        json(res, 200, { ok: true, ...await caption(id, await readBody(req)) });
      } else if (action === 'agent/cancel' && method === 'POST') {
        const { node_ids } = await readBody(req);
        if (!Array.isArray(node_ids) || node_ids.length > 100 || node_ids.some(value => typeof value !== 'string' || !idPattern.test(value))) {
          throw fail(400, 'INVALID_PIPELINE_NODES', '要取消的节点无效');
        }
        json(res, 200, { ok: true, ...await runner.cancel(id, node_ids), canvas: await canvasStore.load(id) });
      } else if (action === 'agent/remove' && method === 'POST') {
        const { node_id } = await readBody(req);
        const doc = await canvasStore.load(id);
        const target = doc.nodes.find(node => node.id === node_id);
        if (!target) throw fail(404, 'CANVAS_NODE_NOT_FOUND', '画布节点不存在');
        const result = await apply(id, { actions: [{ type: 'delete_nodes', refs: [target.refCode] }] }, { autoExecute: true });
        json(res, 200, { ok: true, ...result });
      } else if (action === 'agent/rerun' && method === 'POST') {
        const { node_id, workspace_id } = await readBody(req);
        const doc = await canvasStore.load(id);
        const target = doc.nodes.find(node => node.id === node_id);
        if (!target) throw fail(404, 'CANVAS_NODE_NOT_FOUND', '画布节点不存在');
        const settings = await settingsFor(id, workspace_id);
        const result = await apply(id, { actions: [{ type: 'rerun_nodes', refs: [target.refCode] }] }, { ...settings, autoExecute: true }, { confirmed: true });
        json(res, 200, { ok: true, ...result });
      } else if (action === 'agent/execute' && method === 'POST') {
        const { plan_id, action_indices } = await readBody(req);
        const approval = approvals.get(plan_id);
        if (!approval || approval.id !== id || approval.expires <= Date.now()) throw fail(409, 'PLAN_EXPIRED', '执行计划已过期，请重新派单');
        if (!Array.isArray(action_indices) || !action_indices.length || action_indices.some(index => !approval.allowed.has(index))) {
          throw fail(400, 'INVALID_CONFIRMATION', '请选择要确认的操作');
        }
        const selected = new Set(action_indices);
        const raw = { ...approval.raw, actions: approval.raw.actions.filter((_, index) => selected.has(index)) };
        if (raw.actions.length !== approval.raw.actions.length) delete raw.journal_entry;
        approvals.delete(plan_id);
        try {
          json(res, 200, { ok: true, ...await apply(id, raw, approval.settings, { expected: approval.revision, confirmed: true, recordJournal: true }) });
        } catch (error) {
          if (['INVALID_CANVAS_PLAN', 'INVALID_MEMORY'].includes(error.code)) approvals.set(plan_id, approval);
          throw error;
        }
      } else if (action === 'agent/dispatch' && method === 'POST') {
        const body = await readBody(req);
        const task = typeof body.task === 'string' ? body.task.trim() : '';
        const selected = body.selected_refs ?? [];
        if (!task || task.length > 12000 || !Array.isArray(selected) || selected.length > 100 || selected.some(value => typeof value !== 'string' || value.length > 24)
          || (body.canvas_snapshot !== undefined && !object(body.canvas_snapshot))) throw fail(400, 'INVALID_DIRECTOR_TASK', '任务内容或选区无效');
        if (active >= 3) throw fail(429, 'DIRECTOR_BUSY', '导演正在处理其他任务，请稍后再试');
        active++;
        const controller = new AbortController();
        const closed = () => controller.abort();
        res.once('close', closed);
        const send = result => {
          if (!res.destroyed) res.write('data: ' + JSON.stringify(result) + '\n\n');
        };
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        const keepalive = setInterval(() => { if (!res.destroyed) res.write(': ping\n\n'); }, 15000);
        try {
          const doc = await canvasStore.load(id);
          if (body.canvas_snapshot?.revision !== undefined && body.canvas_snapshot.revision !== (doc.revision ?? 0)) {
            throw fail(409, 'CANVAS_REVISION_CONFLICT', '画布已有更新，请重试派单');
          }
          const styles = await loadStyleSkills();
          const config = modelSettings(await configStore.read(styles), body, styles);
          const styleSkill = styles.find(style => style.id === config.active_style_skill);
          const autopilotSkill = config.autopilot_mode ? await loadAutopilotSkill() : '';
          const context = await settingsFor(id, body.workspace_id);
          const draftSettings = { ...context, autoExecute: config.auto_execute, autopilot: !!config.autopilot_mode, styleSkill, jobBusy };
          const journal = await journalStore.recent(id, 8).catch(() => {
            console.warn('[CANVAS_JOURNAL_READ_FAILED]');
            return [];
          });
          const failedLaunchIds = new Set(), dispatchTouchedIds = new Set();
          let lastLaunchError;
          async function confirmLaunch(result, scheduled) {
            for (const id of result.touched_node_ids) dispatchTouchedIds.add(id);
            const scheduledIds = new Set(scheduled.map(node => node.id));
            const failed = result.canvas.nodes.filter(node => node.status === 'failed' && (scheduledIds.has(node.id) || failedLaunchIds.has(node.id)));
            failedLaunchIds.clear();
            if (!failed.length) return;
            const failedNodes = await Promise.all(failed.map(async node => {
              const job = node.jobId && await aigcSvc.load(node.jobId).catch(() => null);
              return { ref: node.refCode, model: node.modelId, error: excerpt(job?.error || node.error || '任务提交运行失败', config.api_key) };
            }));
            const message = '任务发出失败：' + failedNodes.map(node => `${node.ref}（${node.error}）`).join('；');
            result.warnings.push(message);
            if (failedNodes.every(node => infrastructureError.test(node.error))) return;
            for (const node of failed) failedLaunchIds.add(node.id);
            const error = fail(422, 'DIRECTOR_LAUNCH_FAILED', message);
            error.updatedDoc = result.canvas;
            error.failedNodes = failedNodes;
            error.activeNodes = result.canvas.nodes.filter(node => dispatchTouchedIds.has(node.id) &&
              (['queued', 'running', 'submitting', 'completed'].includes(node.status) || node.pipelineState === 'waiting_upstream'))
              .map(node => ({ ref: node.refCode, status: node.pipelineState === 'waiting_upstream' ? 'waiting_upstream' : node.status }));
            error.partialResult = { result };
            lastLaunchError = error;
            throw error;
          }
          const raw = await dispatchDirector({ config, task, selected, doc, skills: await loadSkills(), journal, ...context, styleSkill, autopilotSkill,
            openIndex, queue, fetchImpl, signal: controller.signal, previewOptions: videoOptions,
            pulse: text => send({ type: 'status', text }),
            async commitPlanDraft(plan, { reply }) {
              if (controller.signal.aborted) return;
              if (config.api_key?.length > 8 && JSON.stringify(plan.actions)?.includes(config.api_key)) {
                throw fail(422, 'DIRECTOR_INVALID_CONTENT', '导演返回了敏感信息，请重试');
              }
              const raw = { ...plan, actions: directorActions(plan.actions), reply: excerpt(reply, config.api_key) };
              if (config.api_key && JSON.stringify(raw.journal_entry)?.includes(config.api_key)) delete raw.journal_entry;
              if (Array.isArray(raw.actions) && !raw.actions.length && !raw.journal_entry) {
                if (lastLaunchError) throw lastLaunchError;
                return;
              }
              const result = await apply(id, raw, draftSettings, { recordJournal: true, confirmLaunch });
              return result.validated
                ? { approval: issueApproval(id, raw, draftSettings, result.revision, result.validated, raw.reply || '请确认以下画布操作。') }
                : { result };
            } });
          if (controller.signal.aborted) return true;
          if (raw.committed) send({ type: 'result', ...(raw.committed.approval ?? raw.committed.result) });
          else send({ type: 'result', reply: excerpt(raw.reply, config.api_key), requiresConfirmation: false, plan: [], stats: null });
        } catch (error) {
          console.warn('[CANVAS_DIRECTOR_ERROR]', error?.code || 'UNKNOWN', error?.message || error);
          send({ type: 'error', ...failure(error) });
        }
        finally {
          clearInterval(keepalive);
          res.off('close', closed);
          active--;
          if (!res.destroyed) res.end();
        }
      } else json(res, 405, { ok: false, error_code: 'METHOD_NOT_ALLOWED', message: '请求方法不受支持' });
    } catch (error) {
      const payload = failure(error);
      json(res, error.status ?? 500, { ok: false, error_code: payload.code, message: payload.message });
    }
    return true;
  }, { runner });
}
