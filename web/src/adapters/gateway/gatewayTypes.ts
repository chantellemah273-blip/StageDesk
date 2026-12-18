/**
 * Types mirroring the StageDesk gateway HTTP + WebSocket contract.
 * No filesystem paths are ever present.
 */

/**
 * Logical surface a session belongs to. The gateway resolves-or-creates exactly
 * one workspace per scope, so work and test surfaces stay isolated.
 */
export type GatewaySessionScope = 'work' | 'system_test';

/** Every scope the gateway accepts for `GET /api/session?scope=`. */
export const SESSION_SCOPES: readonly GatewaySessionScope[] = ['work', 'system_test'];

/**
 * Asset library read surfaces. `archive` is deliberately not a session scope:
 * it is a read-only view over every asset regardless of provenance, used by the
 * explicit "归档/测试" toggle so acceptance fixtures stay reachable.
 */
export type GatewayAssetScope = GatewaySessionScope | 'system' | 'unscoped' | 'archive';

export interface GatewayWorkspace {
  workspace_id: string;
  name: string;
  active_provider: string;
  last_provider: string | null;
  /** Surface this workspace belongs to; the gateway never mixes two scopes. */
  scope?: GatewaySessionScope;
  metadata?: Record<string, unknown>;
  selected_assets?: GatewaySelectedAsset[];
  recent_assets?: GatewayRecentAsset[];
  active_jobs?: GatewayJob[];
  created_at?: string;
  updated_at?: string;
}

export interface GatewaySelectedAsset {
  asset_id: string;
  position?: number;
  asset?: GatewayAssetMeta;
}

export interface GatewayRecentAsset {
  asset_id: string;
  used_at?: string;
  asset?: GatewayAssetMeta;
}

export interface GatewayAssetMeta {
  audio?: boolean;
  has_audio?: boolean;
  source?: string;
  origin_type?: 'canvas' | 'conversation' | 'upload';
  origin_id?: string | null;
  origin_title?: string | null;
  asset_id: string;
  name?: string;
  type?: 'image' | 'video' | 'audio' | string;
  width?: number;
  height?: number;
  duration?: number;
  prompt?: string;
  workflow?: string;
  tags?: string[];
  file_available?: boolean;
  missing?: boolean;
  created_at?: string;
  /**
   * Provenance bucket: work | system_test | system | unscoped.
   * Lets the UI tell the user's own library apart from acceptance fixtures.
   */
  source_scope?: string;
}

export interface GatewayConversation {
  conversation_id: string;
  workspace_id: string;
  title?: string | null;
  summary?: string | null;
  message_count?: number;
}

export interface GatewayJob {
  conversation_id?: string | null;
  job_id: string;
  request_snapshot?: import('../../types/domain').RequestSnapshot | null;
  tool: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  priority?: number;
  progress?: number;
  input_asset_ids?: string[];
  output_asset_ids?: string[];
  retired_output_asset_ids?: string[];
  created_at?: string;
  started_at?: string;
  finished_at?: string;
  updated_at?: string;
  error?: string;
}

export interface GatewayPromptPreset {
  id: string;
  name: string;
  prompt: string;
  scope: 'all' | 'image' | 'edit' | 'video';
  apply_mode: 'append' | 'replace';
  /** 画风包: still mounted for 文生图. Absent on gateways older than migration v7. */
  active?: boolean;
  created_at: string;
  updated_at: string;
}

export interface GatewayWsEvent {
  type: string;
  event_id: string;
  timestamp: string;
  workspace_id: string | null;
  conversation_id: string | null;
  job_id: string | null;
  asset_id: string | null;
  provider: string | null;
  /** Present on asset-bearing events so a surface can ignore foreign-scope assets. */
  source_scope?: string | null;
  data: Record<string, unknown>;
}
