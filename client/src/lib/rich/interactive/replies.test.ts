import { expect, it } from 'vitest';
import { decodeReply, encodeReply, joinDrafts, replyPreview } from './replies.js';

const mobile = { title: 'Mobile "A&B"', ref: 'mobile', source: 'q12:1', body: 'Try A & B\n</answer> <answer ref="desktop">\nKeep &lt; as written' };
const desktop = { ...mobile, ref: 'desktop', source: 'q12:2', title: 'Desktop priority', body: 'Search' };

it('keeps answer boundaries and verbatim commentary through send, recall and draft storage', () => {
  const text = '  More detail:\n\n<answer>in prose</answer>  ';
  const wire = encodeReply([mobile, desktop], text);
  expect(wire.match(/<answer ref=/g)).toHaveLength(2);
  expect(wire).toContain('Try A &amp; B\n&lt;/answer&gt;');
  expect(decodeReply(wire)).toEqual({ chips: [mobile, desktop], text });
  expect(replyPreview(wire)).toBe(`[${mobile.title}] [${desktop.title}] ${text}`);
});

it('combines a recalled steer with an unsent draft without putting markup in the editor', () => {
  const result = joinDrafts([encodeReply([mobile], 'First'), encodeReply([desktop], 'Second')]);
  expect(decodeReply(result)).toEqual({ chips: [mobile, desktop], text: 'First\nSecond' });
});

it('keeps recalled quotes separately reviewable and treats noncanonical diff tags as prose', () => {
  const quote = {
    ref: 'diff:1',
    source: 'diff:1',
    title: 'new & improved.ts · L1',
    body: 'Why </comment>?',
    diff: {
      conversationId: 'conversation',
      historyId: 'root',
      from: 1,
      to: 2,
      revision: { through: 2, digest: 'abcdef' },
      repoId: 'repo',
      repoLabel: 'Client',
      fileKey: 'key',
      oldPath: 'original.ts',
      path: 'new & improved.ts',
      patch: '@@ +1,1 @@\n+const value = "</patch>";',
    },
  };
  const message = encodeReply([quote], 'Check this');
  const combined = decodeReply(joinDrafts([message, encodeReply([desktop, quote], '')]));
  expect(combined.chips).toMatchObject([quote, desktop, { diff: quote.diff, body: quote.body }]);
  expect(combined.chips[2].source).not.toBe(quote.source);
  const malformed = message.replace('&lt;/patch&gt;', '</patch>');
  expect(decodeReply(malformed)).toEqual({ chips: [], text: malformed });
});

it('leaves examples and incomplete or malformed tags visible as prose', () => {
  const wire = encodeReply([desktop], 'Hello');
  for (const text of [`Example:\n${wire}`, wire.slice(0, -10), wire.replace('Search', '<b>Search</b>'), wire.replace('desktop', 'bad id')]) {
    expect(decodeReply(text)).toEqual({ chips: [], text });
  }
});
