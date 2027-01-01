import { isDeepStrictEqual } from 'node:util';
import type { ChangeQuoteRef, CheckChangeQuotesCommand, CheckChangeQuotesResponseData } from '../../../shared/dist/index.js';
import type { ChangeHistory, ConversationChangeRecorder } from './recorder.js';
import type { ChangeTranscriptReader } from './transcript.js';
import type { ChangeHistoryReview } from './review.js';
import { readTimeline } from './timeline.js';
import type { LinearChangeTranscriptReader } from './linear-transcript.js';

export async function checkChangeQuotes(
  recorder: ConversationChangeRecorder,
  review: ChangeHistoryReview,
  transcripts: (history: ChangeHistory) => ChangeTranscriptReader | LinearChangeTranscriptReader,
  { conversationId, quotes }: CheckChangeQuotesCommand,
): Promise<CheckChangeQuotesResponseData> {
  const verified = new Map<ChangeHistory, Array<ChangeQuoteRef>>();
  for (const historyId of new Set(quotes.map((quote) => quote.historyId))) {
    const history = await recorder.read(conversationId, historyId);
    const latest = history?.points.at(-1);
    if (!history || !latest) {
      continue;
    }
    const candidates = quotes.filter((quote) => quote.historyId === historyId && quote.to === latest.id && quote.revision.through === latest.id);
    if (!candidates.length) {
      continue;
    }
    const timeline = await readTimeline(review, history, transcripts(history), {});
    const anchor = 'history' in timeline && timeline.history.points.at(-1)?.anchor;
    if (!anchor || anchor.kind !== 'available' || anchor.branch !== 'current') {
      continue;
    }
    const unchanged: Array<ChangeQuoteRef> = [];
    for (const checkout of history.scope) {
      const selected = candidates.filter((quote) => quote.repoId === checkout.id && quote.revision.digest === timeline.revision.digest);
      if (selected.length) {
        const matches = await review.unchangedQuotes(history, checkout, selected).catch(() => []);
        unchanged.push(...matches);
      }
    }
    if (unchanged.length) {
      verified.set(history, unchanged);
    }
  }
  // A turn may have finished or a child view switched branches during the disk checks.
  const fresh = new Set<ChangeQuoteRef>();
  for (const [history, unchanged] of verified) {
    const anchor = await transcripts(history).anchor(unchanged[0].to);
    if (anchor.kind === 'available' && anchor.branch === 'current' && isDeepStrictEqual(history, await recorder.read(conversationId, history.id))) {
      for (const quote of unchanged) {
        fresh.add(quote);
      }
    }
  }
  return { stale: quotes.flatMap((quote, index) => (fresh.has(quote) ? [] : [index])) };
}
