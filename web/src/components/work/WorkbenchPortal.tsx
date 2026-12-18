import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useGenerationStatus } from '../../hooks/useGenerationStatus';
import { NewCanvasProjectDialog } from '../../modules/canvas/NewCanvasProjectDialog';
import './workbenchPortal.css';
import { mountPortalSilk } from './portalSilk';

export function WorkbenchPortal({ onCreate, showEntryCards = true }: { onCreate: () => void; showEntryCards?: boolean }) {
  const field = useRef<HTMLCanvasElement>(null), host = useRef<HTMLElement>(null);
  const runtime = useGenerationStatus();
  const [canvasDialog, setCanvasDialog] = useState(false);
  const navigate = useNavigate();
  const busy = useRef(false);
  busy.current = runtime.active.length > 0;
  useEffect(() => {
    if (!field.current || !host.current || typeof CanvasRenderingContext2D === 'undefined') return;
    return mountPortalSilk(field.current, host.current, () => busy.current);
  }, []);
  return <section ref={host} className="workbench-portal" data-testid="workbench-portal">
    <canvas ref={field} className="portal-field" data-testid="portal-tendrils" aria-hidden="true" />
    <div className="portal-content">
      <span className="portal-eyebrow">STAGEDESK</span>
      <h1>StageDesk <span>· AI 创作引擎</span></h1>
      <p className="portal-intro">让灵感，自由生长。</p>
      <div className="portal-status-stack">
      <div className="portal-telemetry" role="status"><i className={runtime.offline ? 'is-offline' : ''} />{runtime.device && !runtime.offline ? <>{runtime.device.name.replace(/^NVIDIA GeForce /, '').replace(/ Laptop GPU$/, '')} · {runtime.active.length ? '运行中' : '就绪'}<span>{(runtime.device.memory_used_mb / 1024).toFixed(1)} / {(runtime.device.memory_total_mb / 1024).toFixed(1)} GB</span></> : runtime.supported ? runtime.offline ? '本地引擎离线 · 等待连接' : '正在读取本地引擎状态…' : '预览模式 · 未连接 GPU'}</div>
      </div>
      {showEntryCards && <div className="portal-cards">
        <button className="portal-card" onClick={onCreate}><span className="portal-card-number">01 / DIALOGUE</span><svg viewBox="0 0 48 48" fill="none" stroke="currentColor"><path d="M10 12h28v21H22l-9 6v-6h-3z" /><path d="M18 20h12M18 25h8" /></svg><strong>新建创作项目 <b>↗</b></strong><span>对话式多轮生图 / 视频工作台</span></button>
        <button className="portal-card portal-card--canvas" onClick={() => setCanvasDialog(true)}><span className="portal-card-number">02 / INFINITE CANVAS</span><svg viewBox="0 0 48 48" fill="none" stroke="currentColor"><rect x="7" y="9" width="13" height="13" rx="3" /><rect x="28" y="27" width="13" height="13" rx="3" /><path d="M20 15h14v12M14 22v12h14" /></svg><strong>新建无限画布 <b>↗</b></strong><span>节点流 · 批量扩散工作台</span></button>
      </div>}
    </div>
    {canvasDialog && <NewCanvasProjectDialog onClose={() => setCanvasDialog(false)} onCreated={d => navigate(`/canvas/${d.id}`)} />}
  </section>;
}
