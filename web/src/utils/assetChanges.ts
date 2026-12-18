import { useEffect, useState } from 'react';

export interface AssetDeletion { asset_id: string; pruned_canvas_ids?: string[] }
export function notifyAssetDeleted(change: AssetDeletion) {
  window.dispatchEvent(new CustomEvent('stagedesk:asset-deleted', { detail: change }));
}
export function subscribeAssetDeletions(listener: (change: AssetDeletion) => void) {
  const handler = (event: Event) => listener((event as CustomEvent<AssetDeletion>).detail);
  window.addEventListener('stagedesk:asset-deleted', handler);
  return () => window.removeEventListener('stagedesk:asset-deleted', handler);
}
export function useDeletedAssetIds() {
  const [deleted, setDeleted] = useState<Set<string>>(() => new Set());
  useEffect(() => subscribeAssetDeletions(({ asset_id }) => setDeleted(previous => new Set([...previous, asset_id]))), []);
  return deleted;
}
