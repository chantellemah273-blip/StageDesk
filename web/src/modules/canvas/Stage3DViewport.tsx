import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import type { Asset } from '../../types/domain';
import { ThumbImage } from '../../components/common/ThumbImage';
import { STAGE_PRESETS, STAGE_SCENES, stageCameraFrom, type Stage3DSpec, type StageCamera, type StageVector } from './stage3dSpec';

type StageScene = ReturnType<typeof import('./stage3dScene').createStageScene>;
const noWebGL = () => typeof WebGL2RenderingContext === 'undefined';

export function Stage3DViewport({ spec, preview, enabled, locked, onCamera }: {
  spec: Stage3DSpec;
  preview?: Asset;
  enabled: boolean;
  locked: boolean;
  onCamera: (camera: StageCamera) => void;
}) {
  const [state, setState] = useState<'loading' | 'ready' | 'fallback'>(() => noWebGL() ? 'fallback' : 'loading');
  const [depth, setDepth] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const renderer = useRef<InstanceType<typeof import('./stage3dScene').WebGLRenderer> | null>(null);
  const scene = useRef<StageScene | null>(null);
  const clock = useRef(0);
  const cameraDraft = useRef<StageCamera | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; camera: StageCamera } | null>(null);
  const current = useRef({ spec, depth, locked, onCamera });
  current.current = { spec, depth, locked, onCamera };

  function paint() {
    const frame = canvas.current;
    if (!frame || !renderer.current || !scene.current) return;
    const { spec, depth } = current.current;
    scene.current.update(cameraDraft.current ? { ...spec, camera: cameraDraft.current } : spec, clock.current, depth);
    renderer.current.render(scene.current.scene, scene.current.camera);
  }
  useEffect(() => {
    const frame = canvas.current;
    if (!enabled || !frame || noWebGL()) return;
    let live = true;
    let resize: ResizeObserver | undefined;
    const lose = (event: Event) => {
      event.preventDefault();
      setPlaying(false);
      setState('fallback');
    };
    const release = () => {
      resize?.disconnect();
      scene.current?.dispose();
      renderer.current?.dispose();
      scene.current = null;
      renderer.current = null;
    };
    setState('loading');
    frame.addEventListener('webglcontextlost', lose);
    frame.addEventListener('webglcontextrestored', restore);
    function restore() {
      setState('ready');
      paint();
    }
    void import('./stage3dScene').then(({ WebGLRenderer, createStageScene }) => {
      if (!live) return;
      renderer.current = new WebGLRenderer({ canvas: frame, antialias: true, alpha: false });
      renderer.current.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      scene.current = createStageScene();
      const size = () => {
        renderer.current?.setSize(frame.clientWidth || 320, frame.clientHeight || 180, false);
        paint();
      };
      if (typeof ResizeObserver !== 'undefined') {
        resize = new ResizeObserver(size);
        resize.observe(frame);
      }
      size();
      setState('ready');
    }).catch(() => {
      if (!live) return;
      release();
      setState('fallback');
    });
    return () => {
      live = false;
      frame.removeEventListener('webglcontextlost', lose);
      frame.removeEventListener('webglcontextrestored', restore);
      release();
    };
  }, [enabled]);

  useEffect(() => {
    if (clock.current > spec.duration) clock.current = spec.duration;
    paint();
  }, [spec, depth]);

  useEffect(() => {
    if (!playing || state !== 'ready' || !enabled) return;
    let frame: number;
    let last = performance.now();
    let reported = 0;
    const step = (now: number) => {
      const end = current.current.spec.duration;
      clock.current = Math.min(end, clock.current + Math.max(0, now - last) / 1000);
      last = now;
      paint();
      if (now - reported > 75 || clock.current === end) {
        reported = now;
        setTime(clock.current);
      }
      if (clock.current < end) frame = requestAnimationFrame(step);
      else setPlaying(false);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, state, enabled]);

  function seek(seconds: number) {
    clock.current = seconds;
    setTime(seconds);
    paint();
  }
  function rotate(camera: StageCamera, dx: number, dy: number, zoom = 1) {
    const lookAt = camera.lookAtFrom;
    const [x, y, z] = camera.from.map((value, index) => value - lookAt[index]) as StageVector;
    const radius = Math.max(.45, Math.min(35, (Math.hypot(x, y, z) || 1) * zoom));
    const yaw = Math.atan2(x, z) - dx * .01;
    const pitch = Math.max(-1.52, Math.min(1.52, Math.atan2(y, Math.hypot(x, z)) + dy * .01));
    const horizontal = radius * Math.cos(pitch);
    return stageCameraFrom(camera, [lookAt[0] + horizontal * Math.sin(yaw), lookAt[1] + radius * Math.sin(pitch), lookAt[2] + horizontal * Math.cos(yaw)]);
  }
  useEffect(() => {
    const element = surface.current;
    if (!element || state !== 'ready' || !enabled) return;
    const wheel = (event: WheelEvent) => {
      event.stopPropagation();
      event.preventDefault();
      if (current.current.locked || drag.current) return;
      setPlaying(false);
      const camera = rotate(current.current.spec.camera, 0, 0, Math.exp(event.deltaY * (event.deltaMode === 1 ? .035 : .0015)));
      cameraDraft.current = camera;
      seek(0);
      current.current.onCamera(camera);
      cameraDraft.current = null;
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [state, enabled]);

  function endDrag(event: PointerEvent<HTMLDivElement>, cancel: boolean) {
    if (event.pointerId !== drag.current?.id) return;
    event.stopPropagation();
    if (!cancel && cameraDraft.current) onCamera(cameraDraft.current);
    drag.current = null;
    cameraDraft.current = null;
    if (cancel) paint();
  }
  const [wide, high] = spec.aspectRatio.split(':').map(Number);
  const interactive = enabled && state === 'ready';
  const usablePreview = preview?.kind === 'image' && !preview.missing;
  const seekingTime = Math.min(time, spec.duration);
  return <>
    <div className="stage3d-viewport-bar">
      <div className="canvas-segment" role="group" aria-label="舞台显示模式">
        <button type="button" aria-pressed={!depth} disabled={!interactive} onClick={() => setDepth(false)}>素模</button>
        <button type="button" aria-pressed={depth} disabled={!interactive} onClick={() => setDepth(true)}>深度</button>
      </div>
      <span>{STAGE_PRESETS[spec.camera.preset]} · {spec.aspectRatio}</span>
    </div>
    <div ref={surface} className="stage3d-viewport" data-stage3d-viewport data-interactive={interactive || undefined}
      style={{ '--stage-aspect': wide / high } as CSSProperties}
      title={interactive ? '拖拽环绕 · 滚轮调距' : undefined}
      onPointerDown={event => {
        event.stopPropagation();
        if (!interactive || locked || event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, camera: spec.camera };
        setPlaying(false);
      }}
      onPointerMove={event => {
        if (event.pointerId !== drag.current?.id) return;
        event.stopPropagation();
        const { x, y, camera } = drag.current;
        const dx = event.clientX - x;
        const dy = event.clientY - y;
        if (!cameraDraft.current && Math.hypot(dx, dy) < 2) return;
        cameraDraft.current = rotate(camera, dx, dy);
        seek(0);
      }}
      onPointerUp={event => endDrag(event, false)}
      onPointerCancel={event => endDrag(event, true)}
      onLostPointerCapture={event => endDrag(event, true)}>
      {enabled && !noWebGL() && <canvas ref={canvas} aria-label="交互式 3D 视口" style={{ visibility: interactive ? 'visible' : 'hidden' }} />}
      {!interactive && <div className="stage3d-fallback">
        {usablePreview ? <ThumbImage src={preview.thumb_url ?? preview.url} fallbackSrc={preview.url} alt="已烘焙的白模首帧" draggable={false} /> : <>
          <strong>{STAGE_SCENES[spec.scene]}</strong>
          <span>{spec.actors.length} 名角色 · {spec.props.length} 件道具</span>
          <small>{enabled && state === 'loading' ? '加载 3D 视口…' : '白模预演摘要'}</small>
        </>}
      </div>}
    </div>
    <div className="stage3d-timeline" onPointerDown={event => event.stopPropagation()}>
      <button type="button" disabled={!interactive} title={!interactive ? '播放预览需要 WebGL' : undefined}
        aria-label={playing && interactive ? '暂停舞台预览' : '播放舞台预览'}
        onClick={() => { if (playing) setPlaying(false); else { if (clock.current >= spec.duration) seek(0); setPlaying(true); } }}>
        {playing && interactive ? 'Ⅱ' : '▶'}
      </button>
      <input type="range" min={0} max={spec.duration} step={.01} value={seekingTime} disabled={!interactive}
        aria-label="舞台预览时间" onChange={event => { setPlaying(false); seek(Number(event.target.value)); }} />
      <span>{seekingTime.toFixed(1)} / {spec.duration}s</span>
    </div>
  </>;
}
