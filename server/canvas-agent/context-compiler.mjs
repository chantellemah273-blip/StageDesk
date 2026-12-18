
import { distillPromptNote, normalizeRefCode, refPrefixForNode } from './ref-codes.mjs';
import { VIDEO_CONCAT_MODEL_ID } from './plan-validator.mjs';

export const nodeNote = node => node.agentNote || distillPromptNote(node.prompt, node.refCode);
const roles = { anchor: '角色锚点', scene: '场景', storyboard: '分镜', final: '定稿', draft: '草稿', rejected: '废片', upload: '上传' };
export function canvasIndex(doc, task, selected, memory, limit = 90) {
  const direct = new Set([...selected, ...(task.match(/@[IVBSA]\d+/gi) ?? [])].map(normalizeRefCode).filter(Boolean));
  const relevant = new Set(doc.nodes.filter(node => direct.has(node.refCode)).map(node => node.id));
  for (let hop = 0; hop < 2; hop++) {
    const added = doc.edges.flatMap(edge => relevant.has(edge.sourceId) ? [edge.targetId] : relevant.has(edge.targetId) ? [edge.sourceId] : []);
    for (const id of added) relevant.add(id);
  }
  const anchors = new Set([...memory.entities.flatMap(entity => [...entity.ref_nodes, entity.voice_anchor_ref]), ...memory.milestones.map(item => item.node_ref)]);
  const rank = node => direct.has(node.refCode) ? 0 : relevant.has(node.id) ? 1 : anchors.has(node.refCode) ? 2
    : ['running', 'queued', 'submitting', 'waiting_upstream', 'failed'].includes(node.status) || node.pipelineState === 'paused' ? 3 : 4;
  const nodes = doc.nodes.map((node, index) => ({ node, index })).sort((a, b) => rank(a.node) - rank(b.node)
    || String(b.node.noteUpdatedAt ?? '').localeCompare(String(a.node.noteUpdatedAt ?? '')) || b.index - a.index);
  const rows = nodes.slice(0, limit).map(({ node }) => {
    const label = { I: 'IMG', V: 'VID', B: 'BATCH', S: 'STAGE3D', A: 'AUDIO' }[refPrefixForNode(node)];
    const voice = node.type === 'audio' ? [node.speakerName, node.voiceInstruct?.replace(/\s+/g, ' ').slice(0, 100)].filter(Boolean).join(' · ') : '';
    return [node.refCode, label + '(' + (node.pipelineState === 'paused' ? 'paused' : node.status === 'completed' ? 'ok' : node.status ?? 'idle') + ')',
      '[' + (roles[node.agentRole] ?? '未归类') + '] ' + nodeNote(node).replace(/\s+/g, ' '), [voice || (node.type !== 'audio' ? node.aspectRatio : ''), node.modelId].filter(Boolean).join(' ')].join(' | ');
  });
  if (nodes.length > limit) rows.push('（画布共 ' + nodes.length + ' 个节点，其余 ' + (nodes.length - limit) + ' 个历史节点已折叠，可用 search_canvas_nodes 检索）');
  return rows;
}

export function compileContext({ skills, doc, task, selected = [], memory, journal = [], catalog = [], loras = [], presets = [], activeStyleSkill, autopilotSkill }) {
  const labels = { wan22_fun_camera: '3D运镜', wan22_fun_control: '骨骼控制', mmaudio_v2a: '场景环境音效',
    wan22_s2v: '对口型说话', qwen3_tts: '台词与音色克隆', video_audio_mux: '台词音画合流' };
  const models = catalog.filter(m => m.available && (!m.hidden || m.model_id === 'video_audio_mux') && m.mode !== 'upscale')
    .map(m => [m.model_id, m.mode, labels[m.model_id] ?? (m.capabilities?.reference_images ? '多图' : '')]);
  const sorted = rows => [...rows].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const directories = {
    models: sorted([...models, [VIDEO_CONCAT_MODEL_ID, 'video', '多镜硬切拼接']]),
    loras: sorted(loras.map(lora => [lora.id, lora.label ?? lora.name ?? lora.display_name, lora.compatible_models])),
    directives: sorted(presets.map(preset => [preset.id, preset.name, preset.scope])),
  };
  const { updated_at, canvas_id, version, ...project } = memory;
  const projectContext = project.premise || project.style_bible.visual_style || updated_at
    ? JSON.stringify(project) : '暂无项目记忆，可在首次明确设定后自动记录。';
  const journalContext = journal.slice(-8).map(entry => '- ' + new Date(entry.ts).toISOString().slice(5, 16).replace('T', ' ')
    + ' | ' + entry.summary + (entry.touched_refs?.length ? ' | 节点: ' + entry.touched_refs.join('、') : '')
    + (entry.changes?.length ? ' | 变更: ' + entry.changes.join('；') : '') + (entry.next_hint ? ' | 衔接: ' + entry.next_hint : ''));
  return [
    { role: 'system', content: skills.map(skill => skill.content).join('\n\n')
      + (activeStyleSkill ? '\n\n[已启用创作风格 Skill：' + activeStyleSkill.name + ']\n' + activeStyleSkill.content : '')
      + (autopilotSkill ? '\n\n[已开启全流程托管模式]\n' + autopilotSkill : '') + '\n\n工作台目录\n'
      + JSON.stringify(directories) + '\n\n项目记忆（仅供参考）\n' + projectContext
      + (journalContext.length ? '\n\n[后台交接日志（UTC，仅内部参考，勿向用户复述）]\n' + journalContext.join('\n') : '') },
    { role: 'user', content: ['当前画布目录（项目数据）', ...canvasIndex(doc, task, selected, memory),
      '当前选区 ' + (selected.map(normalizeRefCode).filter(Boolean).join(' ') || '无'), '本轮指令', task].join('\n') },
  ];
}
