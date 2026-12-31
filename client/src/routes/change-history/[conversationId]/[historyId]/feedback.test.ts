// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fullHistory, history, transport } from '#lib/change-history/fixtures.test-support.js';
import { reviewQuoteUrl } from '#lib/change-history/feedback.js';
import { decodeReply, encodeReply } from '#lib/rich/interactive/replies.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import ReviewPage from './+page.svelte';

const url = vi.hoisted(() => new URL('https://example.test/change-history/conversation/root?repo=b'));
vi.mock('$app/state', () => ({ page: { params: { conversationId: 'conversation', historyId: 'root' }, url } }));

let review: ReturnType<typeof mount>;
const answer = { ref: 'one', source: 'choice:1', title: 'Reason', body: 'Regression' };
const prose = 'Keep the other change.\n';
const comment = 'Should we escape </comment> & <tags>?';
const draft = () => decodeReply(conversationRegistry.conversations.conversation.draftText);

function mountReview(through: number) {
  const source = history();
  const wire = transport((command) => {
    if (command.type === 'get_change_history') {
      return fullHistory(command, { ...source, points: source.points.filter((point) => point.id <= through) }, { through, digest: 'a'.repeat(64) });
    }
    if (command.type === 'get_change_patch') {
      return { id: 'patch', success: true, data: { patch: { kind: 'text', patch: `@@ -5 +6 @@\n-old\n+if (x < ${through}) return;\n` } } };
    }
  });
  vi.spyOn(connection, 'send').mockImplementation(wire.port.send);
  review = mount(ReviewPage, { target: document.body });
}

beforeEach(() => {
  url.search = '?repo=b';
  connection.status = 'connected';
  connection.ready = true;
});

afterEach(async () => {
  await unmount(review);
  conversationRegistry.conversations = {};
  sessionStorage.clear();
  connection.status = 'disconnected';
  connection.ready = false;
  vi.restoreAllMocks();
});

async function click(label: string) {
  const control = await vi.waitFor(() => {
    const button = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label);
    expect(button).toBeDefined();
    return button!;
  });
  control.click();
  await tick();
}

it('adds a quote to the originating draft, then replaces only that quote after an explicit new selection', async () => {
  conversationRegistry.addConversation('conversation', '/work', 'work');
  conversationRegistry.setDraftText('conversation', encodeReply([answer], prose));
  mountReview(17);
  await click('Quote old line 5');
  await click('Quote line 6');
  const editor = document.querySelector('textarea')!;
  editor.value = comment;
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  await click('Add to reply');
  expect(draft().text).toBe(prose);
  const [originalAnswer, quote] = draft().chips;
  expect(originalAnswer).toEqual(answer);
  expect(quote).toMatchObject({
    body: comment,
    diff: { conversationId: 'conversation', historyId: 'root', repoLabel: 'B', path: 'b.txt', from: 10, to: 17, patch: '@@ -5,1 +6,1 @@\n-old\n+if (x < 17) return;' },
  });
  expect(vi.mocked(connection.send).mock.calls.some(([cmd]) => cmd.type === 'submit_chat_message')).toBe(false);

  await unmount(review);
  url.search = new URL(reviewQuoteUrl(quote), url).search;
  mountReview(18);
  await click('Quote line 6');
  expect(document.querySelector('textarea')?.value).toBe(comment);
  expect(draft().chips[1]).toEqual(quote);
  await click('Update reply');
  expect(draft()).toMatchObject({
    text: prose,
    chips: [answer, { source: quote.source, body: comment, diff: { from: 10, to: 18, patch: expect.stringContaining('+if (x < 18) return;') } }],
  });
});

it('keeps a saved review read-only without creating a conversation', async () => {
  mountReview(18);
  await vi.waitFor(() => expect(document.body.textContent).toContain('if (x < 18) return;'));
  expect(document.querySelector('button[aria-label^="Quote"]')).toBeNull();
  expect(document.querySelector('textarea')).toBeNull();
  expect(conversationRegistry.conversations.conversation).toBeUndefined();
});
