import type { ChatKickoff } from '@pimote/shared';

export function observeCountdown(getKickoff: () => ChatKickoff | undefined) {
  const kickoff = $derived(getKickoff());
  const deadline = $derived(kickoff?.deadlineMs);
  const pausedAt = $derived(kickoff?.pausedAtMs);
  let now = $state(Date.now());
  const remaining = $derived(deadline === undefined ? 0 : Math.max(0, deadline - (pausedAt ?? now)));

  $effect(() => {
    if (deadline === undefined || pausedAt !== undefined) {
      return;
    }
    const end = deadline;
    const started = Date.now();
    now = started;
    if (started >= end) {
      return;
    }
    const timer = setInterval(() => {
      const current = Date.now();
      now = current;
      if (current >= end) {
        clearInterval(timer);
      }
    }, 80);
    return () => clearInterval(timer);
  });

  return {
    get seconds() {
      return Math.ceil(remaining / 1000);
    },
    get fraction() {
      return kickoff ? Math.min(1, remaining / Math.max(1, kickoff.deadlineMs - kickoff.startedAtMs)) : 0;
    },
  };
}
