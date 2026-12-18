
import { complete } from './deepseek-client.mjs';
import { MODELS } from './config-store.mjs';
import { audioTrackEdge, controlEdge, nodeOutput } from './plan-validator.mjs';
import { previewPart } from './vision-captioner.mjs';

export const QC_AUTO_RETRIES_BEFORE_DIRECTOR = 1;
export const QC_DIRECTOR_RETRIES = 2;
export const MAX_QC_RETRIES = QC_AUTO_RETRIES_BEFORE_DIRECTOR + QC_DIRECTOR_RETRIES;

function parseJsonObject(raw) {
  const cleaned = String(raw ?? '')
    .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think\s*>|$)/gi, '')
    .replace(/^```(?:json)?[ \t]*$/gim, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const data = JSON.parse(cleaned.slice(start, end + 1));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function parseQcJson(raw) {
  const data = parseJsonObject(raw);
  if (!data) return null;
  const score = Number.isFinite(Number(data.score)) ? Math.max(1, Math.min(10, Math.round(Number(data.score)))) : null;
  const pass = typeof data.pass === 'boolean' ? data.pass : (score !== null ? score >= 6 : true);
  const defect = typeof data.defect === 'string' ? data.defect.trim().replace(/\s+/g, ' ').slice(0, 40) : '';
  const fixHint = typeof data.fix_hint === 'string' ? data.fix_hint.trim().replace(/\s+/g, ' ').slice(0, 60) : '';
  return { pass, score: score ?? (pass ? 8 : 4), defect, fixHint };
}

async function referencePreviewParts(referenceAssets, options) {
  const parts = [];
  for (const ref of referenceAssets.slice(0, 2)) {
    try {
      const part = await previewPart(ref.asset, options);
      parts.push({ type: 'text', text: `参考锚点（${ref.label || '上游参考图'}）：` }, part);
    } catch { /* A missing reference preview must not block review of the output. */ }
  }
  return parts;
}

export async function inspectGeneratedImage({ asset, node, referenceAssets = [], config, options, fetchImpl, signal }) {
  if (!config?.api_key || config.model === 'local-qwen') {
    return { skipped: true, reason: 'no_vision_key' };
  }
  const image = await previewPart(asset, options);
  const refs = await referencePreviewParts(referenceAssets, options);
  const intent = String(node.agentNote || node.prompt || '').trim().slice(0, 260);
  const content = [
    ...refs,
    {
      type: 'text',
      text: [
        '你是严苛但务实的 AI 漫剧质检员。请检查下面这张刚生成的成图是否合格，能否放行进入下游分镜/视频生成。',
        `目标意图：${intent || '符合角色与场景设定的清晰画面'}`,
        '判定原则：',
        '- 仅在存在明显硬伤时判 pass=false：例如五官严重畸形/双脸、手部明显多指断肢、人体结构严重错位、画面黑屏/花屏/大块奇怪杂物或穿模、乱码文字、或与上游参考锚点人物/服装严重脱节。',
        '- 只要人物自然美观、结构正常、符合目标意图，不要过度吹毛求疵，直接判 pass=true。',
        '- 非结构畸形的轻微姿势偏差（如单手握持与双手握持、手部微调等），只要画面美观自然、人物与道具身份一致且无多指断肢，直接判 pass=true。',
        '请只输出严格 JSON，不要任何解释：{"pass":true,"score":8,"defect":"","fix_hint":""}',
        '若 pass=false，defect 写 20 字内客观缺陷，fix_hint 写 30 字内可追加到生图提示词的画面规避建议。',
      ].join('\n'),
    },
    image,
  ];
  const result = await complete(
    { ...config, model: 'deepseek-flash', reasoning_effort: 'none' },
    [{ role: 'user', content }],
    { ...options, fetchImpl, signal, timeout: 25000, maxTokens: 240 },
  );
  const parsed = parseQcJson(result?.content);
  if (!parsed) return { skipped: true, reason: 'unparseable_qc_reply' };
  return { skipped: false, ...parsed };
}

function parseDiagnosis(raw) {
  const data = parseJsonObject(raw);
  if (!data || !['repair', 'approve'].includes(data.action)) return null;
  const reason = typeof data.reason === 'string' ? Array.from(data.reason.trim()).slice(0, 40).join('') : '';
  if (data.action === 'approve') return { action: data.action, reason };
  const { prompt, ref_node_refs, model_id } = data;
  if ((prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim() || prompt.trim().length > 16000))
      || (ref_node_refs !== undefined && (!Array.isArray(ref_node_refs) || ref_node_refs.length > 6
        || !ref_node_refs.every(ref => typeof ref === 'string')))
      || (model_id !== undefined && (typeof model_id !== 'string' || !model_id.trim()))) return null;
  return { action: data.action, reason,
    ...(prompt !== undefined ? { prompt: prompt.trim() } : {}),
    ...(ref_node_refs !== undefined ? { ref_node_refs } : {}),
    ...(model_id !== undefined ? { model_id: model_id.trim() } : {}) };
}

export async function diagnoseQcFailureWithDirector({ asset, node, doc, referenceAssets = [], defect, fixHint,
  catalog = [], styleSkill = null, config, options, fetchImpl, signal }) {
  if (!config?.api_key || config.model === 'local-qwen') return null;
  const vision = MODELS.find(model => model.id === config.model)?.vision;
  const byId = new Map(doc.nodes.map(item => [item.id, item]));
  const refs = doc.edges.filter(edge => edge.targetId === node.id && !controlEdge(edge) && !audioTrackEdge(edge)
    && (edge.slotIndex !== undefined || edge.kind === 'reference' || edge.kind === 'derive' && edge.referenceAssetId))
    .sort((a, b) => (a.slotIndex ?? Infinity) - (b.slotIndex ?? Infinity))
    .map(edge => byId.get(edge.sourceId)?.refCode).filter(Boolean);
  const availableRefs = [];
  for (const item of doc.nodes) {
    if (item.id === node.id || item.agentRole === 'rejected' || item.pipelineHold || !item.refCode || !['image', 'stage3d'].includes(item.type)
        || (item.status && item.status !== 'completed') || (item.pipelineState && item.pipelineState !== 'completed')) continue;
    const output = nodeOutput(item);
    if (!output || (options?.assetExists && !options.assetExists(output, 'image'))) continue;
    availableRefs.push(`${item.refCode} | ${item.agentRole || item.type} | ${item.agentNote || ''}`);
    if (availableRefs.length === 24) break;
  }
  const models = catalog.filter(model => model.available && !model.hidden && ['image', 'edit'].includes(model.mode))
    .map(model => `${model.model_id} | ${model.mode}${model.capabilities?.reference_images ? ' | 多图参考' : ''}`);
  const text = [
    '你是画布导演老 D。目标分镜第二次质检未通过，请诊断并决定修复重抽或审片放行。',
    `目标节点：${node.refCode} | modelId: ${node.modelId || ''}`,
    `当前 prompt：${node.prompt || ''}`,
    `当前 ref_node_refs：${JSON.stringify(refs.length ? refs : referenceAssets.map(ref => ref.label).filter(Boolean))}`,
    `当前 agentNote：${node.agentNote || ''}`,
    `质检缺陷：${defect || '未过检'}\n质检修复建议：${fixHint || '无'}`,
    '画布可用参考（refCode | role | note）：', ...availableRefs,
    '可用图片模型（1 张参考走 edit，0 张或多张走 image）：', ...models,
    ...(styleSkill ? [
      `激活风格：${styleSkill.name || styleSkill.id} | 默认文生图 ${styleSkill.default_t2i_model || '未指定'} | 默认改图 ${styleSkill.default_edit_model || '未指定'} | 画质 ${styleSkill.default_quality || '未指定'}${styleSkill.disable_lora ? ' | 关闭 LoRA' : ''}`,
    ] : []),
    '若 qwen21_stock_edit 单图改图惯性太强、姿势难以改变，可补充场景参考或调整槽位，再按所选参考数量考虑 qwen21_stock_t2i 或目录中的合适模型。',
    '若提示词过难或矛盾，请重写完整 prompt，保留角色外貌、服饰和画风锚点，确保 @图1、@图2 等与新 ref_node_refs 的顺序严格对齐。',
    '若成图自然美观、没有结构畸形等硬伤，且只是质检过严，可以直接 approve。',
    ...(!vision ? ['当前只有文字诊断，请根据可确认的缺陷提供修复建议。'] : []),
    '只输出严格 JSON，reason 写 25 字内中文理由。repair 只填写需要修改的字段，清空参考用空数组：',
    '{"action":"repair","reason":"诊断理由","prompt":"完整新提示词","ref_node_refs":["I01","I02"],"model_id":"qwen21_stock_t2i"}',
    '或 {"action":"approve","reason":"放行理由"}。',
  ].join('\n');
  const content = vision ? [
    { type: 'text', text }, { type: 'text', text: '当前待审成图：' }, await previewPart(asset, options),
    ...await referencePreviewParts(referenceAssets, options),
  ] : text;
  const result = await complete({ ...config, reasoning_effort: 'none' },
    [{ role: 'user', content }], { ...options, fetchImpl, signal, timeout: 35000 });
  return parseDiagnosis(result?.content);
}

export function buildQcRetryPrompt(node, fixHint) {
  const base = String(node.qcBasePrompt ?? node.prompt ?? '').trim();
  const hint = String(fixHint ?? '').trim().replace(/^[，。、,.;；:\s]+|[，。、,.;；:\s]+$/g, '');
  if (!hint || base.includes(hint)) return { base, prompt: base };
  const sep = /[。！？.!?]$/.test(base) ? '' : '，';
  return { base, prompt: `${base}${sep}画面务必保持结构准确干净：${hint}。` };
}
