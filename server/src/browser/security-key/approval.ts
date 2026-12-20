import type { JsonValue } from '../../tool-result.js';

export function approvalPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Remote sign-in · Pimote</title>
<script src="/approval.js" defer></script>
<style>
  :root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
  body { margin: 0; }
  main { max-width: 28rem; margin: 6vh auto; padding: 1.5rem; overflow-wrap: anywhere; }
  h1 { margin: 0; font-size: 1.5rem; }
  dl { padding: 1rem; border: 1px solid GrayText; border-radius: .75rem; }
  dt { font-size: .875rem; }
  dd { margin: 0; font: 600 1rem/1.5 ui-monospace, monospace; unicode-bidi: isolate; }
  dd + dt { margin-top: .75rem; }
  footer { display: flex; flex-wrap: wrap; gap: .75rem; justify-content: end; }
  button { border-radius: .5rem; border: 1px solid GrayText; padding: .5rem 1rem; font: inherit; cursor: pointer; }
  #approve { background: #2254c7; border-color: #2254c7; color: white; }
</style>
</head>
<body>
<main>
  <h1>Remote sign-in</h1>
  <section hidden>
    <dl>
      <dt>Website origin</dt><dd id="origin"></dd>
      <dt>Relying party ID</dt><dd id="rp"></dd>
      <dt>Remote browser</dt><dd id="browser"></dd>
    </dl>
    <p><strong>Only approve a sign-in you started.</strong> Anyone controlling this remote browser, including the agent, could use your signed-in account.</p>
  </section>
  <p role="status">Checking the request…</p>
  <footer>
    <button id="cancel">Cancel</button>
    <button id="approve" hidden>Approve sign-in</button>
  </footer>
