import { useEffect, useState } from 'react';
import type { Asset } from '../types/domain';
import { useBackend } from '../context/BackendContext';

export function useAsset(assetId?: string | null) {
  const adapter = useBackend();
  const [asset, setAsset] = useState<Asset | null>(null);

  useEffect(() => {
    let alive = true;
    if (!assetId) {
      setAsset(null);
      return undefined;
    }
    setAsset(null);
    void adapter.getAsset(assetId).then((value) => {
      if (alive) setAsset(value);
    });
    const unsubscribe = adapter.subscribe('*', (payload) => {
      if (payload.type === 'asset.created' && 'asset' in payload && payload.asset.asset_id === assetId) {
        setAsset(payload.asset);
      }
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [adapter, assetId]);

  return asset;
}
