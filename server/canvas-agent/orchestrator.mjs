
import { compileContext, nodeNote } from './context-compiler.mjs';
import { complete, sanitizeAssistantReply } from './deepseek-client.mjs';
import { MODELS } from './config-store.mjs';
import { fail, object } from './memory-store.mjs';
import { ASPECT_RATIOS, DIRECTOR_PRIORITIES, IMAGE_QUALITIES, LAYOUT_ANCHORS, NODE_LAYOUTS, VIDEO_DURATIONS, VIDEO_RESOLUTIONS, modeFor, nodeOutput, refsFor } from './plan-validator.mjs';
import { AGENT_ROLES, normalizeRefCode } from './ref-codes.mjs';
import { previewPart } from './vision-captioner.mjs';
import { STAGE3D_ACTOR_POSES, STAGE3D_CAMERA_PRESETS, STAGE3D_CONTROL_MODES, STAGE3D_DURATIONS, STAGE3D_PROP_KINDS, STAGE3D_RATIOS, STAGE3D_SCENES } from '../stage3d-spec.mjs';

const string = { type: 'string' }, number = { type: 'number' }, boolean = { type: 'boolean' };
const enumOf = values => ({ type: 'string', enum: values });
const array = (items, maxItems = 60) => ({ type: 'array', items, maxItems });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tool = (name, description, parameters) => ({ type: 'function', function: { name, description, parameters } });
const selectedRefs = array(string, 100);
const generationSettings = {
  aspect_ratio: enumOf(ASPECT_RATIOS),
  resolution: { ...enumOf(VIDEO_RESOLUTIONS), description: '仅视频生效。图片与改图使用 quality。' },
  duration: { ...number, enum: VIDEO_DURATIONS, description: '仅视频时长，单位秒。' },
  quality: { ...enumOf(IMAGE_QUALITIES), description: '仅文生图和改图生效。高清画质使用 hd。' },
  fast: boolean,
  loras: { ...array(schema({ id: string, strength: number }, ['id', 'strength']), 1), description: '明确关闭 LoRA 时传空数组。' },
};
const point = { ...array(number, 3), minItems: 3, description: '米制坐标 [x, y, z]，y 为高度。' };
const cameraSpec = schema({
  preset: { ...enumOf(STAGE3D_CAMERA_PRESETS), description: '运镜方式。指定预设后可省略 to，由系统给出终点。' },
  from: point, to: point, lookAtFrom: point, lookAtTo: point,
  fov: { ...number, minimum: 20, maximum: 90, description: '垂直视场角，单位度。' }, fovTo: number,
  focalLength: { ...number, description: '焦距，单位毫米。未提供 fov 时由焦距换算。' },
});
const stage3dSpec = {
  ...schema({
    scene: { ...enumOf(STAGE3D_SCENES), description: '宿舍、教室、街道、摄影棚或空舞台。' },
    controlMode: { ...enumOf(STAGE3D_CONTROL_MODES), default: 'pose', description: '默认 OpenPose 骨骼。明确需要深度控制时填 depth。' },
    actors: { ...array(schema({
      name: string, position: point, endPosition: point, height: number,
      rotationY: { ...number, description: '绕竖轴朝向，单位度，0° 朝 +z。' }, endRotationY: number,
      pose: { ...enumOf(STAGE3D_ACTOR_POSES), description: '站姿、坐姿、卧姿、行走、弯腰、举手或靠桌。' },
    }), 8), description: '白模人物及其起止站位和朝向，最多 8 人。' },
    props: { ...array(schema({ kind: enumOf(STAGE3D_PROP_KINDS), position: point, rotationY: number, scale: point }, ['kind']), 24),
      description: '家具和场景物件，最多 24 件。rotationY 用度，scale 为各轴倍率。' },
    camera: cameraSpec,
    duration: { ...number, enum: STAGE3D_DURATIONS, description: '预演时长（秒）。' },
    fps: { ...number, default: 16, description: '控制视频帧率，推荐使用 16fps。' },
    aspect_ratio: { ...enumOf(STAGE3D_RATIOS), description: '预演图和控制视频画幅。' },
  }), description: '3D 舞台布局、演员走位以及相机轨迹。仅 stage3d 节点使用。',
};
const settings = {
  stage3d_spec: stage3dSpec,
  control_node_ref: { type: ['string', 'null'], description: '3D 运镜读取 Sxx 的相机轨迹；骨骼控制读取 Sxx 或 Vxx 的控制视频。传 null 移除连线。' },
  audio_node_ref: { ...string, description: '指向 Axx 台词节点。对口型直接使用，普通视频则自动派生合流。' },
  voice_instruct: { ...string, maxLength: 400, description: '台词节点的声线、语速和情绪。' },
  speaker_name: { ...string, maxLength: 120 },
  language: { ...string, maxLength: 32, default: 'Chinese' },
  camera_spec: { ...cameraSpec, description: '3D 运镜可直接填写的相机轨迹。绑定 Sxx 后继承舞台轨迹。' },
  camera_preset: { ...string, description: '3D 运镜的简单预设，例如 Static、Pan Left 或 Zoom In。' },
  camera_speed: { ...number, minimum: 0, maximum: 5 },
  prompt: string, ref_node_refs: selectedRefs, model_id: string, ...generationSettings,
  count: { type: 'integer', minimum: 1, maximum: 4 }, directive_id: { type: ['string', 'null'] },
  agent_note: { ...string, minLength: 2, maxLength: 80 }, agent_role: enumOf(AGENT_ROLES), pause_after: boolean,
  priority: { ...enumOf(DIRECTOR_PRIORITIES), description: '调度优先级：high 插队优先执行（适合先出关键主角/修图重抽），normal 默认按依赖与收口顺序，low 靠后执行。' },
};
const memory = schema({
  premise: string,
  style_bible: schema({ visual_style: string, default_aspect_ratio: string, default_image_model: string, default_directive_id: { type: ['string', 'null'] },
    default_loras: settings.loras, forbidden: array(string, 100) }),
  entities: array(schema({ id: string, kind: enumOf(['character', 'scene', 'prop', 'other']), name: string, anchors: string,
    ref_nodes: selectedRefs, voice_instruct: settings.voice_instruct, voice_anchor_ref: { ...string, maxLength: 16 } }, ['id']), 128),
  milestones: array(schema({ node_ref: string, label: string }, ['node_ref', 'label']), 128),
  director_notes: array(string, 128),
});
const action = (type, properties, required) => schema({ type: enumOf([type]), ...properties }, ['type', ...required]);
const finalTool = tool('emit_canvas_plan', '提交一次完整的有序计划。只要求策划讨论时可直接用正文回复。', schema({
  reply: string,
  journal_entry: schema({ summary: string, changes: array(string, 4), touched_refs: array(string, 12), next_hint: string }, ['summary']),
  continuation_beats: { ...array({ ...string, maxLength: 600 }, 8), description: '1–4 镜且总时长 ≤16 秒：首轮铺齐全片镜头，勿填此字段。≥5 镜或总时长 ≥18 秒：首轮铺核心资产与前 2–3 镜，仅按顺序填写本轮尚未在画布上建立的后续镜头，严禁重复填写已建镜头。系统首轮自动占位整片拼接节点，随超分与续拍更新连线，全部完成后自动硬切。仅在用户明确要求手动拼接指定已有视频时创建 video_concat 节点。' },
  actions: array({ anyOf: [
    action('create_node', { temp_ref: string, mode: enumOf(['image', 'video', 'audio', 'batch', 'stage3d']), ...settings, auto_run: boolean,
      layout_group: { ...string, maxLength: 80, description: '同组独立节点共用此名称，自动组成紧凑宫格。省略时归本次派单的默认组。' } }, ['temp_ref', 'mode']),
    action('update_node', { ref: string, ...settings, auto_run: boolean }, ['ref']),
    action('rerun_nodes', {
      refs: selectedRefs, strategy: enumOf(['in_place', 'branch_variant']), prompt_override: string, model_id: string,
      priority: settings.priority,
      cascade_downstream: { ...boolean, default: true, description: '仅 in_place 重跑生效。默认 true：自动截断正在跑或排队中的旧下游任务，并让受影响下游重新排队等待本次重抽结果。' },
      ...generationSettings,
    }, ['refs']),
    action('delete_nodes', { refs: selectedRefs }, ['refs']),
    action('cancel_nodes', { refs: selectedRefs }, ['refs']),
    action('annotate_nodes', { items: array(schema({ ref: string, agent_note: settings.agent_note, agent_role: settings.agent_role }, ['ref', 'agent_note'])) }, ['items']),
    action('arrange_nodes', {
      refs: { ...selectedRefs, minItems: 1, description: '按排布顺序列出正式编号或同批已创建的临时编号。' },
      layout: { ...enumOf(NODE_LAYOUTS), default: 'grid' },
      columns: { type: 'integer', minimum: 1, maximum: 8, description: '仅宫格生效。省略时按节点数自动选列数。' },
      anchor: { ...enumOf(LAYOUT_ANCHORS), description: '已有节点默认原位，全为新建节点时默认找空白区。' },
      anchor_refs: { ...selectedRefs, description: 'right_of 或 below 的参考组，不与 refs 重叠。先排好参考组，再排列相邻组。' },
      group_gap: { type: 'integer', minimum: 40, maximum: 400, default: 140 },
    }, ['refs']),
    action('organize_canvas', {}, []),
    action('update_project_memory', { patch: memory }, ['patch']),
  ] }),
}, ['reply', 'actions']));
const readTools = [
  tool('search_canvas_nodes', '搜索编号、画面注释、角色或提示词', schema({ query: string, kind: enumOf(['image', 'video', 'audio', 'batch', 'stage3d']), status: string, role: enumOf(AGENT_ROLES), limit: number })),
  tool('inspect_nodes', '读取最多 8 个节点的生成参数、坐标、状态和连线', schema({ refs: array(string, 8) }, ['refs'])),
  tool('get_queue_status', '获取当前 GPU 队列概要', schema({})),
];
const viewTool = tool('view_nodes', '读取最多 4 个节点的实际画面缩略图', schema({ refs: array(string, 4) }, ['refs']));
const MAX_REPAIR_ATTEMPTS = 5;
const MAX_READ_ROUNDS = 5;
const LOWER_REASONING_EFFORT = { max: 'high', high: 'low' };

