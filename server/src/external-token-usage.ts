import { isPimoteTokenTotals } from '../../shared/dist/index.js';
import type { PimoteTokenTotals } from '../../shared/dist/index.js';

function addOptional(left: number | undefined, right: number | undefined): number | undefined {
  return left === undefined || right === undefined ? undefined : left + right;
}

export function accumulateTokenUsage(previous: PimoteTokenTotals | undefined, turn: PimoteTokenTotals | undefined): PimoteTokenTotals | undefined {
  if (!turn) {
    return previous;
  }
  const next = {
    input: (previous?.input ?? 0) + turn.input,
    output: (previous?.output ?? 0) + turn.output,
    total: (previous?.total ?? 0) + turn.total,
    cacheRead: previous ? addOptional(previous.cacheRead, turn.cacheRead) : turn.cacheRead,
    cacheWrite: previous ? addOptional(previous.cacheWrite, turn.cacheWrite) : turn.cacheWrite,
    reasoning: previous ? addOptional(previous.reasoning, turn.reasoning) : turn.reasoning,
  };
  return isPimoteTokenTotals(next) ? next : previous;
}
