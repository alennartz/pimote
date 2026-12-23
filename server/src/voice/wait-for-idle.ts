import type { AgentSession } from '@earendil-works/pi-coding-agent';

export type InterruptibleSession = Pick<AgentSession, 'isIdle' | 'abort' | 'waitForIdle'>;

/** Wait for a session operation without retaining voice work after cancellation. */
export function waitUnlessCancelled(operation: Promise<void>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    // The session operation still owns its cleanup; observe any later rejection.
    void operation.catch(() => {});
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve, reject) => {
    const cancel = () => {
      signal.removeEventListener('abort', cancel);
      resolve(false);
    };
    signal.addEventListener('abort', cancel, { once: true });
    operation.then(
      () => {
        signal.removeEventListener('abort', cancel);
        resolve(!signal.aborted);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', cancel);
        reject(error);
      },
    );
  });
}

/**
 * Abort a busy session and wait for authoritative session settlement. There is
 * no teardown deadline: a slow tool must not cause a spoken request to vanish.
 * Only the owner ending/cancelling the call may discard its pending utterance.
 */
export async function ensureIdleWithImplicitAbort(session: InterruptibleSession, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return false;
  }
  if (!session.isIdle && !(await waitUnlessCancelled(session.abort(), signal))) {
    return false;
  }
  return waitUnlessCancelled(session.waitForIdle(), signal);
}
