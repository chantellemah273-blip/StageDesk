import { MockBackendAdapter } from './mock/MockBackendAdapter';
import { AgentGatewayBackendAdapter } from './AgentGatewayBackendAdapter';
import { agentGatewayAdapter, AgentGatewayAdapter } from './gateway/AgentGatewayAdapter';
import type { GatewaySessionScope } from './gateway/gatewayTypes';

/**
 * App-wide adapters.
 *
 * `workBackendAdapter` is the real gateway-backed creation surface.
 *
 * MOCK POLICY
 * -----------
 * The mock backend is now opt-in ONLY, via an explicit `VITE_ALLOW_MOCK_BACKEND=1`.
 * It used to be `import.meta.env.DEV`, which is ALWAYS true on the Vite dev
 * server — so any real gateway failure silently substituted fabricated data.
 * That is exactly how the Asset Library filled up with mock entries such as
 * `艾娃参考图` / `校园日常封面` / `AI 生图 1` while the user's own generated images
 * were invisible: the request failed, the failure was hidden, and fake assets
 * were displayed as if they were the user's.
 *
 * Real gateway errors must surface to the user, never be papered over.
 */
export const MOCK_BACKEND_ENABLED = import.meta.env.VITE_ALLOW_MOCK_BACKEND === '1';

function createGatewayBackend(scope: GatewaySessionScope): AgentGatewayBackendAdapter {
  return new AgentGatewayBackendAdapter(
    // A dedicated gateway client per surface, so neither can adopt the other's
    // workspace_id / conversation_id / selected-asset list.
    new AgentGatewayAdapter(undefined, scope),
    new MockBackendAdapter({ seedJobs: false }),
    { allowMockFallback: MOCK_BACKEND_ENABLED, scope },
  );
}

export const workBackendAdapter = createGatewayBackend('work');

/** @deprecated use `workBackendAdapter`; kept for callers that assume one gateway. */
export { agentGatewayAdapter };
export { MockBackendAdapter } from './mock/MockBackendAdapter';
export { AgentGatewayBackendAdapter } from './AgentGatewayBackendAdapter';
export { AgentGatewayAdapter } from './gateway/AgentGatewayAdapter';
export type { MockBackendOptions } from './mock/MockBackendAdapter';
