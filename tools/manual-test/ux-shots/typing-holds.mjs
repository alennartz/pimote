import { strict as assert } from 'node:assert';
import { WsProbe } from '../lib/ws-probe.mjs';

export default async function ({ url, workspaceDir, openChat, browser, capture }) {
  await openChat();
  const route = new URL(await browser('get', 'url'));
  const conversationId = decodeURIComponent(route.pathname.split('/').at(-1));
  assert.ok(conversationId, 'the browser opened a conversation');
  const bob = new WsProbe(new URL(url).port, 'typing-bob', 'Bob');
  const sam = new WsProbe(new URL(url).port, 'typing-sam', 'Sam');
  const peers = [bob, sam];
  const cursor = { next: 0 };
  async function checkStatusPlacement() {
    const fits = await browser(
      'eval',
      `(() => {
      const transcript = document.querySelector('[aria-label="Conversation transcript"]').getBoundingClientRect();
      const status = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent.includes('typing…')).getBoundingClientRect();
      return transcript.bottom <= status.top && status.bottom <= document.querySelector('#conversation-composer').getBoundingClientRect().top;
    })()`,
    );
    assert.equal(fits, 'true', 'shared status fits between the transcript and the composer');
  }
  async function send(peer, command) {
    const response = await peer.send({ conversationId, ...command });
    assert.equal(response.success, true, JSON.stringify(response));
  }
  async function chatWhere(predicate) {
    const event = await bob.waitForEvent(
      'conversation_chat',
      (event) => bob.events.findIndex((row) => row.event === event) >= cursor.next && event.conversationId === conversationId && predicate(event.chat),
    );
    cursor.next = bob.events.findIndex((row) => row.event === event) + 1;
    return event.chat;
  }
  try {
    for (const peer of peers) {
      await peer.open();
      await send(peer, { type: 'open_conversation', workspacePath: workspaceDir });
    }
    await browser('wait', 'button[title="Send"]');
    await browser('fill', '#conversation-composer', 'Focus on the synthetic fixture.');
    await browser('press', 'Control+Enter');
    await browser('wait', '[aria-label="Conversation transcript"]');
    await send(bob, { type: 'set_chat_typing', typing: true });
    await send(sam, { type: 'set_chat_typing', typing: true });
    await browser('wait', '--text', 'Bob and Sam are typing…');
    await checkStatusPlacement();
    await browser('fill', '#conversation-composer', 'Review the synthetic fixture and report the results.');
    await browser('press', 'Enter');
    const initial = await chatWhere((chat) => chat.kickoff?.autoHeld && chat.typingUsers?.length === 2);
    assert.deepEqual(initial.typingUsers, ['Bob', 'Sam']);
    await browser('wait', '--text', 'Bob and Sam are typing…');
    await capture('two-typing');

    await send(bob, { type: 'set_chat_hold', held: true });
    await chatWhere((chat) => chat.kickoff?.heldBy === 'Bob' && chat.kickoff.autoHeld);
    await browser('wait', '--text', 'Held by Bob');
    await checkStatusPlacement();
    await capture('manual-and-typing');

    await send(bob, { type: 'set_chat_typing', typing: false });
    await chatWhere((chat) => chat.kickoff?.heldBy === 'Bob' && chat.typingUsers?.length === 1);
    await send(bob, { type: 'set_chat_hold', held: false });
    await chatWhere((chat) => chat.kickoff?.held && !chat.kickoff.manualHeld && chat.typingUsers?.length === 1);
    await browser('wait', '--text', 'Sam is typing…');
    await capture('one-typing');

    await browser('fill', '#conversation-composer', 'An unsent addition.');
    const editing = await chatWhere((chat) => !chat.kickoff?.manualHeld && chat.typingUsers?.length === 2 && chat.typingUsers.includes('Sam'));
    const browserUser = editing.typingUsers.find((username) => username !== 'Sam');
    assert.ok(browserUser, 'the browser announces an actual draft edit');
    await send(sam, { type: 'set_chat_typing', typing: false });
    await chatWhere((chat) => chat.kickoff?.autoHeld && chat.typingUsers?.length === 1 && chat.typingUsers[0] === browserUser);
    await send(bob, { type: 'set_chat_hold', held: true });
    await browser('fill', '#conversation-composer', '');
    await chatWhere((chat) => chat.kickoff?.heldBy === 'Bob' && !chat.kickoff.autoHeld && !chat.typingUsers?.length);
    await browser('wait', '--text', 'Held by Bob');
    await capture('manual-only');
  } finally {
    for (const peer of peers) {
      peer.close();
    }
  }
}
