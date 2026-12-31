import { describe, expect, it, vi } from 'vitest';
import { handleDownloadNotificationIntent } from './download-notification-intent.js';
import type { NotificationConversationPort } from './download-notification-intent.js';

function makePort(overrides: Partial<NotificationConversationPort> = {}): NotificationConversationPort & {
  switchToConversation: ReturnType<typeof vi.fn>;
  openExistingConversation: ReturnType<typeof vi.fn>;
  openDownloadInbox: ReturnType<typeof vi.fn>;
} {
  const port = {
    hasConversation: () => false,
    switchToConversation: vi.fn(),
    openExistingConversation: vi.fn(async () => true),
    openDownloadInbox: vi.fn(),
    ...overrides,
  };
  return port as unknown as NotificationConversationPort & {
    switchToConversation: ReturnType<typeof vi.fn>;
    openExistingConversation: ReturnType<typeof vi.fn>;
    openDownloadInbox: ReturnType<typeof vi.fn>;
  };
}

const intent = { conversationId: 'conversation-1', workspacePath: '/workspace/project', openDownloads: true } as const;

describe('handleDownloadNotificationIntent', () => {
  it('switches an already-open owning conversation and opens only its local inbox', async () => {
    const port = makePort({ hasConversation: (conversationId) => conversationId === 'conversation-1' });

    await handleDownloadNotificationIntent(intent, port);

    expect(port.switchToConversation).toHaveBeenCalledWith('conversation-1');
    expect(port.openExistingConversation).not.toHaveBeenCalled();
    expect(port.openDownloadInbox).toHaveBeenCalledWith('conversation-1');
  });

  it('awaits adoption before opening the downloaded conversation inbox', async () => {
    const order: Array<string> = [];
    const port = makePort({
      openExistingConversation: vi.fn(async () => {
        order.push('adopted');
        return true;
      }),
      openDownloadInbox: vi.fn(() => order.push('inbox-opened')),
    });

    await handleDownloadNotificationIntent(intent, port);

    expect(port.switchToConversation).not.toHaveBeenCalled();
    expect(port.openExistingConversation).toHaveBeenCalledWith('conversation-1', '/workspace/project');
    expect(order).toEqual(['adopted', 'inbox-opened']);
  });

  it('does not open an inbox when conversation adoption fails', async () => {
    const port = makePort({ openExistingConversation: vi.fn(async () => false) });

    await handleDownloadNotificationIntent(intent, port);

    expect(port.openDownloadInbox).not.toHaveBeenCalled();
  });

  it('does nothing when a closed conversation has no workspace path to adopt', async () => {
    const port = makePort();

    await handleDownloadNotificationIntent({ conversationId: 'conversation-1', openDownloads: true }, port);

    expect(port.switchToConversation).not.toHaveBeenCalled();
    expect(port.openExistingConversation).not.toHaveBeenCalled();
    expect(port.openDownloadInbox).not.toHaveBeenCalled();
  });
});
