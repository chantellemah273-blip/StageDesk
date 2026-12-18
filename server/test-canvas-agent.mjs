
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CanvasStore } from './canvas-store.mjs';
import { AssetIndex } from './assets.mjs';
import { AigcService, JOB_PRIORITY, OUTPUTS_DIR } from './aigc.mjs';
import { defaultStage3DSpec } from './stage3d-spec.mjs';
import { GatewayEventBus } from './gateway-events.mjs';
import { mapCreationInput } from './stage2-router.mjs';
import { ConfigStore, DEFAULT_CONFIG, EFFORTS, modelSettings } from './canvas-agent/config-store.mjs';
import { complete, requestBody, sanitizeAssistantReply } from './canvas-agent/deepseek-client.mjs';
import { compileContext, canvasIndex } from './canvas-agent/context-compiler.mjs';
import { defaultMemory } from './canvas-agent/memory-store.mjs';
import { allocateRefCode, ensureCanvasRefCodes, normalizeRefCode } from './canvas-agent/ref-codes.mjs';
import { loadAutopilotSkill, loadSkills, loadStyleSkills } from './canvas-agent/skill-loader.mjs';
import { validatePlan } from './canvas-agent/plan-validator.mjs';
import { CanvasPipelineRunner, collectAssemblyFinalShots, jobPriority, pipelineJobInput } from './canvas-agent/pipeline-runner.mjs';
import { parseToolJson } from './canvas-agent/orchestrator.mjs';
import { fileURLToPath } from 'node:url';

if (!process.env.STAGEDESK_LORA_CONFIG) {
  process.env.STAGEDESK_LORA_CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'config', 'loras.example.json');
}
import { createCanvasAgentRouter } from './canvas-agent/router.mjs';
import { diagnoseQcFailureWithDirector, inspectGeneratedImage } from './canvas-agent/vision-qc.mjs';

const note = '银发女主穿着黑金机能外套立于雾中港口';
const catalog = [
  { model_id: 'qwen21_stock_t2i', mode: 'image', available: true, capabilities: { reference_images: true } },
  { model_id: 'qwen21_stock_edit', mode: 'edit', available: true },
  { model_id: 'minimax_h3_standard', mode: 'video', available: true },
];
const styleId = 'creamy-cn-aesthetic';
const stockCatalog = [...catalog,
  { model_id: 'qwen21_stock_t2i', mode: 'image', available: true, capabilities: { reference_images: true } },
  { model_id: 'qwen21_stock_edit', mode: 'edit', available: true },
];
const action = (temp_ref, mode, ref_node_refs = [], extra = {}) => ({ type: 'create_node', temp_ref, mode, ref_node_refs,
  prompt: ref_node_refs.length ? '@图1 港口中的人物与远去的灯' : '港口中的人物', agent_note: note, ...extra });
const node = (id, values = {}) => ({ id, x: 70, y: 100, type: 'image', modelId: catalog[0].model_id, prompt: note,
  batchAssetIds: [], aspectRatio: '16:9', resolution: '480p', duration: 5, count: 1, fast: false, ...values });
const doc = (nodes = [], edges = [], id = 'canvas-a') => ({ id, title: '港口', updated_at: '2026-01-01', viewport: { x: 1, y: 1, zoom: 1 }, nodes, edges });
async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-director-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
const modelResponse = message => Response.json({ choices: [{ message }] });
const planCall = (actions, journal_entry, reply = '<think>INTERNAL_MARKER</think>请确认这些节点。') => modelResponse({ reasoning_content: 'PRIVATE_REASONING', tool_calls: [
  { id: 'call-1', type: 'function', function: { name: 'emit_canvas_plan', arguments: JSON.stringify({ reply, actions, journal_entry }) } },
] });

test('permanent ref allocation and row-order migration preserve deleted counters and canonical input', async t => {
  const store = new CanvasStore(await directory(t));
  const legacy = doc([node('second', { x: 200 }), node('first', { x: 5, y: 85 }), node('video', { type: 'video' }),
    node('batch', { type: 'batch_hub' }), node('existing', { refCode: 'I99' })]);
  const migrated = ensureCanvasRefCodes(legacy);
  assert.deepEqual(migrated.nodes.map(n => n.refCode), ['I101', 'I100', 'V01', 'B01', 'I99']);
  assert.deepEqual(ensureCanvasRefCodes(migrated), migrated);
  assert.deepEqual(['@i3', 'I03', 'i003', 'v1', 'B2', '@图2', 'I0'].map(normalizeRefCode),
    ['I03', 'I03', 'I03', 'V01', 'B02', null, null]);
  assert.equal(allocateRefCode({ I: 101, B: 1, V: 1 }, 'I').refCode, 'I102');
  const first = await store.save(legacy.id, migrated);
  const next = await store.patch(legacy.id, d => ({ ...d, nodes: [...d.nodes.filter(n => n.id !== 'second'), node('new', { refCode: 'I101' })] }));
  assert.equal(next.nodes.at(-1).refCode, 'I102');
  await assert.rejects(store.save(legacy.id, first, undefined, { optimistic: true }), { code: 'CANVAS_REVISION_CONFLICT' });
  await Promise.all(Array.from({ length: 6 }, () => store.patch(legacy.id, d => ({ ...d, viewport: { ...d.viewport, x: d.viewport.x + 1 } }))));
  assert.equal((await store.load(legacy.id)).viewport.x, 7);
});

test('memory is isolated, preserves locked entities, removes dangling refs and follows deletion', async t => {
  const store = new CanvasStore(await directory(t));
  await store.save('canvas-a', doc([node('a'), node('b')]));
  await store.save('canvas-b', doc([node('b')]));
  const entity = { id: 'ent_l', kind: 'character', name: '林雾', anchors: '银发', ref_nodes: ['@i1', 'i2'], locked: true };
  await store.memory.applyPatch('canvas-a', { entities: [entity], milestones: [{ node_ref: 'i1', label: '定妆' }] }, { byAgent: false });
  const attempted = await store.memory.applyPatch('canvas-a', { entities: [{ id: 'ent_l', anchors: '短发', locked: false }] });
  assert.deepEqual(attempted.skippedLocked, ['ent_l']);
  assert.equal(attempted.memory.entities[0].anchors, '银发');
  assert.deepEqual(await store.memory.read('canvas-b'), defaultMemory('canvas-b'));
  const entities = Array.from({ length: 35 }, (_, i) => ({ ...entity, id: 'ent_' + i, anchors: 'a'.repeat(2500), locked: false }));
  await assert.rejects(store.memory.applyPatch('canvas-a', { entities }, { byAgent: false }), { code: 'MEMORY_TOO_LARGE' });
  await assert.rejects(store.memory.applyPatch('canvas-a', { director_notes: ['超'.repeat(1001)] }, { byAgent: false }), { code: 'INVALID_MEMORY' });
  await store.patch('canvas-a', d => ({ ...d, nodes: d.nodes.slice(1) }));
  const pruned = await store.memory.read('canvas-a');
  assert.deepEqual(pruned.entities[0].ref_nodes, ['I02']);
  assert.deepEqual(pruned.milestones, []);
  const file = store.memory.file('canvas-a');
  await store.delete('canvas-a');
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  assert.equal((await store.list()).length, 1);
});

test('bounded context groups spoken, selected, neighboring, anchored and active nodes before history', async () => {
  const nodes = Array.from({ length: 300 }, (_, i) => node('n-' + (i + 1), { y: i * 80 }));
  nodes[5].status = 'failed';
  const source = ensureCanvasRefCodes(doc(nodes, [{ id: 'x', sourceId: 'n-2', targetId: 'n-3', kind: 'reference' },
    { id: 'y', sourceId: 'n-3', targetId: 'n-4', kind: 'reference' }]));
  const memory = { ...defaultMemory(source.id), updated_at: 'now', milestones: [{ node_ref: 'I05', label: '定稿' }] };
  const base = { skills: await loadSkills(), doc: source, selected: ['I02'], memory, catalog };
  const messages = compileContext({ ...base, task: '处理 @I1' });
  assert.equal(base.skills.length, 5);
  assert.equal(messages[0].content, compileContext({ ...base, task: '处理 @I300', history: [{ content: 'Previous secret' }] })[0].content);
  assert.equal(messages.length, 2);
  const lines = canvasIndex(source, '@i1', ['I02'], memory);
  assert.equal(lines.filter(line => /^I\d+ \|/.test(line)).length, 90);
  assert.deepEqual(new Set(lines.slice(0, 2).map(row => row.split(' | ')[0])), new Set(['I01', 'I02']));
  for (const code of ['I03', 'I04', 'I05', 'I06']) assert.ok(lines.slice(2, 7).some(row => row.startsWith(code + ' |')));
  assert.match(lines.at(-1), /210/);
  assert.ok(!messages[1].content.includes('Previous secret'));
});

test('journal appends atomically, retains 20 bounded entries and follows canvas deletion', async t => {
  const store = new CanvasStore(await directory(t));
  const nodes = Array.from({ length: 14 }, (_, i) => node('journal-' + i, { x: i * 100 }));
  await store.save('canvas-a', doc(nodes));
  await store.save('canvas-b', doc());
  assert.deepEqual(await store.journal.recent('canvas-b'), []);
  await assert.rejects(store.journal.append('canvas-a', { summary: ' \n ' }), { code: 'INVALID_JOURNAL_ENTRY' });
  await Promise.all(Array.from({ length: 24 }, (_, i) => store.journal.append('canvas-a', { summary: '第' + i + '项交接' })));
  await store.journal.append('canvas-a', {
    summary: '  等待 @i001，预留 T55  \n' + '🌊'.repeat(150),
    changes: Array.from({ length: 6 }, () => '海'.repeat(65)),
    touched_refs: ['T1', 'I99', '@i001', 'I1', ...nodes.map((_, i) => 'i' + (i + 1))],
    next_hint: '雨'.repeat(100),
  });
  const json = JSON.parse(await fs.readFile(store.journal.file('canvas-a'), 'utf8'));
  assert.equal(json.version, 1);
  assert.equal(json.canvas_id, 'canvas-a');
  assert.equal(json.entries.length, 20);
  assert.equal(json.entries[0].summary, '第5项交接');
  const last = json.entries.at(-1);
  assert.match(last.id, /^j_/);
  assert.equal(last.ts, json.updated_at);
  assert.equal(Array.from(last.summary).length, 140);
  assert.match(last.summary, /^等待 I01，预留 相关节点 /);
  assert.deepEqual(last.changes.map(change => change.length), [60, 60, 60, 60]);
  assert.deepEqual(last.touched_refs, Array.from({ length: 12 }, (_, i) => 'I' + String(i + 1).padStart(2, '0')));
  assert.equal(last.next_hint.length, 80);
  assert.equal((await store.journal.recent('canvas-a', 8)).length, 8);
  assert.equal((await store.list()).length, 2);
  await store.delete('canvas-a');
  await assert.rejects(fs.access(store.journal.file('canvas-a')), { code: 'ENOENT' });
  await assert.rejects(store.journal.append('canvas-a', { summary: '不能复活' }), { code: 'CANVAS_DELETED' });
});

test('compiler keeps its static prefix and exposes only the eight newest journal rows to the agent', async () => {
  const skills = await loadSkills();
  const source = doc();
  const base = { skills, doc: source, task: '安排远航', memory: defaultMemory(source.id), catalog };
  const journal = Array.from({ length: 11 }, (_, i) => ({ ts: '2026-12-01T17:50:00.000Z', summary: '内部进度[' + i + ']',
    changes: ['冷调'], touched_refs: ['I01'], next_hint: '补水面反光' }));
  const without = compileContext(base);
  const withJournal = compileContext({ ...base, journal });
  assert.ok(withJournal[0].content.startsWith(without[0].content + '\n\n'));
  assert.match(withJournal[0].content, /12-01 17:50 \| 内部进度\[3\] \| 节点: I01 \| 变更: 冷调 \| 衔接: 补水面反光/);
  assert.equal((withJournal[0].content.match(/内部进度\[/g) || []).length, 8);
  assert.doesNotMatch(withJournal[0].content, /内部进度\[[012]\]/);
  assert.equal(withJournal[1].content, without[1].content);
});

test('DeepSeek request bands, user-only image content and private reply cleanup are exact', async () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,eA==' } };
  for (const effort of EFFORTS) {
    const config = { ...DEFAULT_CONFIG, api_key: 'test-only-string', reasoning_effort: effort };
    const messages = [{ role: 'system', content: 'text' }, { role: 'user', content: [image] }];
    await complete(config, messages, { fetchImpl: async (url, init) => {
      assert.match(url, /\/chat\/completions$/);
      const body = JSON.parse(init.body);
      assert.equal(body.reasoning_effort, effort);
      assert.deepEqual(body.thinking, { type: effort === 'none' ? 'disabled' : 'enabled' });
      assert.equal(body.temperature, effort === 'none' ? .3 : undefined);
      assert.ok(!('presence_penalty' in body) && !('frequency_penalty' in body));
      assert.equal(body.messages[1].role, 'user');
      return modelResponse({ content: '检查完成。', reasoning_content: 'private' });
    } });
  }
  assert.throws(() => requestBody(DEFAULT_CONFIG, [{ role: 'system', content: [image] }]), { code: 'INVALID_VISION_MESSAGE' });
  const local = { ...DEFAULT_CONFIG, model: 'local-qwen', qwen_model: 'qwen3.6' };
  assert.throws(() => requestBody(local, [{ role: 'user', content: [image] }]), { code: 'INVALID_VISION_MESSAGE' });
  const body = requestBody(local, [{ role: 'user', content: '检查文本' }]);
  assert.equal(body.model, 'qwen3.6');
  assert.equal(body.temperature, .3);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(body.reasoning_effort, undefined);
  const ticks = String.fromCharCode(96).repeat(3);
  assert.equal(sanitizeAssistantReply('<think>隐秘</think>已完成。' + ticks + 'json\n{"tool_calls":[]}' + ticks), '已完成。');
  assert.equal(sanitizeAssistantReply('已编排。<think>未闭合'), '已编排。');
  assert.equal(sanitizeAssistantReply('已生成。第二句。第三句。第四句。'), '已生成。第二句。第三句。');
  await assert.rejects(complete(DEFAULT_CONFIG, []), { code: 'NO_API_KEY' });
  await assert.rejects(complete({ ...DEFAULT_CONFIG, api_key: 'fixture-key' }, [], { fetchImpl: async () => new Response('', { status: 429 }) }), { code: 'DIRECTOR_RATE_LIMIT' });
});

test('config loads a retired model as Flash and exposes only current presets', async t => {
  const file = path.join(await directory(t), 'config.json');
  const store = new ConfigStore(file, {});
  await fs.writeFile(file, '\uFEFF' + JSON.stringify({ model: 'deepseek-v4-pro', reasoning_effort: 'max', auto_execute: false }));
  const config = await store.publicConfig();
  assert.equal(config.model, 'deepseek-flash');
  assert.equal(config.reasoning_effort, 'max');
  assert.equal(config.auto_execute, false);
  assert.deepEqual(config.models.map(({ id, vision, efforts }) => [id, vision, efforts]), [
    ['deepseek-flash', true, EFFORTS], ['local-qwen', false, ['none']],
  ]);
  await assert.rejects(store.update({ model: 'deepseek-v4-pro' }), { code: 'INVALID_DIRECTOR_SETTINGS' });
  assert.equal((await store.publicConfig()).model, 'deepseek-flash');
  const local = await store.update({ model: 'local-qwen' });
  assert.equal(local.model, 'local-qwen');
  assert.equal(local.reasoning_effort, 'none');
});

