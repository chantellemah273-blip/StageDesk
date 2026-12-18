import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { Asset } from '../../types/domain';
import type { CanvasTimelineClip } from './canvasModel';

export type TimelineQuality = '480p' | '1080p';
type Entry = {
  assetId: string;
  url: string;
  proxy?: string;
  trimStart: number;
  controller: AbortController;
  status: 'queued' | 'loading' | 'ready' | 'failed';
  blobUrl?: string;
  decodeStarted?: boolean;
};

function release(entry: Entry) {
  entry.controller.abort();
  if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl);
}

function predecodeFrame(url: string, trimStart: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    let positioned = false;
    const timeout = window.setTimeout(finish, 3000);

    function finish() {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', finish);
      video.removeEventListener('loadedmetadata', check);
      video.removeEventListener('loadeddata', check);
      video.removeEventListener('seeked', check);
      video.removeEventListener('error', finish);
      video.removeAttribute('src');
      video.load();
      resolve();
    }

    function check() {
      if (!positioned && video.readyState >= 1) {
        positioned = true;
        const at = Number.isFinite(video.duration) ? Math.min(trimStart, Math.max(0, video.duration - .001)) : trimStart;
        if (Math.abs(video.currentTime - at) > .005) video.currentTime = at;
      }
      if (positioned && video.readyState >= 2 && !video.seeking) finish();
    }

    signal.addEventListener('abort', finish, { once: true });
    video.addEventListener('loadedmetadata', check);
    video.addEventListener('loadeddata', check);
    video.addEventListener('seeked', check);
    video.addEventListener('error', finish);
    video.src = url;
    video.load();
  });
}

export function useTimelineMediaCache(clips: CanvasTimelineClip[], assets: Readonly<Record<string, Asset>>,
  quality: TimelineQuality, onProxyTouched: (assetId: string) => void, enabled = true) {
  const entries = useRef(new Map<string, Entry>());
  const failedProxies = useRef(new Map<string, string>());
  const previousQuality = useRef(quality);
  const active = useRef(false);
  const decoding = useRef(false);
  const loads = useRef(0);
  const [revision, setRevision] = useState(0);

  const dispose = useCallback(() => {
    active.current = false;
    for (const entry of entries.current.values()) release(entry);
    entries.current.clear();
    failedProxies.current.clear();
  }, []);

  const markProxyFailed = useCallback((assetId: string, url: string) => {
    if (failedProxies.current.get(assetId) === url) return;
    failedProxies.current.set(assetId, url);
    setRevision(value => value + 1);
  }, []);

  function pumpDecodes() {
    if (!active.current || decoding.current) return;
    const entry = [...entries.current.values()].find(item => item.blobUrl && !item.decodeStarted);
    if (!entry?.blobUrl) return;
    entry.decodeStarted = true;
    decoding.current = true;
    void predecodeFrame(entry.blobUrl, entry.trimStart, entry.controller.signal).finally(() => {
      decoding.current = false;
      pumpDecodes();
    });
  }

  async function loadEntry(entry: Entry) {
    const { assetId, url, proxy, controller: { signal } } = entry;
    async function read(source: string) {
      const response = await fetch(source, { signal });
      if (!response.ok) throw new Error('Timeline media unavailable');
      return response.blob();
    }
    try {
      let blob: Blob;
      if (proxy && failedProxies.current.get(assetId) !== proxy) {
        onProxyTouched(assetId);
        try { blob = await read(proxy); }
        catch (error) {
          if (signal.aborted) throw error;
          markProxyFailed(assetId, proxy);
          blob = await read(url);
        }
      } else {
        blob = await read(url);
      }
      if (signal.aborted) return;
      entry.blobUrl = URL.createObjectURL(blob);
      entry.status = 'ready';
      pumpDecodes();
    } catch {
      entry.status = 'failed';
    } finally {
      loads.current--;
      if (!signal.aborted) setRevision(value => value + 1);
      pumpLoads();
    }
  }

  function pumpLoads() {
    if (!active.current) return;
    for (const entry of entries.current.values()) {
      if (loads.current >= 2) return;
      if (entry.status !== 'queued') continue;
      entry.status = 'loading';
      loads.current++;
      void loadEntry(entry);
    }
  }

  useLayoutEffect(() => dispose, [dispose]);
  useLayoutEffect(() => {
    if (previousQuality.current !== quality) {
      previousQuality.current = quality;
      failedProxies.current.clear();
    }
    if (!enabled || typeof URL.createObjectURL !== 'function') return;
    active.current = true;
    const next = new Map<string, Entry>();
    for (const clip of clips) {
      const { assetId, trimStart } = clip;
      const key = `${quality}:${assetId}`;
      const asset = assets[assetId];
      if (!asset || asset.missing || next.has(key)) continue;
      const { url } = asset;
      const proxy = quality === '480p' ? asset.proxy_url : undefined;
      const old = entries.current.get(key);
      if (old && old.url === url && old.proxy === proxy) {
        old.trimStart = trimStart;
        next.set(key, old);
      } else {
        next.set(key, { assetId, url, proxy, trimStart, status: 'queued', controller: new AbortController() });
      }
    }
    for (const [key, entry] of entries.current) {
      if (next.get(key) !== entry) release(entry);
    }
    entries.current = next;
    setRevision(value => value + 1);
    queueMicrotask(pumpLoads);
  }, [clips, assets, quality, enabled, onProxyTouched]);

  const resolveUrl = useCallback((assetId: string, source?: Asset) => {
    const asset = assets[assetId] ?? source;
    if (!asset || asset.missing) return undefined;
    const entry = entries.current.get(`${quality}:${assetId}`);
    if (entry?.blobUrl && entry.url === asset.url) return entry.blobUrl;
    if (quality === '480p' && asset.proxy_url && failedProxies.current.get(assetId) !== asset.proxy_url) return asset.proxy_url;
    return asset.url;
  }, [assets, quality]);

  const readySet = new Set<string>();
  const loadingSet = new Set<string>();
  for (const [key, entry] of entries.current) {
    if (key !== `${quality}:${entry.assetId}`) continue;
    if (entry.status === 'ready') readySet.add(entry.assetId);
    if (entry.status === 'queued' || entry.status === 'loading') loadingSet.add(entry.assetId);
  }

  return { resolveUrl, markProxyFailed, readySet, loadingSet, revision, dispose };
}
