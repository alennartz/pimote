import { expect, it } from 'vitest';
import { contentText, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { generateConversationRecap } from '../../../server/src/conversation-recap.js';
import { createFixture, NATIVE_TOOL } from './fixture.js';
import { createFixtureSession } from './harness.js';

it('recaps a real session without exposing ordinary tool output or adding a turn', async () => {
  const { session, faux, dispose } = await createFixtureSession(createFixture());
  try {
    faux.setResponses([fauxAssistantMessage('I will investigate the dropped messages.')]);
    await session.prompt('Investigate the shared chat.');
    const anchor = session.sessionManager.getLeafId();
    expect(anchor).toBeTruthy();

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall(NATIVE_TOOL, { value: 'internal-diagnostic-204' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('The reconnect test reproduces the missing message.'),
    ]);
    await session.prompt('Check whether reconnect loses a message.', { submission: { id: 'peer-request', username: 'bob' } });
    const end = session.sessionManager.getLeafId();
    let request = '';
    faux.setResponses([
      (ctx) => {
        request = ctx.messages.map((msg) => contentText(msg.content, '')).join('\n');
        return fauxAssistantMessage('Pi reproduced the missing message after reconnect. [S1]');
      },
    ]);

    const recap = await generateConversationRecap(session, anchor, 'alice');
    expect(recap.text).toContain('reproduced the missing message');
    expect(recap.throughId).toBe(end);
    expect(recap.sources.some(({ entryId }) => session.sessionManager.getEntry(entryId))).toBe(true);
    expect(request).toContain('Investigate the shared chat.');
    expect(request).toContain('The reconnect test reproduces the missing message.');
    expect(request).not.toContain('internal-diagnostic-204');
    expect(session.sessionManager.getLeafId()).toBe(end);
  } finally {
    await dispose();
  }
});
