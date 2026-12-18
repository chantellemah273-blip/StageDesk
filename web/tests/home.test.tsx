import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '../src/App';
import { renderWithBackend, makeAdapter } from './utils';

describe('工作台直达入口（无中间首页）', () => {
  it('访问 / 直接进入StageDesk创作工作台', async () => {
    const adapter = makeAdapter();
    renderWithBackend(<App />, { route: '/', adapter });
    expect(await screen.findByRole('heading', { name: 'StageDesk' })).toBeInTheDocument();
    expect(screen.getByTestId('unified-composer')).toBeInTheDocument();
    expect(screen.queryByTestId('home-entries')).not.toBeInTheDocument();
    expect(screen.queryByTestId('relax-entry')).not.toBeInTheDocument();
    adapter.dispose();
  });

  it('访问已归档的 /relax 或未知路由会安全回到工作台', async () => {
    const adapter = makeAdapter();
    renderWithBackend(<App />, { route: '/relax', adapter });
    expect(await screen.findByRole('heading', { name: 'StageDesk' })).toBeInTheDocument();
    expect(screen.getByTestId('unified-composer')).toBeInTheDocument();
    adapter.dispose();
  });
});