function stripStrayTrailingBraces(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  let depth = 0, inString = false, escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const tail = trimmed.slice(i + 1).trim();
        return tail && /^\}{1,4}$/.test(tail) ? trimmed.slice(0, i + 1) : null;
      }
    }
  }
  return null;
}

export function parseToolJson(raw) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    const trimmed = raw.trim();
    const fenced = trimmed.match(/^(\x60{3,})(?:json\b)?\s*([\s\S]*?)\s*\1$/i);
    const candidate = fenced ? fenced[2].trim() : trimmed;
    if (fenced) {
      try { return JSON.parse(candidate); } catch { /* fall through to trailing-brace recovery */ }
    }
    const balanced = stripStrayTrailingBraces(candidate);
    if (balanced) return JSON.parse(balanced);
    throw error;
  }
}

function callArgs(call, meta) {
  const raw = call.function?.arguments ?? '';
  if (typeof raw !== 'string' || raw.length > 120000) throw fail(400, 'INVALID_CANVAS_TOOL', '模型返回的操作过大');
  try {
    const value = parseToolJson(raw);
    if (!object(value)) throw new SyntaxError('JSON tool arguments must be an object');
    return value;
  } catch (parseErr) {
    const truncated = meta?.finish_reason === 'length';
    // V8 syntax errors can quote the input. Log only the error position and JSON punctuation.
    const location = parseErr.message.match(/ at position \d+ \(line \d+ column \d+\)$/)?.[0] ?? '';
    const err = ['Unexpected end of JSON input', 'JSON tool arguments must be an object'].includes(parseErr.message)
      ? parseErr.message : 'Invalid JSON syntax' + location;
    console.warn('[CANVAS_DIRECTOR_TOOL_JSON_ERROR]', { tool: call.function?.name, len: raw.length,
      finish_reason: meta?.finish_reason ?? null, err, tail: raw.slice(-100).replace(/[^{}\[\]:,"\\]/g, '*') });
    throw Object.assign(fail(400, 'INVALID_CANVAS_TOOL', truncated
      ? '模型返回的计划因思考或内容过长被截断，正在精简重试'
      : '模型返回的操作格式无效，请重试'), { truncated, parseDetail: parseErr.message, rawLength: raw.length });
  }
}

function replayableToolCall(call) {
  const raw = call.function?.arguments;
  if (typeof raw === 'string' && raw.length <= 120000) {
    try {
      JSON.parse(raw);
      return call;
    } catch { /* Replace arguments that cannot be sent back to the provider. */ }
  }
  return { ...call, function: { ...call.function, arguments: '{}' } };
}

export async function dispatchDirector({ config, task, selected, doc, skills, memory, journal = [], catalog, loras, presets, openIndex, queue,
  fetchImpl, signal, pulse = () => {}, previewOptions, styleSkill, autopilotSkill, validatePlanDraft, commitPlanDraft }) {
  const vision = MODELS.find(model => model.id === config.model)?.vision;
  const messages = compileContext({ skills, doc, task, selected, memory, journal, catalog, loras, presets, activeStyleSkill: styleSkill, autopilotSkill });
  const publicReply = (value, { creative = false, entry } = {}) => {
    const reply = sanitizeAssistantReply(value, { creative });
    if (/后台(?:交接)?日志|交接日志本|项目记忆|内部规则|journal_entry|autopilotQc/i.test(reply)) return '';
    const privateText = [...journal, entry].filter(Boolean).flatMap(item =>
      [item.summary, item.next_hint, ...(Array.isArray(item.changes) ? item.changes : [])]);
    return privateText.some(part => typeof part === 'string' && part.trim().length >= 8 && reply.includes(part.trim().slice(0, 26))) ? '' : reply;
  };
  let currentDoc, lookup, byId;
  const refreshDoc = nextDoc => {
    currentDoc = nextDoc;
    lookup = new Map(nextDoc.nodes.map(node => [node.refCode, node]));
    byId = new Map(nextDoc.nodes.map(node => [node.id, node]));
  };
  refreshDoc(doc);
  const nodesFor = (refs, cap) => Array.isArray(refs) ? [...new Set(refs.slice(0, cap).map(ref => lookup.get(normalizeRefCode(ref))).filter(Boolean))] : [];
  const compact = node => ({ ref: node.refCode, kind: modeFor(node), status: node.pipelineState === 'paused' ? 'paused' : node.status, role: node.agentRole, note: nodeNote(node) });
  const tools = [...readTools, ...(vision ? [viewTool] : []), finalTool];
  pulse(autopilotSkill ? '正在拆解剧情并规划制片链路…' : '正在审视画布…');
  const dispatchBudget = autopilotSkill ? (config.reasoning_effort === 'max' ? 32768 : 24576) : undefined;
  const dispatchTimeout = autopilotSkill ? 240000 : undefined;
  let requestConfig = config;
  let repairAttempts = 0, readRounds = 0, lastRepairSignature, partial;
  for (let round = 0; round <= MAX_READ_ROUNDS + MAX_REPAIR_ATTEMPTS; round++) {
    const finalOnly = readRounds >= MAX_READ_ROUNDS;
    const message = await complete(requestConfig, messages, { ...previewOptions, tools: finalOnly ? [finalTool] : tools,
      fetchImpl, signal, maxTokens: dispatchBudget, timeout: dispatchTimeout });
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (!calls.length) {
      if (partial) return partial;
      const creative = /策划|讨论|剧本|聊聊|建议|构思/.test(task) && !/创建|生成|删除|执行|入队|重跑/.test(task);
      const reply = publicReply(message.content, { creative });
      if (!message.content?.trim()) throw fail(422, 'DIRECTOR_EMPTY_REPLY', '导演没有返回可展示的结果，请重试');
      return { reply: reply || '请具体说说这次要调整的画面或节点。', actions: [] };
    }
    // Required by the provider for reasoning tool turns. This state lives only
    // in this single request and never leaves the server via the router.
    const assistantTurn = { role: 'assistant', content: message.content || null, tool_calls: calls,
      ...(typeof message.reasoning_content === 'string' ? { reasoning_content: message.reasoning_content } : {}) };
    const finished = calls.find(call => call.function?.name === 'emit_canvas_plan');
    if (finished) {
      let plan, reply;
      try {
        plan = callArgs(finished, message.__meta);
        validatePlanDraft?.(plan, { doc: currentDoc });
        reply = publicReply(plan.reply, { entry: plan.journal_entry });
        pulse('正在校验画布计划…');
        const committed = await commitPlanDraft?.(plan, { doc: currentDoc, reply });
        return {
          reply, actions: plan.actions, journal_entry: plan.journal_entry,
          ...(Array.isArray(plan.continuation_beats) ? { continuation_beats: plan.continuation_beats } : {}),
          ...(committed ? { committed } : {}),
        };
      } catch (error) {
        if ((!validatePlanDraft && !commitPlanDraft) ||
            !['INVALID_CANVAS_TOOL', 'INVALID_CANVAS_PLAN', 'INVALID_MEMORY', 'DIRECTOR_LAUNCH_FAILED'].includes(error?.code)) throw error;
        const launchFailed = error.code === 'DIRECTOR_LAUNCH_FAILED';
        const invalidTool = error.code === 'INVALID_CANVAS_TOOL';
        const lowerEffort = invalidTool && error.truncated && LOWER_REASONING_EFFORT[requestConfig.reasoning_effort];
        const signature = JSON.stringify([error.code, error.message, error.truncated, error.parseDetail]);
        if (launchFailed && error.partialResult) partial = { reply, actions: plan.actions, committed: error.partialResult };
        if (repairAttempts >= MAX_REPAIR_ATTEMPTS || (!lowerEffort && signature === lastRepairSignature)) {
          if (launchFailed && error.partialResult) return partial;
          throw error;
        }
        repairAttempts++;
        lastRepairSignature = lowerEffort ? undefined : signature;
        if (lowerEffort) requestConfig = { ...requestConfig, reasoning_effort: lowerEffort };
        if (error.updatedDoc) refreshDoc(error.updatedDoc);
        pulse(launchFailed ? '部分任务发出受阻，导演正在排查报错并修正…' : '计划校验未通过，导演正在根据报错修正…');
        if (invalidTool) {
          const repairedTurn = { role: 'assistant', content: assistantTurn.content, tool_calls: calls.map(replayableToolCall) };
          if (requestConfig.model !== 'local-qwen' && requestConfig.reasoning_effort !== 'none') {
            // Keep the required DeepSeek field without replaying the failed turn's reasoning.
            repairedTurn.reasoning_content = ' ';
          }
          messages.push(repairedTurn);
        } else {
          messages.push(assistantTurn);
        }
        const feedback = launchFailed ? {
          failed_nodes: error.failedNodes, active_nodes: error.activeNodes,
          instruction: '上述节点已写入画布但任务未能顺利发出运行。请根据每个失败节点的真实报错（error）直接修正（例如用 update_node 修正参数/模型/连线并设 auto_run: true，或删除错误节点后重建），然后重新调用 emit_canvas_plan，确保任务真正发出并进入运行/排队状态后再结束。不要重复创建已经成功运行的节点。',
        } : invalidTool ? {
          instruction: error.truncated
            ? '上一次 emit_canvas_plan 的参数 JSON 因输出过长被截断，请大幅精简思考过程与字段冗余，一次性输出完整合法的 JSON 后重新调用 emit_canvas_plan。'
            : '上一次 emit_canvas_plan 的参数 JSON 格式无效，请修正参数并以完整合法的 JSON 对象重新调用 emit_canvas_plan。',
        } : { instruction: '请根据错误原因直接修正动作参数或引用关系，然后重新调用 emit_canvas_plan 提交完整计划。不要向用户道歉，直接修正提交。' };
        for (const call of calls) {
          const result = call === finished
            ? { ok: false, error_code: error.code, error: error.message, ...feedback }
            : { ok: false, skipped: true, reason: '请先修正并重新提交 emit_canvas_plan' };
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
        }
        continue;
      }
    }
    if (finalOnly || calls.length > 12) break;
    readRounds++;
    messages.push(assistantTurn);
    const images = [];
    for (const call of calls) {
      let result;
      try {
        const args = callArgs(call);
        switch (call.function?.name) {
          case 'search_canvas_nodes': {
            const query = String(args.query ?? '').toLowerCase().slice(0, 250);
            result = currentDoc.nodes.filter(node => (!args.kind || modeFor(node) === args.kind)
              && (!args.status || [node.status, node.pipelineState].includes(args.status)) && (!args.role || args.role === node.agentRole)
              && (!query || normalizeRefCode(query) === node.refCode || [node.refCode, nodeNote(node), node.prompt, node.speakerName, node.voiceInstruct]
                .some(value => String(value ?? '').toLowerCase().includes(query))))
              .slice(0, Math.max(1, Math.min(40, Number(args.limit) || 20))).map(compact);
            break;
          }
          case 'inspect_nodes':
            result = nodesFor(args.refs, 8).map(node => ({ ...compact(node), prompt: String(node.prompt ?? '').slice(0, 2800), model: node.modelId,
              x: node.x, y: node.y, error: node.error,
              aspect_ratio: node.aspectRatio, resolution: node.resolution, duration: node.duration, reference_count: refsFor(node).length, directive: node.stylePack?.id,
              output_available: !!nodeOutput(node), stage3d_spec: node.stage3dSpec,
              speaker_name: node.speakerName, voice_instruct: node.voiceInstruct, language: node.language,
              control_video_available: !!node.controlVideoAssetId,
              control_ref: byId.get(currentDoc.edges.find(edge => edge.targetId === node.id && edge.role === 'control_video')?.sourceId)?.refCode,
              incoming: currentDoc.edges.filter(edge => edge.targetId === node.id).slice(0, 24).map(edge => ({ ref: byId.get(edge.sourceId)?.refCode, role: edge.role, slot: edge.slotIndex === undefined ? undefined : edge.slotIndex + 1 })),
              outgoing: currentDoc.edges.filter(edge => edge.sourceId === node.id).slice(0, 24).map(edge => byId.get(edge.targetId)?.refCode) }));
            break;
          case 'view_nodes': {
            if (!vision) { result = { error: '所选模型不支持视觉' }; break; }
            const nodes = nodesFor(args.refs, 4).slice(0, Math.max(0, 4 - images.length / 2));
            if (nodes.length) pulse('正在查看 ' + nodes.map(node => node.refCode).join('、') + ' 的画面…');
            const index = openIndex();
            result = [];
            try {
              for (const node of nodes) {
                try {
                  const asset = await index.get(nodeOutput(node), { touch: false, withPath: true });
                  images.push({ type: 'text', text: node.refCode + ' 的画面' }, await previewPart(asset, previewOptions));
                  result.push({ ref: node.refCode, preview: '随下一条素材消息提供' });
                } catch { result.push({ ref: node.refCode, preview: '没有可用画面' }); }
              }
            } finally { index.close(); }
            break;
          }
          case 'get_queue_status': result = await queue(); break;
          default: result = { error: '操作不可用' };
        }
      } catch { result = { error: '无法读取，请检查编号与条件' }; }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
    if (images.length) messages.push({ role: 'user', content: images });
    pulse('正在编排画布操作…');
  }
  if (partial) return partial;
  throw fail(422, 'DIRECTOR_TOOL_LIMIT', '本次查找次数已达上限，请缩小任务范围后重试');
}
