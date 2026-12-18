
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { DirectorConfig, DirectorEffort, DirectorSettings } from './canvasAgentExecutor';

export const effortLabels: Record<DirectorEffort, string> = { none: '极速', low: '轻量', high: '深度', max: '极限 Max' };
const effortProgress: Record<DirectorEffort, string> = { none: '0%', low: '33.33%', high: '66.66%', max: '100%' };
const fallbackStyles = [{ id: 'creamy-cn-aesthetic', name: '奶油国漫', summary: '20步厚涂 · 东方清冷治愈审美' }];
const generalStyle = { id: null, name: '通用', summary: '不叠加预设风格' };

export function CanvasDirectorControlPopover({ config, value, open, onToggle, onChange }: {
  config: DirectorConfig; value: DirectorSettings; onChange: (patch: Partial<DirectorSettings>) => void;
  open: boolean; onToggle: () => void;
}) {
  const [modelsOpen, setModelsOpen] = useState(false);
  const modelRows = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) { setModelsOpen(false); return; }
    if (!modelsOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !modelRows.current?.contains(event.target)) setModelsOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [open, modelsOpen]);
  const model = config.models.find(model => model.id === value.model) ?? config.models[0];
  if (!model) return null;
  const label = [model.label.replace('DeepSeek-V', 'V'), effortLabels[value.reasoning_effort]].join(' · ');
  return <div className="director-control-wrap" data-director-popup="controls">
    <button type="button" className="director-settings-trigger" aria-expanded={open} aria-label="导演模型与推理设置" title={label}
      onClick={() => { setModelsOpen(false); onToggle(); }}>{label}</button>
    {open && <div className="director-settings" aria-label="派单设置">
      <div ref={modelRows}>
      <button type="button" className="director-setting-row" aria-expanded={modelsOpen} onClick={() => setModelsOpen(!modelsOpen)}>
        <span>模型</span><span>{model.label} <b aria-hidden="true">›</b></span>
      </button>
      {modelsOpen && <div className="director-model-list" role="group" aria-label="模型列表">
        {config.models.map(item => <button type="button" aria-pressed={item.id === model.id} key={item.id}
          onClick={() => { onChange({ model: item.id, reasoning_effort: item.efforts.includes(value.reasoning_effort) ? value.reasoning_effort : item.efforts.includes('high') ? 'high' : item.efforts[0] }); setModelsOpen(false); }}>
          {item.label}{item.id === model.id && <span aria-hidden="true">✓</span>}
        </button>)}
      </div>}
      </div>
      <label className="director-effort" data-effort={value.reasoning_effort}>
        <span>推理等级 <output>{effortLabels[value.reasoning_effort]}</output></span>
        <span className="director-effort-track" data-effort={value.reasoning_effort} style={{ '--effort-pct': effortProgress[value.reasoning_effort] } as CSSProperties}>
          <span className="director-effort-rail" aria-hidden="true"><span className="director-effort-fill" /></span>
          <span className="director-effort-ticks" aria-hidden="true"><i /><i /><i /><i /></span>
          <input type="range" min={0} max={Math.max(1, model.efforts.length - 1)} step={1} aria-label="推理等级"
            aria-valuetext={effortLabels[value.reasoning_effort]} disabled={model.efforts.length < 2}
            value={Math.max(0, model.efforts.indexOf(value.reasoning_effort))}
            onChange={event => onChange({ reasoning_effort: model.efforts[Number(event.currentTarget.value)] })} />
        </span>
      </label>
      <div className="director-setting-row director-mode-row">
        <span>偏爽直出模式</span>
        <button type="button" role="switch" aria-label="偏爽直出模式" aria-checked={value.auto_execute} className="director-switch" onClick={() => onChange({ auto_execute: !value.auto_execute })}><span /></button>
      </div>
    </div>}
  </div>;
}

export function CanvasDirectorSkillPopover({ config, value, open, onToggle, onClose, onChange }: {
  config: DirectorConfig; value: DirectorSettings; onChange: (patch: Partial<DirectorSettings>) => void;
  open: boolean; onToggle: () => void; onClose: () => void;
}) {
  const styles = config.style_skills?.length ? config.style_skills : fallbackStyles;
  const active = styles.find(style => style.id === value.active_style_skill) ?? generalStyle;
  const label = active.id ? active.name : 'Skill';
  return <div className="director-control-wrap director-skill-wrap" data-director-popup="skill">
    <button type="button" className="director-settings-trigger director-skill-trigger" data-active={active.id !== null}
      aria-expanded={open} aria-label="风格 Skill" title={active.id ? `风格 Skill · ${active.name}` : '风格 Skill · 通用'}
      onClick={onToggle}>{label}</button>
    {open && <div className="director-settings director-skill-popover" role="group" aria-label="风格 Skill 列表">
      <div className="director-model-list director-skill-list">
        {[generalStyle, ...styles].map(item => <button type="button" aria-pressed={item.id === active.id} key={item.id === null ? 'general' : 'style:' + item.id}
          onClick={() => { onChange({ active_style_skill: item.id }); onClose(); }}>
          <span className="director-skill-label"><strong>{item.name}</strong><small>{item.summary}</small></span>
          {item.id === active.id && <span aria-hidden="true">✓</span>}
        </button>)}
      </div>
    </div>}
  </div>;
}
