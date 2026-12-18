import type { Asset, AssetKind, Workspace } from '../../types/domain';

export const APP_BASE = import.meta.env.BASE_URL || './';

const now = new Date();
function iso(minutesAgo: number): string {
  return new Date(now.getTime() - minutesAgo * 60_000).toISOString();
}

/** Pure inline SVG so mock media never needs an absolute Windows path. */
export function svgAsset(
  id: string,
  title: string,
  kind: AssetKind,
  from: string,
  to: string,
  width = 640,
  height = 400,
): Asset {
  const label = title.slice(0, 18);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/>` +
    `</linearGradient></defs>` +
    `<rect width="${width}" height="${height}" fill="url(#g)"/>` +
    `<circle cx="${width * 0.82}" cy="${height * 0.2}" r="${height * 0.28}" fill="rgba(255,255,255,0.12)"/>` +
    `<circle cx="${width * 0.16}" cy="${height * 0.86}" r="${height * 0.34}" fill="rgba(0,0,0,0.16)"/>` +
    `<text x="50%" y="50%" fill="rgba(255,255,255,0.92)" font-family="system-ui,sans-serif" font-size="${Math.round(height * 0.09)}" text-anchor="middle" dominant-baseline="middle">${label}</text>` +
    `</svg>`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  return {
    asset_id: id,
    kind,
    title,
    url,
    thumb_url: url,
    width,
    height,
    duration_sec: kind === 'video' ? 12 : undefined,
    created_at: iso(0),
    source: 'mock',
  };
}

export const VIDEO_SAMPLE_URL = `${APP_BASE}mock/sample-video.mp4`;

const cover = (
  id: string,
  title: string,
  from: string,
  to: string,
): Asset => svgAsset(id, title, 'image', from, to, 720, 420);

const portrait = (
  id: string,
  title: string,
  from: string,
  to: string,
): Asset => svgAsset(id, title, 'image', from, to, 512, 512);

export const mockAssets: Asset[] = [
  { ...cover('asset_demo_001', '城市夜景', '#1e3a8a', '#7c3aed'), favorite: true },
  { ...portrait('asset_demo_002', '人像写真', '#9d174d', '#f59e0b'), favorite: true },
  portrait('asset_demo_003', '赛博街道', '#0f766e', '#22d3ee'),
  cover('asset_demo_004', '山顶日出', '#7c2d12', '#fbbf24'),
  portrait('asset_demo_005', '产品静物', '#334155', '#94a3b8'),
  cover('asset_demo_006', '森林小径', '#14532d', '#84cc16'),
  { ...svgAsset('asset_demo_video_001', '街头随拍', 'video', '#312e81', '#0ea5e9', 640, 360), url: VIDEO_SAMPLE_URL, thumb_url: svgAsset('asset_demo_video_001_thumb', '街头随拍', 'image', '#312e81', '#0ea5e9', 640, 360).url },
  { ...svgAsset('asset_demo_video_002', '海边日落', 'video', '#0c4a6e', '#f97316', 640, 360), url: VIDEO_SAMPLE_URL, thumb_url: svgAsset('asset_demo_video_002_thumb', '海边日落', 'image', '#0c4a6e', '#f97316', 640, 360).url },
];

export const mockWorkspace: Workspace = {
  workspace_id: 'ws_stagedesk_local',
  name: 'StageDesk 本地工作站',
  phase: 'A',
  adapter: 'mock',
};

export function demoOutputAsset(
  id: string,
  title: string,
  kind: AssetKind = 'image',
): Asset {
  if (kind === 'video') {
    return {
      ...svgAsset(`${id}_thumb`, title, 'image', '#4c1d95', '#06b6d4', 640, 360),
      asset_id: id,
      kind: 'video',
      url: VIDEO_SAMPLE_URL,
      duration_sec: 5,
    };
  }
  return portrait(id, title, '#4c1d95', '#06b6d4');
}
