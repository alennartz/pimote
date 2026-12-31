import { strict as assert } from 'node:assert';
import { WsProbe } from '../lib/ws-probe.mjs';

export default async function ({ url, workspaceDir, openChat, browser, capture }) {
  await openChat();
  const route = new URL(await browser('get', 'url'));
  const id = decodeURIComponent(route.pathname.split('/').at(-1));
  assert.ok(id, 'the browser opened a conversation');
  const peer = new WsProbe(new URL(url).port, 'chat-review-peer', 'ren');
  await peer.open();
  try {
    const open = await peer.send({ type: 'open_conversation', conversationId: id, workspacePath: workspaceDir });
    assert.equal(open.success, true, JSON.stringify(open));
    const message =
      'Run the fixture checks, then report both successful cases and any failures that need attention. Keep the output concise and use only the synthetic files supplied with this conversation. Start with the transcript and do not inspect anything outside the fixture repository.';
    await browser('fill', '#conversation-composer', message);
    await browser('wait', 'button[title="Send"]');
    if ((await browser('eval', 'innerWidth < 768')) === 'true') {
      const drag = (type, distance) =>
        browser(
          'eval',
          `(() => {
        const button = document.querySelector('button[title="Send"]');
        if (!button) throw new Error('mobile Send button is missing');
        const bounds = button.getBoundingClientRect();
        button.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, {
          bubbles: true, cancelable: true, pointerId: 5, isPrimary: true, pointerType: 'touch',
          clientX: bounds.x + bounds.width / 2, clientY: bounds.y + bounds.height / 2 - ${distance},
        }));
      })()`,
        );
      const draftStillFocused = () => browser('eval', 'document.activeElement === document.querySelector("#conversation-composer")');
      await drag('pointerdown', 0);
      await drag('pointermove', 12);
      await browser('wait', '[role="status"] :text-is("Next")');
      assert.equal(await draftStillFocused(), 'true');
      await drag('pointermove', 62);
      await browser('wait', '[role="status"]:has-text("Release to send")');
      await capture('swipe-armed');
      await drag('pointermove', 0);
      await drag('pointerup', 0);
      assert.equal(await draftStillFocused(), 'true');
      assert.equal(JSON.parse(await browser('eval', 'document.querySelector("#conversation-composer").value')), message);

      const context = 'Keep the existing release checklist.';
      await browser('fill', '#conversation-composer', context);
      await drag('pointerdown', 0);
      await drag('pointermove', 62);
      await drag('pointerup', 62);
      await browser('wait', '--text', context);
      assert.equal(await draftStillFocused(), 'true');
      assert.equal(
        peer.events.some(({ event }) => event.type === 'conversation_chat' && event.chat.kickoff),
        false,
      );
      await browser('fill', '#conversation-composer', message);
      await browser('click', 'button[title="Send"]');
    } else {
      await browser('press', 'Enter');
    }
    await peer.waitForEvent('conversation_chat', (event) => event.conversationId === id && event.chat.kickoff && !event.chat.kickoff.held);
    await browser('find', 'role', 'button', 'click', '--name', 'Hold');
    await peer.waitForEvent('conversation_chat', (event) => event.conversationId === id && event.chat.kickoff?.held);
    await capture('held');
    await browser('find', 'role', 'button', 'click', '--name', 'Run now');
    await peer.waitForEvent('agent_settled', (event) => event.conversationId === id);
    await browser('open', route.href);
    await browser('wait', '--text', message);
    await capture('reloaded');
  } finally {
    peer.close();
  }
}
