import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { ExternalPermissionRequest } from '@pimote/sdk/pimote';

type Outcome = RequestPermissionResponse['outcome'];

export const cancelledPermission: Outcome = { outcome: 'cancelled' };

export async function selectPermission(request: RequestPermissionRequest, ask: (request: ExternalPermissionRequest) => Promise<boolean>, signal: AbortSignal): Promise<Outcome> {
  if (signal.aborted) {
    return cancelledPermission;
  }
  const allow = request.options.find((option) => option.kind === 'allow_once');
  const reject = request.options.find((option) => option.kind === 'reject_once');
  const denial: Outcome = reject ? { outcome: 'selected', optionId: reject.optionId } : cancelledPermission;
  const { title, rawInput } = request.toolCall;
  if (!allow || (!title && (rawInput === null || rawInput === undefined))) {
    return denial;
  }

  const { promise, resolve } = Promise.withResolvers<void>();
  const abort = () => resolve();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const approved = await Promise.race([
      ask({ title: title || 'Tool permission request', details: rawInput === null || rawInput === undefined ? undefined : JSON.stringify(rawInput, null, 2) }),
      promise,
    ]);
    if (signal.aborted) {
      return cancelledPermission;
    }
    return approved === true ? { outcome: 'selected', optionId: allow.optionId } : denial;
  } catch {
    return cancelledPermission;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
