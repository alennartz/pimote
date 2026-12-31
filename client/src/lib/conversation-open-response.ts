import type { PimoteResponse } from '@pimote/shared';

/** The client cancelled a placeholder while its open request was still in flight. */
export function isConversationOpenCancelledResponse(response: Pick<PimoteResponse, 'success' | 'error'>): boolean {
  return response.success === false && response.error === 'conversation_open_cancelled';
}
