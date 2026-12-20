import { once } from 'node:events';
import { expect, it, onTestFinished } from 'vitest';
import { WebSocket } from 'ws';
import { approvalServer } from './approvals.js';

const approval = new URL('https://keys.example.net');
const origin = 'https://login.example.org';
const challenge = Buffer.alloc(32, 42).toString('base64url');
const options = {
  challenge,
  rpId: 'example.org',
  allowCredentials: [{ type: 'public-key', id: 'AQID' }],
  userVerification: 'required',
  extensions: { remoteDesktopClientOverride: { origin, sameOriginWithAncestors: true }, prf: { eval: { first: 'AQID' } } },
};

async function setup() {
  const server = approvalServer(approval);
  onTestFinished(() => server.close());
  const address = await server.start(0);
  if (!address || typeof address === 'string') {
    throw new Error('No TCP port');
  }
  const connect = (url: string, from = approval.origin) =>
    new WebSocket(`ws://127.0.0.1:${address.port}/approve`, new URL(url).hash.slice(1), {
      origin: from,
      headers: { host: approval.host },
    });
  return { connect, request: () => server.request('root', origin, JSON.stringify(options)) };
}

function assertion(site = origin, nonce = challenge) {
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin: site, challenge: nonce, crossOrigin: false })).toString('base64url');
  return {
    id: 'AQID',
    rawId: 'AQID',
    type: 'public-key',
    authenticatorAttachment: 'cross-platform',
    clientExtensionResults: {},
    response: { clientDataJSON, authenticatorData: 'AQID', signature: 'AQID' },
  };
}

it('delivers one sign-in to the dedicated origin only, with no optional extension data', async () => {
  const { connect, request } = await setup();
  const pending = request();
  await expect(once(connect(pending.url, 'https://pimote.example.net'), 'open')).rejects.toThrow();
  const popup = connect(pending.url);
  const [details] = await once(popup, 'message');
  expect(JSON.parse(details.toString())).toEqual({
    origin,
    browser: 'root',
    rpId: 'example.org',
    options: { ...options, extensions: { remoteDesktopClientOverride: options.extensions.remoteDesktopClientOverride } },
  });
  await expect(once(connect(pending.url), 'open')).rejects.toThrow();
  const responseJson = JSON.stringify({ ...assertion(), clientExtensionResults: { prf: { results: { first: 'private' } } } });
  popup.send(JSON.stringify({ responseJson }));
  expect(JSON.parse(await pending.response)).toEqual(assertion());
  pending.close(true);
  expect(JSON.parse((await once(popup, 'message'))[0].toString())).toEqual({ complete: true });
});

it('revokes unclaimed approvals and fails closed for cancelled or mismatched responses', async () => {
  const { connect, request } = await setup();
  const revoked = request();
  revoked.close(false);
  await expect(once(connect(revoked.url), 'open')).rejects.toThrow();
  for (const response of [assertion(approval.origin), assertion(origin, 'AQID'), { ...assertion(), authenticatorAttachment: 'platform' }, null]) {
    const pending = request();
    const popup = connect(pending.url);
    await once(popup, 'message');
    popup.send(JSON.stringify(response ? { responseJson: JSON.stringify(response) } : { cancel: true }));
    await expect(pending.response).rejects.toThrow();
    pending.close(false);
    await once(popup, 'close');
  }
});

it('refuses requests outside the active HTTPS site and cross-origin frames', () => {
  const server = approvalServer(approval);
  onTestFinished(() => server.close());
  expect(() => server.request('root', 'https://other.example.org', JSON.stringify(options))).toThrow();
  for (const request of [
    { ...options, rpId: 'other.org' },
    { ...options, extensions: { remoteDesktopClientOverride: { origin, sameOriginWithAncestors: false } } },
    { ...options, extensions: {} },
  ]) {
    expect(() => server.request('root', origin, JSON.stringify(request))).toThrow();
  }
});
