import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { Asset } from '../types/domain';

export interface SharedAssetRef {
  asset_id: string;
  source: 'mock' | 'gateway';
  title: string;
}

interface CreationSessionValue {
  workspaceId: string;
  selectedAssets: SharedAssetRef[];
  composerReferences: Asset[];
  setComposerReferences: (assets: Asset[] | ((current: Asset[]) => Asset[])) => void;
  referenceHandoff: number;
  useAsComposerReference: (asset: Asset) => void;
  recentAssetIds: string[];
  setWorkspaceId: (id: string) => void;
  setSelectedAssets: (
    assets: SharedAssetRef[] | ((current: SharedAssetRef[]) => SharedAssetRef[]),
  ) => void;
  addRecentAsset: (assetId: string) => void;
}

const CreationSessionContext = createContext<CreationSessionValue | null>(null);

export function CreationSessionProvider({ children }: { children: ReactNode }) {
  // Starts empty: the real workspace_id comes from the gateway session.
  const [workspaceId, setWorkspaceId] = useState('');
  const [selectedAssets, setSelectedAssets] = useState<SharedAssetRef[]>([]);
  const [composerReferences, setComposerReferencesState] = useState<Asset[]>([]);
  const [referenceHandoff, setReferenceHandoff] = useState(0);
  const [recentAssetIds, setRecentAssetIds] = useState<string[]>([]);

  const addRecentAsset = useCallback((assetId: string) => {
    setRecentAssetIds((current) => {
      // Idempotency is required, not cosmetic. This used to short-circuit only
      // when the id was already FIRST; with several completed jobs any other
      // id produced a fresh array every call, which kept the context value
      // changing and re-fired the consumer effect forever.
      if (current.includes(assetId)) return current;
      return [assetId, ...current].slice(0, 24);
    });
  }, []);

  /**
   * Setter identity MUST stay stable, and a no-op update MUST return the same
   * array reference.
   *
   * This context previously handed out a fresh `setSelectedAssets` on every
   * render, and its functional branch returned a brand-new array even when
   * nothing changed. A consumer effect that lists `session` in its dependency
   * array (CreationFeed, which syncs manual outputs into the shared session)
   * therefore re-ran on every render, called these setters, and produced a new
   * context value again — a genuine React infinite update loop
   * ("Maximum update depth exceeded"). It froze the whole tree on /work, which
   * is why navigation appeared broken: the hash changed but React never
   * committed the new route.
   */
  const updateSelectedAssets = useCallback(
    (assets: SharedAssetRef[] | ((current: SharedAssetRef[]) => SharedAssetRef[])) => {
      setSelectedAssets((current) => {
        const next = typeof assets === 'function' ? assets(current) : assets;
        // Preserve the reference when the content is identical so an idempotent
        // call cannot retrigger dependents.
        if (next.length === current.length && next.every((item, i) => item.asset_id === current[i]?.asset_id)) {
          return current;
        }
        return next;
      });
    },
    [],
  );

  const setComposerReferences = useCallback((assets: Asset[] | ((current: Asset[]) => Asset[])) => {
    setComposerReferencesState(current => {
      const next = typeof assets === 'function' ? assets(current) : assets;
      return next.length === current.length && next.every((item, i) => item.asset_id === current[i]?.asset_id) ? current : next;
    });
  }, []);

  const useAsComposerReference = useCallback((asset: Asset) => {
    if (asset.kind !== 'image') return;
    setComposerReferencesState(current => current.some(item => item.asset_id === asset.asset_id) ? current : [...current, asset].slice(0, 6));
    setReferenceHandoff(current => current + 1);
  }, []);

  const value = useMemo(
    () => ({ workspaceId, selectedAssets, composerReferences, setComposerReferences, referenceHandoff, useAsComposerReference, recentAssetIds, setWorkspaceId, setSelectedAssets: updateSelectedAssets, addRecentAsset }),
    [workspaceId, selectedAssets, composerReferences, setComposerReferences, referenceHandoff, useAsComposerReference, recentAssetIds, updateSelectedAssets, addRecentAsset],
  );

  return <CreationSessionContext.Provider value={value}>{children}</CreationSessionContext.Provider>;
}

export function useCreationSession(): CreationSessionValue {
  const value = useContext(CreationSessionContext);
  if (!value) throw new Error('useCreationSession must be used inside <CreationSessionProvider>');
  return value;
}

/** Standalone Composer previews/tests may render without a workbench session. */
export function useOptionalCreationSession(): CreationSessionValue | null {
  return useContext(CreationSessionContext);
}
