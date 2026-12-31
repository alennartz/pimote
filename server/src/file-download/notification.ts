import type { DownloadOfferedUpdateEvent } from '../../../shared/dist/index.js';
import type { PushNotificationPayload } from '../push-notification.js';

export async function notifyDownloadOffer(
  update: DownloadOfferedUpdateEvent,
  workspacePath: string,
  conversationName: string | undefined,
  notify: (payload: PushNotificationPayload) => Promise<void>,
): Promise<void> {
  const offered = update.downloads.find((download) => download.id === update.offeredDownloadId);
  if (!offered) {
    return;
  }
  try {
    await notify({
      workspaceName: workspacePath.split('/').filter(Boolean).at(-1) ?? 'Unknown',
      workspacePath,
      conversationId: update.conversationId,
      conversationName,
      reason: 'download',
      download: { downloadId: offered.id, filename: offered.filename, sizeBytes: offered.sizeBytes },
    });
  } catch (error) {
    console.error('[Pimote] Download push notification error:', error);
  }
}
