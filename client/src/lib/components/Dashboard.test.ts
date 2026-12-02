/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { appsStore } from '$lib/stores/apps-store.svelte.js';
import { serverCapabilities } from '$lib/stores/server-capabilities.svelte.js';
import Dashboard from './Dashboard.svelte';

let destroy: (() => Promise<void>) | undefined;

afterEach(async () => {
  await destroy?.();
  destroy = undefined;
  appsStore.reset();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('Dashboard Apps cleanup warning', () => {
  it('warns while disabled routes are pending and removes the warning after cleanup', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: false, voice: false, tagSnippets: [] });
    appsStore.handleEvent({
      type: 'apps_changed',
      apps: [{ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4173', url: 'https://demo.example.com', createdAt: '2026-06-01', updatedAt: '2026-06-01' }],
      sync: { status: 'error', error: 'Caddy offline' },
    });
    const target = document.createElement('div');
    document.body.append(target);
    const component = mount(Dashboard, { target });
    destroy = () => unmount(component);
    await tick();

    expect(target.querySelector('[role="alert"]')?.textContent).toMatch(/disabled.*routes.*reachable/is);
    expect(target.querySelector('a[href="https://demo.example.com"]')).toBeNull();
    expect(target.textContent).not.toMatch(/add app|resync/i);

    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: true, voice: false, tagSnippets: [] });
    await tick();
    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(target.querySelector('a[href="https://demo.example.com"]')).not.toBeNull();

    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: false, voice: false, tagSnippets: [] });
    appsStore.handleEvent({ type: 'apps_changed', apps: [], sync: { status: 'synced' } });
    await tick();
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });
});
