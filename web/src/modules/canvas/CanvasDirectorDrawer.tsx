
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Asset } from '../../types/domain';
import { ThumbImage } from '../../components/common/ThumbImage';
import { CanvasDirectorControlPopover, CanvasDirectorSkillPopover } from './CanvasDirectorControlPopover';
import { CanvasSkillsConfigPanel } from './CanvasSkillsConfigPanel';
import type { CanvasAgentExecutor, DirectorConfig, DirectorConfigPatch, DirectorResult } from './canvasAgentExecutor';
import { distillPromptNote, normalizeRefCode, outputAssetId, uid, type CanvasDocument } from './canvasModel';
import './canvasDirector.css';

type Popup = 'controls' | 'skill' | 'connection';
type Task = { id: string; task: string; result: DirectorResult; checked: number[]; error?: string; busy?: boolean };
const statusText = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试';

function ResultBadges({ result }: { result: DirectorResult }) {
  const stats = result.stats;
  if (!stats || result.requiresConfirmation) return null;
  const badges = [
    stats.created ? '+' + stats.created + ' 节点' : '',
    stats.links ? stats.links + ' 连线' : '',
    stats.deleted ? '×' + stats.deleted + ' 节点' : '',
    stats.cancelled ? stats.cancelled + ' 已取消' : '',
    stats.memoryUpdated ? '设定已更新' : '',
  ].filter(Boolean);
  return badges.length > 0 && <div className="director-badges">{badges.map(badge => <span key={badge}>{badge}</span>)}</div>;
}

