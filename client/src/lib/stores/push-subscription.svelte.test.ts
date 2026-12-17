// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { PushSubscriptionStore } from './push-subscription.svelte.js';

const connection = vi.hoisted(() => ({ status: 'connected', send: vi.fn(async () => ({ success: true })) }));
vi.mock('./connection.svelte.js', () => ({ connection }));

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  connection.send.mockClear();
  connection.status = 'connected';
});

function browser() {
  const state = { subscribed: true };
  const endpoint = 'https://push.example.com/browser';
  const subscription = {
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh: 'key', auth: 'auth' } }),
    unsubscribe: vi.fn(async () => {
      state.subscribed = false;
      return true;
    }),
  };
  const pushManager = {
    getSubscription: async () => (state.subscribed ? subscription : null),
    subscribe: vi.fn(async () => {
      state.subscribed = true;
      return subscription;
    }),
  };
  const serviceWorker = Object.assign(new EventTarget(), { getRegistration: async () => ({ active: {}, pushManager }) });
  vi.stubGlobal('navigator', { serviceWorker });
  vi.stubGlobal('Notification', { permission: 'granted' });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ publicKey: 'AQID' })),
  );
  return { state, subscription, pushManager, serviceWorker };
}

it('unsubscribes only this endpoint and stays off across reload, reconnect and worker replacement until explicitly enabled', async () => {
  const { subscription, pushManager, serviceWorker, state } = browser();
  await new PushSubscriptionStore().setEnabled(false);
  expect(state.subscribed).toBe(false);
  expect(connection.send).toHaveBeenCalledWith({ type: 'unregister_push', endpoint: subscription.endpoint });
  connection.send.mockClear();

  const reloaded = new PushSubscriptionStore();
  const stop = reloaded.start();
  try {
    await reloaded.refresh();
    expect(reloaded.status).toBe('disabled');
    await reloaded.refresh();
    expect(connection.send).not.toHaveBeenCalled();
    state.subscribed = true;
    serviceWorker.dispatchEvent(new Event('controllerchange'));
    await vi.waitFor(() => expect(state.subscribed).toBe(false));
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'register_push' }));
    await reloaded.setEnabled(true);
    expect(reloaded.status).toBe('subscribed');
    expect(connection.send).toHaveBeenCalledWith({ type: 'register_push', subscription: subscription.toJSON() });
  } finally {
    stop();
  }
});

it('removes a late subscription instead of registering it after opt-out', async () => {
  const { state, subscription, pushManager } = browser();
  state.subscribed = false;
  const pending = Promise.withResolvers<void>();
  pushManager.subscribe.mockImplementationOnce(async () => {
    await pending.promise;
    state.subscribed = true;
    return subscription;
  });
  const store = new PushSubscriptionStore();
  const refresh = store.refresh();
  await vi.waitFor(() => expect(pushManager.subscribe).toHaveBeenCalled());
  const disable = store.setEnabled(false);
  pending.resolve();
  await Promise.all([refresh, disable]);
  expect(state.subscribed).toBe(false);
  expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'register_push' }));
  expect(store.status).toBe('disabled');
});

it('reports a failed unsubscribe and retries cleanup instead of re-registering after reload, even offline', async () => {
  const { state, subscription } = browser();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  subscription.unsubscribe.mockResolvedValueOnce(false);
  const store = new PushSubscriptionStore();
  await store.setEnabled(false);
  expect(store.error).toContain('Notifications may still arrive');
  expect(store.status).not.toBe('disabled');
  connection.status = 'disconnected';
  const reloaded = new PushSubscriptionStore();
  await reloaded.refresh();
  expect(state.subscribed).toBe(false);
  expect(reloaded.status).toBe('disabled');
  expect(reloaded.error).toBe('');
});

it('does not turn off push when the opt-out cannot be saved', async () => {
  const { state } = browser();
  const store = new PushSubscriptionStore();
  await store.refresh();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Storage unavailable');
  });
  await store.setEnabled(false);
  expect(state.subscribed).toBe(true);
  expect(store.optedOut).toBe(false);
  expect(store.error).toContain('Storage unavailable');
});