test('style Skill loader parses the bundled frontmatter and rescans for new files', async t => {
  const styles = await loadStyleSkills();
  const { content, ...metadata } = styles.find(item => item.id === styleId);
  assert.deepEqual(metadata, {
    id: styleId, name: '奶油国漫', summary: '20步厚涂 · 东方清冷治愈审美',
    default_t2i_model: 'qwen21_stock_t2i', default_edit_model: 'qwen21_stock_edit', default_quality: 'hd', disable_lora: true,
  });
  assert.match(content, /^# 风格 Skill：奶油国漫/);
  assert.match(content, /有起承转合与肢体惯性的连贯表演动作/);
  assert.doesNotMatch(content, /低幅度优雅动作/);
  assert.equal((await loadSkills()).length, 5);
  const root = await directory(t);
  const add = async id => fs.writeFile(path.join(root, id + '.md'), '---\nid: ' + id + '\nname: 风格\nsummary: 热扩展\n---\n# 正文\n');
  assert.deepEqual(await loadStyleSkills(root), []);
  await add('z-style');
  assert.deepEqual((await loadStyleSkills(root)).map(item => item.id), ['z-style']);
  await add('a-style');
  assert.deepEqual((await loadStyleSkills(root)).map(item => item.id), ['a-style', 'z-style']);
});

test('config persists style selection, supports dispatch overrides and falls back for missing saved styles', async t => {
  const file = path.join(await directory(t), 'config.json');
  const store = new ConfigStore(file, {});
  assert.equal((await store.read()).active_style_skill, null);
  const config = await store.update({ active_style_skill: styleId });
  const styles = await loadStyleSkills();
  assert.equal(config.active_style_skill, styleId);
  assert.deepEqual(config.style_skills.find(item => item.id === styleId), {
    id: styleId, name: '奶油国漫', summary: '20步厚涂 · 东方清冷治愈审美',
  });
  const saved = new ConfigStore(file, {});
  const stored = await saved.read();
  assert.equal(stored.active_style_skill, styleId);
  assert.equal(modelSettings(stored, { active_style_skill: null }, styles).active_style_skill, null);
  assert.equal(modelSettings({ ...stored, active_style_skill: null }, { active_style_skill: styleId }, styles).active_style_skill, styleId);
  assert.equal((await saved.read()).active_style_skill, styleId);
  await assert.rejects(saved.update({ active_style_skill: 'retired-style' }), { code: 'INVALID_STYLE_SKILL' });
  assert.equal((await saved.update({ active_style_skill: ' ' })).active_style_skill, null);
  await fs.writeFile(file, JSON.stringify({ active_style_skill: 'retired-style' }));
  assert.equal((await saved.read()).active_style_skill, null);
  assert.equal((await saved.publicConfig()).active_style_skill, null);
});

test('context appends creamy style content while preserving the core prefix and task', async () => {
  const skills = await loadSkills();
  const activeStyleSkill = (await loadStyleSkills()).find(item => item.id === styleId);
  const base = { skills, doc: doc(), task: '画晨光定妆照', memory: defaultMemory('canvas-a') };
  const plain = compileContext(base);
  const styled = compileContext({ ...base, activeStyleSkill });
  const prefix = skills.map(skill => skill.content).join('\n\n');
  assert.ok(plain[0].content.startsWith(prefix + '\n\n工作台目录'));
  assert.ok(styled[0].content.startsWith(prefix + '\n\n[已启用创作风格 Skill：奶油国漫]\n' + activeStyleSkill.content));
  assert.equal(styled[0].content.slice(styled[0].content.indexOf('\n\n工作台目录')), plain[0].content.slice(prefix.length));
  assert.equal(styled[1].content, plain[1].content);
});

test('creamy style defaults new image nodes to Stock HD without LoRA and preserves explicit settings', async () => {
  const styleSkill = (await loadStyleSkills()).find(item => item.id === styleId);
  const lora = { id: 'ink_wash_style_example', strength: 0.8 };
  const source = doc([node('one'), node('two')]);
  const memory = defaultMemory(source.id);
  memory.style_bible.default_image_model = 'qwen21_stock_t2i';
  memory.style_bible.default_loras = [lora];
  const plan = validatePlan({ actions: [
    action('T1', 'image'),
    action('T2', 'image', ['I01']),
    action('T3', 'image', ['I01', 'I02']),
    action('T4', 'image', [], { model_id: memory.style_bible.default_image_model, quality: 'fast', loras: [lora] }),
    action('T5', 'video'),
  ] }, source, { catalog: stockCatalog, memory, styleSkill });
  const [image, edit, multi, custom, video] = plan.doc.nodes.slice(2);
  assert.deepEqual([image.modelId, edit.modelId, multi.modelId], ['qwen21_stock_t2i', 'qwen21_stock_edit', 'qwen21_stock_t2i']);
  for (const created of [image, edit, multi]) {
    assert.equal(created.quality, 'hd');
    assert.equal(created.loraDisabled, true);
    assert.deepEqual(created.loras, []);
  }
  assert.equal(custom.modelId, memory.style_bible.default_image_model);
  assert.equal(custom.quality, 'fast');
  assert.equal(custom.loraDisabled, false);
  assert.equal(custom.loras[0].id, lora.id);
  assert.equal(video.modelId, 'minimax_h3_standard');
  assert.equal(video.quality, undefined);
});

test('director prefers ready Fun Control and Cinema when no usable model is explicitly selected', () => {
  const cinema = { model_id: 'wan22_cinema_i2v', mode: 'video', available: true };
  const baseCatalog = catalog.filter(model => model.mode !== 'video');
  const source = doc([node('frame', { assetId: 'first-frame', status: 'completed' })]);
  const choose = (refs, model, autopilot, readiness = cinema) => validatePlan({
    actions: [action('T1', 'video', refs, model === undefined ? {} : { model_id: model })],
  }, source, { catalog: [...baseCatalog, readiness], autopilot }).doc.nodes.find(n => n.refCode === 'V01');
  const corrected = choose(['I01'], undefined, true);
  const { tool, input } = pipelineJobInput(source, corrected);
  const mapped = mapCreationInput(tool, input);
  assert.deepEqual([corrected.modelId, mapped.model_id, mapped.asset_id, mapped.steps],
    [cinema.model_id, cinema.model_id, 'first-frame', 12]);
  assert.equal(choose(['I01'], undefined, true).modelId, cinema.model_id);
  assert.equal(choose(['I01'], undefined, false).modelId, cinema.model_id);
  assert.equal(choose(['I01'], cinema.model_id, true).modelId, cinema.model_id);
  const noVideo = { ...cinema, available: false };
  assert.throws(() => choose(['I01'], undefined, true, noVideo), { code: 'INVALID_CANVAS_PLAN' });
  assert.throws(() => choose([], undefined, true), { code: 'INVALID_CANVAS_PLAN' });
  const pendingPlan = validatePlan({ actions: [action('T1', 'image'), action('T2', 'video', ['T1'])] },
    doc(), { catalog: [...baseCatalog, cinema], autopilot: true });
  assert.equal(pendingPlan.doc.nodes.find(n => n.refCode === 'V01').modelId, cinema.model_id);
  const control = { model_id: 'wan22_fun_control', mode: 'video', available: true };
  const withControl = doc([...source.nodes, node('motion', { type: 'video', assetId: 'motion-guide' })]);
  const controlled = validatePlan({ actions: [action('T1', 'video', ['I01'], { control_node_ref: 'V01' })] },
    withControl, { catalog: [...baseCatalog, cinema, control], autopilot: true }).doc.nodes.find(n => n.refCode === 'V02');
  assert.equal(controlled.modelId, control.model_id);
  assert.equal(controlled.controlVideoAssetId, 'motion-guide');
  const explicit = validatePlan({ actions: [action('T1', 'video', ['I01'], { model_id: cinema.model_id, control_node_ref: 'V01' })] },
    withControl, { catalog: [...baseCatalog, cinema, control] }).doc.nodes.at(-1);
  assert.equal(explicit.modelId, cinema.model_id);
});
test('create and update ignore blank optional audio and control node references', () => {
  const blankRefs = { audio_node_ref: '', control_node_ref: '  ' };
  const create = action('T1', 'video', [], { ...blankRefs, auto_run: false });
  const update = { type: 'update_node', ref: 'T1', prompt: '海风吹动衣袖', ...blankRefs };
  const plan = validatePlan({ actions: [create, update] }, doc(), { catalog });
  assert.equal(plan.doc.nodes.length, 1);
  assert.equal(plan.doc.nodes[0].prompt, update.prompt);
  assert.deepEqual(plan.doc.edges, []);
  assert.equal(create.audio_node_ref, '');
  assert.equal(update.control_node_ref, '  ');
  const images = validatePlan({ actions: [action('T2', 'image', [], { audio_node_ref: '  ', control_node_ref: '' })] }, plan.doc, { catalog });
  assert.equal(images.doc.nodes.at(-1).type, 'image');
});

test('invalid references report the action number, target, field and value', () => {
  const first = action('T1', 'image', [], { auto_run: false });
  for (const [invalidAction, message] of [
    [action('T2', 'image', ['']), '动作 #2 (create_node T2) 的 ref_node_refs 引用了不存在的节点 ""'],
    [action('T2', 'image', ['T9']), '动作 #2 (create_node T2) 的 ref_node_refs 引用了不存在的节点 "T9"'],
    [action('T2', 'image', ['T1', 'T9']), '动作 #2 (create_node T2) 的 ref_node_refs 引用了不存在的节点 "T9"'],
    [{ type: 'update_node', ref: 'T1', ref_node_refs: ['T1', ''] }, '动作 #2 (update_node T1) 的 ref_node_refs 引用了不存在的节点 ""'],
    [action('T2', 'video', ['T1'], { audio_node_ref: 'A99' }), '动作 #2 (create_node T2) 的 audio_node_ref 引用了不存在的节点 "A99"'],
    [action('T2', 'video', ['T1'], { control_node_ref: 'S99' }), '动作 #2 (create_node T2) 的 control_node_ref 引用了不存在的节点 "S99"'],
    [{ type: 'arrange_nodes', refs: [''], anchor: 'below' }, '动作 #2 (arrange_nodes) 的 refs 引用了不存在的节点 ""'],
    [{ type: 'arrange_nodes', refs: ['T1'], anchor: 'below', anchor_refs: [''] }, '动作 #2 (arrange_nodes) 的 anchor_refs 引用了不存在的节点 ""'],
  ]) {
    assert.throws(() => validatePlan({ actions: [first, invalidAction] }, doc(), { catalog }), { code: 'INVALID_CANVAS_PLAN', message });
  }
});

test('hard validation blocks graph cycles, excess references, active deletion and large direct plans', () => {
  const source = ensureCanvasRefCodes(doc(Array.from({ length: 9 }, (_, i) => node('n' + i, { x: i * 80, assetId: 'a' + i, status: i === 8 ? 'running' : 'completed' }))));
  const check = (actions, options = {}) => validatePlan({ actions }, source, { catalog, ...options });
  assert.throws(() => check([action('T1', 'image', source.nodes.slice(0, 7).map(n => n.refCode))]), /最多 6 张/);
  assert.throws(() => check([action('T1', 'video', ['I1', 'I02'])]), /最多 1 张/);
  assert.throws(() => check([{ type: 'update_node', ref: 'I02', ref_node_refs: ['I01'] }, { type: 'update_node', ref: 'I01', ref_node_refs: ['i2'] }]), /环路/);
  const removed = check([{ type: 'delete_nodes', refs: ['i9'] }]);
  assert.equal(removed.doc.nodes.length, 9);
  assert.match(removed.warnings[0], /先取消/);
  const large = check([{ type: 'delete_nodes', refs: source.nodes.map(n => n.refCode) }]);
  assert.equal(large.stats.deleted, 8);
  assert.equal(large.requiresConfirmation, true);
  const batch = check([action('T1', 'batch', ['I1', 'I2', 'I3'], { count: 4, model_id: 'not-a-model' })]);
  assert.equal(batch.stats.gpuJobCount, 12);
  assert.equal(batch.requiresConfirmation, true);
  assert.equal(batch.doc.nodes.at(-1).modelId, catalog[1].model_id);
  assert.equal(check([action('T1', 'image')], { autoExecute: false }).requiresConfirmation, true);
  assert.throws(() => check(Array.from({ length: 14 }, (_, i) => action('T' + (i + 1), 'image', i ? ['T' + i] : []))), /12 层/);
});

test('image settings keep explicit quality and disabled LoRA, recover misplaced quality and trim notes', () => {
  const source = doc();
  const memory = defaultMemory(source.id);
  memory.style_bible.default_loras = [{ id: 'ink_wash_style_example', strength: 0.8 }];
  const shortNote = '人'.repeat(10), longNote = '🌧'.repeat(50);
  const validated = validatePlan({ actions: [
    action('T1', 'image', [], { quality: 'hd', resolution: 'fast', loras: [], agent_note: shortNote }),
    action('T2', 'image', [], { resolution: 'hd', agent_note: longNote }),
    action('T3', 'image', [], { resolution: '1080p' }),
    action('T4', 'image', [], { resolution: '720p' }),
  ] }, source, { catalog, memory });
  const [explicit, misplaced, ignored, videoOnly] = validated.doc.nodes;
  assert.deepEqual({ quality: explicit.quality, resolution: explicit.resolution, loras: explicit.loras, disabled: explicit.loraDisabled, note: explicit.agentNote },
    { quality: 'hd', resolution: '480p', loras: [], disabled: true, note: shortNote });
  assert.equal(misplaced.quality, 'hd');
  assert.equal(misplaced.resolution, '480p');
  assert.equal(misplaced.agentNote, '🌧'.repeat(40));
  assert.equal(misplaced.loras[0].id, memory.style_bible.default_loras[0].id);
  assert.equal(ignored.resolution, '480p');
  assert.equal(ignored.quality, undefined);
  assert.equal(videoOnly.resolution, '480p');
  assert.throws(() => validatePlan({ actions: [action('T1', 'video', [], { resolution: 'hd' })] }, source, { catalog }), /分辨率无效/);
  const rerun = validatePlan({ actions: [{ type: 'rerun_nodes', refs: ['I04'], quality: 'standard', loras: [] }] }, validated.doc, { catalog, memory });
  assert.equal(rerun.doc.nodes[3].quality, 'standard');
  assert.equal(rerun.doc.nodes[3].loraDisabled, true);
  assert.deepEqual(rerun.doc.nodes[3].loras, []);
  assert.deepEqual(pipelineJobInput(source, { ...explicit, loras: misplaced.loras }).input.loras, [], 'disabled LoRA wins even with a stale stored selection');
});

function assertGrid(nodes, columns, rows) {
  assert.equal(new Set(nodes.map(node => node.x)).size, columns);
  assert.equal(new Set(nodes.map(node => node.y)).size, rows);
  assert.equal(new Set(nodes.map(node => node.x + ',' + node.y)).size, nodes.length);
}

function assertNoOverlap(nodes) {
  for (const [i, first] of nodes.entries()) for (const second of nodes.slice(i + 1)) {
    assert.ok(Math.abs(first.x - second.x) >= 340 || Math.abs(first.y - second.y) >= 264,
      first.refCode + ' overlaps ' + second.refCode);
  }
}

test('one batch of ten standalone nodes gets a compact 5×2 grid and layout_group separates batches', () => {
  const source = doc([node('untouched', { x: 180, y: 230 })]);
  const actions = Array.from({ length: 10 }, (_, i) => action('T' + (i + 1), 'image', [], { auto_run: false }));
  const plan = validatePlan({ actions }, source, { catalog });
  const [existing, ...created] = plan.doc.nodes;
  assertGrid(created, 5, 2);
  assertNoOverlap(plan.doc.nodes);
  assert.deepEqual([existing.x, existing.y], [180, 230]);
  const grouped = validatePlan({ actions: actions.map((item, index) => ({ ...item, layout_group: index < 4 ? 'A' : 'B' })) }, source, { catalog });
  const groupA = grouped.doc.nodes.slice(1, 5), groupB = grouped.doc.nodes.slice(5);
  assertGrid(groupA, 2, 2);
  assertGrid(groupB, 3, 2);
  assert.ok(groupB[0].y >= groupA.at(-1).y + 264 + 140);
  assertNoOverlap(grouped.doc.nodes);
});

test('arrange_nodes moves running, queued and waiting nodes in place and preserves state, references and obstacles', () => {
  const active = Array.from({ length: 10 }, (_, i) => node('active-' + i, {
    refCode: 'I' + String(i + 1).padStart(2, '0'), x: 48 + i * 440, y: 90 + i * 25,
    status: ['running', 'queued', 'waiting_upstream'][i % 3], pipelineState: 'running',
    jobId: i % 3 !== 2 ? 'job-' + i : undefined, batchAssetIds: ['ref-1'],
  }));
  const outside = node('outside', { x: -800, y: -100 });
  const edge = { id: 'kept', sourceId: active[0].id, targetId: active[1].id, kind: 'reference', slotIndex: 0 };
  const plan = validatePlan({ actions: [{ type: 'arrange_nodes', refs: active.map(n => n.refCode) }] }, doc([...active, outside], [edge]));
  const moved = plan.doc.nodes.slice(0, 10);
  assertGrid(moved, 5, 2);
  assert.deepEqual([moved[0].x, moved[0].y], [48, 90]);
  for (const [i, { x, y, ...rest }] of moved.entries()) {
    const { x: beforeX, y: beforeY, ...was } = active[i];
    assert.deepEqual(rest, was);
  }
  assert.deepEqual(plan.doc.edges, [edge]);
  assert.deepEqual([plan.doc.nodes.at(-1).x, plan.doc.nodes.at(-1).y], [outside.x, outside.y]);
  assert.equal(plan.stats.arranged, 10);
  assert.equal(plan.stats.gpuJobCount, 0);
  assert.equal(plan.touched.length, 10);
  assertNoOverlap(plan.doc.nodes);
});

test('arrange_nodes aligns two 5×2 grids right_of or below using temporary refs and slides the full block past obstacles', () => {
  for (const anchor of ['right_of', 'below']) {
    const x = 110, y = 140, gap = 164;
    const groupA = Array.from({ length: 10 }, (_, i) => node('a-' + i, {
      refCode: 'I' + String(i + 1).padStart(2, '0'), x: x + i % 5 * 372, y: y + Math.floor(i / 5) * 312,
    }));
    const right = x + 4 * 372 + 340, bottom = y + 312 + 264;
    const obstacle = node('obstacle', anchor === 'right_of'
      ? { x: right + gap + 100, y: y + 277 } : { x: x + 700, y: bottom + gap + 70 });
    const newNodes = Array.from({ length: 10 }, (_, i) => action('T' + (i + 1), 'image', [], { auto_run: false }));
    const refs = newNodes.map(item => item.temp_ref);
    const anchorRefs = groupA.map(n => n.refCode);
    const operations = [{ type: 'arrange_nodes', refs: anchorRefs },
      { type: 'arrange_nodes', refs, layout: 'grid', columns: 5, anchor, anchor_refs: anchorRefs, group_gap: gap }];
    const plan = validatePlan({ actions: [...newNodes, ...operations] }, doc([...groupA, obstacle]), { catalog });
    const groupB = plan.doc.nodes.slice(11);
    assertGrid(plan.doc.nodes.slice(0, 10), 5, 2);
    assertGrid(groupB, 5, 2);
    if (anchor === 'right_of') {
      assert.equal(groupB[0].y, y);
      assert.ok(groupB[0].x >= obstacle.x + 340);
    } else {
      assert.equal(groupB[0].x, x);
      assert.ok(groupB[0].y >= obstacle.y + 264);
    }
    assert.deepEqual([plan.doc.nodes[10].x, plan.doc.nodes[10].y], [obstacle.x, obstacle.y]);
    assertNoOverlap(plan.doc.nodes);
    const withoutObstacle = validatePlan({ actions: [...newNodes, ...operations] }, doc(groupA), { catalog });
    const { x: left, y: top } = withoutObstacle.doc.nodes[10];
    assert.deepEqual([left, top], anchor === 'right_of' ? [right + gap, y] : [x, bottom + gap]);
  }
});

test('explicit row or column wins for its selected nodes while the remaining new nodes get a grid', () => {
  const source = doc([node('stay', { x: 100, y: 100 })]);
  const created = Array.from({ length: 7 }, (_, i) => action('T' + (i + 1), 'image', [], { auto_run: false }));
  for (const [layout, columns, rows] of [['row', 3, 1], ['column', 1, 3]]) {
    const actions = [...created, { type: 'arrange_nodes', refs: ['T1', 'T2', 'T3'], layout, columns: 8 }];
    const plan = validatePlan({ actions }, source, { catalog });
    assertGrid(plan.doc.nodes.slice(1, 4), columns, rows);
    assertGrid(plan.doc.nodes.slice(4), 2, 2);
    assertNoOverlap(plan.doc.nodes);
  }
  const organize = spec => validatePlan({ actions: [...created, { type: 'arrange_nodes', refs: ['T1'], ...spec }] }, source, { catalog });
  assert.throws(() => organize({ refs: [] }), /至少选择/);
  assert.throws(() => organize({ anchor: 'below', anchor_refs: ['T1'] }), /参考组不能包含/);
  assert.throws(() => organize({ columns: 9 }), /列数无效/);
  assert.throws(() => organize({ group_gap: 39 }), /组间距无效/);
});

test('video batches linked to first frames get compact grids with and without explicit autopilot rows', () => {
  const source = doc([node('first-frame', { assetId: 'frame' })]);
  for (const [count, columns, rows] of [[4, 2, 2], [5, 3, 2], [6, 3, 2], [7, 3, 3], [8, 3, 3], [9, 3, 3], [10, 5, 2]]) {
    const creates = Array.from({ length: count }, (_, i) => action('T' + (i + 1), 'video', ['I01']));
    const row = { type: 'arrange_nodes', refs: creates.map(item => item.temp_ref), layout: 'row',
      anchor: 'below', anchor_refs: ['I01'], columns: count };
    for (const actions of [creates, [...creates, row]]) {
      const plan = validatePlan({ actions }, source, { catalog, autopilot: true });
      const originals = plan.doc.nodes.slice(1, count + 1), upscales = plan.doc.nodes.slice(count + 1);
      assertGrid(originals, columns, rows);
      assert.equal(upscales.length, count);
      assert.ok(upscales.every(node => node.pipelineKind === 'video_upscale' && node.pipelineState === 'waiting_upstream'));
      assertNoOverlap(plan.doc.nodes);
      assert.ok(plan.doc.nodes[1].y > plan.doc.nodes[0].y);
      assert.equal(plan.doc.edges.length, 2 * count);
    }
    const manual = validatePlan({ actions: [...creates, row] }, source, { catalog });
    assertGrid(manual.doc.nodes.slice(1), count, 1);
  }
});

test('small batches and a single-shot autopilot chain use a compact grid even with singleton arrangements', () => {
  for (const [count, columns, rows] of [[2, 2, 1], [3, 2, 2], [4, 2, 2], [5, 3, 2], [6, 3, 2]]) {
    const actions = Array.from({ length: count }, (_, i) => action('T' + (i + 1), 'image'));
    for (const layout of [[], [{ type: 'arrange_nodes', refs: actions.map(item => item.temp_ref), layout: 'row' }]]) {
      assertGrid(validatePlan({ actions: [...actions, ...layout] }, doc(), { catalog, autopilot: true }).doc.nodes, columns, rows);
    }
  }
  const nodes = [action('T1', 'image'), action('T2', 'image', ['T1']), action('T3', 'video', ['T2'])];
  const arrangements = nodes.map(({ temp_ref }, i) => ({ type: 'arrange_nodes', refs: [temp_ref],
    ...(i ? { anchor: 'below', anchor_refs: [nodes[i - 1].temp_ref] } : {}) }));
  for (const actions of [nodes, [...nodes, ...arrangements]]) {
    const plan = validatePlan({ actions }, { ...doc(), refCounters: { I: 55, V: 7 } }, { catalog, autopilot: true, workspace: 'work-a' });
    const [asset, storyboard, raw, hd] = plan.doc.nodes;
    assert.deepEqual(plan.doc.nodes.map(n => n.refCode), ['I56', 'I57', 'V08', 'V09']);
    assert.deepEqual([storyboard.x, storyboard.y, raw.x, raw.y, hd.x, hd.y],
      [asset.x + 372, asset.y, asset.x, asset.y + 312, asset.x + 372, asset.y + 312]);
    assert.deepEqual([hd.pipelineKind, hd.pipelineState, hd.status, hd.upscaleState, hd.pipelineWorkspaceId],
      ['video_upscale', 'waiting_upstream', 'waiting_upstream', 'pending', 'work-a']);
    assert.deepEqual(plan.doc.edges.map(({ sourceId, targetId, referenceAssetId }) => [sourceId, targetId, referenceAssetId]),
      [[asset.id, storyboard.id, null], [storyboard.id, raw.id, null], [raw.id, hd.id, null]]);
    assert.ok(plan.touched.includes(hd.id));
    assert.equal(plan.stats.created, 4);
    assert.equal(plan.stats.gpuJobCount, 3);
    assert.deepEqual(plan.launches, [asset.id, storyboard.id, raw.id]);
  }
});

test('director memory patches truncate long fields and skip irreparable patches independently', () => {
  const longNote = '长'.repeat(999) + '😀' + '续';
  const source = doc();
  const patch = patch => ({ type: 'update_project_memory', patch });
  const plan = validatePlan({ actions: [action('T1', 'image'), patch({ premise: { bad: true } }), patch({
    director_notes: [null, ' ', longNote],
    milestones: [null, {}, { node_ref: '@T1', label: '拍'.repeat(300) }],
    entities: [false, { id: 'incomplete' }, { id: 'character-1', kind: 'character', name: '角'.repeat(300), anchors: '衣'.repeat(3000), ref_nodes: ['T1'] }],
  }), patch([])] }, source, { catalog, memory: defaultMemory(source.id) });
  assert.deepEqual(plan.warnings, Array(2).fill('已忽略一条格式不规范的项目记忆更新'));
  assert.equal(plan.doc.nodes[0].refCode, 'I01');
  assert.deepEqual(plan.memory.director_notes, ['长'.repeat(999)]);
  assert.deepEqual(plan.memory.milestones, [{ node_ref: 'I01', label: '拍'.repeat(200) }]);
  assert.deepEqual(plan.memory.entities[0].ref_nodes, ['I01']);
  assert.equal(plan.memory.entities[0].name.length, 200);
  assert.equal(plan.memory.entities[0].anchors.length, 2500);
  assert.deepEqual(plan.previews.map(item => item.index), [0, 2]);
});

async function fixture(t) {
  const root = await directory(t), managed = path.join(root, 'outputs');
  await fs.mkdir(managed);
  const canvasStore = new CanvasStore(path.join(root, 'canvases'));
  const dbFile = path.join(root, 'assets.sqlite');
  const openIndex = () => {
    const index = new AssetIndex(dbFile, [managed]);
    // These files are isolated fixtures outside the production asset root.
    index.approved = async file => {
      const resolved = await fs.realpath(file);
      assert.equal(path.dirname(resolved), managed);
      return resolved;
    };
    return index;
  };
  const seed = openIndex(); seed.close();
  const events = new GatewayEventBus();
  const jobs = new Map(), submitted = [], frames = [];
  const asset = async (id, type = 'image', source = 'generated') => {
    const file = path.join(managed, id + ({ image: '.png', audio: '.wav', video: '.mp4' }[type] ?? '.png'));
    await fs.writeFile(file, 'fixture');
    const stat = await fs.stat(file), index = openIndex();
    try {
      index.db.prepare('INSERT INTO assets(asset_id,path,path_key,name,type,source,source_scope,created_at,bytes,mtime) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, file, file.toLowerCase(), id, type, source, 'work', new Date().toISOString(), stat.size, stat.mtimeMs);
    } finally { index.close(); }
    return file;
  };
  const aigcSvc = {
    models: async () => ({ catalog }),
    call: async (tool, request) => {
      const job_id = 'job-' + (jobs.size + 1);
      const job = { job_id, tool, request, status: 'queued' };
      jobs.set(job_id, job); submitted.push(job); return job;
    },
    load: async id => jobs.get(id),
    cancel: async id => { const job = jobs.get(id); job.status = 'cancelled'; return job; },
    activeGpuRows: () => [...jobs.values()].filter(job => ['queued', 'running'].includes(job.status)),
  };
  const completeJob = async (number, status, output, type, { notify = true } = {}) => {
    if (output) await asset(output, type);
    const job_id = 'job-' + number;
    const job = jobs.get(job_id);
    job.status = status; job.output_asset_ids = output ? [output] : [];
    if (notify) events.publish('job.' + status, { job_id });
    return job;
  };
  const awaitCanvas = async predicate => {
    for (let i = 0; i < 80; i++) {
      const canvas = await canvasStore.load('canvas-a');
      if (predicate(canvas)) return canvas;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw new Error('Canvas state timeout');
  };
  const projectAssetOptions = { managedRoots: [managed], backupRoot: path.join(root, 'backups'), posterRoot: path.join(root, 'posters') };
  return { root, managed, dbFile, canvasStore, openIndex, events, aigcSvc, jobs, submitted, frames, asset, completeJob, awaitCanvas, mapInput: mapCreationInput, projectAssetOptions };
}

test('Nomos video output persists 2× and 4× source dimensions and asset lineage', async t => {
  const f = await fixture(t);
  await f.asset('portrait', 'video');
  const index = f.openIndex();
  try {
    index.db.prepare('UPDATE assets SET width=480, height=864 WHERE asset_id=?').run('portrait');
  } finally { index.close(); }
  const outputRoot = path.join(f.managed, 'AgentGateway');
  await fs.mkdir(outputRoot);
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', file => realpath(file === OUTPUTS_DIR ? f.managed : file));
  t.mock.method(AssetIndex.prototype, 'approved', async file => {
    const resolved = await realpath(file);
    assert.equal(resolved, path.join(await realpath(outputRoot), path.basename(file)));
    return resolved;
  });
  for (const scale of [2, 4]) {
    const filename = `nomos-${scale}x.mp4`;
    await fs.writeFile(path.join(outputRoot, filename), 'fixture video bytes');
    const job = {
      job_id: 'upscale-' + scale, type: 'upscale_video', status: 'persisting',
      request: { asset_id: 'portrait', scale, upscaler: 'nomos2x' },
      outputs: { save: { videos: [{ type: 'output', subfolder: 'AgentGateway', filename }] } },
    };
    const service = new AigcService(f.root, { dbFile: f.dbFile });
    service.status = async () => ({ ok: true, ...job });
    service.save = async () => {};
    const result = await service.output(job.job_id);
    assert.equal(result.status, 'completed', result.message);
    const persisted = f.openIndex();
    try {
      const id = result.outputs[0].asset_id;
      const row = persisted.db.prepare('SELECT width,height FROM assets WHERE asset_id=?').get(id);
      assert.deepEqual([row.width, row.height], [480 * scale, 864 * scale]);
      assert.equal(persisted.db.prepare('SELECT parent_asset_id FROM asset_lineage WHERE asset_id=?').get(id).parent_asset_id, 'portrait');
    } finally { persisted.close(); }
  }
});

test('pipeline forwards HD to image generation and editing without injecting default LoRA', async t => {
  const f = await fixture(t);
  const inputs = new Map();
  const runner = new CanvasPipelineRunner({ ...f, mapInput: (tool, input) => {
    inputs.set(tool, input);
    return mapCreationInput(tool, input);
  } });
  t.after(() => runner.close());
  await f.asset('edit-source');
  const initial = await f.canvasStore.save('canvas-a', doc([node('source', { assetId: 'edit-source', status: 'completed' })]));
  const imageModel = 'qwen21_stock_t2i', editModel = 'qwen21_stock_edit';
  const models = [...catalog, { model_id: imageModel, mode: 'image', available: true }, { model_id: editModel, mode: 'edit', available: true }];
  const plan = validatePlan({ actions: [
    action('T1', 'image', [], { model_id: imageModel, quality: 'hd', loras: [] }),
    action('T2', 'image', ['I01'], { model_id: editModel, resolution: 'hd', loras: [] }),
  ] }, initial, { catalog: models, assetExists: id => id === 'edit-source' });
  await f.canvasStore.save(initial.id, plan.doc);
  await runner.advance(initial.id);
  assert.deepEqual(new Set(inputs.keys()), new Set(['generate_image', 'edit_image']));
  assert.deepEqual([...inputs.values()].map(({ quality, loras }) => ({ quality, loras })), [
    { quality: 'hd', loras: [] }, { quality: 'hd', loras: [] },
  ]);
  assert.deepEqual(f.submitted.map(job => [job.request.steps, job.request.loras]), [[20, []], [20, []]]);
});

test('three-step DAG advances from emitted terminal events with ordered slots, pauses and resumes without a browser', async t => {
  const f = await fixture(t);
  const runner = new CanvasPipelineRunner(f);
  t.after(() => runner.close());
  const notifications = [];
  f.events.on('canvas.updated', event => notifications.push(event.data));
  await f.asset('other-image');
  await f.asset('manual-middle');
  const initial = await f.canvasStore.save('canvas-a', doc([node('existing', { assetId: 'other-image', status: 'completed' })]));
  const plan = validatePlan({ actions: [action('T1', 'image'), action('T2', 'image', ['I1', 'T1']), action('T3', 'video', ['T2'])] }, initial, { catalog });
  const target = plan.doc.nodes[2];
  target.batchAssetIds = ['', 'manual-middle', ''];
  plan.doc.edges.find(edge => edge.targetId === target.id && edge.slotIndex === 1).slotIndex = 2;
  await f.canvasStore.save(initial.id, plan.doc);
  await runner.advance(initial.id);
  assert.equal(f.submitted.length, 1);
  const halfway = await f.canvasStore.load(initial.id);
  assert.deepEqual(halfway.nodes[2].batchAssetIds, ['other-image', 'manual-middle', '']);
  await f.completeJob(1, 'completed', 'anchor');
  const story = await f.awaitCanvas(canvas => canvas.nodes[2].jobId === 'job-2');
  assert.deepEqual(story.nodes[2].batchAssetIds, ['other-image', 'manual-middle', 'anchor']);
  assert.deepEqual(f.submitted[1].request.reference_asset_ids, ['other-image', 'manual-middle', 'anchor']);
  assert.match(f.submitted[1].request.prompt, /图1/);
  assert.doesNotMatch(f.submitted[1].request.prompt, /@图1/);
  await f.completeJob(2, 'failed');
  await f.awaitCanvas(canvas => canvas.nodes[3].pipelineState === 'paused');
  assert.equal(f.submitted.length, 2);
  const latest = await f.canvasStore.load(initial.id);
  const rerun = validatePlan({ actions: [{ type: 'rerun_nodes', refs: [latest.nodes[2].refCode] }] }, latest, { catalog });
  await f.canvasStore.save(latest.id, rerun.doc);
  await runner.advance(initial.id);
  await f.completeJob(3, 'completed', 'storyboard');
  await f.awaitCanvas(canvas => canvas.nodes[2].assetId === 'storyboard');
  assert.equal(f.submitted.length, 3);
  const resumed = await runner.resume(initial.id, { ref_codes: ['@v1'] });
  assert.equal(resumed.canvas.nodes[3].sourceAssetId, 'storyboard');
  assert.equal(f.submitted[3].request.asset_id, 'storyboard');
  await f.completeJob(4, 'completed', 'final', 'video');
  await f.awaitCanvas(canvas => canvas.nodes[3].assetId === 'final');
  assert.ok(notifications.every(event => event.canvas_id === 'canvas-a' && typeof event.revision === 'number' && event.touched_node_ids.length));
});

test('long video uses tail frames and a single merged canvas result', async t => {
  const f = await fixture(t);
  const runner = new CanvasPipelineRunner({ ...f,
    planVideo: async () => ({ prompts: ['开场分镜', '下一段分镜'] }),
    lastFrame: async (_index, asset) => { f.frames.push(asset); await f.asset('tail'); return { asset_id: 'tail' }; },
    joinVideos: async (_index, input) => { assert.deepEqual(input.asset_ids, ['part-a', 'part-b']); return { asset_id: 'merged' }; },
  });
  t.after(() => runner.close());
  const source = await f.canvasStore.save('canvas-a', doc());
  const result = validatePlan({ actions: [action('T1', 'video', [], { duration: 10 })] }, source, { catalog });
  assert.equal(result.stats.gpuJobCount, 2);
  await f.canvasStore.save(source.id, result.doc);
  await runner.advance(source.id);
  await f.completeJob(1, 'completed', 'part-a', 'video');
  await f.awaitCanvas(canvas => canvas.nodes.some(node => node.jobId === 'job-2'));
  assert.equal(f.submitted[1].request.asset_id, 'tail');
  await f.completeJob(2, 'completed', 'part-b', 'video');
  const done = await f.awaitCanvas(canvas => canvas.nodes[0].assetId === 'merged');
  assert.equal(done.nodes[0].refCode, 'V01');
  assert.equal(done.nodes[0].pipelineState, 'completed');
  assert.deepEqual(f.frames, ['part-a']);
});

test('autopilot derives independent Nomos cards for final videos and keeps each raw card complete', async t => {
  const f = await fixture(t);
  const attempts = [];
  const runner = new CanvasPipelineRunner({ ...f,
    aigcSvc: { ...f.aigcSvc, upscaleVideo: async (args, context) => {
      attempts.push(args);
      if (args.asset_id === 'raw-submit-error') throw new Error('upscaler unavailable');
      return f.aigcSvc.call('upscale_video', args, context);
    } },
    mapInput: (tool, input) => {
      if (input.source_asset_id === 'raw-submit-error') throw new Error('unsupported mapping');
      return mapCreationInput(tool, input);
    },
    planVideo: async () => ({ prompts: ['开场分镜', '下一段分镜'] }),
    lastFrame: async (_index, asset) => {
      f.frames.push(asset);
      if (asset === 'raw-failed') return { asset_id: 'fallback-tail' };
      return { asset_id: 'segment-tail' };
    },
    joinVideos: async (_index, input) => {
      assert.deepEqual(input.asset_ids, ['part-a', 'part-b']);
      await f.asset('raw-merged', 'video');
      return { asset_id: 'raw-merged' };
    },
  });
  t.after(() => runner.close());
  await f.asset('segment-tail');
  await f.asset('fallback-tail');
  const initial = await f.canvasStore.save('canvas-a', doc());
  const plan = validatePlan({ actions: [
    action('T1', 'video'), action('T2', 'video', [], { duration: 10 }),
    action('T3', 'video'), action('T4', 'video'), action('T5', 'video'),
  ] }, initial, { catalog, autopilot: true, autoExecute: true, workspace: 'work-a' });
  const [success, long, failed, cancelled, rejected, ...placeholders] = plan.doc.nodes;
  assert.equal(placeholders.length, 5);
  assert.ok(placeholders.every(n => n.pipelineKind === 'video_upscale' && n.pipelineState === 'waiting_upstream' && !n.jobId && !n.sourceAssetId));
  success.pauseAfter = true;
  for (const upstream of [success, failed]) {
    const childId = upstream.id + '-downstream';
    plan.doc.nodes.push(node(childId, { type: 'video', modelId: catalog[2].model_id, pipelineId: upstream.pipelineId,
      pipelineState: 'waiting_upstream', status: 'waiting_upstream' }));
    plan.doc.edges.push({ id: childId + '-edge', sourceId: upstream.id, targetId: childId, kind: 'derive', slotIndex: 0, tailFrame: true });
  }
  await f.canvasStore.save(initial.id, plan.doc);
  await runner.advance(initial.id);
  const get = (canvas, id) => canvas.nodes.find(n => n.id === id);
  const waitFor = (id, condition) => f.awaitCanvas(canvas => get(canvas, id) && condition(get(canvas, id)));
  const childOf = (canvas, id) => canvas.nodes.find(n => n.pipelineKind === 'video_upscale'
    && canvas.edges.some(e => e.kind === 'derive' && e.sourceId === id && e.targetId === n.id));
  const finish = async (id, status, output) => {
    const current = get(await f.canvasStore.load(initial.id), id);
    return f.completeJob(Number(current.jobId.slice(4)), status, output, 'video');
  };
  const expectRaw = (canvas, id, raw) => {
    const parent = get(canvas, id);
    assert.deepEqual([parent.status, parent.pipelineState, parent.assetId, parent.upscaleState, parent.error],
      ['completed', 'completed', raw, 'completed', undefined]);
    return parent;
  };
  const preview = async (id, raw) => {
    const canvas = await f.awaitCanvas(canvas => childOf(canvas, id)?.upscaleState === 'running' && childOf(canvas, id)?.jobId);
    const parent = expectRaw(canvas, id, raw);
    const child = childOf(canvas, id);
    assert.deepEqual([child.status, child.pipelineState, child.assetId, child.sourceAssetId, child.rawVideoAssetId, child.autopilotUpscale,
      child.modelId, child.pipelineId, child.pipelineWorkspaceId, child.agentNote, child.noteSource],
      ['queued', 'upscaling', undefined, raw, raw, false, 'nomos2x_video', parent.pipelineId, 'work-a', '2× 极速超分 · 准1080p', 'agent']);
    assert.match(child.refCode, /^V\d+$/);
    assert.notEqual(child.refCode, parent.refCode);
    assert.ok(Number(child.refCode.slice(1)) <= canvas.refCounters.V);
    assert.ok(child.y === parent.y && child.x > parent.x || child.x === parent.x && child.y > parent.y);
    assertNoOverlap(canvas.nodes.filter(n => !n.id.endsWith('-downstream')));
    assert.equal(canvas.edges.find(e => e.targetId === child.id).referenceAssetId, raw);
    const job = f.jobs.get(child.jobId);
    assert.equal(job.tool, 'upscale_video');
    assert.deepEqual([job.request.asset_id, job.request.scale, job.request.upscaler], [raw, 2, 'nomos2x']);
    assert.equal(job.request.request_snapshot.canvas_id, initial.id);
    assert.equal(job.request.request_snapshot.canvas_title, initial.title);
    return child;
  };
  const expectFinal = async (id, raw, output, state) => {
    const canvas = await f.awaitCanvas(canvas => childOf(canvas, id)?.upscaleState === state);
    expectRaw(canvas, id, raw);
    const child = childOf(canvas, id);
    const status = output ? 'completed' : 'failed';
    assert.deepEqual([child.status, child.pipelineState, child.assetId, child.rawVideoAssetId, child.error],
      [status, status, output, raw, output ? undefined : '2× 超分未完成，原 480p 视频已完整保留']);
    return canvas;
  };

  const rawJob = await finish(success.id, 'completed', 'raw-success');
  const paused = childOf(await f.awaitCanvas(canvas => childOf(canvas, success.id)?.pipelineState === 'paused'), success.id);
  assert.equal(paused.id, placeholders[0].id);
  assert.equal(paused.pipelineHold, true);
  assert.equal(paused.jobId, undefined);
  assert.equal(attempts.length, 0);
  await runner.resume(initial.id, { node_ids: [paused.id] });
  const singleChild = await preview(success.id, 'raw-success');
  assert.equal(singleChild.id, paused.id);
  await Promise.all([runner.advance(initial.id, rawJob), runner.advance(initial.id, rawJob)]);
  await finish(singleChild.id, 'completed', 'hd-single');
  const hd = await expectFinal(success.id, 'raw-success', 'hd-single', 'completed');
  assert.equal(get(hd, success.id).jobId, rawJob.job_id);
  assert.equal(get(hd, success.id + '-downstream').pipelineState, 'paused');

  await finish(failed.id, 'completed', 'raw-failed');
  const failedChild = await preview(failed.id, 'raw-failed');
  await waitFor(failed.id + '-downstream', n => n.jobId);
  await finish(failedChild.id, 'failed');
  await expectFinal(failed.id, 'raw-failed', undefined, 'skipped');

  await finish(cancelled.id, 'completed', 'raw-cancelled');
  const cancelledChild = await preview(cancelled.id, 'raw-cancelled');
  assert.deepEqual(await runner.cancel(initial.id, [cancelledChild.id]), { stopped: [cancelledChild.id], warnings: [] });
  await expectFinal(cancelled.id, 'raw-cancelled', undefined, 'skipped');

  await finish(rejected.id, 'completed', 'raw-submit-error');
  await expectFinal(rejected.id, 'raw-submit-error', undefined, 'skipped');
  assert.deepEqual(attempts.find(args => args.asset_id === 'raw-submit-error'),
    { asset_id: 'raw-submit-error', scale: 2, upscaler: 'nomos2x', priority: JOB_PRIORITY.SHOT_FINISH });

  const beforeMerge = await f.canvasStore.load(initial.id);
  const [first, second] = beforeMerge.nodes.filter(n => n.pipelineKind === 'video_segment');
  assert.ok([first, second].every(n => n.autopilotUpscale === false));
  await finish(first.id, 'completed', 'part-a');
  await waitFor(second.id, n => n.jobId);
  await finish(second.id, 'completed', 'part-b');
  const mergedChild = await preview(long.id, 'raw-merged');
  await finish(mergedChild.id, 'completed', 'hd-merged');
  const final = await expectFinal(long.id, 'raw-merged', 'hd-merged', 'completed');
  assert.equal(final.nodes.filter(n => n.pipelineKind === 'video_upscale').length, 5);
  assert.deepEqual(f.frames, ['raw-failed', 'part-a']);
  assert.deepEqual(attempts.map(args => args.asset_id), ['raw-success', 'raw-failed', 'raw-cancelled', 'raw-submit-error', 'raw-merged']);
  assert.equal(f.submitted.filter(job => job.tool === 'upscale_video').length, 4);
});

test('an already submitted legacy upscale moves to the derived card without re-queuing', async t => {
  const f = await fixture(t);
  const runner = new CanvasPipelineRunner(f);
  t.after(() => runner.close());
  await f.asset('legacy-raw', 'video');
  const job = await f.aigcSvc.call('upscale_video', { asset_id: 'legacy-raw', scale: 2, upscaler: 'nomos2x' });
  await f.canvasStore.save('canvas-a', doc([node('parent', {
    type: 'video', refCode: 'V07', pipelineId: 'legacy-pipeline', status: 'queued', pipelineState: 'upscaling',
    jobId: job.job_id, assetId: 'legacy-raw', rawVideoAssetId: 'legacy-raw', autopilotUpscale: true, upscaleState: 'running',
  })]));
  const completed = await f.completeJob(1, 'completed', 'legacy-hd', 'video');
  await runner.advance('canvas-a', completed);
  const canvas = await f.canvasStore.load('canvas-a');
  const [raw, hd] = canvas.nodes;
  assert.deepEqual([raw.refCode, raw.assetId, raw.status, hd.refCode, hd.assetId, hd.status, hd.jobId],
    ['V07', 'legacy-raw', 'completed', 'V08', 'legacy-hd', 'completed', job.job_id]);
  assert.equal(canvas.edges[0].referenceAssetId, 'legacy-raw');
  assert.equal(f.submitted.length, 1);
});

test('upstream failure or cancellation pauses early cards and older completed videos still derive once', async t => {
  const f = await fixture(t);
  const runner = new CanvasPipelineRunner(f);
  t.after(() => runner.close());
  await f.asset('legacy-raw', 'video');
  const source = await f.canvasStore.save('canvas-a', doc([node('legacy', {
    type: 'video', refCode: 'V07', assetId: 'legacy-raw', pipelineId: 'legacy-pipeline',
    status: 'completed', pipelineState: 'completed', autopilotUpscale: true,
  })]));
  const { doc: planned } = validatePlan({ actions: [action('T1', 'video'), action('T2', 'video')] }, source, { catalog, autopilot: true });
  const [, fail, cancel, ...early] = planned.nodes;
  await f.canvasStore.save(source.id, planned);
  await runner.advance(source.id);
  const { nodes } = await f.canvasStore.load(source.id);
  const current = id => nodes.find(n => n.id === id);
  for (const [id, status] of [[fail.id, 'failed'], [cancel.id, 'cancelled']]) {
    const result = await f.completeJob(Number(current(id).jobId.slice(4)), status);
    await runner.advance(source.id, result);
  }
  await runner.advance(source.id);
  const latest = await f.canvasStore.load(source.id);
  for (const node of early) {
    const paused = latest.nodes.find(n => n.id === node.id);
    assert.deepEqual([paused.pipelineState, paused.upscaleState, paused.jobId, paused.sourceAssetId], ['paused', 'pending', undefined, undefined]);
  }
  const upscales = f.submitted.filter(job => job.tool === 'upscale_video');
  assert.equal(upscales.length, 1);
  assert.equal(upscales[0].request.asset_id, 'legacy-raw');
  assert.equal(latest.nodes.filter(n => n.pipelineKind === 'video_upscale').length, 3);
});

test('HTTP config is masked, SSE is sanitized, confirmations are single-use, caption and shared asset protection work', async t => {
  const f = await fixture(t);
  const configStore = new ConfigStore(path.join(f.root, 'config.json'), {});
  const settings = { api_key: 'mock-non-live-secret-1234' };
  const fixtureJpeg = path.join(f.root, 'preview.jpg');
  await fs.writeFile(fixtureJpeg, 'jpeg-fixture');
  const fetchCalls = [];
  let actions = [action('T1', 'image'), action('T2', 'image', ['T1']), action('T3', 'video', ['T2'])];
  let look = false;
  let journalDraft = { summary: '仅供接手方的私有进度标记 T1→T3', changes: ['改走冷灰分镜序列'], touched_refs: ['T1', 'T2', 'T3', 'T5'], next_hint: '接手后先检查 T2 的构图' };
  const route = createCanvasAgentRouter({ ...f, aigcSvc: { ...f.aigcSvc, models: async () => ({ catalog: stockCatalog }) }, configStore, readBody: async req => {
    const parts = [];
    for await (const part of req) parts.push(part);
    return parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
  }, videoOptions: { imageThumbnail: async () => fixtureJpeg }, fetchImpl: async (_url, options) => {
    const request = JSON.parse(options.body);
    fetchCalls.push(request);
    if (!request.tools) return modelResponse({ content: request.messages[0].content === '请只回复 OK。' ? 'OK' : note, reasoning_content: 'PRIVATE_REASONING' });
    if (look && !request.messages.some(message => message.role === 'tool')) {
      return modelResponse({ reasoning_content: 'PRIVATE_REASONING', tool_calls: [
        { id: 'v-1', type: 'function', function: { name: 'view_nodes', arguments: '{"refs":["I01"]}' } },
        { id: 'i-1', type: 'function', function: { name: 'inspect_nodes', arguments: '{"refs":["I01"]}' } },
      ] });
    }
    return planCall(actions, journalDraft, journalDraft?.summary);
  } });
  const server = http.createServer((req, res) => { void route(req, res, new URL(req.url, 'http://127.0.0.1')); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await route.runner.close(); await new Promise(resolve => server.close(resolve)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  async function send(url, method = 'GET', body) {
    const response = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, text: await response.text(), mime: response.headers.get('content-type') };
  }
  const project = '/api/canvases/canvas-a';
  await f.asset('upload', 'image', 'upload');
  const exclusiveFile = await f.asset('exclusive');
  const sharedFile = await f.asset('shared');
  await f.canvasStore.save('canvas-a', doc([node('visual', { batchAssetIds: ['upload'] }), node('exclusive', { assetId: 'exclusive', x: 380, status: 'completed' }),
    node('shared', { assetId: 'shared', x: 780, status: 'completed' })]));
  await f.canvasStore.save('canvas-b', doc([node('protected', { assetId: 'shared', status: 'completed' })]));
  const configResponse = await send('/api/canvas-agent/config', 'PUT', settings);
  assert.doesNotMatch(configResponse.text, /mock-non-live-secret/);
  assert.equal(JSON.parse(configResponse.text).config.api_key_masked, 'sk-****1234');
  assert.equal((await send('/api/canvas-agent/test', 'POST', {})).status, 200);
  assert.equal(JSON.parse((await send('/api/canvas-agent/skills')).text).skills.length, 5);
  assert.equal(JSON.parse((await send(project + '/memory', 'PUT', { premise: '港口远航' })).text).memory.premise, '港口远航');
  assert.equal(JSON.parse((await send(project + '/memory')).text).memory.premise, '港口远航');
  const caption = await send(project + '/agent/caption', 'POST', { node_ids: ['visual'] });
  assert.equal(JSON.parse(caption.text).updated, 1);
  assert.equal((await f.canvasStore.load('canvas-a')).nodes[0].noteSource, 'vision');
  const parseSse = text => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  look = true;
  const staged = await send(project + '/agent/dispatch', 'POST', { task: '看 @I1 并创建三步分镜', auto_execute: false, reasoning_effort: 'max' });
  assert.match(staged.mime, /text\/event-stream/);
  assert.doesNotMatch(staged.text, /PRIVATE_REASONING|INTERNAL_MARKER|tool_calls|reasoning_content|journal_entry|仅供接手方|冷灰分镜序列/);
  assert.deepEqual(await f.canvasStore.journal.recent('canvas-a'), []);
  const events = parseSse(staged.text);
  assert.equal(events[0].type, 'status');
  const preview = events.at(-1);
  assert.equal(preview.requiresConfirmation, true);
  assert.equal(preview.plan.length, 3);
  assert.equal(f.submitted.length, 0);
  const withImage = fetchCalls.find(request => request.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url') && message.role === 'user')
    && request.tools);
  assert.ok(withImage);
  const planSchema = withImage.tools.find(tool => tool.function.name === 'emit_canvas_plan').function.parameters.properties;
  assert.ok(planSchema.journal_entry);
  const options = planSchema.actions.items.anyOf.find(item => item.properties.type.enum.includes('arrange_nodes')).properties;
  assert.equal(options.refs.minItems, 1);
  assert.deepEqual(options.layout.enum, ['grid', 'row', 'column']);
  const [inspection] = JSON.parse(withImage.messages.find(message => message.tool_call_id === 'i-1').content);
  assert.deepEqual([inspection.ref, inspection.x, inspection.y], ['I01', 70, 100]);
  for (const type of ['create_node', 'update_node', 'rerun_nodes']) {
    const properties = planSchema.actions.items.anyOf.find(item => item.properties.type.enum.includes(type)).properties;
    assert.deepEqual(properties.quality.enum, ['fast', 'standard', 'hd']);
    assert.deepEqual(properties.aspect_ratio.enum, ['1:1', '16:9', '9:16', '3:4', '4:3', '2:3', '3:2', '21:9']);
    assert.deepEqual(properties.resolution.enum, ['360p', '480p', '720p']);
    assert.deepEqual(properties.duration.enum, [3.5, 5, 7, 10, 15, 20, 25, 30]);
    assert.ok(properties.loras);
  }
  assert.equal(withImage.messages.find(message => message.role === 'assistant').reasoning_content, 'PRIVATE_REASONING');
  const executed = await send(project + '/agent/execute', 'POST', { plan_id: preview.plan_id, action_indices: [0, 1, 2] });
  assert.equal(executed.status, 200, executed.text);
  assert.equal(JSON.parse(executed.text).stats.created, 3);
  assert.doesNotMatch(executed.text, /仅供接手方|journal_entry|冷灰分镜序列/);
  const [savedEntry] = await f.canvasStore.journal.recent('canvas-a');
  assert.equal(savedEntry.summary, '仅供接手方的私有进度标记 I04→V01');
  assert.deepEqual(savedEntry.touched_refs, ['I04', 'I05', 'V01']);
  assert.match(savedEntry.next_hint, /I05/);
  assert.equal(f.submitted.length, 1);
  assert.equal((await send(project + '/agent/execute', 'POST', { plan_id: preview.plan_id, action_indices: [0] })).status, 409);
  look = false;
  journalDraft = undefined;
  actions = [{ type: 'delete_nodes', refs: ['I2', 'i003'] }];
  const direct = parseSse((await send(project + '/agent/dispatch', 'POST', { task: '删除 I02 和 I03', auto_execute: true })).text).at(-1);
  assert.equal(direct.requiresConfirmation, false);
  assert.equal(direct.stats.deleted, 2);
  assert.match(direct.warnings.join(''), /保留共享/);
  assert.match(fetchCalls.at(-1).messages[0].content, /后台交接日志[\s\S]*仅供接手方的私有进度标记/);
  assert.equal((await f.canvasStore.journal.recent('canvas-a')).length, 2);
  assert.deepEqual((await f.canvasStore.journal.recent('canvas-a')).at(-1).touched_refs, ['I02', 'I03']);
  const append = await send(project + '/journal/append', 'POST', { summary: '手工汇报 ' + settings.api_key, touched_refs: ['I4'] });
  assert.deepEqual(JSON.parse(append.text), { ok: true });
  const appended = (await f.canvasStore.journal.recent('canvas-a')).at(-1);
  assert.equal(appended.summary, '手工汇报 ［已隐藏］');
  assert.deepEqual(appended.touched_refs, ['I04']);
  await assert.rejects(fs.access(exclusiveFile), { code: 'ENOENT' });
  await fs.access(sharedFile);
  const beforeLayout = await f.canvasStore.load('canvas-a');
  actions = [{ type: 'arrange_nodes', refs: ['I04', 'I05', 'V01'], layout: 'column' }];
  const layout = parseSse((await send(project + '/agent/dispatch', 'POST', { task: '把定妆、分镜和视频排成一列', auto_execute: true })).text).at(-1);
  assert.match(layout.reply, /已整理 3 个节点的布局/);
  assert.doesNotMatch(layout.reply, /已入队/);
  assert.equal(layout.stats.gpuJobCount, 0);
  const afterLayout = await f.canvasStore.load('canvas-a');
  assert.ok(afterLayout.revision > beforeLayout.revision);
  assertGrid(afterLayout.nodes.filter(node => actions[0].refs.includes(node.refCode)), 1, 3);
  assert.deepEqual(afterLayout.nodes.map(node => [node.id, node.jobId, node.status]),
    beforeLayout.nodes.map(node => [node.id, node.jobId, node.status]));
  assert.equal(f.submitted.length, 1);
  const setStyle = await send('/api/canvas-agent/config', 'PUT', { active_style_skill: styleId });
  assert.equal(JSON.parse(setStyle.text).config.active_style_skill, styleId);
  actions = [action('T1', 'image', [], { auto_run: false })];
  const styledPreview = parseSse((await send(project + '/agent/dispatch', 'POST', { task: '新建图片', auto_execute: false })).text).at(-1);
  assert.match(fetchCalls.at(-1).messages[0].content, /\[已启用创作风格 Skill：奶油国漫\]/);
  const generic = parseSse((await send(project + '/agent/dispatch', 'POST', { task: '新建通用图片', auto_execute: false, active_style_skill: null })).text).at(-1);
  assert.equal(generic.requiresConfirmation, true);
  assert.doesNotMatch(fetchCalls.at(-1).messages[0].content, /已启用创作风格 Skill/);
  assert.equal(JSON.parse((await send('/api/canvas-agent/config')).text).config.active_style_skill, styleId);
  const bad = parseSse((await send(project + '/agent/dispatch', 'POST', { task: '无效风格测试', active_style_skill: 'missing' })).text).at(-1);
  assert.equal(bad.code, 'INVALID_STYLE_SKILL');
  assert.equal((await send('/api/canvas-agent/config', 'PUT', { active_style_skill: null })).status, 200);
  const styledExecution = await send(project + '/agent/execute', 'POST', { plan_id: styledPreview.plan_id, action_indices: [0] });
  assert.equal(styledExecution.status, 200, styledExecution.text);
  const created = (await f.canvasStore.load('canvas-a')).nodes.at(-1);
  assert.deepEqual([created.modelId, created.quality, created.loraDisabled, created.loras], ['qwen21_stock_t2i', 'hd', true, []]);
  assert.equal(f.submitted.length, 1);
});

const directorToolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: args } });
const directorDraft = (id, actions, journal_entry) => directorToolCall(id, 'emit_canvas_plan', JSON.stringify({ reply: '已规划分镜。', actions, journal_entry }));
const validationRepairPulse = '计划校验未通过，导演正在根据报错修正…';
const launchRepairPulse = '部分任务发出受阻，导演正在排查报错并修正…';
const retryPulses = events => events.filter(event => event.type === 'status' && event.text.includes('修正')).map(event => event.text);

async function directorDispatchFixture(t, { nodes = [], submit, autopilot = false, models, runnerOptions } = {}) {
  const f = await fixture(t);
  const apiKey = 'fixture-director-key-' + crypto.randomUUID();
  const configStore = new ConfigStore(path.join(f.root, 'config.json'), {});
  await configStore.update({ api_key: apiKey, autopilot_mode: autopilot });
  const initial = await f.canvasStore.save('canvas-a', doc(nodes));
  const requests = [];
  let replies;
  const aigcSvc = { ...f.aigcSvc,
    ...(submit ? { call: (tool, args) => submit(tool, args, f.aigcSvc.call) } : {}),
    ...(models ? { models: async () => ({ catalog: models }) } : {}),
  };
  const route = createCanvasAgentRouter({ ...f, configStore, aigcSvc, runnerOptions,
    readBody: async req => {
      const parts = [];
      for await (const part of req) parts.push(part);
      return JSON.parse(Buffer.concat(parts).toString());
    },
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      requests.push(request);
      const reply = replies.shift();
      assert.ok(reply, 'unexpected director request');
      return modelResponse(typeof reply === 'function' ? await reply(request, f) : reply);
    }
  });
  const server = http.createServer((req, res) => { void route(req, res, new URL(req.url, 'http://127.0.0.1')); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await route.runner.close(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/api/canvases/canvas-a/agent/dispatch`;
  const dispatch = async (...messages) => {
    requests.length = 0;
    replies = messages;
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: '创建分镜', auto_execute: true }) });
    const data = await response.text();
    assert.doesNotMatch(data, /PRIVATE_REPAIR_REASONING|fixture-director-key|tool_calls|[（(]\d+\/\d+[）)]/);
    return data.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  };
  return { ...f, apiKey, initial, requests, dispatch, runner: route.runner };
}

test('director dispatch repairs invalid drafts, pairs tool results and bounds consecutive and distinct errors', async t => {
  const f = await directorDispatchFixture(t);
  const { apiKey, initial, requests, dispatch } = f;
  const toolCall = directorToolCall, emit = directorDraft;
  const draft = action('T1', 'image', [], { auto_run: false });
  const invalid = [draft, { type: 'update_node', ref: 'T99', prompt: '改动作' }];

  const repaired = await dispatch({ reasoning_content: 'PRIVATE_REPAIR_REASONING', tool_calls: [
    emit('draft-1', invalid), toolCall('skip-1', 'get_queue_status', '{}')
  ] }, { tool_calls: [emit('draft-2', [draft, { type: 'update_node', ref: 'T1', prompt: '改动作' }])] });
  assert.equal(requests.length, 2);
  assert.deepEqual(retryPulses(repaired), [validationRepairPulse]);
  const [assistant, correction, skipped] = requests[1].messages.slice(-3);
  assert.equal(assistant.reasoning_content, 'PRIVATE_REPAIR_REASONING');
  assert.deepEqual(assistant.tool_calls.map(call => call.id), ['draft-1', 'skip-1']);
  assert.deepEqual([correction.role, correction.tool_call_id, skipped.role, skipped.tool_call_id], ['tool', 'draft-1', 'tool', 'skip-1']);
  const feedback = JSON.parse(correction.content);
  assert.equal(feedback.error_code, 'INVALID_CANVAS_PLAN');
  assert.match(feedback.error, /T99/);
  assert.match(feedback.instruction, /重新调用 emit_canvas_plan/);
  assert.deepEqual(JSON.parse(skipped.content), { ok: false, skipped: true, reason: '请先修正并重新提交 emit_canvas_plan' });
  assert.equal(repaired.at(-1).type, 'result');
  assert.equal(repaired.at(-1).stats.created, 1);
  const saved = await f.canvasStore.load('canvas-a');
  assert.equal(saved.revision, initial.revision + 1);
  assert.deepEqual(saved.nodes.map(node => [node.refCode, node.prompt]), [['I01', '改动作']]);
  assert.equal(f.submitted.length, 0);

  const repeated = await dispatch(...[1, 2].map(turn => ({ tool_calls: [emit('bad-' + turn, invalid)] })));
  assert.equal(requests.length, 2);
  assert.deepEqual(retryPulses(repeated), [validationRepairPulse]);
  assert.equal(repeated.at(-1).type, 'error');
  assert.equal(repeated.at(-1).code, 'INVALID_CANVAS_PLAN');

  const exhausted = await dispatch(...Array.from({ length: 6 }, (_, i) => ({ tool_calls: [emit('distinct-' + i,
    [draft, { type: 'update_node', ref: 'T' + (90 + i), prompt: '改动作' }])] })));
  assert.equal(requests.length, 6);
  assert.deepEqual(retryPulses(exhausted), Array(5).fill(validationRepairPulse));
  assert.equal(exhausted.at(-1).code, 'INVALID_CANVAS_PLAN');
  assert.match(exhausted.at(-1).message, /T95/);
  assert.deepEqual(await f.canvasStore.load('canvas-a'), saved);

  const protectedResult = await dispatch({ tool_calls: [emit('sensitive', [{ ...draft, prompt: apiKey }])] });
  assert.equal(requests.length, 1);
  assert.deepEqual(retryPulses(protectedResult), []);
  assert.equal(protectedResult.at(-1).code, 'DIRECTOR_INVALID_CONTENT');

  const readTurns = Array.from({ length: 5 }, (_, index) => ({ tool_calls: [toolCall('read-' + index, 'get_queue_status', '{}')] }));
  const recoveredJson = await dispatch(...readTurns,
    { tool_calls: [toolCall('truncated', 'emit_canvas_plan', '{"actions":[')] },
    { tool_calls: [emit('after-truncation', [])] });
  assert.equal(requests.length, 7);
  for (const request of requests.slice(5)) assert.deepEqual(request.tools.map(tool => tool.function.name), ['emit_canvas_plan']);
  assert.equal(JSON.parse(requests[6].messages.at(-1).content).error_code, 'INVALID_CANVAS_TOOL');
  assert.deepEqual(retryPulses(recoveredJson), [validationRepairPulse]);
  assert.equal(recoveredJson.at(-1).type, 'result');
});

test('director dispatch inspects a persisted launch failure and retries the same node with a valid first frame', async t => {
  const firstFrameError = 'FIRST_FRAME_REQUIRED: 请先添加一张首帧图片再生成视频。';
  const attempts = [];
  const f = await directorDispatchFixture(t, {
    nodes: [node('first-frame', { assetId: 'reference-frame', status: 'completed' })],
    submit(tool, args, submitJob) {
      attempts.push([tool, args.asset_id]);
      if (tool === 'generate_video' && !args.asset_id) {
        throw Object.assign(new Error('请先添加一张首帧图片再生成视频。'), { code: 'FIRST_FRAME_REQUIRED' });
      }
      return submitJob(tool, args);
    },
  });
  await f.asset('reference-frame');
  let savedFailure;
  const events = await f.dispatch({ reasoning_content: 'PRIVATE_REPAIR_REASONING', tool_calls: [
    directorDraft('launch', [action('T1', 'image'), action('T2', 'video')], { summary: '这条失败轮次的记录不应保存' }),
    directorToolCall('skip-launch', 'get_queue_status', '{}'),
  ] }, async (request, { canvasStore }) => {
    const [assistant, rejected, skipped] = request.messages.slice(-3);
    assert.equal(assistant.reasoning_content, 'PRIVATE_REPAIR_REASONING');
    assert.equal(rejected.tool_call_id, 'launch');
    const feedback = JSON.parse(rejected.content);
    assert.equal(feedback.error_code, 'DIRECTOR_LAUNCH_FAILED');
    assert.deepEqual(feedback.failed_nodes, [{ ref: 'V01', model: 'minimax_h3_standard', error: firstFrameError }]);
    assert.deepEqual(feedback.active_nodes, [{ ref: 'I02', status: 'queued' }]);
    assert.equal(skipped.tool_call_id, 'skip-launch');
    assert.equal(JSON.parse(skipped.content).skipped, true);
    savedFailure = (await canvasStore.load('canvas-a')).nodes.find(node => node.refCode === 'V01');
    assert.deepEqual([savedFailure.status, savedFailure.error], ['failed', firstFrameError]);
    assert.deepEqual(await canvasStore.journal.recent('canvas-a'), []);
    assert.deepEqual(request.tools.map(tool => tool.function.name), ['search_canvas_nodes', 'inspect_nodes', 'get_queue_status', 'view_nodes', 'emit_canvas_plan']);
    return { tool_calls: [directorToolCall('find', 'search_canvas_nodes', '{"query":"V01","status":"failed"}'),
      directorToolCall('inspect', 'inspect_nodes', '{"refs":["V01","I02"]}'), directorToolCall('queue', 'get_queue_status', '{}')] };
  }, request => {
    const [found, inspected, queue] = request.messages.slice(-3).map(message => JSON.parse(message.content));
    assert.deepEqual(found.map(node => [node.ref, node.status]), [['V01', 'failed']]);
    assert.deepEqual(inspected.map(node => [node.ref, node.status, node.error]), [['V01', 'failed', firstFrameError], ['I02', 'queued', undefined]]);
    assert.deepEqual(queue, { queued: 1, running: 0 });
    return { tool_calls: [directorDraft('repair', [{ type: 'update_node', ref: 'V01', ref_node_refs: ['I01'], auto_run: true }],
      { summary: '补齐首帧后重新提交视频', touched_refs: ['V01'] })] };
  });
  assert.equal(f.requests.length, 3);
  assert.deepEqual(retryPulses(events), [launchRepairPulse]);
  assert.equal(events.filter(event => event.type === 'result').length, 1);
  const result = events.at(-1);
  assert.equal(result.type, 'result');
  const repaired = result.canvas.nodes.find(node => node.refCode === 'V01');
  assert.deepEqual([repaired.id, repaired.status, repaired.error], [savedFailure.id, 'queued', undefined]);
  assert.ok(result.active_node_ids.includes(repaired.id));
  assert.deepEqual(attempts, [['generate_image', undefined], ['generate_video', ''], ['generate_video', 'reference-frame']]);
  assert.equal(f.submitted.length, 2);
  assert.deepEqual((await f.canvasStore.journal.recent('canvas-a')).map(entry => entry.summary), ['补齐首帧后重新提交视频']);
});

test('director dispatch returns the persisted partial canvas on a repeated launch rejection', async t => {
  let attempts = 0;
  const f = await directorDispatchFixture(t, { submit() { attempts++; throw new Error('MODEL_REJECTED: 参数不受支持'); } });
  const events = await f.dispatch({ tool_calls: [directorDraft('launch', [action('T1', 'image')])] },
    { tool_calls: [directorDraft('retry', [{ type: 'update_node', ref: 'I01', prompt: '改过的分镜', auto_run: true }])] });
  assert.equal(f.requests.length, 2);
  assert.equal(attempts, 2);
  assert.deepEqual(retryPulses(events), [launchRepairPulse]);
  const result = events.at(-1);
  assert.equal(result.type, 'result');
  assert.match(result.reply, /任务未提交成功/);
  assert.match(result.warnings.join(''), /I01.*MODEL_REJECTED/);
  assert.deepEqual(result.canvas.nodes.map(node => [node.refCode, node.status, node.prompt, node.error]),
    [['I01', 'failed', '改过的分镜', 'MODEL_REJECTED: 参数不受支持']]);
  assert.deepEqual(await f.canvasStore.journal.recent('canvas-a'), []);
});

test('director dispatch reports infrastructure failure without retrying and ignores older failed nodes in layout plans', async t => {
  const f = await directorDispatchFixture(t, { submit() { throw new Error('LIVE_GENERATION_DISABLED'); } });
  const events = await f.dispatch({ tool_calls: [directorDraft('offline', [action('T1', 'image')], { summary: '已记录任务环境停用' })] });
  assert.equal(f.requests.length, 1);
  assert.deepEqual(retryPulses(events), []);
  const result = events.at(-1);
  assert.equal(result.type, 'result');
  assert.deepEqual(result.canvas.nodes.map(node => [node.refCode, node.status, node.error]), [['I01', 'failed', 'LIVE_GENERATION_DISABLED']]);
  assert.match(result.warnings.join(''), /I01.*LIVE_GENERATION_DISABLED/);
  assert.deepEqual((await f.canvasStore.journal.recent('canvas-a')).map(entry => entry.summary), ['已记录任务环境停用']);

  const layout = await f.dispatch({ tool_calls: [directorDraft('arrange', [{ type: 'arrange_nodes', refs: ['I01'] }])] });
  assert.equal(f.requests.length, 1);
  assert.deepEqual(retryPulses(layout), []);
  assert.equal(layout.at(-1).type, 'result');
  assert.doesNotMatch(layout.at(-1).warnings.join(''), /LIVE_GENERATION_DISABLED/);
});

test('autopilot skill injects cleanly, defaults video to 480p standard, tags upstream QC and allows 14-node drama pipelines', async t => {
  const skills = await loadSkills();
  const autopilotSkill = await loadAutopilotSkill();
  assert.match(autopilotSkill, /托管模式/);
  assert.match(autopilotSkill, /480p/);
  assert.match(autopilotSkill, /1–2 镜且总时长 ≤ 10 秒[^\n]+勿填写 `continuation_beats`/);
  assert.match(autopilotSkill, /≥ 3 镜或总时长 > 10 秒[^\n]+前 2 镜[^\n]+每幕最多 2 镜[^\n]+严禁重复填写/);
  const base = compileContext({ skills, doc: doc(), task: '普通单图', memory: defaultMemory('canvas-a'), catalog });
  const auto = compileContext({ skills, doc: doc(), task: '托管剧情', memory: defaultMemory('canvas-a'), catalog, autopilotSkill });
  assert.equal(auto[0].content.startsWith(skills.map(s => s.content).join('\n\n')), true);
  assert.match(auto[0].content, /\[已开启全流程托管模式\]/);
  assert.doesNotMatch(base[0].content, /已开启全流程托管模式/);
  const f = await fixture(t);
  const configStore = new ConfigStore(path.join(f.root, 'config.json'), {});
  const saved = await configStore.update({ autopilot_mode: true });
  assert.equal(saved.autopilot_mode, true);
  const reloaded = await configStore.publicConfig();
  assert.equal(reloaded.autopilot_mode, true);
  const initial = await f.canvasStore.save('canvas-auto', doc());
  const actions = [
    action('T1', 'image'), action('T2', 'image'),
    action('T3', 'image', ['T1', 'T2']), action('T4', 'image', ['T1', 'T2']),
    action('T5', 'image', ['T1', 'T2']), action('T6', 'image', ['T1', 'T2']),
    action('T7', 'video', ['T3']), action('T8', 'video', ['T4'], { resolution: '720p' }),
    action('T9', 'video', ['T5'], { duration: 10 }), action('T10', 'video', ['T6']),
  ];
  const result = validatePlan({ actions }, initial, { catalog: stockCatalog, autopilot: true, autoExecute: true });
  assert.equal(result.requiresConfirmation, false);
  assert.equal(result.stats.gpuJobCount, 11);
  assert.equal(result.doc.nodes.length, 14);
  const byRef = new Map(result.doc.nodes.map(n => [n.refCode, n]));
  assert.equal(byRef.get('I01').autopilotQc, true);
  assert.equal(byRef.get('I03').autopilotQc, true);
  assert.equal(byRef.get('V01').resolution, '480p');
  assert.equal(byRef.get('V01').fast, false);
  assert.equal(byRef.get('V02').resolution, '720p');
  assert.equal(byRef.get('V03').resolution, '480p');
  assert.equal(byRef.get('V03').duration, 10);
});

const qcFailure = (defect, fixHint) => ({ skipped: false, pass: false, score: 3, defect, fixHint });

async function qcFixture(t, { verdicts, onQcDirectorRepair, onContinueAct, videoCount = 1, pauseAfter = false }) {
  const f = await fixture(t);
  const deletedAssets = [];
  f.events.on('asset.deleted', event => deletedAssets.push(event));
  const inspectImage = t.mock.fn(async () => verdicts.shift() ?? { pass: true, score: 9 });
  const runner = new CanvasPipelineRunner({
    ...f, aigcSvc: { ...f.aigcSvc, models: async () => ({ catalog: stockCatalog }) },
    configStore: { read: async () => ({ api_key: 'mock-qc-key-1234' }) },
    journalStore: f.canvasStore.journal,
    inspectImage, onQcDirectorRepair, onContinueAct,
  });
  t.after(() => runner.close());
  await f.asset('character');
  await f.asset('scene');
  const source = await f.canvasStore.save('canvas-a', doc([
    node('character-node', { assetId: 'character', status: 'completed', agentRole: 'anchor' }),
    node('scene-node', { assetId: 'scene', status: 'completed', agentRole: 'scene', x: 442 }),
  ]));
  const plan = validatePlan({ actions: [
    action('T1', 'image', ['I01'], { model_id: 'qwen21_stock_edit', pause_after: pauseAfter }),
    ...Array.from({ length: videoCount }, (_, i) => action('T' + (i + 2), 'video', ['T1'])),
  ] }, source, { catalog: stockCatalog, autopilot: true, autoExecute: true, assetExists: () => true });
  const continuation = onContinueAct ? { beats: ['下一幕'], act: 1, maxActs: 8, pipelineId: plan.doc.nodes[2].pipelineId } : undefined;
  const canvas = await f.canvasStore.save(source.id, { ...plan.doc, directorContinuation: continuation });
  await runner.advance(source.id);
  const finish = async (number, output) => {
    const job = await f.completeJob(number, 'completed', output, 'image', { notify: false });
    await runner.advance(source.id, job);
    return f.canvasStore.load(source.id);
  };
  return { ...f, runner, canvas, finish, deletedAssets, inspectImage };
}

test('vision QC calls the director on the second failure, rewires the image retry and unlocks video after QC passes', async t => {
  const prompt = '@图1 银发女主身穿黑金外套，在 @图2 港口站稳，国漫厚涂';
  const director = t.mock.fn(async () => ({
    action: 'repair', reason: '补港口场景并降低改图惯性', prompt, ref_node_refs: ['@i1', 'I02'], model_id: 'qwen21_stock_t2i',
  }));
  const defect = '构图与港口场景不一致', fixHint = '补海面与港口';
  const f = await qcFixture(t, {
    verdicts: [qcFailure('手部出现多余手指', '双手自然垂放画面干净'), qcFailure(defect, fixHint)],
    onQcDirectorRepair: director,
  });
  assert.equal(f.submitted.length, 1);
  assert.equal(f.submitted[0].tool, 'edit_image');
  const first = await f.finish(1, 'bad-shot-1');
  assert.equal(director.mock.callCount(), 0);
  assert.equal(first.nodes[2].qcRetries, 1);
  assert.equal(first.nodes[2].qcDirectorIntervened, undefined);
  assert.match(first.nodes[2].prompt, /双手自然垂放画面干净/);
  assert.equal(first.nodes[3].status, 'waiting_upstream');
  assert.deepEqual(first.edges, f.canvas.edges);
  assert.deepEqual(f.deletedAssets[0].data, { asset_id: 'bad-shot-1', pruned_canvas_ids: [f.canvas.id], reason: 'qc_retry' });

  const second = await f.finish(2, 'bad-shot-2');
  assert.equal(director.mock.callCount(), 1);
  const [id, diagnosisInput] = director.mock.calls[0].arguments;
  assert.equal(id, 'canvas-a');
  assert.equal(diagnosisInput.node.refCode, 'I03');
  assert.equal(diagnosisInput.asset.asset_id, 'bad-shot-2');
  assert.deepEqual(diagnosisInput.referenceAssets.map(ref => ref.label), ['I01']);
  assert.deepEqual([diagnosisInput.defect, diagnosisInput.fixHint], [defect, fixHint]);
  const shot = second.nodes[2];
  assert.equal(shot.qcRetries, 2);
  assert.equal(shot.qcDirectorIntervened, true);
  assert.equal(shot.qcState, 'retrying');
  assert.equal(shot.qcNote, '导演调整：补港口场景并降低改图惯性');
  assert.equal(shot.jobId, 'job-3');
  assert.equal(shot.assetId, undefined);
  assert.deepEqual([shot.prompt, shot.qcBasePrompt, shot.modelId], [prompt, prompt, 'qwen21_stock_t2i']);
  assert.deepEqual([shot.batchAssetIds, shot.sourceAssetId], [['character', 'scene'], 'character']);
  assert.deepEqual(second.edges.filter(edge => edge.targetId === shot.id)
    .map(edge => [edge.kind, edge.slotIndex, edge.sourceId, edge.referenceAssetId]), [
    ['reference', 0, 'character-node', 'character'], ['reference', 1, 'scene-node', 'scene'],
  ]);
  assert.equal(second.nodes[3].jobId, undefined);
  assert.deepEqual(f.submitted.slice(1).map(job => [job.tool, job.request.priority]), [
    ['edit_image', JOB_PRIORITY.QC_RETRY], ['generate_image', JOB_PRIORITY.QC_RETRY],
  ]);
  assert.deepEqual(f.submitted[2].request.reference_asset_ids, ['character', 'scene']);
  assert.deepEqual(f.deletedAssets.map(event => event.asset_id), ['bad-shot-1', 'bad-shot-2']);

  const passed = await f.finish(3, 'good-shot');
  assert.deepEqual([passed.nodes[2].qcState, passed.nodes[2].qcNote, passed.nodes[2].qcBasePrompt], ['passed', undefined, undefined]);
  assert.equal(passed.nodes[3].jobId, 'job-4');
  assert.equal(passed.nodes[3].sourceAssetId, 'good-shot');
  assert.equal(f.submitted[3].tool, 'generate_video');
  assert.equal(director.mock.callCount(), 1);
  const journal = await f.canvasStore.journal.recent(f.canvas.id);
  assert.match(journal[0].summary, /视觉质检自动重抽 I03/);
  assert.match(journal[1].summary, /第 2 次质检未通过，导演介入调整 I03.*调提示词.*调参考图.*调模型/);
});

test('director approval after the second QC failure preserves the image and unlocks video', async t => {
  const director = t.mock.fn(async () => ({ action: 'approve', reason: '画面自然无畸形' }));
  const f = await qcFixture(t, {
    verdicts: [qcFailure('手部异常', '手势自然'), qcFailure('握持略有偏差', '自然双手握持')],
    onQcDirectorRepair: director,
  });
  await f.finish(1, 'bad-first');
  const approved = await f.finish(2, 'approved-shot');
  const shot = approved.nodes[2];
  assert.equal(director.mock.callCount(), 1);
  assert.deepEqual([shot.pipelineState, shot.qcState, shot.qcRetries, shot.qcDirectorIntervened], ['completed', 'passed', 1, true]);
  assert.deepEqual([shot.assetId, shot.qcNote, shot.qcBasePrompt], ['approved-shot', undefined, undefined]);
  assert.equal(f.runner.asset('approved-shot', 'image'), true);
  assert.deepEqual(f.deletedAssets.map(event => event.asset_id), ['bad-first']);
  assert.equal(f.submitted[2].tool, 'generate_video');
  assert.equal(approved.nodes[3].sourceAssetId, 'approved-shot');
  assert.match((await f.canvasStore.journal.recent(f.canvas.id)).at(-1).summary, /导演介入审片放行 I03：画面自然无畸形/);
});

test('director approval still respects pauseAfter', async t => {
  const f = await qcFixture(t, {
    verdicts: [qcFailure('手部异常', '手势自然'), qcFailure('握持略有偏差', '自然双手握持')],
    onQcDirectorRepair: async () => ({ action: 'approve' }), pauseAfter: true,
  });
  await f.finish(1, 'bad-first');
  const approved = await f.finish(2, 'approved-shot');
  assert.equal(approved.nodes[2].qcState, 'passed');
  assert.deepEqual([approved.nodes[3].pipelineState, approved.nodes[3].pipelineHold, approved.nodes[3].jobId],
    ['paused', true, undefined]);
  assert.equal(f.submitted.length, 2);
});

test('two failed renders after director intervention extract the fourth image and pause videos and continuation', async t => {
  const prompt = '@图1 银发女主身穿黑金外套站在港口，国漫厚涂。';
  const director = t.mock.fn(async () => ({ action: 'repair', reason: '简化姿势', prompt }));
  const continueAct = t.mock.fn(async () => {});
  const f = await qcFixture(t, {
    verdicts: [
      qcFailure('手部异常', '双手下垂'), qcFailure('姿势僵硬', '放松双肩'),
      qcFailure('脸部畸形', '五官清晰自然'), qcFailure('严重结构扭曲'.repeat(9), '简化构图'),
    ],
    onQcDirectorRepair: director, onContinueAct: continueAct, videoCount: 2,
  });
  await f.finish(1, 'bad-shot-1');
  await f.finish(2, 'bad-shot-2');
  const retry = await f.finish(3, 'bad-shot-3');
  assert.equal(retry.nodes[2].qcRetries, 3);
  assert.equal(retry.nodes[2].qcBasePrompt, prompt);
  assert.equal(retry.nodes[2].prompt, prompt + '画面务必保持结构准确干净：五官清晰自然。');
  const paused = await f.finish(4, 'bad-shot-4');
  const [, , shot, ...downstreamAndReject] = paused.nodes;
  const rejected = downstreamAndReject.pop();
  assert.equal(paused.nodes.length, f.canvas.nodes.length + 1);
  assert.equal(rejected.refCode, 'I04');
  assert.equal(paused.refCounters.I, 4);
  assert.ok(rejected.y >= shot.y + 312);
  assert.ok(paused.nodes.slice(0, -1).every(item => Math.abs(item.x - rejected.x) >= 368 || Math.abs(item.y - rejected.y) >= 300));
  assert.deepEqual([rejected.agentRole, rejected.type, rejected.status, rejected.pipelineState, rejected.qcState, rejected.autopilotQc],
    ['rejected', 'image', 'completed', 'completed', 'failed_paused', false]);
  assert.deepEqual([rejected.prompt, rejected.modelId, rejected.batchAssetIds], [retry.nodes[2].prompt, 'qwen21_stock_edit', []]);
  assert.ok(rejected.agentNote.startsWith('质检废片(I03)：'));
  assert.equal(rejected.agentNote.length, 40);
  assert.equal(rejected.assetId, 'bad-shot-4');
  assert.ok(!paused.edges.some(edge => edge.sourceId === rejected.id || edge.targetId === rejected.id));
  assert.equal(f.runner.asset('bad-shot-4', 'image'), true);
  assert.deepEqual(f.deletedAssets.map(event => event.asset_id), ['bad-shot-1', 'bad-shot-2', 'bad-shot-3']);
  assert.deepEqual([shot.status, shot.pipelineState, shot.qcState, shot.qcRetries, shot.assetId, shot.jobId],
    ['failed', 'paused', 'failed_paused', 3, undefined, undefined]);
  assert.match(shot.error, /废片已另存为 I04/);
  assert.equal(downstreamAndReject.filter(item => item.pipelineKind !== 'video_upscale').length, 2);
  assert.ok(downstreamAndReject.every(item => item.type === 'video' && item.pipelineState === 'paused' && !item.jobId));
  assert.deepEqual(f.submitted.map(job => [job.tool, job.request.priority]), [
    ['edit_image', JOB_PRIORITY.PIPELINE_FOLLOWUP], ...Array.from({ length: 3 }, () => ['edit_image', JOB_PRIORITY.QC_RETRY]),
  ]);
  assert.equal(f.inspectImage.mock.callCount(), 4);
  assert.equal(director.mock.callCount(), 1);
  await f.runner.advance(f.canvas.id, f.jobs.get('job-4'));
  assert.deepEqual(await f.canvasStore.load(f.canvas.id), paused);
  assert.equal(continueAct.mock.callCount(), 0);
  assert.deepEqual(paused.directorContinuation, f.canvas.directorContinuation);
  const journal = await f.canvasStore.journal.recent(f.canvas.id);
  assert.match(journal[2].summary, /导演介入后自动补抽 I03（第 2 次）/);
  assert.match(journal[3].summary, /废片抽离保存为 I04 并暂停下游/);
  assert.deepEqual(journal[3].touched_refs, ['I03', 'I04']);
});

test('inspectGeneratedImage calls deepseek-flash in non-thinking multimodal mode and parses strict JSON', async t => {
  const f = await fixture(t);
  const fixtureJpeg = path.join(f.root, 'qc.jpg');
  await fs.writeFile(fixtureJpeg, 'jpeg-bytes');
  let sent;
  const verdict = await inspectGeneratedImage({
    asset: { asset_id: 'a1', type: 'image', path: fixtureJpeg },
    node: { refCode: 'I05', agentNote: '奶油厚涂女主半身定妆照' },
    config: { api_key: 'mock-key', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
    options: { imageThumbnail: async () => fixtureJpeg },
    fetchImpl: async (_url, options) => {
      sent = JSON.parse(options.body);
      return modelResponse({ content: '{"pass":true,"score":9,"defect":"","fix_hint":""}' });
    },
  });
  assert.equal(sent.model, 'deepseek-flash');
  assert.equal(sent.thinking?.type, 'disabled');
  assert.equal(sent.messages[0].role, 'user');
  assert.ok(sent.messages[0].content.some(part => part.type === 'image_url'));
  assert.match(sent.messages[0].content.find(part => part.type === 'text').text, /单手握持与双手握持/);
  assert.deepEqual(verdict, { skipped: false, pass: true, score: 9, defect: '', fixHint: '' });
});

test('director QC diagnosis sends the failed image and up to two references and parses wrapped repair and approval JSON', async t => {
  const root = await directory(t);
  const image = async id => {
    const file = path.join(root, id + '.jpg');
    await fs.writeFile(file, id);
    return { asset_id: id, type: 'image', path: file };
  };
  const [failed, character, scene, extra] = await Promise.all(['failed', 'character', 'scene', 'extra'].map(image));
  const shot = node('shot', { refCode: 'I03', modelId: 'qwen21_stock_edit', prompt: '@图1 港口握剑', agentNote: '女主拔剑' });
  const canvas = doc([
    node('character', { refCode: 'I01', status: 'completed', assetId: 'character', agentRole: 'anchor', agentNote: '银发角色' }),
    node('scene', { refCode: 'S01', type: 'stage3d', status: 'completed', assetId: 'scene', agentNote: '港口舞台' }),
    node('rejected', { refCode: 'I02', status: 'completed', assetId: 'rejected', agentRole: 'rejected', agentNote: '废片注释' }),
    node('pending', { refCode: 'I04', status: 'queued', assetId: 'old-image', agentNote: '排队图注释' }), shot,
  ], [{ sourceId: 'character', targetId: 'shot', kind: 'reference', slotIndex: 0 }]);
  const prompt = '@图1 银发女主在 @图2 港口站稳';
  const repair = { action: 'repair', reason: '姿势过难'.repeat(12), prompt, ref_node_refs: ['I01', 'S01'], model_id: 'qwen21_stock_t2i' };
  const approve = { action: 'approve', reason: '画面自然无畸形' };
  const replies = [
    '<think>内部草稿 {"action":"ignore"}</think>\n```json\n' + JSON.stringify(repair) + '\n```',
    '<think>放行推理</think>\n```\n' + JSON.stringify(approve) + '\n```',
    JSON.stringify({ ...repair, ref_node_refs: ['I01', 2] }),
    '{"action":"repair","prompt":"未写完"',
    '{"action":"repair","prompt":"简化握持姿势"}',
  ];
  const requests = [];
  const input = {
    asset: failed, node: shot, doc: canvas,
    referenceAssets: [{ asset: character, label: 'I01' }, { asset: scene, label: 'S01' }, { asset: extra, label: 'I05' }],
    catalog: stockCatalog, styleSkill: { name: '国漫厚涂', default_t2i_model: 'qwen21_stock_t2i', default_quality: 'hd', disable_lora: true },
    defect: '手部多指', fixHint: '简化手势',
    config: { api_key: 'mock-key', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
    options: { imageThumbnail: async asset => asset.path },
    fetchImpl: async (_url, { body }) => {
      requests.push(JSON.parse(body));
      return modelResponse({ content: replies.shift() });
    },
  };
  assert.deepEqual(await diagnoseQcFailureWithDirector(input), { ...repair, reason: repair.reason.slice(0, 40) });
  const request = requests[0];
  assert.equal(request.model, 'deepseek-flash');
  assert.equal(request.thinking.type, 'disabled');
  const parts = request.messages[0].content;
  assert.deepEqual(parts.filter(part => part.type === 'image_url')
    .map(part => Buffer.from(part.image_url.url.split(',')[1], 'base64').toString()), ['failed', 'character', 'scene']);
  const context = parts[0].text;
  for (const expected of ['I03 | modelId: qwen21_stock_edit', shot.prompt, '["I01"]', '女主拔剑', '手部多指', '简化手势',
    'I01 | anchor | 银发角色', 'S01 | stage3d | 港口舞台', 'qwen21_stock_t2i | image | 多图参考', '画质 hd | 关闭 LoRA']) {
    assert.ok(context.includes(expected), expected);
  }
  assert.doesNotMatch(context, /废片注释|排队图注释/);
  assert.deepEqual(await diagnoseQcFailureWithDirector(input), approve);
  assert.equal(await diagnoseQcFailureWithDirector(input), null);
  assert.equal(await diagnoseQcFailureWithDirector(input), null);
  assert.deepEqual(await diagnoseQcFailureWithDirector(input), { action: 'repair', reason: '', prompt: '简化握持姿势' });
  assert.equal(await diagnoseQcFailureWithDirector({ ...input, config: { ...input.config, model: 'local-qwen' } }), null);
  assert.equal(await diagnoseQcFailureWithDirector({ ...input, config: { ...input.config, api_key: '' } }), null);
  assert.equal(requests.length, 5);
});

test('QC rejects cyclic director references and falls back to the automatic hint without rewiring', async t => {
  const f = await qcFixture(t, {
    verdicts: [qcFailure('手部异常', '手势自然'), qcFailure('握持异常', '手指自然弯曲')],
    onQcDirectorRepair: async () => ({ action: 'repair', prompt: '@图1 错误参考', ref_node_refs: ['I03'] }),
  });
  await f.finish(1, 'bad-first');
  const retry = await f.finish(2, 'bad-second');
  assert.deepEqual(retry.edges, f.canvas.edges);
  assert.match(retry.nodes[2].prompt, /手指自然弯曲/);
  assert.doesNotMatch(retry.nodes[2].prompt, /错误参考|手势自然/);
  assert.equal(retry.nodes[2].qcRetries, 2);
  assert.equal(f.submitted[2].tool, 'edit_image');
  assert.match((await f.canvasStore.journal.recent(f.canvas.id)).at(-1).summary, /导演诊治降级/);
});

test('final QC rejection at the node limit keeps the last image on the paused shot', async t => {
  const f = await qcFixture(t, {
    verdicts: [qcFailure('脸部畸形', '五官清晰自然')],
  });
  await f.canvasStore.patch(f.canvas.id, data => ({ ...data, nodes: [
    ...data.nodes.map((item, i) => i === 2 ? { ...item, qcRetries: 3 } : item),
    ...Array.from({ length: 1000 - data.nodes.length }, (_, i) => node('placeholder-' + i)),
  ] }));
  const paused = await f.finish(1, 'final-shot');
  assert.equal(paused.nodes.length, 1000);
  assert.equal(paused.nodes[2].assetId, 'final-shot');
  assert.equal(paused.nodes[2].pipelineState, 'paused');
  assert.equal(paused.nodes[3].pipelineState, 'paused');
  assert.equal(f.runner.asset('final-shot', 'image'), true);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.deletedAssets.length, 0);
});

test('Stage3D bakes on CPU, feeds Qwen with an anchor, unlocks Fun Control after QC and derives Nomos 2x', async t => {
  const f = await fixture(t);
  const ready = [...catalog, { model_id: 'wan22_fun_control', mode: 'video', available: true, capabilities: { control_video: true } }];
  await f.asset('character-anchor');
  const source = await f.canvasStore.save('canvas-a', doc([node('anchor', { assetId: 'character-anchor', status: 'completed' })]));
  const plan = validatePlan({ actions: [
    { type: 'create_node', mode: 'stage3d', temp_ref: 'T1', stage3d_spec: { scene: 'classroom', duration: 3.5 } },
    action('T2', 'image', ['T1', 'I01']),
    action('T3', 'video', ['T2'], { control_node_ref: 'T1' }),
  ] }, source, { catalog: ready, autopilot: true, workspace: 'test-work', assetExists: () => true });
  const [, stage, image, video] = plan.doc.nodes;
  assert.deepEqual([stage.refCode, image.refCode, video.refCode], ['S01', 'I02', 'V01']);
  assert.deepEqual([plan.stats.gpuJobCount, plan.stats.pipelineCount, plan.launches.length], [2, 2, 3]);
  assert.equal(video.modelId, 'wan22_fun_control');
  assert.equal(video.duration, 3.5);
  await f.canvasStore.save(source.id, plan.doc);
  let bakes = 0, checks = 0;
  const runner = new CanvasPipelineRunner({ ...f,
    configStore: { read: async () => ({ api_key: 'mock' }) },
    inspectImage: async ({ asset, referenceAssets }) => {
      checks++;
      assert.equal(asset.asset_id, 'painted');
      assert.deepEqual(referenceAssets.map(item => item.asset.asset_id), ['stage-preview', 'character-anchor']);
      return { pass: true };
    },
    bakeStage3D: async ({ spec, canvasId, nodeId, workspaceId }) => {
      bakes++;
      assert.deepEqual([spec.scene, canvasId, nodeId, workspaceId], ['classroom', source.id, stage.id, 'test-work']);
      await f.asset('stage-preview');
      await f.asset('stage-depth', 'video');
      return { previewAssetId: 'stage-preview', controlVideoAssetId: 'stage-depth' };
    },
  });
  t.after(() => runner.close());
  await runner.advance(source.id);
  const baked = (await f.canvasStore.load(source.id)).nodes.find(n => n.id === stage.id);
  assert.deepEqual([baked.assetId, baked.controlVideoAssetId, baked.status, baked.pipelineState],
    ['stage-preview', 'stage-depth', 'completed', 'completed']);
  assert.match(baked.stage3dBakeHash, /^[a-f0-9]{64}$/);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.submitted[0].request.model_id, 'qwen21_stock_t2i');
  assert.deepEqual(f.submitted[0].request.reference_asset_ids, ['stage-preview', 'character-anchor']);
  await f.completeJob(1, 'completed', 'painted', 'image');
  const videoQueued = await f.awaitCanvas(canvas => canvas.nodes.find(n => n.id === video.id)?.jobId);
  assert.equal(videoQueued.nodes.find(n => n.id === image.id).qcState, 'passed');
  assert.equal(videoQueued.nodes.find(n => n.id === video.id).controlVideoAssetId, 'stage-depth');
  assert.equal(videoQueued.edges.find(edge => edge.role === 'control_video').referenceAssetId, 'stage-depth');
  const motion = f.submitted[1].request;
  assert.deepEqual([motion.model_id, motion.asset_id, motion.control_video_asset_id, motion.frames], ['wan22_fun_control', 'painted', 'stage-depth', 57]);
  await f.completeJob(2, 'completed', 'raw-motion', 'video');
  await f.awaitCanvas(canvas => canvas.nodes.some(n => n.pipelineKind === 'video_upscale' && n.jobId));
  assert.equal(f.submitted[2].tool, 'upscale_video');
  assert.deepEqual([f.submitted[2].request.asset_id, f.submitted[2].request.upscaler, f.submitted[2].request.scale], ['raw-motion', 'nomos2x', 2]);
  await f.completeJob(3, 'completed', 'motion-2x', 'video');
  const finished = await f.awaitCanvas(canvas => canvas.nodes.some(n => n.assetId === 'motion-2x'));
  assert.equal(finished.nodes.find(n => n.id === video.id).assetId, 'raw-motion');
  assert.deepEqual([bakes, checks], [1, 1]);
  const edited = validatePlan({ actions: [{ type: 'update_node', ref: 'S01', stage3d_spec: { camera: { preset: 'push_in' } } }] },
    finished, { catalog: ready });
  const rebake = edited.doc.nodes.find(n => n.id === stage.id);
  assert.equal(rebake.stage3dSpec.scene, 'classroom');
  assert.equal(rebake.stage3dSpec.camera.preset, 'push_in');
  assert.equal(rebake.controlVideoAssetId, undefined);
  assert.equal(rebake.pipelineState, 'waiting_upstream');
  assert.equal(edited.stats.gpuJobCount, 0);
});

test('a pending video control edge waits for the upstream V node and selects Fun Control when its clip arrives', async t => {
  const f = await fixture(t);
  const ready = [...catalog, { model_id: 'wan22_fun_control', mode: 'video', available: true }];
  const source = await f.canvasStore.save('canvas-a', doc());
  const plan = validatePlan({ actions: [
    action('T1', 'video'), action('T2', 'video', [], { control_node_ref: 'T1' }),
  ] }, source, { catalog: ready });
  const [parent, child] = plan.doc.nodes;
  // A manually authored node can arrive with the legacy default model.
  child.modelId = 'wan22_cinema_i2v';
  await f.canvasStore.save(source.id, plan.doc);
  const runner = new CanvasPipelineRunner({ ...f, aigcSvc: { ...f.aigcSvc, models: async () => ({ catalog: ready }) } });
  t.after(() => runner.close());
  assert.equal((await runner.advance(source.id)).length, 1);
  assert.equal(f.submitted[0].tool, 'generate_video');
  assert.equal((await f.canvasStore.load(source.id)).nodes.find(n => n.id === child.id).pipelineState, 'waiting_upstream');
  await f.completeJob(1, 'completed', 'control-v01', 'video');
  const canvas = await f.awaitCanvas(current => current.nodes.find(n => n.id === child.id)?.jobId);
  assert.equal(canvas.nodes.find(n => n.id === parent.id).assetId, 'control-v01');
  assert.equal(canvas.nodes.find(n => n.id === child.id).modelId, 'wan22_fun_control');
  assert.equal(f.submitted[1].request.control_video_asset_id, 'control-v01');
  assert.equal(f.submitted[1].request.asset_id, '');
});

test('Stage3D plus a painted frame prefers Control-Camera and dispatches the current trajectory', async t => {
  const f = await fixture(t);
  const available = [...catalog,
    { model_id: 'wan22_fun_camera', mode: 'video', available: true },
    { model_id: 'wan22_fun_control', mode: 'video', available: true }];
  const spec = defaultStage3DSpec({ aspectRatio: '9:16', duration: 3.5, camera: { preset: 'orbit_right', from: [0, 1.45, 3.6] } });
  const frame = node('painted', { assetId: 'painted', status: 'completed' });
  const stage = node('stage', { type: 'stage3d', stage3dSpec: spec, status: 'completed' });
  await f.asset('painted');
  const source = await f.canvasStore.save('canvas-a', doc([frame, stage]));
  const create = extra => action('T1', 'video', ['I01'], { control_node_ref: 'S01', ...extra });
  const plan = validatePlan({ actions: [create({ aspect_ratio: '16:9', duration: 7 })] }, source, { catalog: available });
  const video = plan.doc.nodes.at(-1);
  assert.deepEqual([video.modelId, video.aspectRatio, video.duration, video.cameraSpec], ['wan22_fun_camera', '9:16', 3.5, spec.camera]);
  assert.equal(validatePlan({ actions: [create({ model_id: 'wan22_fun_control' })] }, source, { catalog: available }).doc.nodes.at(-1).modelId, 'wan22_fun_control');
  const fallback = validatePlan({ actions: [action('T1', 'video', [], { control_node_ref: 'S01' })] }, source, { catalog: available });
  assert.equal(fallback.doc.nodes.at(-1).modelId, 'wan22_fun_control');
  const fallbackOffline = validatePlan({ actions: [create()] }, source, { catalog: available.filter(model => model.model_id !== 'wan22_fun_camera') });
  assert.equal(fallbackOffline.doc.nodes.at(-1).modelId, 'wan22_fun_control');
  assert.throws(() => validatePlan({ actions: [action('T1', 'video', [], { model_id: 'wan22_fun_camera', camera_preset: 'Static' })] },
    source, { catalog: available }), /首帧/);
  assert.throws(() => validatePlan({ actions: [action('T1', 'video', ['I01'], { model_id: 'wan22_fun_camera', camera_preset: 'Static', duration: 10 })] },
    source, { catalog: available }), /仅支持/);
  assert.throws(() => validatePlan({ actions: [action('T1', 'video', ['I01'], { model_id: 'wan22_fun_camera' })] },
    source, { catalog: available }), /相机轨迹/);
  const manual = validatePlan({ actions: [action('T1', 'video', ['I01'], { model_id: 'wan22_fun_camera', camera_preset: 'Static' })] },
    source, { catalog: available });
  assert.equal(pipelineJobInput(manual.doc, manual.doc.nodes.at(-1)).input.camera_preset, 'Static');

  const updated = defaultStage3DSpec({ aspectRatio: '4:3', duration: 7, camera: { preset: 'push_in' } });
  plan.doc.nodes.find(n => n.id === stage.id).stage3dSpec = updated;
  const bound = validatePlan({ actions: [{ type: 'update_node', ref: 'V01', control_node_ref: 'S01' }] }, plan.doc, { catalog: available });
  const updatedVideo = bound.doc.nodes.at(-1);
  assert.deepEqual([updatedVideo.aspectRatio, updatedVideo.duration, updatedVideo.cameraSpec], ['4:3', 7, updated.camera]);
  const stylePack = { id: 'anime-video', name: '奶油国漫', prompt: '奶油国漫', scope: 'video' };
  updatedVideo.stylePack = stylePack;
  await f.canvasStore.save(source.id, bound.doc);
  const runner = new CanvasPipelineRunner(f);
  t.after(() => runner.close());
  assert.equal((await runner.advance(source.id)).length, 1);
  const request = f.submitted[0].request;
  assert.equal(request.asset_id, 'painted');
  assert.equal(request.model_id, 'wan22_fun_camera');
  assert.equal(request.frames, 113);
  assert.equal(request.control_video_asset_id, undefined);
  assert.deepEqual(request.camera_spec, updated.camera);
  assert.deepEqual(request.style_snapshot, stylePack);
});

test('video plans map camera first/last and Fun Control first/last/character through the runner', async t => {
  const f = await fixture(t);
  await f.asset('back');
  await f.asset('ending');
  await f.asset('face');
  await f.asset('pose', 'video');
  const source = await f.canvasStore.save('canvas-a', doc([
    node('back', { refCode: 'I01', assetId: 'back', status: 'completed' }),
    node('ending', { refCode: 'I02', assetId: 'ending', status: 'completed' }),
    node('face', { refCode: 'I03', assetId: 'face', status: 'completed' }),
    node('pose', { refCode: 'V01', type: 'video', assetId: 'pose', status: 'completed' })
  ]));
  const ready = [...catalog, ...['wan22_fun_camera', 'wan22_fun_control', 'wan22_cinema_i2v']
    .map(model_id => ({ model_id, mode: 'video', available: true }))];
  const camera = action('T1', 'video', ['I01', 'I02'], { model_id: 'wan22_fun_camera', camera_preset: 'Pan Left' });
  const control = action('T2', 'video', ['I01', 'I02', 'I03'], { model_id: 'wan22_fun_control', control_node_ref: 'V01' });
  const options = { catalog: ready, autoExecute: true, assetExists: () => true };
  for (const model_id of ['wan22_cinema_i2v', 'minimax_h3_standard']) {
    assert.throws(() => validatePlan({ actions: [{ ...camera, model_id }] }, source, options),
      { code: 'INVALID_CANVAS_PLAN' });
  }
  assert.throws(() => validatePlan({ actions: [{ ...camera, ref_node_refs: control.ref_node_refs }] }, source, options), /最多 2 张/);
  const plan = validatePlan({ actions: [camera, control] }, source, options);
  // Simulate older persisted data sliding past validation with an incompatible model.
  const saved = await f.canvasStore.save(source.id, plan.doc);
  const [cameraNode, controlNode] = saved.nodes.slice(-2);
  const oldNode = { ...cameraNode, id: 'old', refCode: 'V04', modelId: 'wan22_cinema_i2v' };
  saved.nodes.push(oldNode);
  saved.edges.push(...saved.edges.filter(edge => edge.targetId === cameraNode.id)
    .map(edge => ({ ...edge, id: edge.id + '-old', targetId: oldNode.id })));
  await f.canvasStore.save(source.id, saved);
  const runner = new CanvasPipelineRunner(f);
  t.after(() => runner.close());
  assert.equal((await runner.advance(source.id)).length, 2);
  const [a, b] = [cameraNode, controlNode].map(item => f.submitted.find(job => job.request.model_id === item.modelId).request);
  assert.deepEqual([a.asset_id, a.first_frame_asset_id, a.end_frame_asset_id, a.ref_image_asset_id],
    ['back', 'back', 'ending', undefined]);
  assert.deepEqual([b.asset_id, b.first_frame_asset_id, b.end_frame_asset_id, b.ref_image_asset_id, b.control_video_asset_id],
    ['back', 'back', 'ending', 'face', 'pose']);
  assert.equal((await f.canvasStore.load(source.id)).nodes.find(item => item.id === 'old').status, 'failed');
});

const speechCatalog = [...catalog,
  { model_id: 'qwen3_tts', mode: 'audio', available: true },
  { model_id: 'wan22_s2v', mode: 'video', available: true },
  { model_id: 'video_audio_mux', mode: 'audio', available: true, hidden: true },
  { model_id: 'wan22_cinema_i2v', mode: 'video', available: true },
  { model_id: 'mmaudio_v2a', mode: 'audio', available: true },
];

test('zero-padded temporary references link speech, persist the character anchor and appear in director context', async t => {
  const f = await fixture(t);
  const source = await f.canvasStore.save('canvas-a', doc());
  const options = { catalog: speechCatalog, memory: await f.canvasStore.memory.read(source.id) };
  const actions = [
    action('T01', 'audio', [], { speaker_name: '林雾', voice_instruct: '清冷女声', prompt: '你回来了。' }),
    action('T02', 'audio', ['T1'], { model_id: 'qwen3_tts', speaker_name: '林雾', prompt: '进来吧。' }),
    { type: 'update_project_memory', patch: { entities: [
      { id: 'lin', kind: 'character', name: '林雾', voice_anchor_ref: 'T01', voice_instruct: '清冷女声' }
    ] } }
  ];
  const raw = { actions, journal_entry: { summary: '完成 T01 后接 T02', touched_refs: ['T01', 'T02'] } };
  const plan = validatePlan(raw, source, options);
  assert.deepEqual(plan.doc.nodes.map(n => [n.refCode, n.type, n.modelId, n.pipelineKind]), [
    ['A01', 'audio', 'qwen3_tts', 'speech_tts'], ['A02', 'audio', 'qwen3_tts', 'speech_tts']
  ]);
  assert.equal(plan.doc.refCounters.A, 2);
  assert.deepEqual(plan.journalEntry.touched_refs, ['A01', 'A02']);
  assert.match(plan.journalEntry.summary, /A01.*A02/);
  const automatic = validatePlan({ actions: actions.slice(0, 2) }, source, options);
  assert.equal(automatic.memory.entities[0].voice_anchor_ref, 'A01');
  assert.throws(() => validatePlan({ actions: [actions[0], { ...actions[1], temp_ref: 'T1' }] }, source, options), /临时编号/);
  await f.canvasStore.save(source.id, plan.doc);
  const { memory } = await f.canvasStore.memory.applyPatch(source.id, { entities: plan.memory.entities });
  assert.equal((await f.canvasStore.memory.read(source.id)).entities[0].voice_anchor_ref, 'A01');
  const messages = compileContext({ skills: [], doc: plan.doc, task: '处理 @A01', memory, catalog: speechCatalog });
  for (const term of ['qwen3_tts', '台词与音色克隆', 'wan22_s2v', '对口型说话', 'mmaudio_v2a', '场景环境音效']) {
    assert.ok(messages[0].content.includes(term));
  }
  assert.match(messages[1].content, /A01 \| AUDIO\(waiting_upstream\).*林雾 · 清冷女声/);
  const runner = new CanvasPipelineRunner(f);
  t.after(() => runner.close());
  await runner.advance(source.id);
  assert.equal(f.submitted.length, 1);
  assert.deepEqual([f.submitted[0].tool, f.submitted[0].request.text, f.submitted[0].request.request_snapshot.voice_mode],
    ['generate_speech', '你回来了。', 'voice_design']);
  await f.completeJob(1, 'completed', 'anchor-wav', 'audio');
  await f.awaitCanvas(canvas => canvas.nodes.find(n => n.refCode === 'A02')?.jobId);
  assert.deepEqual([f.submitted[1].tool, f.submitted[1].request.text, f.submitted[1].request.ref_audio_asset_id,
    f.submitted[1].request.request_snapshot.voice_mode], ['generate_speech', '进来吧。', 'anchor-wav', 'voice_clone']);
  await f.completeJob(2, 'completed', 'clone-wav', 'audio');
  await f.awaitCanvas(canvas => canvas.nodes.find(n => n.refCode === 'A02')?.assetId === 'clone-wav');
});

test('S2V waits for image QC and audio, then upscales the explicit mux result', async t => {
  const f = await fixture(t);
  const source = await f.canvasStore.save('canvas-a', doc());
  const runner = new CanvasPipelineRunner({ ...f, configStore: { read: async () => ({ api_key: 'mock' }) },
    inspectImage: async () => ({ pass: true }) });
  t.after(() => runner.close());
  const actions = [
    action('T01', 'image'),
    action('T02', 'audio', [], { model_id: 'qwen3_tts', prompt: '你终于回来了。' }),
    action('T03', 'video', ['T01'], { model_id: 'wan22_s2v', audio_node_ref: 'T02', duration: 10 }),
    { type: 'create_node', temp_ref: 'T04', mode: 'video', model_id: 'video_audio_mux', ref_node_refs: ['T03'], audio_node_ref: 'T02' },
  ];
  const options = { catalog: speechCatalog, autopilot: true };
  assert.throws(() => validatePlan({ actions: actions.slice(0, 2).concat({ ...actions[2], audio_node_ref: 'T01' }) }, source, options), /Axx/);
  const plan = validatePlan({ actions }, source, options);
  const [, , video, mux] = plan.doc.nodes;
  assert.deepEqual([video.refCode, video.modelId, mux.refCode, mux.pipelineKind], ['V01', 'wan22_s2v', 'V02', 'video_mux']);
  assert.equal(plan.doc.nodes.length, 4);
  assert.equal(plan.doc.edges.filter(edge => edge.role === 'audio_track').length, 2);
  await f.canvasStore.save(source.id, plan.doc);
  await runner.advance(source.id);
  assert.deepEqual(f.submitted.map(job => job.tool), ['generate_image', 'generate_speech']);
  await f.completeJob(1, 'completed', 'painted-frame');
  await f.awaitCanvas(canvas => canvas.nodes[0].qcState === 'passed');
  assert.equal(f.submitted.length, 2);
  await f.completeJob(2, 'completed', 'spoken-line', 'audio');
  const loaded = await f.awaitCanvas(canvas => canvas.nodes.find(n => n.id === video.id)?.jobId);
  assert.equal(loaded.nodes.find(n => n.id === video.id).audioAssetId, 'spoken-line');
  assert.deepEqual([f.submitted[2].tool, f.submitted[2].request.model_id, f.submitted[2].request.asset_id, f.submitted[2].request.audio_asset_id],
    ['generate_video', 'wan22_s2v', 'painted-frame', 'spoken-line']);
  await f.completeJob(3, 'completed', 'synced-video', 'video');
  await f.awaitCanvas(canvas => canvas.nodes.find(n => n.id === mux.id)?.jobId);
  const mixed = f.submitted.find(job => job.tool === 'mux_video_audio');
  assert.deepEqual([mixed.request.video_asset_id, mixed.request.audio_asset_id], ['synced-video', 'spoken-line']);
  assert.equal(f.submitted.some(job => job.tool === 'upscale_video'), false);
  await f.completeJob(Number(mixed.job_id.slice(4)), 'completed', 'muxed-video', 'video');
  const done = await f.awaitCanvas(canvas => canvas.nodes.some(n => n.pipelineKind === 'video_upscale' && n.jobId));
  assert.deepEqual([f.submitted.at(-1).tool, f.submitted.at(-1).request.asset_id, f.submitted.at(-1).request.upscaler],
    ['upscale_video', 'muxed-video', 'nomos2x']);
  assert.equal(done.nodes.find(n => n.id === video.id).assetId, 'synced-video');
});

test('ordinary video with audio_node_ref automatically derives and runs a single narration mux', async t => {
  const f = await fixture(t);
  await f.asset('still');
  const source = await f.canvasStore.save('canvas-a', doc([node('still', { assetId: 'still', status: 'completed' })]));
  const actions = [
    action('T01', 'audio', [], { model_id: 'qwen3_tts', prompt: '那天晚上。' }),
    action('T02', 'video', ['I01'], { model_id: 'wan22_cinema_i2v', audio_node_ref: 'T01' }),
  ];
  const options = { catalog: speechCatalog };
  const plan = validatePlan({ actions }, source, options);
  assert.deepEqual(plan.doc.nodes.slice(1).map(n => [n.refCode, n.modelId]), [
    ['A01', 'qwen3_tts'], ['V01', 'wan22_cinema_i2v'], ['V02', 'video_audio_mux']
  ]);
  const explicit = validatePlan({ actions: actions.concat({ type: 'create_node', temp_ref: 'T03', mode: 'video',
    model_id: 'video_audio_mux', ref_node_refs: ['T02'], audio_node_ref: 'T01' }) }, source, options);
  assert.equal(explicit.doc.nodes.filter(n => n.pipelineKind === 'video_mux').length, 1);
  await f.canvasStore.save(source.id, plan.doc);
  const runner = new CanvasPipelineRunner(f);
  t.after(() => runner.close());
  await runner.advance(source.id);
  assert.deepEqual(f.submitted.map(job => job.tool), ['generate_speech', 'generate_video']);
  assert.equal(f.submitted[1].request.audio_asset_id, undefined);
  await f.completeJob(2, 'completed', 'silent-motion', 'video');
  await f.awaitCanvas(canvas => canvas.nodes.find(n => n.refCode === 'V01')?.assetId);
  assert.equal(f.submitted.length, 2);
  await f.completeJob(1, 'completed', 'voiceover', 'audio');
  await f.awaitCanvas(canvas => canvas.nodes.find(n => n.refCode === 'V02')?.jobId);
  assert.deepEqual([f.submitted[2].tool, f.submitted[2].request.video_asset_id, f.submitted[2].request.audio_asset_id],
    ['mux_video_audio', 'silent-motion', 'voiceover']);
});

test('MMAudio completes before Nomos starts on its voiced output', async t => {
  const f = await fixture(t);
  const available = [...catalog, { model_id: 'mmaudio_v2a', mode: 'audio', available: true }];
  const prompt = 'light rain on roof tiles, soft cloth rustle, distant footsteps on stone';
  const source = await f.canvasStore.save('canvas-a', doc([node('image')]));
  const audio = refs => ({ type: 'create_node', mode: 'audio', temp_ref: 'T2', model_id: 'mmaudio_v2a', ref_node_refs: refs, prompt });
  assert.throws(() => validatePlan({ actions: [audio(['I01'])] }, source, { catalog: available }), /上游视频/);
  assert.throws(() => validatePlan({ actions: [audio([])] }, source, { catalog: available }), /上游视频/);
  const plan = validatePlan({ actions: [action('T1', 'video'), audio(['T1'])] }, source, { catalog: available, autopilot: true });
  const [raw, dubbed] = plan.doc.nodes.filter(n => n.type === 'video' && n.pipelineKind !== 'video_upscale');
  assert.deepEqual([dubbed.refCode, dubbed.type, dubbed.pipelineKind, dubbed.modelId, dubbed.autopilotUpscale, dubbed.agentNote, dubbed.prompt],
    ['V02', 'video', 'video_audio', 'mmaudio_v2a', false, '44kHz 视频配音', prompt]);
  assert.ok(plan.doc.edges.some(e => e.sourceId === raw.id && e.targetId === dubbed.id && e.kind === 'derive' && e.referenceAssetId === null));
  assert.equal(plan.doc.nodes.filter(n => n.pipelineKind === 'video_upscale').length, 0);
  await f.canvasStore.save(source.id, plan.doc);
  let audioCalls = 0;
  const runner = new CanvasPipelineRunner({ ...f, aigcSvc: { ...f.aigcSvc, addVideoAudio: (args, ctx) => {
    audioCalls++;
    assert.equal(ctx.allow_queue, true);
    return f.aigcSvc.call('add_video_audio', args);
  } } });
  t.after(() => runner.close());
  assert.equal((await runner.advance(source.id)).length, 1);
  assert.equal(audioCalls, 0);
  await f.completeJob(1, 'completed', 'silent-film', 'video');
  const queued = await f.awaitCanvas(canvas => canvas.nodes.find(n => n.id === dubbed.id)?.jobId);
  assert.equal(queued.nodes.find(n => n.id === raw.id).upscaleState, 'skipped');
  assert.equal(queued.nodes.find(n => n.id === dubbed.id).autopilotUpscale, true);
  assert.equal(queued.nodes.some(n => n.pipelineKind === 'video_upscale'), false);
  assert.deepEqual(f.submitted.map(job => job.tool), ['generate_video', 'add_video_audio']);
  const audioJob = f.jobs.get(queued.nodes.find(n => n.id === dubbed.id).jobId);
  assert.deepEqual([audioCalls, audioJob.tool, audioJob.request.asset_id, audioJob.request.prompt, audioJob.request.duration_sec],
    [1, 'add_video_audio', 'silent-film', prompt, 5]);
  assert.equal(audioJob.request.request_snapshot.canvas_id, source.id);
  await f.completeJob(Number(audioJob.job_id.slice(4)), 'completed', 'sound-film', 'video');
  const saved = await f.awaitCanvas(canvas => canvas.nodes.some(n => n.pipelineKind === 'video_upscale' && n.jobId));
  const result = saved.nodes.find(n => n.id === dubbed.id);
  assert.deepEqual([result.status, result.pipelineState, result.sourceAssetId], ['completed', 'completed', 'silent-film']);
  const upscale = saved.nodes.find(n => n.pipelineKind === 'video_upscale');
  assert.ok(saved.edges.some(e => e.sourceId === dubbed.id && e.targetId === upscale.id && e.referenceAssetId === 'sound-film'));
  const job = f.jobs.get(upscale.jobId);
  assert.deepEqual([job.tool, job.request.asset_id, job.request.upscaler, job.request.scale], ['upscale_video', 'sound-film', 'nomos2x', 2]);
  assert.equal(saved.nodes.find(n => n.id === raw.id).assetId, 'silent-film');
});

test('an existing Nomos placeholder follows a reference edge through MMAudio and the final narration mux', async t => {
  const f = await fixture(t);
  await f.asset('dialogue', 'audio');
  const source = await f.canvasStore.save('canvas-a', doc([node('dialogue', { type: 'audio', refCode: 'A01', assetId: 'dialogue', status: 'completed' })]));
  const actions = [
    action('T1', 'video'),
    action('T2', 'audio', ['T1'], { model_id: 'mmaudio_v2a' }),
    action('T3', 'video', ['T2'], { model_id: 'video_audio_mux', audio_node_ref: 'A01' }),
    action('T4', 'video', ['T1'], { model_id: 'nomos2x_video' }),
  ];
  const { doc: planned } = validatePlan({ actions }, source, { catalog: speechCatalog, autopilot: true });
  const [, raw, dubbed, mux, upscale] = planned.nodes;
  planned.edges.find(edge => edge.sourceId === raw.id && edge.targetId === dubbed.id).kind = 'reference';
  await f.canvasStore.save(source.id, planned);
  const runner = new CanvasPipelineRunner(f);
  t.after(() => runner.close());
  await runner.advance(source.id);
  await f.completeJob(1, 'completed', 'silent', 'video');
  await f.awaitCanvas(canvas => canvas.nodes.find(n => n.id === dubbed.id)?.jobId);
  assert.deepEqual(f.submitted.map(job => job.tool), ['generate_video', 'add_video_audio']);
  await f.completeJob(2, 'completed', 'ambience', 'video');
  await f.awaitCanvas(canvas => canvas.nodes.find(n => n.id === mux.id)?.jobId);
  const muxJob = f.submitted.at(-1);
  assert.deepEqual(f.submitted.map(job => job.tool), ['generate_video', 'add_video_audio', 'mux_video_audio']);
  assert.deepEqual([muxJob.request.video_asset_id, muxJob.request.audio_asset_id], ['ambience', 'dialogue']);
  await f.completeJob(3, 'completed', 'mixed', 'video');
  const done = await f.awaitCanvas(canvas => canvas.nodes.find(n => n.id === upscale.id)?.jobId);
  assert.equal(done.nodes.filter(n => n.pipelineKind === 'video_upscale').length, 1);
  assert.equal(done.edges.find(edge => edge.targetId === upscale.id).sourceId, mux.id);
  assert.deepEqual([f.submitted.at(-1).tool, f.submitted.at(-1).request.asset_id], ['upscale_video', 'mixed']);
});

test('MMAudio completion indexes inherited video metadata and records the original video as parent', async t => {
  const f = await fixture(t);
  await f.asset('silent', 'video');
  const index = f.openIndex();
  try {
    index.db.prepare('UPDATE assets SET width=864, height=480, duration=5.12 WHERE asset_id=?').run('silent');
  } finally { index.close(); }
  const outputRoot = path.join(f.managed, 'AgentGateway');
  await fs.mkdir(outputRoot);
  const filename = 'mmaudio-test.mp4';
  await fs.writeFile(path.join(outputRoot, filename), 'mock compositor output');
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', file => realpath(file === OUTPUTS_DIR ? f.managed : file));
  t.mock.method(AssetIndex.prototype, 'approved', async file => {
    const resolved = await realpath(file);
    assert.equal(path.dirname(resolved), await realpath(outputRoot));
    return resolved;
  });
  const job = {
    job_id: 'audio-job', type: 'add_video_audio', status: 'persisting',
    request: { asset_id: 'silent', prompt: 'footsteps', duration_sec: 5 },
    outputs: { save: { gifs: [{ type: 'output', subfolder: 'AgentGateway', filename }] } }
  };
  const service = new AigcService(f.root, { dbFile: f.dbFile });
  service.status = async () => ({ ok: true, ...job });
  service.save = async () => {};
  const result = await service.output(job.job_id);
  assert.equal(result.status, 'completed', result.message);
  const persisted = f.openIndex();
  try {
    const id = result.outputs[0].asset_id;
    const row = persisted.db.prepare('SELECT width,height,duration,workflow FROM assets WHERE asset_id=?').get(id);
    assert.deepEqual({ ...row }, { width: 864, height: 480, duration: 5.12, workflow: 'MMAudio 44kHz 视频配音' });
    const lineage = persisted.db.prepare('SELECT parent_asset_id,operation FROM asset_lineage WHERE asset_id=?').get(id);
    assert.deepEqual({ ...lineage }, { parent_asset_id: 'silent', operation: 'add_video_audio' });
  } finally { persisted.close(); }
});

test('coerceStage3DSpec tolerates off-enum values, preserves top-level aspect_ratio/duration, and falls back to agent_note for prompt', () => {
  const plan = validatePlan({
    actions: [
      {
        type: 'create_node',
        temp_ref: 'T1',
        mode: 'stage3d',
        agent_note: '天台俯拍白模预演',
        aspect_ratio: '9:16',
        duration: 3.5,
        stage3d_spec: {
          scene: 'rooftop_night',
          actors: [{ name: '沈璃', pose: 'running_fast', position: ['0', 0, '0'], rotationY: '180' }],
          props: [{ kind: 'column', position: [-1.2, 0, 1.5] }, { kind: 'magical_sword', position: [0, 1, 0] }],
          camera: { preset: 'dolly_in', from: [0, '1.4', 3.5] },
        },
      },
      {
        type: 'create_node',
        temp_ref: 'T2',
        mode: 'image',
        ref_node_refs: ['T1'],
        agent_note: '蓝紫暮色天台仰拍沈璃精绘首帧',
      },
    ],
  }, doc(), { catalog });
  const stage = plan.doc.nodes.find(n => n.refCode === 'S01');
  const frame = plan.doc.nodes.find(n => n.refCode === 'I01');
  assert.equal(stage.aspectRatio, '9:16');
  assert.equal(stage.duration, 3.5);
  assert.equal(stage.stage3dSpec.scene, 'street');
  assert.equal(stage.stage3dSpec.actors[0].pose, 'walk');
  assert.equal(stage.stage3dSpec.actors[0].rotationY, 180);
  assert.deepEqual(stage.stage3dSpec.props.map(p => p.kind), ['pillar']);
  assert.equal(stage.stage3dSpec.camera.preset, 'push_in');
  assert.equal(frame.prompt, '蓝紫暮色天台仰拍沈璃精绘首帧');
  assert.ok(plan.warnings.some(w => w.includes('缺少生成提示词')));
});

test('compileContext hides upscale models and validatePlan adopts manual nomos2x_video nodes without duplicating autopilot upscales', () => {
  const fullCatalog = [
    ...catalog,
    { model_id: 'wan22_fun_control', mode: 'video', available: true, capabilities: { control_video: true } },
    { model_id: 'wan22_fun_camera', mode: 'video', available: true, capabilities: { camera_control: true } },
    { model_id: 'mmaudio_v2a', mode: 'audio', available: true, capabilities: { video_audio: true } },
    { model_id: 'nomos2x_video', mode: 'upscale', available: true, capabilities: { scales: [2, 4] } },
    { model_id: 'seedvr2_upscale', mode: 'upscale', available: true, capabilities: { scales: [2, 4] } },
  ];
  const messages = compileContext({ skills: [], doc: doc(), task: '生成一条 16:9 视频', memory: defaultMemory('canvas-a'), catalog: fullCatalog });
  assert.doesNotMatch(messages[0].content, /nomos2x_video|seedvr2_upscale/);
  assert.match(messages[0].content, /\["wan22_fun_camera","video","3D运镜"\]/);
  assert.match(messages[0].content, /\["wan22_fun_control","video","骨骼控制"\]/);
  assert.match(messages[0].content, /\["mmaudio_v2a","audio","场景环境音效"\]/);

  const plan = validatePlan({
    actions: [
      { type: 'create_node', temp_ref: 'T1', mode: 'stage3d', aspect_ratio: '16:9', duration: 5, stage3d_spec: { scene: 'street' } },
      { type: 'create_node', temp_ref: 'T2', mode: 'image', ref_node_refs: ['T1'], aspect_ratio: '16:9', prompt: '以 @图1 为构图精绘首帧' },
      { type: 'create_node', temp_ref: 'T3', mode: 'video', model_id: 'wan22_fun_control', ref_node_refs: ['T2'], control_node_ref: 'T1', aspect_ratio: '16:9', resolution: '480p', duration: 5, prompt: '高级唯美奶油厚涂国漫插画质感，缓慢环绕推进' },
      { type: 'create_node', temp_ref: 'T4', mode: 'video', model_id: 'nomos2x_video', ref_node_refs: ['T3'], aspect_ratio: '16:9', agent_note: '2× 超分占位' },
      { type: 'arrange_nodes', refs: ['T1', 'T2', 'T3', 'T4'], layout: 'grid', columns: 2, anchor: 'free_space' },
    ],
  }, doc(), { catalog: fullCatalog, autopilot: true, workspace: 'work-a' });
  const upscales = plan.doc.nodes.filter(n => n.pipelineKind === 'video_upscale');
  assert.equal(upscales.length, 1);
  assert.equal(upscales[0].modelId, 'nomos2x_video');
  assert.equal(upscales[0].pipelineState, 'waiting_upstream');
  assert.equal(upscales[0].upscaleState, 'pending');
  assert.equal(upscales[0].pipelineWorkspaceId, 'work-a');
  const video = plan.doc.nodes.find(n => n.modelId === 'wan22_fun_control');
  assert.ok(plan.doc.edges.some(e => e.sourceId === video.id && e.targetId === upscales[0].id && e.kind === 'derive'));
  assert.ok(plan.warnings.some(w => w.includes('2× 超分节点')));
});

test('parseToolJson recovers stray trailing closing braces without masking real syntax errors', () => {
  const valid = JSON.stringify({ reply: '开始制片', actions: [{ type: 'create_node', temp_ref: 'T1', mode: 'image', prompt: '角色 {金纹}' }] });
  assert.deepEqual(parseToolJson(valid + '}'), JSON.parse(valid));
  assert.deepEqual(parseToolJson('```json\n' + valid + '}}\n```'), JSON.parse(valid));
  assert.throws(() => parseToolJson('{"reply":"truncated"'));
  assert.throws(() => parseToolJson(valid + '}}}}}'));
});

test('jobPriority enforces 4-tier shot-finish scheduling (QC_RETRY > SHOT_FINISH > PIPELINE_FOLLOWUP > NORMAL)', () => {
  const parent = node('n-parent', { refCode: 'I01', status: 'completed', pipelineId: 'p1' });
  const qcNode = node('n-qc', { refCode: 'I02', pipelineId: 'p1', qcState: 'retrying', qcRetries: 1 });
  const shotAudio = node('n-audio', { refCode: 'V02', type: 'video', pipelineId: 'p1', pipelineKind: 'video_audio' });
  const nextVideo = node('n-video', { refCode: 'V03', type: 'video', pipelineId: 'p1' });
  const standalone = node('n-plain', { refCode: 'I09' });
  const canvas = doc(
    [parent, qcNode, shotAudio, nextVideo, standalone],
    [{ id: 'e1', sourceId: parent.id, targetId: nextVideo.id, kind: 'reference', slotIndex: 0 }]
  );
  assert.equal(jobPriority(canvas, qcNode, 'generate_image'), JOB_PRIORITY.QC_RETRY);
  assert.equal(jobPriority(canvas, shotAudio, 'add_video_audio'), JOB_PRIORITY.SHOT_FINISH);
  assert.equal(jobPriority(canvas, shotAudio, 'mux_video_audio'), JOB_PRIORITY.SHOT_FINISH);
  assert.equal(jobPriority(canvas, shotAudio, 'upscale_video'), JOB_PRIORITY.SHOT_FINISH);
  assert.equal(jobPriority(canvas, shotAudio, 'generate_speech'), JOB_PRIORITY.SHOT_FINISH);
  assert.equal(jobPriority(canvas, nextVideo, 'generate_video'), JOB_PRIORITY.PIPELINE_FOLLOWUP);
  assert.equal(jobPriority(canvas, standalone, 'generate_image'), JOB_PRIORITY.NORMAL);
  assert.ok(JOB_PRIORITY.QC_RETRY > JOB_PRIORITY.SHOT_FINISH);
  assert.ok(JOB_PRIORITY.SHOT_FINISH > JOB_PRIORITY.PIPELINE_FOLLOWUP);
  assert.ok(JOB_PRIORITY.PIPELINE_FOLLOWUP > JOB_PRIORITY.NORMAL);
});

test('validatePlan rejects orphaned new scene asset when storyboards are created and passes once wired', () => {
  assert.throws(() => validatePlan({
    actions: [
      action('T1', 'image', [], { agent_role: 'anchor', agent_note: '黑金汉服女主立绘' }),
      action('T2', 'image', [], { agent_role: 'scene', agent_note: '霓虹雨夜高架桥空镜' }),
      action('T3', 'image', ['T1'], { agent_role: 'storyboard', agent_note: '第1镜拔刀起始态首帧' }),
    ],
  }, doc(), { catalog }), /新建的场景资产节点 I02 未被任何分镜首\/尾帧引用/);

  const wired = validatePlan({
    actions: [
      action('T1', 'image', [], { agent_role: 'anchor', agent_note: '黑金汉服女主立绘' }),
      action('T2', 'image', [], { agent_role: 'scene', agent_note: '霓虹雨夜高架桥空镜' }),
      action('T3', 'image', ['T1', 'T2'], { agent_role: 'storyboard', agent_note: '第1镜拔刀起始态首帧' }),
    ],
    continuation_beats: ['第2镜：中近景横斩光刃', '第3镜：侧颜回眸收刀定格'],
  }, doc(), { catalog });
  assert.deepEqual(wired.continuationBeats, ['第2镜：中近景横斩光刃', '第3镜：侧颜回眸收刀定格']);

  // Standalone scene generation without storyboards remains allowed.
  const standaloneScenes = validatePlan({
    actions: [action('T1', 'image', [], { agent_role: 'scene', agent_note: '雨夜空镜' })],
  }, doc(), { catalog });
  assert.equal(standaloneScenes.doc.nodes.length, 1);
});

test('CanvasPipelineRunner consumes continuation_beats on clean completion and halts on failure or cancel', async t => {
  const f = await fixture(t);
  const store = f.canvasStore;
  const canvas = await store.save('canvas-a', doc());
  const continued = [];
  const runner = new CanvasPipelineRunner({
    ...f,
    onContinueAct: async (canvasId, payload) => { continued.push({ canvasId, ...payload }); },
  });
  t.after(() => runner.close());
  await store.patch(canvas.id, draft => ({
    ...draft,
    nodes: [node('n1', { refCode: 'V01', type: 'video', status: 'completed', pipelineId: 'act-1', pipelineState: 'completed', assetId: 'a1' })],
    directorContinuation: {
      beats: ['第2镜：中近景横斩', '第3镜：回眸收刀'],
      pipelineId: 'act-1',
      workspaceId: 'work-1',
      styleSkillId: styleId,
      autopilot: true,
      act: 1,
      maxActs: 8,
    },
  }));
  await runner.run(canvas.id);
  const afterPop = await f.awaitCanvas(saved => saved.directorContinuation.act === 2 && !runner.continuing.has(canvas.id));
  assert.equal(continued.length, 1);
  assert.equal(continued[0].act, 2);
  assert.equal(continued[0].beat, '第2镜：中近景横斩');
  assert.equal(continued[0].remaining, 1);
  assert.deepEqual(afterPop.directorContinuation.beats, ['第3镜：回眸收刀']);
  assert.equal(afterPop.directorContinuation.act, 2);

  // If a node in the current pipeline failed, do not auto-continue.
  await store.patch(canvas.id, draft => ({
    ...draft,
    nodes: [node('n2', { refCode: 'V02', type: 'video', status: 'failed', pipelineId: 'act-1', pipelineState: 'failed' })],
  }));
  await runner.run(canvas.id);
  assert.equal(continued.length, 1);

  // Cancelling a pending node clears remaining continuation beats.
  await store.patch(canvas.id, draft => ({
    ...draft,
    nodes: [
      node('n3', { refCode: 'V03', type: 'video', status: 'waiting_upstream', pipelineId: 'act-2', pipelineState: 'waiting_upstream' }),
      node('merge', { refCode: 'V04', type: 'video', pipelineKind: 'video_merge', autoAssembly: true,
        status: 'waiting_upstream', pipelineId: 'act-2', pipelineState: 'waiting_upstream' }),
    ],
    edges: [{ id: 'merge-input', sourceId: 'n3', targetId: 'merge', kind: 'derive', slotIndex: 0, referenceAssetId: null }],
    directorContinuation: { beats: ['第3镜：回眸收刀'], pipelineId: 'act-2', act: 2, maxActs: 8 },
    directorAssembly: { enabled: true, pipelineIds: ['act-1', 'act-2'], mergeNodeId: 'merge', completedMergeNodeId: null },
  }));
  const cancelled = await runner.cancel(canvas.id, ['n3']);
  assert.deepEqual(cancelled.stopped, ['n3', 'merge']);
  const afterCancel = await store.load(canvas.id);
  assert.equal(afterCancel.directorContinuation, undefined);
  assert.equal(afterCancel.directorAssembly, undefined);
  assert.deepEqual(afterCancel.nodes.map(node => node.status), ['cancelled', 'cancelled']);
});

test('CanvasPipelineRunner.start resumes an idle canvas and retains the final beat through an interrupted dispatch', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const completed = node('n1', { status: 'completed', pipelineState: 'completed', pipelineId: 'act-1' });
  const continuation = { beats: ['第2镜：中近景横斩'], act: 1, maxActs: 8, pipelineId: 'act-1' };
  const canvas = await f.canvasStore.save('canvas-a', { ...doc([completed]), directorContinuation: continuation });
  await f.canvasStore.save('canvas-paused', { ...doc(), directorContinuation: { ...continuation, paused: true } });
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const attempted = [];
  const runner = new CanvasPipelineRunner({ ...f, onContinueAct: async (id, payload) => {
    attempted.push(id);
    started.resolve(payload);
    await pending.promise;
  } });
  t.after(async () => { pending.resolve(); await runner.close(); });
  await runner.start();
  const attempt = await started.promise;
  assert.equal(attempt.beat, continuation.beats[0]);
  assert.equal(attempt.act, 2);
  assert.equal(attempt.remaining, 0);
  await runner.advance(canvas.id);
  assert.deepEqual(attempted, [canvas.id]);
  assert.equal(runner.tracked.has('canvas-paused'), false);
  assert.deepEqual((await f.canvasStore.load(canvas.id)).directorContinuation, continuation);

  await runner.close();
  const resumed = [];
  const restarted = new CanvasPipelineRunner({ ...f, onContinueAct: async (id, payload) => { resumed.push([id, payload.beat]); } });
  t.after(() => restarted.close());
  await restarted.start();
  await f.awaitCanvas(saved => !saved.directorContinuation && !restarted.continuing.has(canvas.id));
  assert.deepEqual(resumed, [[canvas.id, continuation.beats[0]]]);
  pending.resolve();
  await f.awaitCanvas(() => !runner.continuing.has(canvas.id));
});

test('CanvasPipelineRunner retries the same queued beat once and pauses after the second failure', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  const beats = ['第2镜：中近景横斩', '第3镜：回眸收刀'];
  const canvas = await f.canvasStore.save('canvas-a', { ...doc(), directorContinuation: { beats, act: 1, maxActs: 8 } });
  const attempted = [];
  const message = '续拍派单失败'.repeat(60);
  const runner = new CanvasPipelineRunner({ ...f, onContinueAct: (_, { beat }) => {
    attempted.push(beat);
    throw new Error(message);
  } });
  t.after(() => runner.close());
  await runner.start();
  const afterFirst = await f.awaitCanvas(saved => saved.directorContinuation?.retries === 1 && !runner.continuing.has(canvas.id));
  assert.deepEqual(afterFirst.directorContinuation.beats, beats);
  assert.equal(afterFirst.directorContinuation.act, 1);
  assert.equal(afterFirst.directorContinuation.paused, false);
  assert.equal(runner.tracked.has(canvas.id), true);

  t.mock.timers.tick(12000);
  const afterSecond = await f.awaitCanvas(saved => saved.directorContinuation?.paused && !runner.continuing.has(canvas.id));
  assert.deepEqual(afterSecond.directorContinuation.beats, beats);
  assert.equal(afterSecond.directorContinuation.act, 1);
  assert.equal(afterSecond.directorContinuation.retries, 2);
  assert.equal(afterSecond.directorContinuation.lastError, message.slice(0, 200));
  assert.equal(runner.tracked.has(canvas.id), false);
  await runner.advance(canvas.id);
  t.mock.timers.tick(12000);
  assert.deepEqual(attempted, [beats[0], beats[0]]);
});

test('automatic director continuation retries an empty plan and publishes committed nodes on success', async t => {
  const f = await fixture(t);
  const configStore = new ConfigStore(path.join(f.root, 'config.json'), {});
  await configStore.update({ api_key: 'fixture-continuation-key' });
  const beats = ['第2镜：中近景横斩', '第3镜：回眸收刀'];
  const canvas = await f.canvasStore.save('canvas-a', { ...doc(), directorContinuation: { beats, act: 1, maxActs: 8, pipelineId: 'legacy-act' } });
  const responses = [planCall([], { summary: '空派单不应覆盖续拍队列' }), planCall([action('T1', 'image')])];
  const route = createCanvasAgentRouter({ ...f, configStore, fetchImpl: async () => {
    assert.ok(responses.length, 'unexpected continuation request');
    return responses.shift();
  } });
  const { runner } = route;
  t.after(() => runner.close());
  const updates = [];
  f.events.on('canvas.updated', ({ data }) => updates.push(data));
  await runner.advance(canvas.id);
  const afterEmpty = await f.awaitCanvas(saved => saved.directorContinuation?.retries === 1 && !runner.continuing.has(canvas.id));
  assert.deepEqual(afterEmpty.directorContinuation.beats, beats);
  assert.equal(afterEmpty.directorContinuation.lastError, '续拍未生成任何画布节点');
  assert.equal(updates.some(update => update.reason === 'director_continuation_applied'), false);
  assert.match((await f.canvasStore.journal.recent(canvas.id, 1))[0].summary, /续拍未生成任何画布节点/);

  await runner.advance(canvas.id);
  const applied = await f.awaitCanvas(saved => saved.nodes.some(node => node.jobId) && !runner.continuing.has(canvas.id));
  assert.deepEqual(applied.directorContinuation.beats, beats.slice(1));
  assert.equal(applied.directorContinuation.act, 2);
  assert.equal(applied.directorContinuation.retries, 0);
  assert.equal(applied.directorContinuation.pipelineId, applied.nodes[0].pipelineId);
  assert.deepEqual(applied.directorAssembly.pipelineIds, ['legacy-act', applied.nodes[0].pipelineId]);
  assert.equal(f.submitted.length, 1);
  assert.deepEqual(updates.find(update => update.reason === 'director_continuation_applied')?.touched_node_ids, [applied.nodes[0].id]);
});

test('a late director continuation plan is discarded after the user cancels the queue', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const configStore = new ConfigStore(path.join(f.root, 'config.json'), {});
  await configStore.update({ api_key: 'fixture-continuation-key' });
  const continuation = { beats: ['第2镜：中近景横斩'], act: 1, maxActs: 8 };
  const canvas = await f.canvasStore.save('canvas-a', { ...doc(), directorContinuation: continuation });
  const requested = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const { runner } = createCanvasAgentRouter({ ...f, configStore, fetchImpl: () => {
    requested.resolve();
    return reply.promise;
  } });
  t.after(async () => { await runner.close(); reply.resolve(planCall([])); });
  await runner.advance(canvas.id);
  await requested.promise;

  await f.canvasStore.patch(canvas.id, draft => ({ ...draft, nodes: [
    node('pending', { status: 'waiting_upstream', pipelineState: 'waiting_upstream', pipelineId: 'user-plan' }),
  ] }));
  assert.deepEqual((await runner.cancel(canvas.id, ['pending'])).stopped, ['pending']);
  reply.resolve(planCall([action('T1', 'image')]));
  const cancelled = await f.awaitCanvas(() => !runner.continuing.has(canvas.id));
  assert.equal(cancelled.directorContinuation, undefined);
  assert.deepEqual(cancelled.nodes.map(node => [node.id, node.status]), [['pending', 'cancelled']]);
  assert.equal(f.submitted.length, 0);
});

test('director dispatch formats multi-act continuation overview in visible reply and persists continuation queue', async t => {
  const { dispatch, canvasStore } = await directorDispatchFixture(t);
  const events = await dispatch({
    tool_calls: [{
      id: 'call-cont-1',
      type: 'function',
      function: {
        name: 'emit_canvas_plan',
        arguments: JSON.stringify({
          reply: '已启动第1幕',
          continuation_beats: [
            '第2镜（5秒）：中近景斜斩劈开雨幕',
            '第3镜（5秒）：侧颜回眸收刀定格',
          ],
          actions: [
            action('T1', 'image', [], { agent_role: 'anchor', agent_note: '黑金机能汉服女主立绘' }),
            action('T2', 'image', [], { agent_role: 'scene', agent_note: '霓虹雨夜天台空镜' }),
            action('T3', 'image', ['T1', 'T2'], { agent_role: 'storyboard', agent_note: '第1镜拔刀蓄势首帧' }),
            action('T4', 'video', ['T3'], { duration: 5, agent_note: '低机位缓推，右手拔刃出鞘半尺' }),
          ],
        }),
      },
    }],
  });
  const finalEvent = events.find(event => event.type === 'result');
  assert.ok(finalEvent, 'expected result SSE event');
  assert.match(finalEvent.reply, /已自主规划共 3 幕（约 15 秒）/);
  assert.match(finalEvent.reply, /第 1 幕（进行中，5 秒）：低机位缓推，右手拔刃出鞘半尺/);
  assert.match(finalEvent.reply, /第2镜（5秒）：中近景斜斩劈开雨幕/);
  assert.match(finalEvent.reply, /第3镜（5秒）：侧颜回眸收刀定格/);
  const saved = await canvasStore.load('canvas-a');
  assert.equal(saved.directorContinuation?.beats?.length, 2);
  assert.deepEqual(saved.directorAssembly.pipelineIds, [saved.directorContinuation.pipelineId]);
});

const completedShot = (id, refCode, assetId, pipelineId, extra = {}) => node(id, {
  refCode, assetId, pipelineId, type: 'video', modelId: 'wan22_cinema_i2v', status: 'completed', pipelineState: 'completed', ...extra,
});

test('autopilot dispatches all four 3.5-second shots in one act with one early final card', async t => {
  const f = await directorDispatchFixture(t, { autopilot: true });
  const actions = Array.from({ length: 4 }, (_, index) => action(`T${index + 1}`, 'video', [], { duration: 3.5 }));
  const result = (await f.dispatch({ tool_calls: [directorDraft('four-shots', actions)] })).at(-1);
  assert.equal(result.type, 'result');
  const { canvas } = result;
  const description = f.requests[0].tools.find(tool => tool.function.name === 'emit_canvas_plan')
    .function.parameters.properties.continuation_beats.description;
  assert.match(description, /1–4 镜且总时长 ≤16 秒：首轮铺齐全片镜头，勿填此字段/);
  assert.match(description, /≥5 镜或总时长 ≥18 秒.*严禁重复填写已建镜头/);
  assert.equal(canvas.directorContinuation, undefined);
  const [merge] = canvas.nodes.filter(node => node.autoAssembly);
  assert.deepEqual([merge.status, merge.duration], ['waiting_upstream', 14]);
  assert.deepEqual(canvas.edges.filter(edge => edge.targetId === merge.id).map(edge => edge.slotIndex), [0, 1, 2, 3]);
});

test('manual video_concat validates ordered video slots and reruns as a local hard cut', async t => {
  const f = await fixture(t);
  const canvas = doc([completedShot('shot-a', 'V01', 'take-a'), completedShot('shot-b', 'V02', 'take-b'), node('frame', { refCode: 'I01' })]);
  for (const id of ['take-a', 'take-b', 'manual-film']) await f.asset(id, 'video');
  const concat = { type: 'create_node', temp_ref: 'T1', mode: 'video', model_id: 'video_concat', ref_node_refs: ['V02', 'V01'] };
  const settings = { autopilot: true };
  for (const [fields, error] of [
    [{ mode: 'image' }, /使用 video 节点/],
    [{ ref_node_refs: ['V01'] }, /2–32 个视频节点/],
    [{ ref_node_refs: Array(33).fill('V01') }, /多镜拼接视频引用/],
    [{ ref_node_refs: ['I01', 'V02'] }, /不是视频节点/],
  ]) assert.throws(() => validatePlan({ actions: [{ ...concat, ...fields }] }, canvas, settings), error);
  assert.throws(() => validatePlan({ actions: [concat] }, canvas, { ...settings, assetExists: () => false }), /视频资产不可用/);

  const plan = validatePlan({ actions: [concat] }, canvas, settings);
  assert.equal(plan.stats.gpuJobCount, 0);
  const saved = await f.canvasStore.save(canvas.id, plan.doc);
  const merge = saved.nodes.at(-1);
  assert.deepEqual([merge.pipelineKind, merge.modelId, merge.autopilotUpscale, merge.agentRole, merge.agentNote, merge.status],
    ['video_merge', 'video_concat', false, 'final', '多镜硬切拼接成片', 'waiting_upstream']);
  assert.deepEqual(saved.edges.map(edge => [edge.sourceId, edge.kind, edge.slotIndex, edge.referenceAssetId]),
    [['shot-b', 'derive', 0, 'take-b'], ['shot-a', 'derive', 1, 'take-a']]);
  const calls = [];
  const runner = new CanvasPipelineRunner({ ...f, joinVideos: async (_index, input) => { calls.push(input); return { asset_id: 'manual-film' }; } });
  t.after(() => runner.close());
  await runner.advance(canvas.id);
  const completed = await f.canvasStore.load(canvas.id);
  assert.equal(completed.nodes.at(-1).assetId, 'manual-film');
  assert.equal(completed.nodes.at(-1).pipelineState, 'completed');

  const rerun = validatePlan({ actions: [{ type: 'rerun_nodes', refs: [merge.refCode] }] }, completed, settings);
  assert.deepEqual(rerun.doc.edges, completed.edges);
  await f.canvasStore.save(canvas.id, rerun.doc);
  await runner.advance(canvas.id);
  assert.deepEqual(calls.map(input => [input.asset_ids, input.trim_first_frame]), [[['take-b', 'take-a'], false], [['take-b', 'take-a'], false]]);
  assert.deepEqual(f.submitted, []);
  assert.equal((await f.canvasStore.load(canvas.id)).nodes.some(item => item.pipelineKind === 'video_upscale'), false);
  const [system] = compileContext({ skills: [], doc: completed, task: '', memory: defaultMemory(canvas.id) });
  assert.match(system.content, /\["video_concat","video","多镜硬切拼接"\]/);
});

test('autopilot places one final card next to two MMAudio shots and reuses it after a shot retake', async t => {
  const joins = [];
  const f = await directorDispatchFixture(t, {
    autopilot: true,
    nodes: [node('anchor', { refCode: 'I01' }), completedShot('old-video', 'V01', 'old-clip', 'old-film', { x: -5000, y: 6000 })],
    models: [...catalog, { model_id: 'mmaudio_v2a', mode: 'video', available: true }],
    runnerOptions: { joinVideos: async (_index, input) => { joins.push(input); return { asset_id: `film-${joins.length}` }; } },
  });
  const { id } = f.initial;
  const dispatch = async actions => (await f.dispatch({ tool_calls: [directorDraft('autopilot', actions)] })).at(-1);
  const inputs = (canvas, merge) => canvas.edges.filter(edge => edge.targetId === merge.id)
    .map(edge => [edge.sourceId, edge.slotIndex, edge.referenceAssetId]);
  const first = await dispatch([
    action('T1', 'video', [], { duration: 3.5 }), action('T2', 'video', [], { duration: 3.5 }),
    action('T3', 'audio', ['T1'], { model_id: 'mmaudio_v2a' }), action('T4', 'audio', ['T2'], { model_id: 'mmaudio_v2a' }),
    { type: 'arrange_nodes', refs: ['T1', 'T2', 'T3', 'T4'], layout: 'grid', anchor: 'right_of', anchor_refs: ['I01'] },
  ]);
  assert.equal(first.type, 'result');
  const merge = first.canvas.nodes.find(item => item.autoAssembly);
  const shots = first.canvas.nodes.filter(item => first.created_node_ids.includes(item.id) && !item.pipelineKind);
  const audio = first.canvas.nodes.filter(item => item.pipelineKind === 'video_audio');
  const group = [...shots, ...audio];
  assert.equal(first.stats.created, 5);
  assert.deepEqual([merge.pipelineKind, merge.status, merge.pipelineState, merge.duration, merge.prompt], ['video_merge', 'waiting_upstream', 'waiting_upstream', 7, '']);
  assert.equal(first.canvas.directorAssembly.mergeNodeId, merge.id);
  assert.ok(first.created_node_ids.includes(merge.id) && first.touched_node_ids.includes(merge.id));
  assert.equal(merge.x, Math.min(...group.map(item => item.x)));
  assert.equal(merge.y, Math.max(...group.map(item => item.y)) + 312);
  assert.ok(merge.y < 6000);
  assert.deepEqual(inputs(first.canvas, merge), audio.map((item, slot) => [item.id, slot, null]));

  const finish = async (current, output) => {
    assert.ok(current?.jobId, `missing job for ${output}`);
    return f.runner.advance(id, await f.completeJob(Number(current.jobId.slice(4)), 'completed', output, 'video', { notify: false }));
  };
  const load = () => f.canvasStore.load(id);
  for (const [slot, shot] of shots.entries()) await finish(shot, `raw-${slot}`);
  for (const [slot, item] of audio.entries()) await finish((await load()).nodes.find(node => node.id === item.id), `audio-${slot}`);
  const upscaling = await load();
  const upscales = audio.map(item => {
    const edge = upscaling.edges.find(edge => edge.sourceId === item.id
      && upscaling.nodes.some(node => node.id === edge.targetId && node.pipelineKind === 'video_upscale'));
    return upscaling.nodes.find(item => item.id === edge?.targetId);
  });
  assert.deepEqual(inputs(upscaling, merge), upscales.map((item, slot) => [item.id, slot, null]));
  assert.equal(upscaling.nodes.find(item => item.id === merge.id).status, 'waiting_upstream');
  assert.equal(joins.length, 0);
  for (const [slot, item] of upscales.entries()) await finish(item, `hd-${slot}`);
  assert.deepEqual((await load()).nodes.filter(item => item.pipelineKind === 'video_merge').map(item => [item.id, item.status, item.assetId]),
    [[merge.id, 'completed', 'film-1']]);

  const retake = await dispatch([{ type: 'rerun_nodes', refs: [shots[0].refCode], strategy: 'in_place' }]);
  assert.equal(retake.type, 'result');
  const waiting = retake.canvas.nodes.find(item => item.id === merge.id);
  assert.deepEqual([waiting.status, waiting.pipelineState, waiting.assetId], ['waiting_upstream', 'waiting_upstream', undefined]);
  assert.ok(retake.touched_node_ids.includes(merge.id));
  for (const [item, output] of [[shots[0], 'raw-retake'], [audio[0], 'audio-retake'], [upscales[0], 'hd-retake']]) {
    await finish((await load()).nodes.find(node => node.id === item.id), output);
  }
  const done = await load();
  assert.deepEqual(done.nodes.filter(item => item.pipelineKind === 'video_merge').map(item => [item.id, item.refCode, item.status, item.assetId]),
    [[merge.id, merge.refCode, 'completed', 'film-2']]);
  assert.deepEqual(joins.map(input => [input.asset_ids, input.trim_first_frame]), [[['hd-0', 'hd-1'], false], [['hd-retake', 'hd-1'], false]]);
});

test('autopilot assembles one best finished version per shot and refreshes the film after a shot rerun', async t => {
  const joins = [];
  const f = await directorDispatchFixture(t, {
    autopilot: true,
    nodes: [node('speech', { type: 'audio', refCode: 'A01', status: 'completed', assetId: 'voice' })],
    models: [...catalog, { model_id: 'mmaudio_v2a', mode: 'video', available: true }, { model_id: 'video_audio_mux', mode: 'video', available: true }],
    runnerOptions: { joinVideos: async (_index, input) => { joins.push(input); return { asset_id: `final-${joins.length}` }; } },
  });
  await f.asset('voice', 'audio');
  const result = await f.dispatch({ tool_calls: [directorDraft('auto-film', [
    action('T1', 'video'), action('T2', 'video', [], { duration: 3.5 }),
    action('T3', 'audio', ['T1'], { model_id: 'mmaudio_v2a', prompt: 'stone footsteps and cloth rustle' }),
    action('T4', 'video', ['T1'], { model_id: 'video_audio_mux', audio_node_ref: 'A01' }),
  ])] });
  assert.equal(result.at(-1).type, 'result');
  let saved = await f.canvasStore.load(f.initial.id);
  const shot1 = saved.nodes.find(item => item.refCode === 'V01'), shot2 = saved.nodes.find(item => item.refCode === 'V02');
  assert.deepEqual(saved.directorAssembly.pipelineIds, [shot1.pipelineId]);
  const finish = async (tool, output, inputAsset, ref) => {
    const submitted = f.submitted.find(job => job.status === 'queued' && job.tool === tool
      && (inputAsset === undefined || (job.request.asset_id ?? job.request.video_asset_id) === inputAsset)
      && (ref === undefined || job.job_id === ref));
    assert.ok(submitted, `missing ${tool} job for ${inputAsset ?? ref ?? output}`);
    const job = await f.completeJob(Number(submitted.job_id.slice(4)), 'completed', output, 'video', { notify: false });
    await f.runner.advance(f.initial.id, job);
  };
  await finish('generate_video', 'shot-1', undefined, shot1.jobId);
  await finish('generate_video', 'shot-2', undefined, shot2.jobId);
  await finish('add_video_audio', 'ambience-1', 'shot-1');
  await finish('mux_video_audio', 'dialogue-1', 'shot-1');
  await finish('upscale_video', 'ambience-1-hd', 'ambience-1');
  await finish('upscale_video', 'shot-2-hd', 'shot-2');
  assert.deepEqual(joins, []);
  await finish('upscale_video', 'dialogue-1-hd', 'dialogue-1');

  saved = await f.canvasStore.load(f.initial.id);
  const [merge] = saved.nodes.filter(item => item.pipelineKind === 'video_merge');
  const finalists = collectAssemblyFinalShots(saved, saved.directorAssembly.pipelineIds);
  assert.deepEqual(finalists.map(item => item.assetId), ['dialogue-1-hd', 'shot-2-hd']);
  assert.deepEqual(saved.edges.filter(edge => edge.targetId === merge.id).map(edge => [edge.sourceId, edge.slotIndex, edge.referenceAssetId]),
    finalists.map((item, index) => [item.id, index, item.assetId]));
  assert.deepEqual([merge.status, merge.assetId, merge.duration, merge.autopilotUpscale], ['completed', 'final-1', 8.5, false]);
  assert.equal(saved.directorAssembly.completedMergeNodeId, merge.id);
  assert.deepEqual(joins.map(input => [input.asset_ids, input.trim_first_frame]), [[['dialogue-1-hd', 'shot-2-hd'], false]]);
  assert.match((await f.canvasStore.journal.recent(saved.id, 1))[0].summary, /最终整片拼接.*已完成/);
  await Promise.all([f.runner.advance(saved.id), f.runner.advance(saved.id)]);
  assert.equal(joins.length, 1);

  const rerun = await f.dispatch({ tool_calls: [directorDraft('rerun-shot', [{ type: 'rerun_nodes', refs: ['V02'] }])] });
  assert.equal(rerun.at(-1).type, 'result');
  saved = await f.canvasStore.load(saved.id);
  assert.equal(saved.directorAssembly.completedMergeNodeId, null);
  assert.equal(saved.directorAssembly.pipelineIds.length, 2);
  assert.equal(saved.nodes.find(item => item.id === merge.id).status, 'waiting_upstream');
  await finish('generate_video', 'shot-2-retake');
  await finish('upscale_video', 'shot-2-retake-hd', 'shot-2-retake');
  saved = await f.canvasStore.load(saved.id);
  assert.deepEqual(saved.nodes.filter(item => item.pipelineKind === 'video_merge').map(item => [item.id, item.assetId]), [[merge.id, 'final-2']]);
  assert.deepEqual(joins.at(-1).asset_ids, ['dialogue-1-hd', 'shot-2-retake-hd']);
  const retryFinal = await f.dispatch({ tool_calls: [directorDraft('rerun-merge', [{ type: 'rerun_nodes', refs: [merge.refCode] }])] });
  assert.equal(retryFinal.at(-1).type, 'result');
  saved = await f.canvasStore.load(saved.id);
  assert.equal(saved.directorAssembly.completedMergeNodeId, merge.id);
  assert.deepEqual(saved.nodes.filter(item => item.pipelineKind === 'video_merge').map(item => [item.id, item.assetId]), [[merge.id, 'final-3']]);
  assert.deepEqual(joins.at(-1).asset_ids, ['dialogue-1-hd', 'shot-2-retake-hd']);
});

test('the early final card waits through paused acts, allows continuation and adds the next shot to the same card', { timeout: 5000 }, async t => {
  const joins = [], continuationRequested = Promise.withResolvers(), allowActTwo = Promise.withResolvers();
  t.after(() => { allowActTwo.resolve(); });
  const f = await directorDispatchFixture(t, {
    autopilot: true,
    runnerOptions: { joinVideos: async (_index, input) => { joins.push(input); return { asset_id: 'two-act-film' }; } },
  });
  const { id } = f.initial;
  const firstAct = directorToolCall('first-act', 'emit_canvas_plan', JSON.stringify({
    reply: '已规划两幕', actions: [action('T1', 'video')], continuation_beats: ['第2镜（5秒）：无台词，近景接视线'],
  }));
  const firstResult = await f.dispatch({ tool_calls: [firstAct] }, async request => {
    continuationRequested.resolve(request.messages.at(-1).content);
    await allowActTwo.promise;
    return { tool_calls: [directorDraft('last-act', [action('T1', 'video')])] };
  });
  const first = firstResult.at(-1);
  assert.equal(first.type, 'result');
  const firstPipeline = first.canvas.directorAssembly.pipelineIds[0];
  const merge = first.canvas.nodes.find(node => node.autoAssembly);
  const firstUpscale = first.canvas.nodes.find(node => node.pipelineKind === 'video_upscale');
  const inputs = canvas => canvas.edges.filter(edge => edge.targetId === merge.id).map(edge => [edge.sourceId, edge.slotIndex]);
  assert.equal(merge.status, 'waiting_upstream');
  assert.match(merge.agentNote, /已入列 1 镜 · 待续 1 幕/);
  assert.deepEqual(inputs(first.canvas), [[firstUpscale.id, 0]]);
  await f.canvasStore.patch(id, draft => ({ ...draft, directorContinuation: { ...draft.directorContinuation, paused: true } }));
  for (const [index, output] of [[1, 'act-1-shot'], [2, 'act-1-hd']]) {
    await f.runner.advance(id, await f.completeJob(index, 'completed', output, 'video', { notify: false }));
  }
  assert.deepEqual(joins, []);
  assert.equal(f.runner.continuing.has(id), false);
  await f.canvasStore.patch(id, draft => ({ ...draft, directorContinuation: { ...draft.directorContinuation, paused: false } }));
  await f.runner.advance(id);
  const prompt = await continuationRequested.promise;
  assert.match(prompt, /最后一幕.*系统会自动硬切拼接全片/);
  assert.match(prompt, /wan22_cinema_i2v.*wan22_s2v.*严禁 BGM、转场特效和 orbit 高速甩镜/);
  assert.match(prompt, /严禁跨作品复用.*历史台词 Axx 或旧角色资产/);
  assert.match(prompt, /无台词短片，严禁创建 qwen3_tts、wan22_s2v 或 video_audio_mux/);
  await f.runner.advance(id);
  assert.deepEqual(joins, []);
  assert.equal((await f.canvasStore.load(id)).directorContinuation.beats.length, 1);
  allowActTwo.resolve();
  const continued = await f.awaitCanvas(canvas => canvas.nodes.some(node => node.jobId === 'job-3') && !f.runner.continuing.has(id));
  const nextShot = continued.nodes.find(node => node.jobId === 'job-3');
  const nextUpscale = continued.nodes.find(node => node.pipelineKind === 'video_upscale' && node.id !== firstUpscale.id);
  const waiting = continued.nodes.find(node => node.id === merge.id);
  assert.equal(continued.directorContinuation, undefined);
  assert.notEqual(nextShot.pipelineId, firstPipeline);
  assert.deepEqual(continued.directorAssembly.pipelineIds, [firstPipeline, nextShot.pipelineId]);
  assert.equal(continued.directorAssembly.mergeNodeId, merge.id);
  assert.equal(waiting.status, 'waiting_upstream');
  assert.match(waiting.agentNote, /共 2 镜/);
  assert.deepEqual(inputs(continued), [[firstUpscale.id, 0], [nextUpscale.id, 1]]);
  await f.runner.advance(id, await f.completeJob(3, 'completed', 'act-2-shot', 'video', { notify: false }));
  assert.deepEqual(joins, []);
  await f.runner.advance(id, await f.completeJob(4, 'completed', 'act-2-hd', 'video', { notify: false }));
  const final = await f.canvasStore.load(id);
  assert.deepEqual(final.nodes.filter(node => node.pipelineKind === 'video_merge').map(node => [node.id, node.status, node.assetId]),
    [[merge.id, 'completed', 'two-act-film']]);
  assert.deepEqual(joins.map(input => [input.asset_ids, input.trim_first_frame]), [[['act-1-hd', 'act-2-hd'], false]]);
});

test('runner startup tracks completed acts with a pending final assembly and claims it only once', async t => {
  const f = await fixture(t);
  for (const id of ['recovered-1', 'recovered-2']) await f.asset(id, 'video');
  const shots = [completedShot('shot-1', 'V01', 'recovered-1', 'act-1'), completedShot('shot-2', 'V02', 'recovered-2', 'act-2')];
  const directorAssembly = { enabled: true, pipelineIds: ['act-1', 'act-2'], completedMergeNodeId: null };
  const historical = completedShot('old-video', 'V03', 'old-clip', 'old-film', { x: -5000, y: 6000 });
  const saved = await f.canvasStore.save('canvas-a', { ...doc([historical, shots[1], shots[0]]), directorAssembly });
  await f.canvasStore.save('canvas-paused', { ...doc(shots), directorAssembly, directorContinuation: { beats: ['第 3 幕'], paused: true } });
  const joins = [], claimed = Promise.withResolvers(), release = Promise.withResolvers();
  const runner = new CanvasPipelineRunner({ ...f, joinVideos: async (_index, input) => {
    joins.push(input);
    claimed.resolve();
    return release.promise;
  } });
  t.after(async () => { release.resolve({ asset_id: 'recovered-film' }); await runner.close(); });
  await runner.start();
  await claimed.promise;
  const submitting = await f.canvasStore.load(saved.id);
  const merge = submitting.nodes.at(-1);
  assert.deepEqual([merge.pipelineKind, merge.status, merge.pipelineId], ['video_merge', 'submitting', 'act-2']);
  assert.equal(submitting.directorAssembly.mergeNodeId, merge.id);
  assert.equal(submitting.directorAssembly.completedMergeNodeId, null);
  assert.deepEqual([merge.x, merge.y], [70, 412]);
  const extraAdvance = runner.advance(saved.id);
  release.resolve({ asset_id: 'recovered-film' });
  await extraAdvance;
  const done = await f.canvasStore.load(saved.id);
  assert.equal(done.directorAssembly.completedMergeNodeId, merge.id);
  assert.deepEqual(done.nodes.filter(item => item.pipelineKind === 'video_merge').map(item => item.assetId), ['recovered-film']);
  assert.deepEqual(joins.map(input => [input.asset_ids, input.trim_first_frame]), [[['recovered-1', 'recovered-2'], false]]);
  assert.equal((await f.canvasStore.load('canvas-paused')).nodes.length, 2);
});

test('final assembly preserves an FFmpeg failure for manual rerun without retrying it automatically', async t => {
  const f = await fixture(t);
  const shots = [completedShot('shot-1', 'V01', 'clip-1', 'act'), completedShot('shot-2', 'V02', 'clip-2', 'act')];
  for (const shot of shots) await f.asset(shot.assetId, 'video');
  const saved = await f.canvasStore.save('canvas-a', { ...doc(shots), directorAssembly: { enabled: true, pipelineIds: ['act'] } });
  let calls = 0;
  const runner = new CanvasPipelineRunner({ ...f, joinVideos: async () => { calls++; throw new Error('fixture FFmpeg failure'); } });
  t.after(() => runner.close());
  await runner.advance(saved.id);
  await runner.advance(saved.id);
  const failed = await f.canvasStore.load(saved.id);
  assert.equal(calls, 1);
  assert.equal(failed.nodes.length, 3);
  const merge = failed.nodes.at(-1);
  assert.deepEqual([merge.status, merge.pipelineState, merge.pipelineClaim], ['failed', 'failed', undefined]);
  assert.match(merge.error, /fixture FFmpeg failure/);
  assert.equal(failed.directorAssembly.mergeNodeId, merge.id);
  assert.equal(failed.directorAssembly.completedMergeNodeId, undefined);
});

test('5-tier priority and in-place upstream rerun preempts active downstream, preserves continuation, and dispatches high before low', async t => {
  const parent = node('n-anchor', { refCode: 'I01', status: 'completed', pipelineId: 'p-act1', pipelineState: 'completed', assetId: 'asset-old-face' });
  const runningFrame = node('n-frame', { refCode: 'I02', status: 'running', jobId: 'job-stale-frame', pipelineId: 'p-act1', pipelineState: 'running', batchAssetIds: ['asset-old-face'], sourceAssetId: 'asset-old-face' });
  const waitingVideo = node('n-video', { refCode: 'V01', type: 'video', modelId: 'wan22_cinema_i2v', status: 'waiting_upstream', pipelineId: 'p-act1', pipelineState: 'waiting_upstream' });
  const waitingUpscale = node('n-up', { refCode: 'V02', type: 'video', modelId: 'nomos2x_video', pipelineKind: 'video_upscale', status: 'waiting_upstream', pipelineId: 'p-act1', pipelineState: 'waiting_upstream', upscaleState: 'pending' });
  const historicalDone = node('n-old', { refCode: 'I03', status: 'completed', pipelineId: 'p-yesterday', pipelineState: 'completed', assetId: 'asset-yesterday' });
  const edges = [
    { id: 'e1', sourceId: parent.id, targetId: runningFrame.id, kind: 'reference', slotIndex: 0, referenceAssetId: 'asset-old-face' },
    { id: 'e2', sourceId: runningFrame.id, targetId: waitingVideo.id, kind: 'reference', slotIndex: 0, referenceAssetId: null },
    { id: 'e3', sourceId: waitingVideo.id, targetId: waitingUpscale.id, kind: 'derive', referenceAssetId: null },
    { id: 'e4', sourceId: parent.id, targetId: historicalDone.id, kind: 'reference', slotIndex: 0, referenceAssetId: 'asset-old-face' },
  ];
  const baseDoc = doc([parent, runningFrame, waitingVideo, waitingUpscale, historicalDone], edges);

  // 1. Validate 5-tier jobPriority order including DIRECTOR_URGENT (90) and explicit low (0).
  const urgentNode = node('n-urgent', { refCode: 'I10', directorPriority: 'high', pipelineId: 'p-act1' });
  const lowNode = node('n-low', { refCode: 'I11', directorPriority: 'low', pipelineId: 'p-act1' });
  const prioDoc = doc([parent, urgentNode, lowNode], [{ id: 'ep', sourceId: parent.id, targetId: lowNode.id, kind: 'reference', slotIndex: 0 }]);
  assert.equal(jobPriority(prioDoc, urgentNode, 'generate_image'), JOB_PRIORITY.DIRECTOR_URGENT);
  assert.equal(jobPriority(prioDoc, lowNode, 'generate_image'), JOB_PRIORITY.NORMAL);
  assert.ok(JOB_PRIORITY.QC_RETRY > JOB_PRIORITY.DIRECTOR_URGENT);
  assert.ok(JOB_PRIORITY.DIRECTOR_URGENT > JOB_PRIORITY.SHOT_FINISH);

  // 2. Validate in-place rerun auto-preempts running downstream and resets active chain while sparing unrelated historical nodes.
  const plan = validatePlan({
    actions: [{ type: 'rerun_nodes', refs: ['I01'], strategy: 'in_place', prompt_override: '重绘更精致的女主正面定妆' }],
  }, baseDoc, { catalog });
  assert.deepEqual(plan.preemptJobIds, ['job-stale-frame']);
  assert.deepEqual(plan.cascadedRefs, ['I02', 'V01', 'V02']);
  assert.equal(plan.isPureRerun, true);
  const nextAnchor = plan.doc.nodes.find(n => n.refCode === 'I01');
  const nextFrame = plan.doc.nodes.find(n => n.refCode === 'I02');
  const nextOld = plan.doc.nodes.find(n => n.refCode === 'I03');
  assert.equal(nextAnchor.directorPriority, 'high');
  assert.equal(nextFrame.status, 'waiting_upstream');
  assert.equal(nextFrame.jobId, undefined);
  assert.deepEqual(nextFrame.batchAssetIds, []);
  assert.equal(nextOld.status, 'completed');
  assert.equal(plan.doc.edges.find(e => e.id === 'e1').referenceAssetId, null);

  // 3. Same-plan cancel_nodes + update_node + rerun_nodes on a running node is allowed.
  const preemptEdit = validatePlan({
    actions: [
      { type: 'cancel_nodes', refs: ['I02'] },
      { type: 'update_node', ref: 'I02', prompt: '改后的分镜首帧提示词' },
      { type: 'rerun_nodes', refs: ['I02'], strategy: 'in_place', cascade_downstream: false },
    ],
  }, baseDoc, { catalog });
  assert.deepEqual(preemptEdit.preemptJobIds, ['job-stale-frame']);
  assert.equal(preemptEdit.cancellations.length, 0);

  // 4. Priority-ranked dispatch submits high node before low node even when low appears first in doc.nodes.
  const dir = await directory(t);
  const store = new CanvasStore(path.join(dir, 'canvases'));
  const submittedOrder = [];
  const canvas = await store.save('canvas-order', doc([
    node('n-first-low', { refCode: 'I01', status: 'waiting_upstream', pipelineId: 'p-ord', pipelineState: 'waiting_upstream', directorPriority: 'low' }),
    node('n-second-high', { refCode: 'I02', status: 'waiting_upstream', pipelineId: 'p-ord', pipelineState: 'waiting_upstream', directorPriority: 'high' }),
  ], [], 'canvas-order'));
  const runner = new CanvasPipelineRunner({
    canvasStore: store,
    aigcSvc: {
      load: async () => null,
      generate: async args => { submittedOrder.push({ prompt: args.prompt, priority: args.priority }); return { job_id: 'j-' + submittedOrder.length, status: 'queued' }; },
    },
    openIndex: () => ({ db: { prepare: () => ({ get: () => null }) }, close() {} }),
    mapInput: (_, input) => input,
  });
  await runner.run(canvas.id);
  assert.equal(submittedOrder.length, 2);
  assert.equal(submittedOrder[0].priority, JOB_PRIORITY.DIRECTOR_URGENT);
  assert.equal(submittedOrder[1].priority, JOB_PRIORITY.NORMAL);
});

test('validatePlan allows mmaudio_v2a to chain onto a newly created video referencing completed images and accepts spaced camera presets', () => {
  const fullCatalog = [
    ...catalog,
    { model_id: 'wan22_fun_camera', mode: 'video', available: true, capabilities: { camera_control: true } },
    { model_id: 'mmaudio_v2a', mode: 'audio', available: true, capabilities: { video_audio: true } },
  ];
  const existingFrame = node('n-img', { refCode: 'I01', status: 'completed', assetId: 'img-ready-1' });
  const existingEnd = node('n-img2', { refCode: 'I02', status: 'completed', assetId: 'img-ready-2' });
  const plan = validatePlan({
    actions: [
      {
        type: 'create_node', temp_ref: 'T1', mode: 'video', model_id: 'wan22_fun_camera',
        ref_node_refs: ['I01', 'I02'], camera_preset: 'Orbit Right', camera_speed: 2.0,
        aspect_ratio: '3:4', duration: 3.5, resolution: '480p', prompt: '冷艳特工利落回眸定格',
      },
      {
        type: 'create_node', temp_ref: 'T2', mode: 'audio', model_id: 'mmaudio_v2a',
        ref_node_refs: ['T1'], prompt: 'subway train rush wind and crisp metallic click',
      },
    ],
  }, doc([existingFrame, existingEnd]), {
    catalog: fullCatalog,
    assetExists: (id, type) => (id === 'img-ready-1' || id === 'img-ready-2') && type === 'image',
  });
  const video = plan.doc.nodes.find(n => n.refCode === 'V01');
  const audio = plan.doc.nodes.find(n => n.refCode === 'V02');
  assert.equal(video.modelId, 'wan22_fun_camera');
  assert.equal(video.duration, 3.5);
  assert.equal(audio.pipelineKind, 'video_audio');
  assert.equal(audio.sourceAssetId, undefined);
});
