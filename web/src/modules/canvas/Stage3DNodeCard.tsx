import { memo } from 'react';
import type { Asset } from '../../types/domain';
import { active, NODE_WIDTH, type CanvasNode } from './canvasModel';
import { defaultStage3DSpec, STAGE_PRESETS, STAGE_SCENES } from './stage3dSpec';

const defaultSpec = defaultStage3DSpec();

export const Stage3DNodeCard = memo(function Stage3DNodeCard({
  node, assets, selected, inViewport, onSelect, onPreview, onRemove, onAgentReference,
}: {
  node: CanvasNode;
  assets: Readonly<Record<string, Asset>>;
  selected: boolean;
  inViewport: boolean;
  onSelect: (id: string) => void;
  onPreview: (id: string, asset: Asset) => void;
  onRemove: (id: string) => void;
  onAgentReference?: (code: string) => void;
}) {
  const spec = node.stage3dSpec ?? defaultSpec;
  const preview = assets[node.assetId ?? ''];
  const controlVideo = assets[node.controlVideoAssetId ?? ''];
  const hasPreview = preview?.kind === 'image' && !preview.missing && Boolean(node.stage3dBakeHash);
  const baking = active(node.status) || node.pipelineState === 'running';
  const summary = [STAGE_PRESETS[spec.camera.preset], spec.aspectRatio, `${spec.duration}s`, `${spec.actors.length} 角色`].join(' · ');

  return <article className={`canvas-node stage3d-card ${selected ? 'is-selected' : ''}`}
    data-node-id={node.id} data-testid="canvas-node-stage3d" style={{ left: node.x, top: node.y, width: NODE_WIDTH }}
    onClick={() => { if (!selected) onSelect(node.id); }}>
    <header className="canvas-node-header">
      <span className="canvas-node-mark" aria-hidden="true">◇</span>
      {node.refCode && (onAgentReference
        ? <button type="button" className="canvas-ref-code" data-prefix="S" title={'引用 ' + node.refCode}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); onAgentReference(node.refCode!); }}>{node.refCode}</button>
        : <span className="canvas-ref-code">{node.refCode}</span>)}
      <strong>{node.refCode ? '· 3D 舞台' : '3D 舞台'}</strong>
      <span className="stage3d-badge" role="status" data-ready={(!baking && hasPreview) || undefined}>
        {baking ? '烘焙中…' : hasPreview ? '白模已就绪' : '待烘焙'}
      </span>
      <button type="button" aria-label="移除舞台节点" disabled={baking}
        onClick={event => { event.stopPropagation(); onRemove(node.id); }}>×</button>
    </header>
    <div className="stage3d-viewport" style={{ height: 174 }}>
      <div className="stage3d-fallback">
        {hasPreview
          ? <img src={preview.url} alt="白模首帧" loading={inViewport ? 'eager' : 'lazy'} decoding="async" draggable={false} />
          : <><strong>{STAGE_SCENES[spec.scene]}</strong><span>{summary}</span></>}
      </div>
    </div>
    {node.error && <p className="stage3d-error" role="alert" title={node.error}>{node.error}</p>}
    <footer className="stage3d-actions">
      <span className="stage3d-badge" style={{ marginLeft: 0 }}>{summary}</span>
      {node.agentNote && <span className="canvas-node-subtitle" title={node.agentNote}>{node.agentNote}</span>}
      {controlVideo?.kind === 'video' && !controlVideo.missing && <button type="button" aria-haspopup="dialog" style={{ marginLeft: 'auto', flexShrink: 0 }}
        onClick={event => { event.stopPropagation(); onPreview(node.id, controlVideo); }}>{spec.controlMode === 'depth' ? '看深度' : '看骨骼预演'}</button>}
    </footer>
  </article>;
});
