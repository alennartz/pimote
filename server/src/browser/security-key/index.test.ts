import { expect, it, onTestFinished, vi } from 'vitest';
import { forwardSignIn } from './chromium.js';
import { securityKeys } from './index.js';

vi.mock('./chromium.js', () => ({ forwardSignIn: vi.fn() }));

const app = 'https://app.example.org';
const provider = 'https://login.example.net';

async function arm() {
  vi.stubEnv('PIMOTE_SECURITY_KEY_ORIGIN', 'https://keys.example.com');
  onTestFinished(() => vi.unstubAllEnvs());
  const keys = securityKeys();
  if (!keys) {
    throw new Error('Missing security key configuration');
  }
  const lifetime = new AbortController();
  onTestFinished(() => {
    lifetime.abort();
    keys.close();
  });
  const armed = Promise.withResolvers<AbortSignal>();
  const request = Promise.withResolvers<string>();
  vi.mocked(forwardSignIn).mockImplementationOnce(async (_, __, signal, ready, approve) => {
    const cancelled = Promise.withResolvers<never>();
    signal.addEventListener('abort', () => cancelled.reject(signal.reason), { once: true });
    ready();
    armed.resolve(signal);
    await Promise.race([cancelled.promise, request.promise.then(approve)]);
  });
  const result = Promise.withResolvers<unknown>();
  const send = (message: { type: string; state?: string; origin?: string }) => {
    if (message.type === 'error' || message.state === 'pending') {
      result.resolve(message);
    }
  };
  const viewer = keys.viewer({ name: 'work', namespace: 'owner', signal: lifetime.signal, send, getCdpUrl: async () => 'ws://localhost' });
  viewer.page('tab', app);
  viewer.enable(true);
  return {
    viewer,
    signal: await armed.promise,
    signIn(origin: string) {
      request.resolve(
        JSON.stringify({
          challenge: 'AQID',
          rpId: new URL(origin).hostname,
          userVerification: 'required',
          allowCredentials: [],
          extensions: { remoteDesktopClientOverride: { origin, sameOriginWithAncestors: true } },
        }),
      );
      return result.promise;
    },
  };
}

it('follows same-tab SSO redirects, then locks the approval to the requesting origin', async () => {
  const { viewer, signal, signIn } = await arm();
  viewer.page(undefined, 'https://sso.example.org');
  viewer.page('tab', `${provider}/login`);
  expect(signal.aborted).toBe(false);
  await expect(signIn(provider)).resolves.toMatchObject({ state: 'pending', origin: provider });
  viewer.page(undefined, `${provider}/verify`);
  expect(signal.aborted).toBe(false);
  viewer.page('tab', app);
  expect(signal.aborted).toBe(true);
});

it('rejects a request from the original app after the tab redirects', async () => {
  const { viewer, signIn } = await arm();
  viewer.page(undefined, provider);
  await expect(signIn(app)).resolves.toMatchObject({ type: 'error' });
});

it.each([
  ['another tab', 'other', app],
  ['an insecure page', 'tab', 'http://login.example.net'],
])('stops forwarding before approval on switching to %s', async (_, tab, url) => {
  const { viewer, signal } = await arm();
  viewer.page(tab, url);
  expect(signal.aborted).toBe(true);
});