export function CanvasDirectorDrawer({ api, canvas, assets, selectedId, citation, beforeDispatch, onResult, onLocate, onAutopilotChange, open, onOpenChange: setOpen }: {
  api: CanvasAgentExecutor; canvas: CanvasDocument; assets: Record<string, Asset>; selectedId?: string;
  citation?: { code: string; nonce: string };
  beforeDispatch: () => Promise<{ canvas: CanvasDocument; workspace_id?: string }>;
  onResult: (result: Pick<DirectorResult, 'canvas' | 'touched_node_ids' | 'created_node_ids' | 'organized'>) => void;
  onLocate: (ids: string[]) => void;
  onAutopilotChange?: (active: boolean) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [popup, setPopup] = useState<Popup>();
  const [config, setConfig] = useState<DirectorConfig>();
  const configCurrent = useRef<DirectorConfig | undefined>(undefined);
  const configWrites = useRef(Promise.resolve());
  const [configError, setConfigError] = useState('');
  const [draft, setDraft] = useState('');
  const [mention, setMention] = useState<{ start: number; end: number; query: string }>();
  const [mentionIndex, setMentionIndex] = useState(0);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLElement>(null);
  const flow = useRef<HTMLDivElement>(null);
  const controller = useRef<AbortController | null>(null);
  const selected = canvas.nodes.find(node => node.id === selectedId)?.refCode;
  const candidates = mention ? canvas.nodes.filter(node => node.refCode && (
    node.refCode === normalizeRefCode(mention.query) || [node.refCode, node.agentNote, node.prompt].some(text => text?.toLowerCase().includes(mention.query))
  )).slice(0, 8) : [];
  const mentionOpen = candidates.length > 0;
  const activeIndex = Math.min(mentionIndex, candidates.length - 1);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; controller.current?.abort(); };
  }, []);
  const configLoaded = !!config;
  useEffect(() => {
    let alive = true;
    if (configLoaded) return;
    if (open && configError) return;
    void api.config().then(loaded => {
      if (alive && !configCurrent.current) { configCurrent.current = loaded; setConfig(loaded); }
    }).catch(error => { if (alive && open) setConfigError(statusText(error)); });
    return () => { alive = false; };
  }, [api, configLoaded, configError, open]);
  const autopilotActive = !!config?.autopilot_mode;
  useEffect(() => {
    onAutopilotChange?.(autopilotActive);
  }, [autopilotActive, onAutopilotChange]);
  useEffect(() => {
    if (!citation) return;
    setOpen(true); setPopup(undefined); setMention(undefined);
    const token = '@' + citation.code + ' ';
    setDraft(previous => {
      const element = input.current;
      const start = element?.selectionStart ?? previous.length;
      const end = element?.selectionEnd ?? start;
      const prefix = start && !/\s/.test(previous[start - 1]) ? ' ' : '';
      const caret = start + prefix.length + token.length;
      requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(caret, caret); });
      return previous.slice(0, start) + prefix + token + previous.slice(end);
    });
  }, [citation]);
  useEffect(() => {
    if (open && flow.current) flow.current.scrollTop = flow.current.scrollHeight;
  }, [tasks.length, status, open]);

  function closeDrawer() {
    setPopup(undefined);
    setMention(undefined);
    setOpen(false);
  }
  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[data-director-popup]')?.getAttribute('data-director-popup') !== popup) setPopup(undefined);
      if (!target.closest('.director-mentions') && target !== input.current) setMention(undefined);
      if (!panel.current?.contains(target) && !target.closest('.canvas-director-launch, .canvas-ref-code, .canvas-director-reference')) closeDrawer();
    }
    function dismissEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      if (mentionOpen) setMention(undefined);
      else if (popup) {
        setPopup(undefined);
        panel.current?.querySelector<HTMLElement>('[data-director-popup="' + popup + '"] > button')?.focus();
      } else {
        closeDrawer();
        requestAnimationFrame(() => document.querySelector<HTMLElement>('.canvas-director-launch')?.focus());
      }
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('keydown', dismissEscape, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('keydown', dismissEscape, true);
    };
  }, [open, popup, mentionOpen]);

  function updateConfig(patch: DirectorConfigPatch) {
    const prior = configCurrent.current;
    if (!prior) return Promise.reject(new Error('连接配置尚未加载'));
    const { api_key, ...safePatch } = patch;
    const optimistic = { ...prior, ...safePatch };
    configCurrent.current = optimistic; setConfig(optimistic);
    const next = configWrites.current.catch(() => {}).then(async () => {
      try {
        const saved = await api.saveConfig(patch);
        if (configCurrent.current === optimistic) { configCurrent.current = saved; setConfig(saved); }
      } catch (error) {
        if (configCurrent.current === optimistic) {
          const server = await api.config().catch(() => prior);
          if (configCurrent.current === optimistic) { configCurrent.current = server; setConfig(server); }
        }
        throw error;
      }
    });
    configWrites.current = next;
    return next;
  }
  function detectMention(value: string, caret: number) {
    const match = /@([^@\s，。！？；、]*)$/.exec(value.slice(0, caret));
    setMention(match ? { start: caret - match[0].length, end: caret, query: match[1].toLowerCase() } : undefined);
    setMentionIndex(0);
  }
  function choose(ref: string) {
    if (!mention) return;
    const token = '@' + ref + ' ';
    setDraft(draft.slice(0, mention.start) + token + draft.slice(mention.end));
    const caret = mention.start + token.length;
    setMention(undefined);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(caret, caret); });
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (candidates.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault(); setMentionIndex((activeIndex + (event.key === 'ArrowUp' ? -1 : 1) + candidates.length) % candidates.length);
    } else if (activeIndex >= 0 && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
      event.preventDefault(); choose(candidates[activeIndex].refCode!);
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault(); void dispatch();
    }
  }
  async function dispatch() {
    if (controller.current || !configCurrent.current || !draft.trim()) return;
    const text = draft.trim();
    const run = new AbortController();
    controller.current = run;
    setBusy(true); setStatus('正在同步画布…'); setError(''); setMention(undefined);
    try {
      await configWrites.current.catch(() => {});
      const { canvas: latest, workspace_id } = await beforeDispatch();
      const value = configCurrent.current!;
      const ref = latest.nodes.find(node => node.id === selectedId)?.refCode;
      const result = await api.dispatch(text, latest, ref ? [ref] : [], {
        model: value.model, reasoning_effort: value.reasoning_effort, auto_execute: value.auto_execute,
        autopilot_mode: !!value.autopilot_mode,
        active_style_skill: value.active_style_skill ?? null,
      }, workspace_id, setStatus, run.signal);
      if (!live.current) return;
      setTasks(previous => [...previous, { id: uid(), task: text, result, checked: result.plan.map(item => item.index) }].slice(-30));
      setDraft(previous => previous.trim() === text ? '' : previous);
      onResult(result);
    } catch (e) {
      if (!run.signal.aborted && live.current) setError(statusText(e));
    } finally {
      if (controller.current === run) controller.current = null;
      if (live.current) { setBusy(false); setStatus(''); }
    }
  }
  function patchTask(id: string, change: Partial<Task>) {
    setTasks(previous => previous.map(task => task.id === id ? { ...task, ...change } : task));
  }
  async function confirm(task: Task) {
    if (!task.result.plan_id || task.busy || !task.checked.length) return;
    patchTask(task.id, { busy: true, error: '' });
    try {
      await beforeDispatch();
      const result = await api.execute(task.result.plan_id, task.checked);
      if (live.current) { patchTask(task.id, { result }); onResult(result); }
    } catch (error) { if (live.current) patchTask(task.id, { error: statusText(error) }); }
    finally { if (live.current) patchTask(task.id, { busy: false }); }
  }
  async function cancel(task: Task, ids: string[]) {
    patchTask(task.id, { busy: true, error: '' });
    try {
      const result = await api.cancel(ids);
      if (live.current) {
        onResult({ canvas: result.canvas });
        patchTask(task.id, { error: result.warnings.join('。') });
      }
    } catch (error) { if (live.current) patchTask(task.id, { error: statusText(error) }); }
    finally { if (live.current) patchTask(task.id, { busy: false }); }
  }

  if (!open) return null;
  return <aside ref={panel} className="director-drawer" aria-label="画布导演" onPointerDown={event => event.stopPropagation()}>
    <header className="director-header">
      <h2><span aria-hidden="true">✦</span> 导演</h2>
      <div className="director-header-actions">
        <div className="director-connection-wrap" data-director-popup="connection">
          <button type="button" aria-label="连接设置" title="连接设置" aria-expanded={popup === 'connection'}
            onClick={() => { setMention(undefined); setPopup(popup === 'connection' ? undefined : 'connection'); }}>
            <span aria-hidden="true">⚙</span>
          </button>
          {popup === 'connection' && <div className="director-connection" aria-label="模型连接设置">
            {config ? <CanvasSkillsConfigPanel api={api} config={config} onConfig={updateConfig} />
              : <p role={configError ? 'alert' : 'status'}>{configError || '正在读取连接配置…'}
                {configError && <button type="button" onClick={() => setConfigError('')}>重试</button>}</p>}
          </div>}
        </div>
        <button type="button" aria-label="收起画布导演" title="收起" onClick={closeDrawer}>
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2 8h9M8 5l3 3-3 3M14 3v10" />
          </svg>
        </button>
      </div>
    </header>
    <div className="director-flow" ref={flow}>
      {tasks.map(task => {
        const result = task.result;
        const visible = (result.touched_node_ids ?? []).filter(id => canvas.nodes.some(node => node.id === id));
        const active = canvas.nodes.filter(node => visible.includes(node.id) && (['queued', 'running'].includes(node.status ?? '') && !!node.jobId
          || node.status === 'waiting_upstream')).map(node => node.id);
        return <article className="director-task" key={task.id}>
          <p className="director-task-input">{task.task}</p><p className="director-reply">{result.reply}</p>
          <ResultBadges result={result} />
          {result.warnings?.map((warning, index) => <small className="director-warning" key={index}>{warning}</small>)}
          {result.requiresConfirmation && <div className="director-plan">
            {result.breakerReason && <small className="director-warning">{result.breakerReason}</small>}
            {result.plan.map(item => <label key={item.index} className="director-check-row">
              <input type="checkbox" checked={task.checked.includes(item.index)} disabled={task.busy} onChange={event => patchTask(task.id, {
                checked: event.target.checked ? [...task.checked, item.index] : task.checked.filter(index => index !== item.index),
              })} />{item.label}
            </label>)}
            <button className="director-primary" disabled={task.busy || !task.checked.length} onClick={() => void confirm(task)}>确认执行</button>
          </div>}
          {(visible.length > 0 || active.length > 0) && <div className="director-row director-shortcuts">
            {!!visible.length && <button onClick={() => { if (window.innerWidth <= 720) closeDrawer(); onLocate(visible); }}>定位</button>}
            {!!active.length && <button disabled={task.busy} onClick={() => void cancel(task, active)}>取消队列</button>}
          </div>}
          {task.error && <small role="alert" className="director-warning">{task.error}</small>}
        </article>;
      })}
      {busy && <div className="director-pulse" role="status"><span>✦</span> {status || '正在处理…'}</div>}
    </div>
    <form className="director-compose" data-autopilot={autopilotActive ? 'true' : undefined} onSubmit={event => { event.preventDefault(); void dispatch(); }}>
      {config && <button type="button" className="director-autopilot-toggle" aria-label="托管模式" aria-pressed={autopilotActive}
        title={autopilotActive ? '托管模式已开启：贴入剧情自动拆解资产、分镜并质检出视频' : '开启托管模式'}
        onClick={() => void updateConfig({ autopilot_mode: !autopilotActive }).catch(err => setError(statusText(err)))}>
        <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10 3.2a6.8 6.8 0 0 1 6.3 4.2M16.8 10a6.8 6.8 0 0 1-4.2 6.3M10 16.8a6.8 6.8 0 0 1-6.3-4.2M3.2 10a6.8 6.8 0 0 1 4.2-6.3" />
          <path d="M10 6.2l.95 2.85L13.8 10l-2.85.95L10 13.8l-.95-2.85L6.2 10l2.85-.95L10 6.2Z" fill="currentColor" stroke="none" />
        </svg>
      </button>}
      {selected && <span className="director-selection">已选 · {selected}</span>}
      {candidates.length > 0 && <div className="director-mentions" role="listbox" aria-label="画布节点联想">
        {candidates.map((node, index) => {
          const asset = assets[outputAssetId(node) ?? ''];
          return <button key={node.id} type="button" tabIndex={-1} role="option" aria-selected={index === activeIndex}
            onMouseDown={event => event.preventDefault()} onClick={() => choose(node.refCode!)}>
            {asset && asset.kind !== 'audio' && !asset.missing ? <ThumbImage src={asset.poster_url ?? asset.thumb_url ?? asset.url}
              fallbackSrc={asset.kind === 'image' ? asset.url : undefined} alt="" />
              : <span className="director-mention-image">{node.type === 'audio' ? '♪' : '✧'}</span>}
            <strong>{node.refCode}</strong><span>{node.agentNote || distillPromptNote(node.prompt, node.type === 'stage3d' ? '3D 舞台' : '暂无注释')}</span>
          </button>;
        })}
      </div>}
      <textarea ref={input} aria-label="导演任务" placeholder={autopilotActive ? '贴入一段剧情，自动拆解资产、分镜并质检出视频…' : '交给导演一个画布任务…'} value={draft} rows={3}
        onChange={event => { setDraft(event.target.value); if (!(event.nativeEvent as InputEvent).isComposing) detectMention(event.target.value, event.target.selectionStart); }}
        onCompositionEnd={event => detectMention(event.currentTarget.value, event.currentTarget.selectionStart)}
        onClick={event => detectMention(event.currentTarget.value, event.currentTarget.selectionStart)} onKeyDown={keyDown} />
      {error && <div className="director-inline-error" role="alert">{error}<button type="button" onClick={() => void dispatch()}>重试</button></div>}
      {configError && <div className="director-inline-error" role="alert">{configError}<button type="button" onClick={() => setConfigError('')}>重试</button></div>}
      <div className="director-compose-actions">
        {config && <div className="director-compose-tools">
          <CanvasDirectorControlPopover config={config} value={config} open={popup === 'controls'}
            onToggle={() => { setMention(undefined); setPopup(popup === 'controls' ? undefined : 'controls'); }} onChange={change => {
            void updateConfig(change).catch(err => setError(statusText(err)));
          }} />
          <CanvasDirectorSkillPopover config={config} value={config} open={popup === 'skill'}
            onToggle={() => { setMention(undefined); setPopup(popup === 'skill' ? undefined : 'skill'); }}
            onClose={() => setPopup(undefined)} onChange={change => {
            void updateConfig(change).catch(err => setError(statusText(err)));
          }} />
        </div>}
        <button type="submit" aria-label="提交导演任务" className="director-primary" disabled={!config || !draft.trim() || busy}>派单 <span aria-hidden="true">↑</span></button>
      </div>
    </form>
  </aside>;
}
