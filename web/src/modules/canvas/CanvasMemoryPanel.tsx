
import { useEffect, useRef, useState } from 'react';
import type { Asset } from '../../types/domain';
import { ThumbImage } from '../../components/common/ThumbImage';
import { normalizeRefCode, outputAssetId, uid, type CanvasNode } from './canvasModel';
import type { CanvasAgentExecutor, DirectorMemory } from './canvasAgentExecutor';

const split = (text: string) => text.split(/[,，\n]/).map(value => value.trim()).filter(Boolean);
const splitRefs = (text: string) => [...new Set(text.split(/[\s,，]+/).map(normalizeRefCode).filter((ref): ref is string => !!ref))];
function Field({ label, value, onCommit, multiline = false }: { label: string; value: string; onCommit: (value: string) => void; multiline?: boolean }) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  const props = { value: draft, onFocus: () => { focused.current = true; },
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(event.target.value),
    onBlur: () => { focused.current = false; if (draft !== value) onCommit(draft); } };
  return <label>{label}{multiline ? <textarea {...props} rows={3} /> : <input {...props} />}</label>;
}

export function CanvasMemoryPanel({ api, nodes, assets }: { api: CanvasAgentExecutor; nodes: CanvasNode[]; assets: Record<string, Asset> }) {
  const [memory, setMemory] = useState<DirectorMemory>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const current = useRef<DirectorMemory | undefined>(undefined);
  const chain = useRef(Promise.resolve());
  const live = useRef(false);
  const pending = useRef(0);
  useEffect(() => {
    live.current = true;
    void api.memory().then(data => { if (live.current) { current.current = data; setMemory(data); } }).catch((e: Error) => { if (live.current) setError(e.message); });
    return () => { live.current = false; };
  }, [api]);
  function save(change?: (memory: DirectorMemory) => DirectorMemory) {
    const latest = current.current;
    if (!latest) return;
    const next = change ? change(latest) : latest;
    current.current = next; setMemory(next); setSaving(true); setError('');
    pending.current++;
    chain.current = chain.current.catch(() => {}).then(async () => {
      try {
        const server = await api.saveMemory(next);
        if (current.current === next) { current.current = server; if (live.current) setMemory(server); }
      } catch (e) { if (live.current) setError((e as Error).message); }
      finally { if (--pending.current === 0 && live.current) setSaving(false); }
    });
  }
  if (!memory) return <div className="director-panel" role={error ? 'alert' : 'status'}>{error || '正在读取项目记忆…'}</div>;
  const byRef = new Map(nodes.map(node => [node.refCode, node]));
  const style = memory.style_bible;
  const styleField = (key: keyof typeof style, value: unknown) => save(doc => ({ ...doc, style_bible: { ...doc.style_bible, [key]: value } }));
  return <section className="director-panel">
    {saving && <small role="status">正在保存…</small>}
    {error && <div role="alert" className="director-row">{error}<button onClick={() => save()}>重试保存</button></div>}
    <div className="director-section"><h3>项目梗概</h3><Field label="梗概" value={memory.premise} multiline onCommit={premise => save(doc => ({ ...doc, premise }))} /></div>
    <div className="director-section"><h3>画风圣经</h3>
      <Field label="视觉风格" value={style.visual_style} multiline onCommit={value => styleField('visual_style', value)} />
      <div className="director-row"><Field label="默认画幅" value={style.default_aspect_ratio} onCommit={value => styleField('default_aspect_ratio', value)} />
        <Field label="默认图片模型" value={style.default_image_model} onCommit={value => styleField('default_image_model', value)} /></div>
      <Field label="默认指令包编号" value={style.default_directive_id ?? ''} onCommit={value => styleField('default_directive_id', value.trim() || null)} />
      <Field label="禁忌词（逗号分隔）" value={style.forbidden.join('，')} onCommit={value => styleField('forbidden', split(value))} />
    </div>
    <div className="director-section"><h3>角色与场景</h3>
      {memory.entities.map(entity => {
        const change = (patch: Partial<typeof entity>) => save(doc => ({ ...doc, entities: doc.entities.map(row => row.id === entity.id ? { ...row, ...patch } : row) }));
        return <article key={entity.id} className="director-memory-card">
          <div className="director-row">
            <select aria-label="实体种类" value={entity.kind} onChange={event => change({ kind: event.target.value as typeof entity.kind })}>
              <option value="character">角色</option><option value="scene">场景</option><option value="prop">道具</option><option value="other">其他</option>
            </select>
            <label className="director-check-row"><input type="checkbox" checked={entity.locked} onChange={event => change({ locked: event.target.checked })} />锁定</label>
            <button aria-label="移除实体" onClick={() => save(doc => ({ ...doc, entities: doc.entities.filter(row => row.id !== entity.id) }))}>×</button>
          </div>
          <Field label="名称" value={entity.name} onCommit={name => change({ name })} />
          <Field label="设定锚点" value={entity.anchors} onCommit={anchors => change({ anchors })} multiline />
          {entity.voice_anchor_ref && <p>音色锚点 · {entity.voice_anchor_ref}</p>}
          {entity.voice_instruct && <p title={entity.voice_instruct}>{entity.voice_instruct}</p>}
          <Field label="关联节点" value={entity.ref_nodes.join(' ')} onCommit={value => change({ ref_nodes: splitRefs(value) })} />
          <div className="director-memory-refs">{entity.ref_nodes.map(ref => {
            const asset = assets[outputAssetId(byRef.get(ref)) ?? ''];
            return <span key={ref}>{asset && asset.kind !== 'audio' && !asset.missing &&
              <ThumbImage src={asset.poster_url ?? asset.thumb_url ?? asset.url} fallbackSrc={asset.kind === 'image' ? asset.url : undefined} alt="" loading="lazy" />}{ref}</span>;
          })}</div>
        </article>;
      })}
      <button onClick={() => save(doc => ({ ...doc, entities: [...doc.entities, { id: 'ent_' + uid(), kind: 'character', name: '新角色', anchors: '', ref_nodes: [], locked: false }] }))}>添加实体</button>
    </div>
    <div className="director-section"><h3>里程碑定稿</h3>
      {memory.milestones.map((item, index) => <div className="director-row" key={index}>
        <select aria-label="定稿节点" value={item.node_ref} onChange={event => {
          const node_ref = event.target.value; save(doc => ({ ...doc, milestones: doc.milestones.map((row, i) => i === index ? { ...row, node_ref } : row) }));
        }}>{nodes.filter(node => node.refCode).map(node => <option key={node.id}>{node.refCode}</option>)}</select>
        <Field label="定稿说明" value={item.label} onCommit={label => save(doc => ({ ...doc, milestones: doc.milestones.map((row, i) => i === index ? { ...row, label } : row) }))} />
        <button aria-label="移除里程碑" onClick={() => save(doc => ({ ...doc, milestones: doc.milestones.filter((_, i) => i !== index) }))}>×</button>
      </div>)}
      <button disabled={!nodes.some(node => node.refCode)} onClick={() => {
        const node_ref = nodes.find(node => node.refCode)?.refCode;
        if (node_ref) save(doc => ({ ...doc, milestones: [...doc.milestones, { node_ref, label: '定稿' }] }));
      }}>添加里程碑</button>
    </div>
    <div className="director-section"><h3>导演备注</h3><Field label="一行一条" value={memory.director_notes.join('\n')} multiline
      onCommit={value => save(doc => ({ ...doc, director_notes: value.split('\n').map(line => line.trim()).filter(Boolean) }))} /></div>
  </section>;
}
