const BASE_WAIT_MS = 2000;
const WORD_WAIT_MS = 250;
const MAX_WAIT_MS = 20_000;

export function contributionWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/** Start a countdown, or add time to the clock without restarting it. */
export function contributionDeadline(now: number, words: number, deadline?: number): number {
  const remaining = deadline === undefined ? BASE_WAIT_MS : Math.max(0, deadline - now);
  return now + Math.min(MAX_WAIT_MS, remaining + words * WORD_WAIT_MS);
}