</main>
</body>
</html>`;
}

interface ApprovalRequest {
  origin: string;
  rpId: string;
  browser: string;
  options: PublicKeyCredentialRequestOptionsJSON & { extensions: { remoteDesktopClientOverride: { origin: string; sameOriginWithAncestors: boolean } } };
}

function startApproval() {
  const ticket = location.hash.slice(1);
  history.replaceState(null, '', '/');
  const status = document.querySelector('[role=status]');
  const approve = document.querySelector<HTMLButtonElement>('#approve');
  const cancel = document.querySelector<HTMLButtonElement>('#cancel');
  const details = document.querySelector('section');
  const website = document.querySelector('#origin');
  const relyingParty = document.querySelector('#rp');
  const remote = document.querySelector('#browser');
  if (!status || !approve || !cancel || !details || !website || !relyingParty || !remote) {
    return;
  }
  if (location.protocol !== 'https:' || window.top !== window || window.opener || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(ticket)) {
    status.textContent = 'Open a new sign-in request from the remote browser viewer.';
    cancel.textContent = 'Close';
    cancel.onclick = () => window.close();
    return;
  }

  const socket = new WebSocket(`wss://${location.host}/approve`, ticket);
  const controller = new AbortController();
  const policy = `Chrome blocked remote sign-in. Use a managed desktop Chrome profile and ask your administrator to check WebAuthenticationRemoteDesktopAllowedOrigins for ${location.origin}.`;
  const approval = {
    phase: 'connecting',
    record(value: unknown): value is Record<string, JsonValue> {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    },
    validRequest(value: unknown): value is ApprovalRequest {
      if (!approval.record(value)) {
        return false;
      }
      const { origin, rpId, browser, options } = value;
      if (typeof origin !== 'string' || typeof rpId !== 'string' || !rpId || typeof browser !== 'string' || !browser.trim() || !approval.record(options)) {
        return false;
      }
      const site = new URL(origin);
      const override = approval.record(options.extensions) && options.extensions.remoteDesktopClientOverride;
      return (
        site.protocol === 'https:' &&
        site.origin === origin &&
        origin !== location.origin &&
        approval.record(override) &&
        override.origin === origin &&
        override.sameOriginWithAncestors === true &&
        options.rpId === rpId &&
        (site.hostname === rpId || site.hostname.endsWith(`.${rpId}`)) &&
        typeof options.challenge === 'string' &&
        options.challenge.length > 0
      );
    },
    publicKeyCredential(value: Credential | null): value is PublicKeyCredential {
      return value?.type === 'public-key' && 'response' in value && 'toJSON' in value;
    },
    finish(message: string) {
      if (approval.phase === 'done') {
        return;
      }
      if (approval.phase !== 'sent' && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ cancel: true }));
      }
      approval.phase = 'done';
      controller.abort();
      socket.close();
      status.textContent = message;
      approve.hidden = true;
      cancel.disabled = false;
      cancel.textContent = 'Close';
      cancel.onclick = () => window.close();
    },
    show({ origin, rpId, browser, options }: ApprovalRequest) {
      if (!window.PublicKeyCredential?.parseRequestOptionsFromJSON) {
        return approval.finish(policy);
      }

      const { challenge, timeout, userVerification, allowCredentials } = options;
      const parsed = PublicKeyCredential.parseRequestOptionsFromJSON({
        challenge,
        rpId,
        timeout,
        userVerification,
        hints: ['security-key'],
        allowCredentials: allowCredentials?.map(({ type, id, transports }) => ({ type, id, transports })),
      });
      website.textContent = origin;
      relyingParty.textContent = rpId;
      remote.textContent = browser;
      details.hidden = false;
      status.textContent = 'Use a hardware security key to approve this sign-in.';
      approval.phase = 'ready';
      approve.hidden = false;
      approve.onclick = () => void approval.sign(parsed, origin, challenge);
    },
    async sign(parsed: PublicKeyCredentialRequestOptions, origin: string, challenge: string) {
      if (approval.phase !== 'ready') {
        return;
      }
      approval.phase = 'signing';
      approve.hidden = true;
      status.textContent = 'Follow the prompt in Chrome to use your hardware security key.';
      // Chrome silently ignores unsupported WebIDL dictionary fields. Abort if it would sign for the local origin instead.
      const support = { read: false };
      const extensions: AuthenticationExtensionsClientInputs & ApprovalRequest['options']['extensions'] = {
        get remoteDesktopClientOverride() {
          support.read = true;
          return { origin, sameOriginWithAncestors: true };
        },
      };
      try {
        const publicKey = { ...parsed, extensions };
        const result = navigator.credentials.get({ publicKey, signal: controller.signal });
        if (!support.read) {
          controller.abort();
        }
        const credential = await result;
        controller.signal.throwIfAborted();
        if (!approval.publicKeyCredential(credential) || credential.authenticatorAttachment !== 'cross-platform') {
          return approval.finish('Use a hardware security key for remote sign-in. No sign-in was sent.');
        }
        const client: unknown = JSON.parse(new TextDecoder().decode(credential.response.clientDataJSON));
        if (
          !approval.record(client) ||
          client.origin !== origin ||
          client.type !== 'webauthn.get' ||
          client.challenge !== challenge ||
          client.crossOrigin !== false ||
          client.topOrigin !== undefined
        ) {
          return approval.finish('Chrome did not confirm the requested website and challenge. No sign-in was sent.');
        }
        const { id, rawId, type, authenticatorAttachment, response } = credential.toJSON();
        if (!('signature' in response)) {
          throw new Error();
        }
        const { authenticatorData, clientDataJSON, signature, userHandle } = response;
        const responseJson = JSON.stringify({
          id,
          rawId,
          type,
          authenticatorAttachment,
          response: { authenticatorData, clientDataJSON, signature, userHandle },
          clientExtensionResults: {},
        });
        socket.send(JSON.stringify({ responseJson }));
        approval.phase = 'sent';
        cancel.disabled = true;
        status.textContent = 'Waiting for the remote browser…';
      } catch (error) {
        const blocked = !support.read || String(error).includes('remoteDesktopClientOverride');
        approval.finish(blocked ? policy : 'Sign-in was cancelled or the security key was unavailable.');
      }
    },
  };
  socket.onmessage = ({ data }) => {
    try {
      const message: unknown = typeof data === 'string' ? JSON.parse(data) : null;
      if (approval.phase === 'connecting' && approval.validRequest(message)) {
        return approval.show(message);
      }
      if (approval.phase === 'sent' && approval.record(message) && message.complete === true) {
        approval.finish('Approval sent to the remote browser.');
        window.close();
        return;
      }
    } catch {
      // Reject malformed requests and any attempt to change a pending request.
    }
    approval.finish('Invalid or unsupported sign-in request.');
  };
  socket.onclose = () => approval.finish('The request expired or the remote browser disconnected.');
  window.onpagehide = () => approval.finish('Sign-in cancelled.');
  cancel.onclick = () => {
    approval.finish('Sign-in cancelled.');
    window.close();
  };
}

export function approvalScript(): string {
  return `(${startApproval.toString()})();`;
}
