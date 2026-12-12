import { strict as assert } from 'node:assert';
import { WsProbe } from '../lib/ws-probe.mjs';

export default async function ({ url, workspaceDir, openChat, browser, capture }) {
  await openChat();
  const route = new URL(await browser('get', 'url'));
  const sessionId = decodeURIComponent(route.pathname.split('/').at(-1));
  assert.ok(sessionId, 'the browser opened a session');
  const bob = new WsProbe(new URL(url).port, 'typing-bob', 'Bob');
  const sam = new WsProbe(new URL(url).port, 'typing-sam', 'Sam');
  const peers = [bob, sam];
  const cursor = { next: 0 };
  const transcriptBounds = async () => JSON.parse(await browser('eval',
    'document.querySelector(\'[aria-label="Conversation transcript"]\').getBoundingClientRect().toJSON()',
  ));
  async function send(peer, command) {
    const response = await peer.send({ sessionId, ...command });
    assert.equal(response.success, true, JSON.stringify(response));
  }
  async function chatWhere(predicate) {
    const event = await bob.waitForEvent(
      'session_chat',
      (event) => bob.events.findIndex((row) => row.event === event) >= cursor.next && event.sessionId === sessionId && predicate(event.chat),
    );
    cursor.next = bob.events.findIndex((row) => row.event === event) + 1;
    return event.chat;
  }
  try {
    for (const peer of peers) {
      await peer.open();
      await send(peer, { type: 'open_session', workspacePath: workspaceDir });
    }
    const idleBounds = await transcriptBounds();
    await send(bob, { type: 'set_chat_typing', typing: true });
    await send(sam, { type: 'set_chat_typing', typing: true });
    await browser('wait', '--text', 'Bob and Sam are typing…');
    assert.deepEqual(await transcriptBounds(), idleBounds, 'typing does not resize the transcript');
    await browser('fill', '#session-composer', 'Review the synthetic fixture and report the results.');
    await browser('press', 'Enter');
    const initial = await chatWhere((chat) => chat.kickoff?.autoHeld && chat.typingUsers?.length === 2);
    assert.deepEqual(initial.typingUsers, ['Bob', 'Sam']);
    await browser('wait', '--text', 'Bob and Sam are typing…');
    await capture('two-typing');

    const kickoffBounds = await transcriptBounds();
    await send(bob, { type: 'set_chat_hold', held: true });
    await chatWhere((chat) => chat.kickoff?.heldBy === 'Bob' && chat.kickoff.autoHeld);
    await browser('wait', '--text', 'Held by Bob');
    assert.deepEqual(await transcriptBounds(), kickoffBounds, 'manual hold does not resize the transcript');
    await capture('manual-and-typing');

    await send(bob, { type: 'set_chat_typing', typing: false });
    await chatWhere((chat) => chat.kickoff?.heldBy === 'Bob' && chat.typingUsers?.length === 1);
    await send(bob, { type: 'set_chat_hold', held: false });
    await chatWhere((chat) => chat.kickoff?.held && !chat.kickoff.manualHeld && chat.typingUsers?.length === 1);
    await browser('wait', '--text', 'Sam is typing…');
    await capture('one-typing');

    await browser('fill', '#session-composer', 'An unsent addition.');
    const editing = await chatWhere((chat) => !chat.kickoff?.manualHeld && chat.typingUsers?.length === 2 && chat.typingUsers.includes('Sam'));
    const browserUser = editing.typingUsers.find((username) => username !== 'Sam');
    assert.ok(browserUser, 'the browser announces an actual draft edit');
    await send(sam, { type: 'set_chat_typing', typing: false });
    await chatWhere((chat) => chat.kickoff?.autoHeld && chat.typingUsers?.length === 1 && chat.typingUsers[0] === browserUser);
    await send(bob, { type: 'set_chat_hold', held: true });
    await browser('fill', '#session-composer', '');
    await chatWhere((chat) => chat.kickoff?.heldBy === 'Bob' && !chat.kickoff.autoHeld && !chat.typingUsers?.length);
    await browser('wait', '--text', 'Held by Bob');
    await capture('manual-only');
  } finally {
    for (const peer of peers) {
      peer.close();
    }
  }
}
