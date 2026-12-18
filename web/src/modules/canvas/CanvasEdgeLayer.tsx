import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CONTROL_INPUT_OFFSET, CONTROL_OUTPUT_OFFSET, NODE_WIDTH, PORT_Y, type CanvasDocument, type CanvasNode, type Point } from './canvasModel';

export function bezier(a: Point, b: Point) {
  const dx = b.x - a.x;
  if (dx >= 0) {
    const d = Math.max(72, Math.min(220, dx * 0.48));
    return `M ${a.x} ${a.y} C ${a.x + d} ${a.y}, ${b.x - d} ${b.y}, ${b.x} ${b.y}`;
  }
  const dy = b.y - a.y;
  const d = Math.max(88, Math.min(180, Math.abs(dx) * 0.36 + Math.abs(dy) * 0.18));
  const cy = Math.sign(dy) * Math.min(48, Math.abs(dy) * 0.16);
  return `M ${a.x} ${a.y} C ${a.x + d} ${a.y + cy}, ${b.x - d} ${b.y - cy}, ${b.x} ${b.y}`;
}
export function edgeState(node: CanvasNode) {
  if (node.pipelineState === 'paused') return 'paused';
  if (node.status === 'submitting' || node.status === 'waiting_prev') return 'queued';
  if (node.status === 'completed') return 'done';
  return node.status ?? 'idle';
}
function edgeGeometry(source: CanvasNode, target: CanvasNode, control = false) {
  const a = { x: source.x + NODE_WIDTH, y: source.y + PORT_Y + (control && source.type === 'video' ? CONTROL_OUTPUT_OFFSET : 0) };
  const b = { x: target.x, y: target.y + PORT_Y + (control ? CONTROL_INPUT_OFFSET : 0) };
  // The control points are symmetric around the midpoint, so B(0.5) = (a + b) / 2.
  const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  return { path: bezier(a, b), middle };
}
export const edgePath = (source: CanvasNode, target: CanvasNode) => edgeGeometry(source, target).path;
const Transmission = memo(function Transmission({ id, edgeId, source, target, selected, highlighted, disconnectable, controlVideo, audioTrack, phase, onSelect, onDisconnect }: {
  id: string; edgeId: string; source: CanvasNode; target: CanvasNode; selected: boolean; highlighted: boolean; disconnectable: boolean; controlVideo?: boolean; phase?: string;
  audioTrack?: boolean;
  onSelect?: (id: string) => void; onDisconnect?: (id: string) => void;
}) {
  const state = edgeState(target);
  const previous = useRef(state);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    const completed = previous.current !== 'done' && state === 'done';
    previous.current = state;
    setFlash(completed);
    if (completed) { const timer = setTimeout(() => setFlash(false), 800); return () => clearTimeout(timer); }
  }, [state]);
  const { path: d, middle } = edgeGeometry(source, target, controlVideo);
  const track = <path id={`${id}-path`} d={d} className="edge-track" fill="none" />;
  const hit = <path className="edge-hit" d={d} strokeWidth={14} stroke="transparent" fill="none" />;
  const control = disconnectable && <foreignObject className="canvas-edge-control" x={middle.x - 16} y={middle.y - 16} width={32} height={32}>
    <button type="button" data-edge-disconnect={edgeId} aria-label="断开连线" onClick={event => { event.stopPropagation(); onDisconnect?.(edgeId); }}>×</button>
  </foreignObject>;
  const group = {
    'data-testid': `edge-${state}`,
    'data-edge-id': edgeId,
    'data-edge-role': controlVideo ? 'control_video' : audioTrack ? 'audio_track' : undefined,
    className: `canvas-edge edge-${state} ${selected ? 'is-selected' : ''} ${highlighted ? 'is-highlighted' : ''} ${flash ? 'completed-flash' : ''}`,
    onClick: () => onSelect?.(edgeId),
  };
  if (controlVideo || audioTrack || (state !== 'running' && !flash)) return <g {...group}>
    {controlVideo && <title>运镜控制连线</title>}
    {audioTrack && <title>{target.type === 'audio' ? '音色锚点连线' : '台词音轨连线'}</title>}
    {track}{hit}{control}</g>;
  const a = { x: source.x + NODE_WIDTH, y: source.y + PORT_Y }, b = { x: target.x, y: target.y + PORT_Y };
  const colors = target.type === 'video' ? ['#60a5fa', '#c084fc'] : ['#38bdf8', '#818cf8'];
  const speed = phase === 'decoding' ? '1s' : '1.8s';
  return <g {...group}>
    <defs>
      <linearGradient id={`${id}-gradient`} gradientUnits="userSpaceOnUse" x1={a.x} y1={a.y} x2={b.x} y2={b.y}><stop stopColor={colors[0]} /><stop offset="1" stopColor={colors[1]} /></linearGradient>
      <filter id={`${id}-glow`} x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="3" /></filter>
      <mask id={`${id}-reveal`} maskUnits="userSpaceOnUse" x={Math.min(a.x, b.x) - 300} y={Math.min(a.y, b.y) - 140} width={Math.abs(b.x - a.x) + 600} height={Math.abs(b.y - a.y) + 280}><path d={d} fill="none" stroke="white" strokeWidth="40" pathLength="1" strokeDasharray="1" strokeDashoffset="0"><animate attributeName="stroke-dashoffset" from="1" to="0" dur=".35s" /></path></mask>
    </defs>
    <g mask={`url(#${id}-reveal)`}>
      {track}
      {state === 'running' && <g data-testid="transmission-layers" style={{ '--beam': `url(#${id}-gradient)`, '--pulse-speed': speed } as React.CSSProperties}>
        <path d={d} className="edge-ambient" fill="none" stroke={`url(#${id}-gradient)`} />
        <path d={d} className="edge-energy edge-energy-glow" fill="none" stroke={`url(#${id}-gradient)`} filter={`url(#${id}-glow)`} />
        <path d={d} className="edge-energy" fill="none" stroke={`url(#${id}-gradient)`} />
        {[0, 1].map(i => <g key={i} className="edge-comet"><circle r="7" fill={colors[1]} opacity=".65" filter={`url(#${id}-glow)`} /><circle r="2.3" fill="#fff" /><animateMotion dur={speed} begin={i ? '-.9s' : '0s'} repeatCount="indefinite" path={d} /></g>)}
        {[a, b].map((p, i) => <circle key={i} className="edge-aura" cx={p.x} cy={p.y} r="10" fill="none" stroke={colors[i]} />)}
      </g>}
      {flash && <path d={d} fill="none" className="edge-flash" pathLength="1" />}
    </g>
    {hit}{control}
  </g>;
});
export const CanvasEdgeLayer = memo(function CanvasEdgeLayer({ document, selected, selectedEdge, disconnectableEdge, highlightedEdges, phases, wire, visibleIds, onSelectEdge, onDisconnectEdge }: {
  document: Pick<CanvasDocument, 'nodes' | 'edges'>; selected?: string; selectedEdge?: string; disconnectableEdge?: string; highlightedEdges?: ReadonlySet<string>;
  phases?: Record<string, string>; wire?: { sourceId: string; point: Point; control?: boolean; audio?: boolean; explicitControl?: boolean } | null; visibleIds?: ReadonlySet<string>;
  onSelectEdge?: (id: string) => void; onDisconnectEdge?: (id: string) => void;
}) {
  const prefix = useId().replace(/:/g, '');
  const nodeMap = useMemo(() => new Map(document.nodes.map(n => [n.id, n])), [document.nodes]);
  const source = wire && nodeMap.get(wire.sourceId);
  return <svg className="canvas-edges" aria-label="节点连接" style={{ overflow: 'visible' }}>
    {document.edges.map(edge => {
      const a = nodeMap.get(edge.sourceId), b = nodeMap.get(edge.targetId);
      if (!a || !b || (visibleIds && !visibleIds.has(a.id) && !visibleIds.has(b.id) && edgeState(b) !== 'running')) return null;
      return <Transmission key={edge.id} id={`${prefix}-${edge.id}`} edgeId={edge.id} source={a} target={b} phase={b.jobId ? phases?.[b.jobId] : undefined}
        controlVideo={edge.role === 'control_video'}
        audioTrack={edge.role === 'audio_track' || (a.type === 'audio' && b.type === 'audio' && edge.kind === 'reference')}
        selected={selectedEdge === edge.id || selected === a.id || selected === b.id} highlighted={!!highlightedEdges?.has(edge.id)}
        disconnectable={disconnectableEdge === edge.id} onSelect={onSelectEdge} onDisconnect={onDisconnectEdge} />;
    })}
    {source && wire && <path data-testid="drag-wire" data-edge-role={wire.control ? 'control_video' : wire.audio ? 'audio_track' : undefined}
      d={bezier({ x: source.x + NODE_WIDTH, y: source.y + PORT_Y + (wire.explicitControl ? CONTROL_OUTPUT_OFFSET : 0) }, wire.point)} className="wire-preview" fill="none" />}
  </svg>;
});
