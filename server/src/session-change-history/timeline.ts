import { createHash } from 'node:crypto';
import type { ChangeHistoryData, GetChangeHistoryCommand, GetChangeHistoryResponseData } from '../../../shared/dist/index.js';
import type { ChangeHistory } from './log.js';
import type { ChangeHistoryReview } from './review.js';
import { ChangeTranscriptReader } from './transcript.js';
import type { TranscriptSource } from './transcript.js';

export async function readTimeline(
  review: ChangeHistoryReview,
  history: ChangeHistory,
  source: TranscriptSource,
  { known, initialComparison }: Pick<GetChangeHistoryCommand, 'known' | 'initialComparison'>,
): Promise<GetChangeHistoryResponseData> {
  const transcripts = new ChangeTranscriptReader(history, source);
  const [projected, anchors] = await Promise.all([review.project(history, initialComparison), Promise.all(history.points.map(({ id }) => transcripts.anchor(id)))]);
  const points = projected.history.points.map((point, index) => ({ ...point, anchor: anchors[index] }));
  const timeline: ChangeHistoryData = { ...projected.history, points };
  const hash = createHash('sha256').update(JSON.stringify([history.rootSessionId, history.id, history.scope]));
  let prefixLength = 0;
  let through = timeline.baselineId;
  for (const [index, point] of points.entries()) {
    through = point.id;
    // Equal counts do not imply equal files. Bind cached comparisons to the recorded trees and omitted-file metadata too.
    const repositories = history.scope.map(({ id }) => [history.points[index].observations[id], point.availability[id], point.deltas[id]]);
    hash.update(JSON.stringify([point.id, point.timestamp, point.anchor, repositories]));
    if (known?.through === point.id && known.digest === hash.copy().digest('hex')) {
      prefixLength = index + 1;
    }
  }
  const revision = { through, digest: hash.digest('hex') };
  if (prefixLength) {
    return { appendedPoints: points.slice(prefixLength), revision };
  }
  if (projected.comparison) {
    return { history: timeline, comparison: projected.comparison, revision };
  }
  return { history: timeline, revision };
}
