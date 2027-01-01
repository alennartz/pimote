import { describe, expect, it } from 'vitest';
import { HubActivity } from './hub-activity.js';

describe('HubActivity', () => {
  it('combines busy paths from managed conversations and external Pi processes', async () => {
    const activity = new HubActivity({
      closeIdlePiConversationsAt: async (paths) => paths.filter((path) => path === '/work/platform/api'),
      closeIdleExternalConversationsAt: async (paths) => paths.filter((path) => path === '/work/platform/web'),
      externalPiWorkingDirectories: async () => ['/work/platform/docs/src', '/work/platform/api/src', '/work/platform-other'],
    });

    await expect(activity.closeIdleConversationsAt(['/work/platform', '/work/platform/api', '/work/platform/web', '/work/platform/docs', '/work/other'])).resolves.toEqual([
      '/work/platform',
      '/work/platform/api',
      '/work/platform/web',
      '/work/platform/docs',
    ]);
  });

  it('does not confuse a sibling path with a descendant', async () => {
    const activity = new HubActivity({
      closeIdlePiConversationsAt: async () => [],
      closeIdleExternalConversationsAt: async () => [],
      externalPiWorkingDirectories: async () => ['/work/platform-other'],
    });

    await expect(activity.closeIdleConversationsAt(['/work/platform'])).resolves.toEqual([]);
  });

  it.each(['closeIdlePiConversationsAt', 'closeIdleExternalConversationsAt', 'externalPiWorkingDirectories'] as const)('fails closed when %s fails', async (source) => {
    const activity = new HubActivity({
      closeIdlePiConversationsAt: async () => [],
      closeIdleExternalConversationsAt: async () => [],
      externalPiWorkingDirectories: async () => [],
      [source]: async () => {
        throw new Error('activity unavailable');
      },
    });

    await expect(activity.closeIdleConversationsAt(['/work/platform'])).rejects.toThrow('activity unavailable');
  });
});
