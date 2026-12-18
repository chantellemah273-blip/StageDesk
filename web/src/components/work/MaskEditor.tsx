import { useCallback, useEffect, useRef, useState } from 'react';
import type { Asset, MaskDocument, MaskPoint, MaskStroke } from '../../types/domain';
import { makeId } from '../../utils/id';

interface BrushPreset {
  label: string;
  /** Brush diameter as a fraction of the source image width. */
  fraction: number;
}

const BRUSH_PRESETS: BrushPreset[] = [
  { label: '细', fraction: 0.025 },
  { label: '中', fraction: 0.05 },
  { label: '粗', fraction: 0.095 },
];

/**
 * Mobile-first mask editor.
 *
 * Coordinates are stored in SOURCE-IMAGE pixel space inside an independent
 * `MaskDocument`, so the document can be handed to any future backend
 * without referencing a ComfyUI node or a filesystem path.
 */
export function MaskEditor({
  asset,
  onChange,
}: {
  asset: Asset | null;
  onChange: (mask: MaskDocument) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const drawing = useRef(false);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [imageSize, setImageSize] = useState({ width: 0, height: 0 });
  const [brushIndex, setBrushIndex] = useState(1);
  const [document, setDocument] = useState<MaskDocument | null>(null);
  const documentRef = useRef<MaskDocument | null>(null);

  const brushSize = document?.brush_size ?? 0;
  const strokeCount = document?.strokes.length ?? 0;

  // Load the asset image once.
  useEffect(() => {
    if (!asset) {
      setImage(null);
      setDocument(null);
      return;
    }
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => setImage(img);
    img.src = asset.url;
    return () => {
      img.onload = null;
    };
  }, [asset]);

  // Create/reset the independent mask document when image or source changes.
  useEffect(() => {
    if (!image || !asset) return;
    const width = image.naturalWidth || asset.width || 0;
    const height = image.naturalHeight || asset.height || 0;
    if (!width || !height) return;
    const next: MaskDocument = {
      version: 1,
      source_asset_id: asset.asset_id,
      width,
      height,
      brush_size: Math.max(6, Math.round(width * BRUSH_PRESETS[1].fraction)),
      strokes: [],
      updated_at: new Date().toISOString(),
    };
    setImageSize({ width, height });
    setBrushIndex(1);
    setDocument(next);
    documentRef.current = next;
    onChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asset?.asset_id, image]);

  const emitDocument = useCallback(
    (next: MaskDocument) => {
      const stamped = { ...next, updated_at: new Date().toISOString() };
      setDocument(stamped);
      documentRef.current = stamped;
      onChange(stamped);
    },
    [onChange],
  );

  const setBrush = useCallback(
    (index: number) => {
      if (!document) return;
      setBrushIndex(index);
      emitDocument({
        ...document,
        brush_size: Math.max(6, Math.round(document.width * BRUSH_PRESETS[index].fraction)),
      });
    },
    [document, emitDocument],
  );

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const doc = documentRef.current;
    if (!canvas || !doc || !image) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const scaleX = canvas.width / doc.width;
    const scaleY = canvas.height / doc.height;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#0b0e14';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const stroke of doc.strokes) {
      if (stroke.points.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(stroke.points[0].x * scaleX, stroke.points[0].y * scaleY);
      for (let i = 1; i < stroke.points.length; i += 1) {
        ctx.lineTo(stroke.points[i].x * scaleX, stroke.points[i].y * scaleY);
      }
      ctx.strokeStyle = 'rgba(56,189,248,0.55)';
      ctx.lineWidth = Math.max(2, stroke.brush_size * scaleX);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
  }, [image]);

  // Fit canvas to its responsive container.
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas || imageSize.width === 0) return;
    const fit = () => {
      const cssWidth = container.clientWidth || 320;
      const ratio = imageSize.height / imageSize.width;
      canvas.style.width = `${cssWidth}px`;
      canvas.style.height = `${Math.round(cssWidth * ratio)}px`;
      canvas.width = cssWidth;
      canvas.height = Math.round(cssWidth * ratio);
      redraw();
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [imageSize, redraw]);

  useEffect(() => {
    redraw();
  }, [document, redraw]);

  function toSourcePoint(event: React.PointerEvent<HTMLCanvasElement>): MaskPoint {
    const canvas = canvasRef.current!;
    const doc = documentRef.current!;
    const rect = canvas.getBoundingClientRect();
    const px = ((event.clientX - rect.left) / Math.max(1, rect.width)) * doc.width;
    const py = ((event.clientY - rect.top) / Math.max(1, rect.height)) * doc.height;
    return {
      x: Math.min(doc.width, Math.max(0, px)),
      y: Math.min(doc.height, Math.max(0, py)),
    };
  }

  function handlePointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!document || !image) return;
    const point = toSourcePoint(event);
    const stroke: MaskStroke = {
      id: makeId('stroke'),
      brush_size: document.brush_size,
      points: [point],
    };
    drawing.current = true;
    canvasRef.current?.setPointerCapture?.(event.pointerId);
    const next = { ...document, strokes: [...document.strokes, stroke] };
    setDocument(next);
    documentRef.current = next;
  }

  function handlePointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current || !documentRef.current) return;
    const doc = documentRef.current;
    const point = toSourcePoint(event);
    const strokes = doc.strokes.slice();
    const active = strokes[strokes.length - 1];
    if (!active) return;
    active.points = [...active.points, point];
    const next = { ...doc, strokes };
    setDocument(next);
    documentRef.current = next;
    // Paint incrementally for low-latency feedback.
    const canvas = canvasRef.current;
    if (canvas && image) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const scaleX = canvas.width / doc.width;
        const scaleY = canvas.height / doc.height;
        const previous = active.points[active.points.length - 2];
        ctx.beginPath();
        ctx.moveTo(
          previous ? previous.x * scaleX : point.x * scaleX,
          previous ? previous.y * scaleY : point.y * scaleY,
        );
        ctx.lineTo(point.x * scaleX, point.y * scaleY);
        ctx.strokeStyle = 'rgba(56,189,248,0.55)';
        ctx.lineWidth = Math.max(2, active.brush_size * scaleX);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }
  }

  function endStroke() {
    if (!drawing.current || !documentRef.current) return;
    drawing.current = false;
    const doc = documentRef.current;
    emitDocument({ ...doc, strokes: doc.strokes.slice() });
  }

  function undo() {
    if (!document) return;
    emitDocument({ ...document, strokes: document.strokes.slice(0, -1) });
  }

  function clearMask() {
    if (!document) return;
    emitDocument({ ...document, strokes: [] });
  }

  function reset() {
    if (!document) return;
    const next: MaskDocument = {
      ...document,
      brush_size: Math.max(6, Math.round(document.width * BRUSH_PRESETS[1].fraction)),
      strokes: [],
    };
    setBrushIndex(1);
    emitDocument(next);
  }

  return (
    <div className="mask-editor" ref={containerRef} data-testid="mask-editor">
      {!asset || !image ? (
        <div className="mask-editor__placeholder">请先选择一张图片</div>
      ) : (
        <>
          <div className="mask-toolbar">
            {BRUSH_PRESETS.map((preset, index) => (
              <button
                key={preset.label}
               
                type="button"
                className={`chip${brushIndex === index ? ' is-selected' : ''}`}
                aria-pressed={brushIndex === index}
                onClick={() => setBrush(index)}
              >
                {preset.label}
              </button>
            ))}
            <span className="mask-toolbar__sep" />
            <button type="button" className="chip" onClick={undo} disabled={strokeCount === 0}>
              撤销
            </button>
            <button type="button" className="chip" onClick={clearMask} disabled={strokeCount === 0}>
              清空
            </button>
            <button type="button" className="chip" onClick={reset}>
              重置
            </button>
          </div>
          <canvas
            ref={canvasRef}
            className="mask-editor__canvas"
            data-testid="mask-canvas"
            aria-label="涂抹需要修改的区域"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={endStroke}
            onPointerCancel={endStroke}
          />
          <p className="mask-editor__hint">
            画笔 {BRUSH_PRESETS[brushIndex].label} ·{' '}
            {brushSize}px（源图坐标）· {strokeCount} 笔
          </p>
        </>
      )}
    </div>
  );
}
