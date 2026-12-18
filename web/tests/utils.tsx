import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { BackendProvider } from '../src/context/BackendContext';
import { MockBackendAdapter } from '../src/adapters';
import type { BackendAdapter } from '../src/types/domain';

export function renderWithBackend(
  ui: ReactElement,
  {
    route = '/',
    adapter = new MockBackendAdapter({ seedJobs: false, jobStepMs: 30, chatDelayMs: 30 }),
  }: { route?: string; adapter?: BackendAdapter } = {},
) {
  return render(
    <BackendProvider adapter={adapter}>
      <MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>
    </BackendProvider>,
  );
}

export function makeAdapter() {
  return new MockBackendAdapter({ seedJobs: false, jobStepMs: 30, chatDelayMs: 30 });
}
