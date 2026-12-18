import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { Asset, BackendAdapter } from '../../types/domain';
import { downloadAsset } from '../../utils/download';
import { uid, type CanvasTimeline, type CanvasTimelineClip } from './canvasModel';
import { TimelineIcon, type TimelineIconName } from './TimelineIcon';
import {
  clamp, computeSnapTime, DEFAULT_TIMELINE_ZOOM, insertClipAt, layoutTimelineClips, MAX_TIMELINE_CLIPS,
  MAX_TIMELINE_EXPORT_CLIPS, recordTimelineEdit, removeClip, reorderClip, splitClipAtPlayhead, stepTimelineHistory,
  timelineZoom, trimClipEnd, trimClipStart, type TimelineHistory, type TimelineSourceItem,
} from './timelineModel';
import { useTimelinePlayback } from './useTimelinePlayback';
import { useTimelineMediaCache, type TimelineQuality } from './useTimelineMediaCache';
import './canvasTimeline.css';

const GUTTER = 20;
const MOVE_THRESHOLD = 8;
const emptyClips: CanvasTimelineClip[] = [];
const emptyHistory: TimelineHistory = { past: [], future: [] };
const timeLabel = (seconds: number) => {
  const tenths = Math.floor(Math.max(0, seconds) * 10 + 1e-6);
  return String(Math.floor(tenths / 600)).padStart(2, '0') + ':'
    + String(Math.floor(tenths / 10) % 60).padStart(2, '0') + '.' + tenths % 10;
};
const shortTime = (seconds: number) => seconds.toFixed(1) + 's';
const clipLabel = (clip: CanvasTimelineClip) => clip.refCode ?? '视频片段';
const signature = (clips: CanvasTimelineClip[]) => JSON.stringify(clips);
type Point = { x: number; y: number };
type Start = Point & { pointer: number; scroll: number };
type Gesture = (Start & { kind: 'source'; source: TimelineSourceItem })
  | (Start & { kind: 'clip'; id: string })
  | (Start & { kind: 'trim'; id: string; edge: 'start' | 'end'; previous: CanvasTimelineClip[]; playhead: number })
  | (Start & { kind: 'ruler' | 'pan' });
type Drag = { kind: 'source'; source: TimelineSourceItem; x: number; y: number; index: number | null }
  | { kind: 'clip'; id: string; index: number; dx: number };

function IconButton({ label, name, onClick, disabled, pressed, busy, className = '' }: {
  label: string; name: TimelineIconName; onClick: () => void; disabled?: boolean; pressed?: boolean; busy?: boolean; className?: string;
}) {
  return <button type="button" className={'timeline-icon-button ' + className} aria-label={label} aria-pressed={pressed}
    aria-busy={busy} disabled={disabled} onClick={onClick}>
    {busy ? <span className="timeline-spinner" /> : <TimelineIcon name={name} />}
  </button>;
}

function MediaTile({ asset }: { asset: Asset }) {
  return asset.poster_url
    ? <img src={asset.poster_url} alt="" loading="lazy" draggable={false} />
    : <span className="timeline-source-placeholder"><TimelineIcon name="film" /></span>;
}

