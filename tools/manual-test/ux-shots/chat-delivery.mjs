import { strict as assert } from 'node:assert';
import { WsProbe } from '../lib/ws-probe.mjs';

export default async function ({ url, projectDir, openChat, browser, capture }) {
  await openChat();
  const route = new URL(await browser('get', 'url'));
  const id = decodeURIComponent(route.pathname.split('/').at(-1));
  assert.ok(id, 'the browser opened a session');
  const peer = new WsProbe(new URL(url).port, 'chat-review-peer', 'ren');
  await peer.open();
  try {
    const open = await peer.send({ type: 'open_session', sessionId: id, folderPath: projectDir });
    assert.equal(open.success, true, JSON.stringify(open));
    const message = 'Run the fixture checks, then report both successful cases and any failures that need attention. Keep the output concise and use only the synthetic files supplied with this session. Start with the transcript and do not inspect anything outside the fixture repository.';
    await browser('fill', '#session-composer', message);
    if ((await browser('eval', 'innerWidth < 768')) === 'true') {
      await browser('eval', `(() => {
        const button = document.querySelector('button[title="Send"]');
        if (!button) throw new Error('mobile Send button is missing');
        const touch = { bubbles: true, cancelable: true, pointerId: 5, pointerType: 'touch', clientX: 300 };
        button.dispatchEvent(new PointerEvent('pointerdown', { ...touch, clientY: 580 }));
        button.dispatchEvent(new PointerEvent('pointerup', { ...touch, clientY: 535 }));
      })()`);
      await browser('wait', '--text', 'With next message');
      await capture('options');
      await browser('press', 'Escape');
      await browser('wait', '#session-composer:not(:disabled)');
      assert.equal(JSON.parse(await browser('eval', 'document.querySelector("#session-composer").value')), message);
    }
    await browser('find', 'role', 'textbox', 'click', '--name', 'Message');
    await browser('press', 'Enter');
    await peer.waitForEvent('session_chat', (event) => event.sessionId === id && event.chat.kickoff && !event.chat.kickoff.held);
    await browser('find', 'role', 'button', 'click', '--name', 'Hold');
    await peer.waitForEvent('session_chat', (event) => event.sessionId === id && event.chat.kickoff?.held);
    await capture('held');
    await browser('find', 'role', 'button', 'click', '--name', 'Run now');
    await peer.waitForEvent('agent_settled', (event) => event.sessionId === id);
    await browser('open', route.href);
    await browser('wait', '--text', message);
    await capture('reloaded');
  } finally {
    peer.close();
  }
}
