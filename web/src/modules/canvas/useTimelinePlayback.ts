import { useLayoutEffect, useRef, useState } from 'react';
import type { Asset } from '../../types/domain';
import type { CanvasTimelineClip } from './canvasModel';
import { clamp, layoutTimelineClips, resolvePlayheadTarget, type TimelineSourceItem } from './timelineModel';

type Frame = { key: string; assetId: string; time: number };
type Slot = Frame & { url: string; seek: number | null };
type Run = { slot: number; index: number; time: number; sample: boolean; pending: boolean; handoff: boolean; lastSaved: number };
const HANDOFF_LEAD = .06;

export function useTimelinePlayback({ clips, assets, playhead, sample, inspection, onPlayhead,
  resolveUrl, mediaRevision, onProxyTouched, markProxyFailed, enabled }: {
  clips: CanvasTimelineClip[];
  assets: Readonly<Record<string, Asset>>;
  playhead: number;
  sample: TimelineSourceItem | null;
  inspection: Frame | null;
  onPlayhead: (time: number) => void;
  resolveUrl: (assetId: string, fallback?: Asset) => string | undefined;
  mediaRevision: number;
  onProxyTouched: (assetId: string) => void;
  markProxyFailed: (assetId: string, url: string) => void;
  enabled: boolean;
}) {
  const first = useRef<HTMLVideoElement>(null), second = useRef<HTMLVideoElement>(null);
  const videoAt = (slot: number) => (slot === 0 ? first : second).current;
  const slots = useRef<(Slot | null)[]>([null, null]);
  const visible = useRef(0);
  const run = useRef<Run | null>(null);
  const raf = useRef(0);
  const frameTime = useRef(playhead);
  const latest = useRef({ clips, assets, sample, onPlayhead, resolveUrl, onProxyTouched, markProxyFailed });
  latest.current = { clips, assets, sample, onPlayhead, resolveUrl, onProxyTouched, markProxyFailed };
  const [time, setTime] = useState(playhead);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const mute = useRef(false);
  const [error, setError] = useState('');

  function applySeek(slot: number) {
    const video = videoAt(slot), item = slots.current[slot];
    if (!video || !item || item.seek === null || video.readyState < 1) return;
    const at = Math.min(item.seek, Number.isFinite(video.duration) ? Math.max(0, video.duration - .001) : item.seek);
    item.seek = null;
    if (Math.abs(video.currentTime - at) > .005) video.currentTime = at;
  }

  function assetAt(assetId: string) {
    const { assets, sample } = latest.current;
    return assets[assetId] ?? (sample?.assetId === assetId ? sample.asset : undefined);
  }

  function prepare(slot: number, frame: Frame, keepPosition = false) {
    const video = videoAt(slot), asset = assetAt(frame.assetId);
    const url = latest.current.resolveUrl(frame.assetId, asset);
    if (!video || !url) return false;
    const old = slots.current[slot];
    if (keepPosition && old?.key === frame.key && old.url === url && old.time === frame.time) return true;
    const changed = old?.url !== url;
    slots.current[slot] = { ...frame, url, seek: frame.time };
    if (changed) {
      if (url === asset?.proxy_url) latest.current.onProxyTouched(frame.assetId);
      if (!video.paused) video.pause();
      video.src = url;
      video.load();
    }
    else applySeek(slot);
    return true;
  }

  function clearSlot(slot: number) {
    const video = videoAt(slot);
    slots.current[slot] = null;
    if (!video?.hasAttribute('src')) return;
    if (!video.paused) video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function reveal(slot: number) {
    visible.current = slot;
    for (const index of [1 - slot, slot]) {
      const video = videoAt(index);
      if (!video) continue;
      video.setAttribute('data-visible', String(index === slot));
      video.muted = mute.current || index !== slot;
    }
  }

  function warm(slot: number, index: number) {
    const next = latest.current.clips[index + 1];
    if (!next || !prepare(1 - slot, { key: next.id, assetId: next.assetId, time: next.trimStart }, true)) clearSlot(1 - slot);
  }

  function frameReady(slot: number, video: HTMLVideoElement | null): video is HTMLVideoElement {
    return !!video && video.readyState >= 2 && !video.seeking && slots.current[slot]?.seek === null;
  }

  function show(frame: Frame | null, index = -1) {
    if (!frame) {
      clearSlot(0);
      clearSlot(1);
      return false;
    }
    const standby = 1 - visible.current;
    const slot = slots.current[standby]?.key === frame.key && slots.current[visible.current]?.key !== frame.key ? standby : visible.current;
    if (!prepare(slot, frame)) return false;
    reveal(slot);
    if (index >= 0) warm(slot, index);
    else clearSlot(1 - slot);
    return true;
  }

  function pause() {
    const active = run.current;
    run.current = null;
    cancelAnimationFrame(raf.current);
    for (const index of [0, 1]) {
      const video = videoAt(index);
      if (video && !video.paused) video.pause();
    }
    if (active && !active.sample) latest.current.onPlayhead(active.time);
    setPlaying(false);
  }

  useLayoutEffect(() => {
    if (!enabled) return;
    const active = run.current;
    if (active) {
      // A finished download can replace the standby source while the current shot plays.
      if (!active.sample && !active.handoff) {
        const standbySlot = 1 - active.slot;
        const current = videoAt(active.slot);
        const clip = clips[active.index];
        // Keep a decoded standby frame in place if its seam is already imminent.
        const nearSeam = clip && current && clip.trimEnd - current.currentTime <= HANDOFF_LEAD * 2
          && slots.current[standbySlot]?.key === clips[active.index + 1]?.id && frameReady(standbySlot, videoAt(standbySlot));
        if (!nearSeam) warm(active.slot, active.index);
      }
      return;
    }
    if (sample) {
      const key = 'source:' + sample.assetId;
      if (slots.current[visible.current]?.key !== key) {
        frameTime.current = 0;
        setTime(0);
        setError('');
      }
      show({ key, assetId: sample.assetId, time: frameTime.current });
      return;
    }
    frameTime.current = playhead;
    setTime(playhead);
    const target = resolvePlayheadTarget(clips, playhead);
    if (inspection) show(inspection);
    else if (target) show({ key: target.clip.id, assetId: target.clip.assetId, time: target.sourceTime }, target.clipIndex);
    else show(null);
  }, [assets, clips, enabled, inspection, mediaRevision, playhead, resolveUrl, sample]);

  useLayoutEffect(() => () => {
    run.current = null;
    cancelAnimationFrame(raf.current);
    clearSlot(0);
    clearSlot(1);
  }, []);

  function playSlot(active: Run) {
    const slot = active.slot, video = videoAt(slot), url = slots.current[slot]?.url;
    void video?.play()?.catch(() => {
      if (run.current !== active || active.slot !== slot || slots.current[slot]?.url !== url) return;
      pause();
      setError('无法播放该视频');
    });
  }

  function switchSlot(active: Run, previous: HTMLVideoElement, candidate: HTMLVideoElement) {
    active.slot = 1 - active.slot;
    active.index++;
    active.pending = active.handoff = false;
    reveal(active.slot);
    previous.pause();
    if (candidate.paused) playSlot(active);
    warm(active.slot, active.index);
  }

  function tick(now: number) {
    const active = run.current;
    if (!active) return;
    const video = videoAt(active.slot);
    const { clips, sample, onPlayhead } = latest.current;
    if (!video) { pause(); return; }
    if (active.sample) {
      active.time = Math.min(video.currentTime, sample?.durationSec ?? 0);
      frameTime.current = active.time;
      setTime(active.time);
      if (video.ended || active.time >= (sample?.durationSec ?? 0)) { pause(); return; }
    } else {
      const { segments, totalDuration } = layoutTimelineClips(clips);
      const segment = segments[active.index];
      if (!segment || slots.current[active.slot]?.key !== segment.clip.id) { pause(); return; }
      const remaining = segment.clip.trimEnd - video.currentTime;
      const atEnd = active.pending || video.ended || remaining <= .005;
      if (!active.pending) active.time = clamp(segment.start + video.currentTime - segment.clip.trimStart, segment.start, segment.end);
      if (atEnd || remaining <= HANDOFF_LEAD || active.handoff) {
        const next = segments[active.index + 1];
        if (!next && atEnd) {
          active.time = frameTime.current = totalDuration;
          setTime(totalDuration);
          pause();
          return;
        }
        if (next) {
          const standbySlot = 1 - active.slot;
          const candidate = videoAt(standbySlot);
          if (slots.current[standbySlot]?.key !== next.clip.id) warm(active.slot, active.index);
          if (atEnd && (!slots.current[standbySlot] || candidate?.error)) {
            pause(); setError('无法读取该视频'); return;
          }
          const ready = frameReady(standbySlot, candidate);
          if (ready && !active.handoff) {
            active.handoff = true;
            candidate.muted = true;
            void candidate.play()?.catch(() => {});
          }
          if (ready && (atEnd || (active.handoff && !candidate.paused && candidate.currentTime > next.clip.trimStart + .004))) {
            active.time = clamp(segment.end + candidate.currentTime - next.clip.trimStart, segment.end, next.end);
            switchSlot(active, video, candidate);
          } else if (atEnd && !active.pending) {
            video.pause();
            active.pending = true;
          }
        }
        if (active.pending) {
          active.time = segment.end;
        }
      }
      frameTime.current = active.time;
      setTime(active.time);
      // Keep the visual clock frame-accurate while letting canvas autosave coalesce updates.
      if (now - active.lastSaved >= 160) { active.lastSaved = now; onPlayhead(active.time); }
    }
    raf.current = requestAnimationFrame(tick);
  }

  function toggle() {
    if (run.current) { pause(); return; }
    setError('');
    const { clips, sample } = latest.current;
    const duration = sample?.durationSec ?? layoutTimelineClips(clips).totalDuration;
    const at = frameTime.current >= duration - .005 ? 0 : frameTime.current;
    const target = sample ? null : resolvePlayheadTarget(clips, at);
    const frame = sample ? { key: 'source:' + sample.assetId, assetId: sample.assetId, time: at }
      : target && { key: target.clip.id, assetId: target.clip.assetId, time: target.sourceTime };
    if (!frame || !show(frame, target?.clipIndex)) { setError('视频素材不可用'); return; }
    const active = { slot: visible.current, index: target?.clipIndex ?? 0, time: at, sample: !!sample, pending: false, handoff: false, lastSaved: 0 };
    run.current = active;
    setPlaying(true);
    playSlot(active);
    const standbySlot = 1 - active.slot;
    const standby = videoAt(standbySlot), prepared = slots.current[standbySlot];
    if (!active.sample && standby && prepared) {
      standby.muted = true;
      void standby.play()?.then(() => {
        if (run.current !== active || active.slot === standbySlot || active.handoff || slots.current[standbySlot] !== prepared) return;
        standby.pause();
        prepared.seek = prepared.time;
        applySeek(standbySlot);
      }).catch(() => {});
    }
    raf.current = requestAnimationFrame(tick);
  }

  function toggleMute() {
    mute.current = !mute.current;
    setMuted(mute.current);
    reveal(visible.current);
  }

  function release() {
    pause();
    clearSlot(0);
    clearSlot(1);
  }

  const slotProps = (slot: number) => ({
    muted: mute.current || visible.current !== slot,
    'data-visible': visible.current === slot,
    onLoadedMetadata: () => applySeek(slot),
    onError: () => {
      const item = slots.current[slot], video = videoAt(slot);
      if (!item || !video) return;
      const active = run.current;
      if (item.url === assetAt(item.assetId)?.proxy_url) {
        latest.current.markProxyFailed(item.assetId, item.url);
        const time = visible.current === slot ? item.seek ?? Math.max(item.time, video.currentTime) : item.time;
        if (prepare(slot, { key: item.key, assetId: item.assetId, time })) {
          if (active?.slot === slot && !active.pending) playSlot(active);
          else if (active) active.handoff = false;
          return;
        }
      }
      if (visible.current === slot) { pause(); setError('无法读取该视频'); }
    },
  });

  return { first, second, slotProps, time, playing, muted, error, pause, release, toggle, toggleMute };
}
