import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { BackendAdapter } from '../types/domain';
import { workBackendAdapter } from '../adapters';

/**
 * Default backend is the REAL Work gateway adapter, not a mock.
 *
 * This used to default to a shared `MockBackendAdapter` singleton, which meant
 * any route outside an explicit `GatewayScope` (App.tsx scopes `/work*` and the
 * relax routes) silently read fabricated data. Routes that need a different
 * surface still pass their own adapter explicitly.
 */
const BackendContext = createContext<BackendAdapter>(workBackendAdapter);

export function BackendProvider({
  adapter = workBackendAdapter,
  children,
}: {
  adapter?: BackendAdapter;
  children: ReactNode;
}) {
  return <BackendContext.Provider value={adapter}>{children}</BackendContext.Provider>;
}

export function useBackend(): BackendAdapter {
  const adapter = useContext(BackendContext);
  if (!adapter) throw new Error('useBackend must be used inside <BackendProvider>');
  return adapter;
}
