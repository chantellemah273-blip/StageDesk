import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import App from '../src/App';
import { setSavedViewMode } from '../src/utils/viewMode';
import { renderWithBackend, makeAdapter } from './utils';

const root = resolve(__dirname, '..');

describe('PWA 配置', () => {
  it('manifest 支持 standalone、图标与相对 start_url', () => {
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'public/manifest.webmanifest'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
    expect(manifest.icons).toBeDefined();
    const icons = manifest.icons as { src: string; sizes: string }[];
    expect(icons.some((icon) => icon.sizes === '192x192')).toBe(true);
    expect(icons.some((icon) => icon.sizes === '512x512')).toBe(true);
    expect(readFileSync(resolve(root, 'public/icons/icon-192.png')).byteLength).toBeGreaterThan(0);
    expect(readFileSync(resolve(root, 'public/icons/icon-512.png')).byteLength).toBeGreaterThan(0);
  });

  it('index.html 包含移动端 viewport 与 manifest 链接', () => {
    const html = readFileSync(resolve(root, 'index.html'), 'utf-8');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('width=device-width');
    expect(html).toContain('rel="manifest"');
    expect(html).toContain('apple-mobile-web-app-capable');
  });

  it('提供基础 offline shell service worker', () => {
    const sw = readFileSync(resolve(root, 'public/sw.js'), 'utf-8');
    expect(sw).toContain('self.addEventListener(\'install\'');
    expect(sw).toContain('self.addEventListener(\'fetch\'');
    expect(sw).toContain('./index.html');
  });
});

describe('手机窄屏与桌面响应式布局', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('窄屏下直接进入移动工作台布局', () => {
    localStorage.clear();
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 390 });
    const adapter = makeAdapter();
    renderWithBackend(<App />, { adapter });
    expect(screen.getByTestId('creator-page')).toBeInTheDocument();
    expect(screen.getByTestId('unified-composer')).toBeInTheDocument();
    adapter.dispose();
  });

  it('桌面模式下直接进入桌面工作台布局', () => {
    setSavedViewMode('desktop');
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });
    const adapter = makeAdapter();
    renderWithBackend(<App />, { adapter });
    expect(screen.getByTestId('desktop-workbench')).toBeInTheDocument();
    adapter.dispose();
  });
});