export function CanvasTimelineEditor({ canvasId, canvasTitle, timeline, assets, sources, adapter, onChange, onExport, onClose }: {
  canvasId: string;
  canvasTitle: string;
  timeline?: CanvasTimeline;
  assets: Readonly<Record<string, Asset>>;
  sources: TimelineSourceItem[];
  adapter: Pick<BackendAdapter, 'exportTimeline' | 'cleanupTimelineProxies'>;
  onChange: (timeline: CanvasTimeline) => void;
  onExport: (asset: Asset) => void;
  onClose: () => void;
}) {
  const clips = timeline?.clips ?? emptyClips;
  const { segments, totalDuration } = layoutTimelineClips(clips);
  const zoom = timeline?.zoom ?? DEFAULT_TIMELINE_ZOOM;
  const playhead = clamp(timeline?.playhead ?? 0, 0, totalDuration);
  const dialog = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const current = useRef<CanvasTimeline>(timeline ?? { clips: emptyClips });
  current.current = timeline ?? { clips: emptyClips };
  const authored = useRef(signature(clips));
  const [history, setHistory] = useState<TimelineHistory>(emptyHistory);
  const [selected, setSelected] = useState<string>();
  const [sample, setSample] = useState<TimelineSourceItem | null>(null);
  const [inspection, setInspection] = useState<{ key: string; assetId: string; time: number } | null>(null);
  const [guide, setGuide] = useState<number | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [rulerViewport, setRulerViewport] = useState({ left: 0, width: 1000 });
  const dragRef = useRef<Drag | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppressSourceClick = useRef<string | null>(null);
  const touches = useRef(new Map<number, Point>());
  const pinch = useRef<{ distance: number; zoom: number; anchorTime: number } | null>(null);
  const nextScroll = useRef<number | null>(null);
  const scrollRaf = useRef(0);
  const lastPoint = useRef<Point | null>(null);
  const live = useRef(false);
  const exportLock = useRef(false);
  const successTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [exportStatus, setExportStatus] = useState<'idle' | 'busy' | 'done'>('idle');
  const [exportError, setExportError] = useState('');
  const [retryDownload, setRetryDownload] = useState<Asset | null>(null);
  const [quality, setQuality] = useState<TimelineQuality>('480p');
  const [suspended, setSuspended] = useState(false);
  const touchedProxyIdsRef = useRef(new Set<string>());
  const markProxyTouched = useCallback((id: string) => { touchedProxyIdsRef.current.add(id); }, []);
  const flushProxyCleanup = useCallback(() => {
    const ids = [...touchedProxyIdsRef.current];
    touchedProxyIdsRef.current.clear();
    if (ids.length) void adapter.cleanupTimelineProxies?.(ids).catch(() => {});
  }, [adapter]);
  const media = useTimelineMediaCache(clips, assets, quality, markProxyTouched, !suspended);

  function write(patch: Partial<CanvasTimeline>) {
    const previous = current.current;
    const next = { ...previous, ...patch };
    if (next.clips === previous.clips && next.playhead === previous.playhead && next.zoom === previous.zoom) return;
    next.updatedAt = new Date().toISOString();
    current.current = next;
    if (next.clips !== previous.clips) authored.current = signature(next.clips);
    onChange(next);
  }

  const player = useTimelinePlayback({ clips, assets, playhead, sample, inspection,
    resolveUrl: media.resolveUrl, mediaRevision: media.revision, onProxyTouched: markProxyTouched,
    markProxyFailed: media.markProxyFailed, enabled: !suspended,
    onPlayhead: time => write({ playhead: clamp(time, 0, layoutTimelineClips(current.current.clips).totalDuration) }) });

  useLayoutEffect(() => {
    function hide() {
      player.release();
      media.dispose();
      flushProxyCleanup();
      setSuspended(true);
    }
    function restore() { setSuspended(false); }
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restore);
      flushProxyCleanup();
    };
  }, [flushProxyCleanup, media.dispose]);

  useLayoutEffect(() => {
    if (nextScroll.current !== null && scroller.current) {
      scroller.current.scrollLeft = nextScroll.current;
      nextScroll.current = null;
    }
  }, [zoom]);

  useLayoutEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    live.current = true;
    return () => {
      live.current = false;
      clearTimeout(successTimer.current);
      cancelAnimationFrame(scrollRaf.current);
      trigger?.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    function measure() {
      if (!element) return;
      const left = element.scrollLeft, width = element.clientWidth || 1000;
      setRulerViewport(previous => left === previous.left && width === previous.width ? previous : { left, width });
    }
    measure();
    element.addEventListener('scroll', measure, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    return () => { element.removeEventListener('scroll', measure); observer?.disconnect(); };
  }, []);

  useEffect(() => {
    const received = signature(clips);
    if (received === authored.current) return;
    authored.current = received;
    player.pause();
    gesture.current = null;
    showDrag(null);
    setGuide(null);
    setInspection(null);
    setHistory(emptyHistory);
    setSelected(id => clips.some(clip => clip.id === id) ? id : undefined);
  }, [clips]);

  useEffect(() => {
    if (sample && !sources.some(source => source.assetId === sample.assetId)) {
      player.pause();
      setSample(null);
    }
  }, [sources, sample]);

  function setZoom(value: number, anchor: number, x: number) {
    const next = timelineZoom(value);
    if (next === (current.current.zoom ?? DEFAULT_TIMELINE_ZOOM)) return;
    nextScroll.current = GUTTER + anchor * next - x;
    write({ zoom: next });
  }

  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    function wheel(event: WheelEvent) {
      if (!element) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const x = event.clientX - element.getBoundingClientRect().left;
        const scale = current.current.zoom ?? DEFAULT_TIMELINE_ZOOM;
        setZoom(scale * Math.exp(-event.deltaY * .004), (x + element.scrollLeft - GUTTER) / scale, x);
      } else if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        event.preventDefault();
        element.scrollLeft += event.deltaY;
      }
    }
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  });

  function scrub(at: number, snap = false) {
    player.pause();
    setSample(null);
    setInspection(null);
    const { segments, totalDuration } = layoutTimelineClips(current.current.clips);
    const result = snap ? computeSnapTime(at, [0, ...segments.map(item => item.end)], zoom, 6) : { snappedTime: at, guideTime: null };
    setGuide(result.guideTime);
    write({ playhead: clamp(result.snappedTime, 0, totalDuration) });
  }

  function replaceClips(next: CanvasTimelineClip[], at = current.current.playhead ?? 0) {
    setSample(null);
    setInspection(null);
    write({ clips: next, playhead: clamp(at, 0, layoutTimelineClips(next).totalDuration) });
  }

  function commit(next: CanvasTimelineClip[], selection = selected, at?: number) {
    const before = current.current.clips;
    if (next === before) return;
    player.pause();
    setHistory(previous => recordTimelineEdit(previous, before));
    replaceClips(next, at);
    setSelected(selection);
  }

  function add(source: TimelineSourceItem, index = current.current.clips.length) {
    const clip = { id: uid(), assetId: source.assetId, sourceNodeId: source.nodeId, refCode: source.refCode,
      trimStart: 0, trimEnd: source.durationSec, sourceDuration: source.durationSec };
    const next = insertClipAt(current.current.clips, clip, index);
    const segment = layoutTimelineClips(next).segments.find(item => item.clip === clip);
    if (segment) commit(next, clip.id, segment.start);
  }

  function selectClip(id: string) {
    const item = segments.find(segment => segment.clip.id === id);
    if (!item) return;
    setSelected(id);
    if (sample || playhead < item.start || playhead >= item.end) scrub(item.start);
  }

  function keyboardTrim(event: KeyboardEvent<HTMLButtonElement>, clipId: string, edge: 'start' | 'end') {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const item = segments.find(segment => segment.clip.id === clipId);
    if (!item) return;
    event.preventDefault();
    const left = edge === 'start';
    const next = (left ? trimClipStart : trimClipEnd)(clips, clipId,
      (left ? item.clip.trimStart : item.clip.trimEnd) + (event.key === 'ArrowLeft' ? -.1 : .1));
    if (next === clips) return;
    const changed = next.find(clip => clip.id === clipId)!;
    commit(next, clipId, left ? item.start : item.start + Math.max(.2, changed.trimEnd - changed.trimStart));
    setInspection({ key: clipId, assetId: changed.assetId, time: left ? changed.trimStart : Math.max(changed.trimStart, changed.trimEnd - .001) });
  }

  function undoRedo(direction: 'undo' | 'redo') {
    const next = stepTimelineHistory(history, current.current.clips, direction);
    if (next.history === history) return;
    player.pause();
    setHistory(next.history);
    replaceClips(next.clips);
    setSelected(id => next.clips.some(clip => clip.id === id) ? id : undefined);
  }

  function split() {
    if (selected) commit(splitClipAtPlayhead(current.current.clips, selected, current.current.playhead ?? 0));
  }

  function remove() {
    if (!selected) return;
    const next = removeClip(current.current.clips, selected);
    if (next !== current.current.clips) {
      commit(next);
      setSelected(undefined);
    }
  }

  function showDrag(next: Drag | null) {
    dragRef.current = next;
    setDrag(next);
  }
  const timeAt = (x: number) => (x - (scroller.current?.getBoundingClientRect().left ?? 0) + (scroller.current?.scrollLeft ?? 0) - GUTTER) / zoom;
  const point = (event: PointerEvent): Point => ({ x: event.clientX, y: event.clientY });
  const start = (event: PointerEvent): Start => ({ ...point(event), pointer: event.pointerId, scroll: scroller.current?.scrollLeft ?? 0 });

  function sourceDown(event: PointerEvent<HTMLButtonElement>, source: TimelineSourceItem) {
    if (event.button > 0 || gesture.current || pinch.current) return;
    suppressSourceClick.current = null;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    gesture.current = { ...start(event), kind: 'source', source };
  }

  function beginTrack(event: PointerEvent<HTMLDivElement>) {
    if (event.button > 0) return;
    const target = event.target as HTMLElement;
    if (!target.closest('.canvas-timeline-content')) return;
    if (event.pointerType === 'touch') touches.current.set(event.pointerId, point(event));
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (touches.current.size === 2) {
      const [a, b] = [...touches.current.values()];
      finishTrim(false);
      gesture.current = null;
      showDrag(null);
      setGuide(null);
      pinch.current = { distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), zoom, anchorTime: timeAt((a.x + b.x) / 2) };
      return;
    }
    if (gesture.current || pinch.current || touches.current.size > 2) return;
    const id = target.closest<HTMLElement>('[data-clip-id]')?.dataset.clipId;
    const edge = target.closest<HTMLElement>('[data-trim]')?.dataset.trim;
    const origin = start(event);
    if (id && (edge === 'start' || edge === 'end')) {
      player.pause();
      setSample(null);
      gesture.current = { ...origin, kind: 'trim', id, edge, previous: clips, playhead };
    } else if (id) {
      player.pause();
      selectClip(id);
      gesture.current = { ...origin, kind: 'clip', id };
    } else if (target.closest('[data-ruler]')) {
      gesture.current = { ...origin, kind: 'ruler' };
      scrub(timeAt(origin.x), true);
    } else {
      setSelected(undefined);
      gesture.current = { ...origin, kind: 'pan' };
    }
  }

  function moveGesture(at: Point) {
    const active = gesture.current;
    if (!active) return;
    const screenDx = at.x - active.x;
    const dx = screenDx + (scroller.current?.scrollLeft ?? 0) - active.scroll;
    if (active.kind === 'source') {
      if (!dragRef.current && Math.hypot(screenDx, at.y - active.y) <= MOVE_THRESHOLD) return;
      const rect = scroller.current?.getBoundingClientRect();
      const inside = rect && at.x >= rect.left && at.x <= rect.right && at.y >= rect.top && at.y <= rect.bottom;
      const index = inside && clips.length < MAX_TIMELINE_CLIPS
        ? segments.filter(item => (item.start + item.end) / 2 < timeAt(at.x)).length : null;
      showDrag({ kind: 'source', source: active.source, ...at, index });
    } else if (active.kind === 'clip') {
      if (!dragRef.current && Math.abs(dx) <= MOVE_THRESHOLD) return;
      const item = segments.find(segment => segment.clip.id === active.id);
      if (!item) return;
      const center = (item.start + item.end) / 2 + dx / zoom;
      const index = segments.filter(segment => segment !== item && (segment.start + segment.end) / 2 < center).length;
      showDrag({ kind: 'clip', id: active.id, index, dx });
    } else if (active.kind === 'trim') {
      const item = layoutTimelineClips(active.previous).segments.find(segment => segment.clip.id === active.id);
      if (!item) return;
      const left = active.edge === 'start';
      const bound = left ? item.start : item.end;
      const candidate = bound + dx / zoom;
      const snaps = computeSnapTime(candidate, [active.playhead, Math.max(0, Math.round(candidate))], zoom);
      const time = (left ? item.clip.trimStart : item.clip.trimEnd) + snaps.snappedTime - bound;
      const next = (left ? trimClipStart : trimClipEnd)(active.previous, active.id, time);
      const changed = next.find(clip => clip.id === active.id)!;
      const sourceTime = left ? changed.trimStart : changed.trimEnd;
      setGuide(Math.abs(sourceTime - time) < .001 ? snaps.guideTime : null);
      setInspection({ key: changed.id, assetId: changed.assetId, time: left ? sourceTime : Math.max(changed.trimStart, sourceTime - .001) });
      write({ clips: next, playhead: left ? item.start : item.start + Math.max(.2, changed.trimEnd - changed.trimStart) });
    } else if (active.kind === 'ruler') scrub(timeAt(at.x), true);
    else if (scroller.current) scroller.current.scrollLeft = active.scroll - screenDx;
  }

  function edgeScroll() {
    scrollRaf.current = 0;
    const element = scroller.current;
    const at = lastPoint.current;
    if (!element || !at || !gesture.current || gesture.current.kind === 'pan' || pinch.current) return;
    const rect = element.getBoundingClientRect();
    if (at.y < rect.top || at.y > rect.bottom || at.x < rect.left || at.x > rect.right) return;
    const rate = Math.max(0, at.x - rect.right + 32) - Math.max(0, rect.left + 32 - at.x);
    if (!rate) return;
    const before = element.scrollLeft;
    element.scrollLeft += rate / 4;
    if (element.scrollLeft === before) return;
    moveGesture(at);
    scrollRaf.current = requestAnimationFrame(edgeScroll);
  }

  function pointerMove(event: PointerEvent) {
    const at = point(event);
    if (touches.current.has(event.pointerId)) touches.current.set(event.pointerId, at);
    if (pinch.current) {
      if (touches.current.size !== 2) return;
      const [a, b] = [...touches.current.values()];
      setZoom(pinch.current.zoom * Math.hypot(b.x - a.x, b.y - a.y) / pinch.current.distance, pinch.current.anchorTime,
        (a.x + b.x) / 2 - (scroller.current?.getBoundingClientRect().left ?? 0));
      return;
    }
    if (gesture.current?.pointer !== event.pointerId) return;
    lastPoint.current = at;
    moveGesture(at);
    if (!scrollRaf.current) scrollRaf.current = requestAnimationFrame(edgeScroll);
  }

  function finishTrim(cancelled: boolean) {
    const active = gesture.current;
    if (active?.kind !== 'trim' || signature(active.previous) === signature(current.current.clips)) return;
    if (cancelled) {
      setInspection(null);
      write({ clips: active.previous, playhead: active.playhead });
    } else setHistory(previous => recordTimelineEdit(previous, active.previous));
  }

  function pointerEnd(event: PointerEvent, cancelled = false) {
    touches.current.delete(event.pointerId);
    if (pinch.current && touches.current.size < 2) pinch.current = null;
    const active = gesture.current;
    if (!active || active.pointer !== event.pointerId) return;
    const drop = dragRef.current;
    if (active.kind === 'source' && drop?.kind === 'source') {
      suppressSourceClick.current = active.source.assetId;
      if (!cancelled && drop.index !== null) add(active.source, drop.index);
    } else if (drop?.kind === 'clip' && !cancelled) {
      const next = reorderClip(current.current.clips, drop.id, drop.index);
      const nextStart = layoutTimelineClips(next).segments[drop.index]?.start;
      commit(next, drop.id, nextStart);
    }
    finishTrim(cancelled);
    gesture.current = null;
    showDrag(null);
    setGuide(null);
    cancelAnimationFrame(scrollRaf.current);
    scrollRaf.current = 0;
  }

  async function exportVideo() {
    const currentClips = current.current.clips;
    if (exportLock.current || (!retryDownload && !currentClips.length)) return;
    if (!retryDownload && currentClips.length > MAX_TIMELINE_EXPORT_CLIPS) {
      setExportError('每次最多导出 64 段');
      return;
    }
    clearTimeout(successTimer.current);
    setExportError('');
    setExportStatus('busy');
    exportLock.current = true;
    let asset = retryDownload;
    try {
      if (!asset) {
        asset = await adapter.exportTimeline({ canvas_id: canvasId, canvas_title: canvasTitle, clips: currentClips.map(clip => ({
          asset_id: clip.assetId, trim_start: clip.trimStart, trim_end: clip.trimEnd,
        })) });
        onExport(asset);
      }
      await downloadAsset(asset);
      if (live.current) {
        setRetryDownload(null);
        setExportStatus('done');
        successTimer.current = setTimeout(() => setExportStatus('idle'), 2000);
      }
    } catch (error) {
      if (live.current) {
        setRetryDownload(asset);
        setExportStatus('idle');
        setExportError(asset ? '下载失败' : '视频导出失败');
      }
    } finally { exportLock.current = false; }
  }

  function close() {
    player.release();
    media.dispose();
    flushProxyCleanup();
    onClose();
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') {
      const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),[tabindex="0"]')];
      const start = focusable[0], end = focusable.at(-1);
      if (event.shiftKey && document.activeElement === start) { event.preventDefault(); end?.focus(); }
      else if (!event.shiftKey && document.activeElement === end) { event.preventDefault(); start?.focus(); }
    } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      undoRedo(event.shiftKey ? 'redo' : 'undo');
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      remove();
    }
  }

  const insertion = drag?.kind === 'source' ? drag.index : null;
  const insertWidth = drag?.kind === 'source' && insertion !== null ? Math.max(.2, drag.source.durationSec) : 0;
  const insertionTime = insertion === null ? null : segments[insertion]?.start ?? totalDuration;
  const positions = drag?.kind === 'clip' ? new Map(layoutTimelineClips(reorderClip(clips, drag.id, drag.index)).segments.map(item => [item.clip.id, item.start])) : null;
  const markStep = zoom >= 100 ? .5 : zoom >= 44 ? 1 : 2;
  const firstMark = Math.max(0, Math.floor((rulerViewport.left - GUTTER) / (zoom * markStep)) - 1);
  const markCount = Math.ceil(rulerViewport.width / (zoom * markStep)) + 3;
  const outputError = exportError || player.error;
  const canSplit = !!selected && splitClipAtPlayhead(clips, selected, playhead) !== clips;

  return createPortal(<section className="canvas-timeline-editor" ref={dialog} role="dialog" aria-modal="true" aria-label="剪辑预览台"
    onKeyDown={keyDown} onPointerMove={pointerMove} onPointerUp={event => pointerEnd(event)}
    onPointerCancel={event => pointerEnd(event, true)} onLostPointerCapture={event => pointerEnd(event, true)}>
    <aside className="canvas-timeline-sources" aria-label="视频素材">
      <div className="timeline-source-toolbar"><IconButton label="返回画布" name="back" onClick={close} /></div>
      {sources.length ? <div className="timeline-source-scroll"><div className="timeline-source-grid">
        {sources.map(source => <article key={source.assetId} className="timeline-source-card" data-preview={sample?.assetId === source.assetId}>
          <button type="button" className="timeline-source-preview" aria-label={`预览 ${source.refCode ?? source.asset.title}`}
            onPointerDown={event => sourceDown(event, source)} onClick={() => {
              if (suppressSourceClick.current === source.assetId) { suppressSourceClick.current = null; return; }
              player.pause(); setInspection(null); setSample(source);
            }}>
            <MediaTile key={source.asset.poster_url ?? source.asset.url} asset={source.asset} />
            <span className="timeline-source-ref">{source.refCode}</span>
            <span className="timeline-source-duration">{shortTime(source.durationSec)}</span>
          </button>
          <IconButton label={`添加 ${source.refCode ?? source.asset.title}`} name="plus" className="timeline-source-add"
            disabled={clips.length >= MAX_TIMELINE_CLIPS} onClick={() => add(source)} />
        </article>)}
      </div></div> : <div className="timeline-source-empty" aria-label="暂无剪辑素材"><TimelineIcon name="film" /></div>}
    </aside>
    <div className="canvas-timeline-preview">
      <div className="timeline-preview-toolbar">
        <IconButton label={quality === '480p' ? '切换预览画质：当前 480P' : '切换预览画质：当前 1080P'}
          name={quality === '480p' ? 'q480' : 'q1080'} className="timeline-quality" pressed={quality === '1080p'}
          onClick={() => { player.pause(); setQuality(quality === '480p' ? '1080p' : '480p'); }} />
        <IconButton label="导出视频" className={exportStatus === 'done' ? 'timeline-export is-done' : 'timeline-export'}
          name={exportStatus === 'done' ? 'check' : 'export'} busy={exportStatus === 'busy'}
          disabled={(!clips.length && !retryDownload) || exportStatus === 'busy'} onClick={() => void exportVideo()} />
      </div>
      <div className="timeline-video-stage">
        <video ref={player.first} {...player.slotProps(0)} playsInline preload="auto" disablePictureInPicture aria-hidden="true" />
        <video ref={player.second} {...player.slotProps(1)} playsInline preload="auto" disablePictureInPicture aria-hidden="true" />
      </div>
      {outputError && <div className="timeline-feedback" role="status">
        <span>{outputError}</span>{exportError && <IconButton label={retryDownload ? '重试下载' : '重试导出'} name="retry" onClick={() => void exportVideo()} />}
      </div>}
      <div className="timeline-transport">
        <IconButton label={player.playing ? '暂停' : '播放'} name={player.playing ? 'pause' : 'play'} disabled={!sample && !clips.length}
          onClick={() => { setInspection(null); player.toggle(); }} />
        <output>{timeLabel(player.time)} / {timeLabel(sample?.durationSec ?? totalDuration)}</output>
        <IconButton label={player.muted ? '取消静音' : '静音'} name={player.muted ? 'mute' : 'sound'} pressed={player.muted} onClick={player.toggleMute} />
      </div>
    </div>
    <div className="canvas-timeline-track">
      <div className="timeline-track-toolbar">
        <div>
          <IconButton label="撤销" name="undo" disabled={!history.past.length} onClick={() => undoRedo('undo')} />
          <IconButton label="重做" name="redo" disabled={!history.future.length} onClick={() => undoRedo('redo')} />
          <IconButton label="分割" name="split" disabled={!canSplit} onClick={split} />
          <IconButton label="删除片段" name="trash" disabled={!selected} onClick={remove} />
        </div>
        <div>
          <IconButton label="缩小时间轴" name="minus" disabled={zoom <= 24} onClick={() => setZoom(zoom / 1.25, playhead, playhead * zoom + GUTTER - (scroller.current?.scrollLeft ?? 0))} />
          <IconButton label="放大时间轴" name="plus" disabled={zoom >= 220} onClick={() => setZoom(zoom * 1.25, playhead, playhead * zoom + GUTTER - (scroller.current?.scrollLeft ?? 0))} />
        </div>
      </div>
      <div className="canvas-timeline-scroll" ref={scroller} onPointerDown={beginTrack}>
        <div className="canvas-timeline-content" data-dragging={!!drag} style={{ width: Math.ceil((totalDuration + insertWidth) * zoom) + GUTTER * 2 }}>
          <div className="timeline-ruler" data-ruler="" role="slider" aria-label="播放头" tabIndex={0}
            aria-valuemin={0} aria-valuemax={totalDuration} aria-valuenow={playhead} aria-valuetext={timeLabel(playhead)}
            onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              scrub(event.key === 'Home' ? 0 : event.key === 'End' ? totalDuration
                : playhead + (event.key === 'ArrowRight' ? .1 : -.1));
            }}>
            {Array.from({ length: markCount }, (_, index) => {
              const time = (firstMark + index) * markStep;
              return <span key={time} className="timeline-tick" style={{ left: GUTTER + time * zoom }}>{time % 1 === 0 ? time + 's' : ''}</span>;
            })}
          </div>
          <div className="timeline-clip-lane">
            {segments.map((item, index) => {
              const { clip } = item;
              const asset = assets[clip.assetId];
              const moving = drag?.kind === 'clip' && drag.id === clip.id;
              const delta = moving ? drag.dx : ((positions?.get(clip.id) ?? item.start) - item.start + (insertion !== null && index >= insertion ? insertWidth : 0)) * zoom;
              const width = item.duration * zoom;
              const isSelected = selected === clip.id;
              return <div className="timeline-clip" key={clip.id} data-clip-id={clip.id} data-selected={isSelected}
                data-moving={moving} data-compact={width < 48}
                style={{ left: GUTTER + item.start * zoom, width, transform: `translateX(${delta}px)` }}>
                <button type="button" className="timeline-clip-body" aria-label={`选择 ${clipLabel(clip)}`} aria-pressed={isSelected}
                  style={asset?.poster_url ? { backgroundImage: `linear-gradient(0deg,#090b11a8,transparent 72%), url(${JSON.stringify(asset.poster_url)})` } : undefined}
                  onClick={() => selectClip(clip.id)}>
                  <span>{clip.refCode}</span><span>{shortTime(clip.trimEnd - clip.trimStart)}</span>
                </button>
                {media.loadingSet.has(clip.assetId) && <i className="timeline-media-loading" aria-hidden="true" />}
                {isSelected && <>
                  <button type="button" className="timeline-trim timeline-trim-start" data-trim="start" aria-label="修剪入点"
                    onKeyDown={event => keyboardTrim(event, clip.id, 'start')} />
                  <button type="button" className="timeline-trim timeline-trim-end" data-trim="end" aria-label="修剪出点"
                    onKeyDown={event => keyboardTrim(event, clip.id, 'end')} />
                </>}
              </div>;
            })}
          </div>
          {insertionTime !== null && <div className="timeline-insert-line" style={{ left: GUTTER + insertionTime * zoom }} />}
          {guide !== null && <div className="timeline-snap-line" style={{ left: GUTTER + guide * zoom }} />}
          <div className="timeline-playhead" aria-hidden="true" style={{ left: GUTTER + (sample ? playhead : player.time) * zoom }}>
            <span data-ruler="" />
          </div>
        </div>
      </div>
    </div>
    {drag?.kind === 'source' && <div className="timeline-drag-preview" aria-hidden="true" style={{ left: drag.x, top: drag.y }}>
      <MediaTile asset={drag.source.asset} /><span>{drag.source.refCode}</span>
    </div>}
  </section>, document.body);
}
