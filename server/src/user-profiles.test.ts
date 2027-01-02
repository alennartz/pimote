import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NotificationStateEvent, PendingNotification } from '../../shared/dist/index.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveUserName } from '../../shared/dist/index.js';
import { UserProfiles } from './user-profiles.js';
import { agentConversationId } from './agents/id.js';
import type { ConversationRef, ViewRef } from './user-profiles.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'pimote-user-profiles-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function storePath(name = 'user-profiles.json'): string {
  return join(tempDir, name);
}

const S1: ConversationRef = { conversationId: 's1', workspacePath: '/home/user/project-a' };
const S2: ConversationRef = { conversationId: 's2', workspacePath: '/home/user/project-b' };

describe('UserProfiles — boot', () => {
  it('starts with an empty store when the profile file does not exist', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    expect(profiles.get('alice')).toEqual([]);
    expect(profiles.isFresh('alice')).toBe(true);
    expect(profiles.summaries()).toEqual([]);
  });

  it('preserves earlier custom cost cutoffs when adding a fourth threshold', async () => {
    await writeFile(storePath(), JSON.stringify({ version: 1, users: { alice: { conversations: [], costBands: [2, 4, 8] }, bob: { conversations: [], costBands: [5, 20, 50] } } }));
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    expect(profiles.costBands('alice')).toEqual([2, 4, 8, 30]);
    expect(profiles.costBands('bob')).toEqual([5, 20, 50, 150]);
  });

  it('degrades a corrupt profile file to an empty store', async () => {
    await writeFile(storePath(), '{broken json', 'utf8');
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    expect(profiles.get('alice')).toEqual([]);
    expect(profiles.isFresh('alice')).toBe(true);
    expect(profiles.summaries()).toEqual([]);
  });
});

describe('UserProfiles — notifications', () => {
  function record(profiles: UserProfiles, conversationId: string, reason: PendingNotification['reason'], itemId?: string): PendingNotification {
    return { conversationId, reason, itemId, notificationId: profiles.recordNotification({ conversationId, reason, itemId }) };
  }

  it('orders snapshots and pushes together and only acknowledges the latest idle for one holder', async ({ onTestFinished }) => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    await profiles.link('bob', S1);
    await profiles.link('carol', S2);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    onTestFinished(() => clock.mockRestore());
    const changes: Array<NotificationStateEvent> = [];
    const removals: Array<NotificationStateEvent> = [];
    profiles.onNotificationChange = (state) => changes.push(state);
    profiles.onNotificationRemoval = (state) => removals.push(state);

    const stale = profiles.notificationState('alice');
    const first = record(profiles, 's1', 'idle');
    expect(first.notificationId).toBeGreaterThan(stale.version);
    expect(changes.map((state) => state.user).sort()).toEqual(['alice', 'bob']);
    expect(changes[0].version).toBeGreaterThan(first.notificationId);
    expect(changes[1].version).toBeGreaterThan(changes[0].version);
    expect(removals).toEqual([]);
    const latest = record(profiles, 's1', 'idle');
    expect(latest.notificationId).toBeGreaterThan(changes[1].version);
    expect(changes[0].pending).toEqual([first]);
    expect(removals).toEqual(changes.slice(2));
    expect(removals[0].pending).toEqual([latest]);
    changes.length = 0;
    removals.length = 0;

    profiles.acknowledgeNotification('alice', 's1', first.notificationId);
    profiles.acknowledgeNotification('alice', 's2', latest.notificationId);
    expect(changes).toEqual([]);
    profiles.acknowledgeNotification('alice', 's1', latest.notificationId);
    expect(changes).toMatchObject([{ type: 'notification_state', user: 'alice', pending: [] }]);
    expect(profiles.notificationState('bob').pending).toEqual([latest]);
    await profiles.unlinkAll('s1', 'archive');
    expect(changes[1]).toMatchObject({ user: 'bob', pending: [] });
    expect(removals).toEqual(changes);
  });

  it('retires only the resumed conversation’s completion for all holders, including across restart', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.link('bob', S1);
    const other = record(profiles, 's2', 'idle');
    const idle = record(profiles, 's1', 'idle');
    const question = record(profiles, 's1', 'interaction', 'q');
    const download = record(profiles, 's1', 'download', 'd');
    const restarted = new UserProfiles(storePath());
    await vi.waitFor(async () => {
      await restarted.load();
      expect(restarted.notificationState('bob').pending).toEqual([idle]);
    });

    const removals: Array<NotificationStateEvent> = [];
    profiles.onNotificationRemoval = (state) => removals.push(state);
    profiles.invalidateIdle('s1');
    profiles.invalidateIdle('s1');
    expect(removals).toHaveLength(2);
    expect(removals.find(({ user }) => user === 'alice')?.pending).toEqual([other, question, download]);
    expect(removals.find(({ user }) => user === 'bob')?.pending).toEqual([question, download]);
    await vi.waitFor(async () => {
      await restarted.load();
      expect(restarted.notificationState('alice').pending).toEqual([other]);
      expect(restarted.notificationState('bob').pending).toEqual([]);
    });
  });

  it('resolves live items by conversation, reason and item for all holders, not by idle acknowledgement', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    await profiles.link('bob', S1);
    await profiles.link('alice', S2);
    const question = record(profiles, 's1', 'interaction', 'one');
    record(profiles, 's1', 'download', 'one');
    const download = record(profiles, 's1', 'download', 'one');
    record(profiles, 's1', 'download', 'two');
    const other = record(profiles, 's2', 'interaction', 'one');
    const changed = vi.fn();
    const removed = vi.fn();
    profiles.onNotificationChange = changed;
    profiles.onNotificationRemoval = removed;
    profiles.acknowledgeNotification('alice', 's1', question.notificationId);
    expect(changed).not.toHaveBeenCalled();
    profiles.retainDownloads('s1', new Set(['one']));
    expect(profiles.notificationState('bob').pending).toEqual([question, download]);
    profiles.resolveInteraction('s1', 'one');
    expect(profiles.notificationState('bob').pending).toEqual([download]);
    expect(profiles.notificationState('alice').pending).toEqual([download, other]);
    expect(changed).toHaveBeenCalledTimes(4);
    await profiles.unlink('alice', 's1');
    expect(profiles.notificationState('alice').pending).toEqual([other]);
    await profiles.gc(new Set(['s1']));
    expect(profiles.notificationState('alice').pending).toEqual([]);
    expect(profiles.notificationState('bob').pending).toEqual([download]);
    expect(removed.mock.calls).toEqual(changed.mock.calls);
  });

  it('persists only idle notifications and their acknowledgement across restarts', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    record(profiles, 's1', 'interaction', 'question-id');
    record(profiles, 's1', 'download', 'download-id');
    const idle = record(profiles, 's1', 'idle');
    const reloaded = new UserProfiles(storePath());
    await vi.waitFor(async () => {
      await reloaded.load();
      expect(reloaded.notificationState('alice').pending).toEqual([idle]);
    });
    expect(await readFile(storePath(), 'utf8')).not.toMatch(/question-id|download-id/);
    reloaded.acknowledgeNotification('alice', 's1', idle.notificationId);
    await vi.waitFor(async () => {
      const restarted = new UserProfiles(storePath());
      await restarted.load();
      expect(restarted.get('alice')).toEqual([S1]);
      expect(restarted.notificationState('alice').pending).toEqual([]);
    });
  });
});

describe('UserProfiles — fresh semantics', () => {
  it('reports a user as fresh until its first link and never fresh again afterwards', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();

    expect(profiles.isFresh('alice')).toBe(true);
    await profiles.link('alice', S1);
    expect(profiles.isFresh('alice')).toBe(false);

    await profiles.unlink('alice', 's1');
    expect(profiles.isFresh('alice')).toBe(false);

    const reloaded = new UserProfiles(path);
    await reloaded.load();
    expect(reloaded.isFresh('alice')).toBe(false);
  });
});

describe('UserProfiles — link', () => {
  it('adds a conversation to a user profile', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    expect(await profiles.link('alice', S1)).toBe(true);
    expect(profiles.get('alice')).toEqual([S1]);
  });

  it('re-links a held conversation without duplicating it or reporting a change', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    expect(await profiles.link('alice', { ...S1 })).toBe(false);
    expect(profiles.get('alice')).toEqual([S1]);
  });

  it('re-links a held conversation under a new workspace instead of duplicating it', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    const moved: ConversationRef = { conversationId: 's1', workspacePath: '/home/user/project-moved' };
    expect(await profiles.link('alice', moved)).toBe(true);
    expect(profiles.get('alice')).toEqual([moved]);
  });

  it('hands out snapshots so callers cannot mutate profile truth', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    profiles.get('alice').push(S2);
    expect(profiles.get('alice')).toEqual([S1]);
  });
});

describe('UserProfiles — shared scheduling', () => {
  it('shares a park with existing and future holders but never shares a lock or deferred advance', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    await profiles.link('bob', S1);
    const changed = vi.fn();
    profiles.onParkChanged = changed;
    const shared = { conversationId: 's1', park: { kind: 'manual' } } as const;
    await profiles.scheduleConversation('alice', shared);
    await profiles.scheduleConversation('bob', { ...shared, locked: true, dispatched: true });
    expect(changed).toHaveBeenCalledExactlyOnceWith('s1');
    expect(profiles.schedule('alice')).toEqual([shared]);
    await profiles.unlink('alice', 's1');
    expect(profiles.schedule('alice')).toEqual([]);

    const restarted = new UserProfiles(storePath());
    await restarted.load();
    await restarted.link('carol', S1);
    expect(restarted.schedule('carol')).toEqual([shared]);
    expect(restarted.schedule('bob')).toEqual([{ ...shared, locked: true, dispatched: true }]);
    restarted.onParkChanged = changed;
    expect(await restarted.messageSent('carol', 's1')).toBe(true);
    expect(await restarted.messageSent('carol', 's1')).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
    await restarted.load();
    expect(restarted.schedule('bob')).toEqual([{ conversationId: 's1', locked: true, dispatched: true }]);
    expect(restarted.schedule('carol')).toEqual([]);
  });

  it('retains closed items and consumes each mixed dependency even with no holders', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.scheduleConversation('alice', { conversationId: 's1', park: { kind: 'mixed', conversationIds: ['s2'], taskIds: ['task'] } });
    const archive = vi.fn();
    profiles.onArchive = archive;
    await profiles.unlinkAll('s1', 'close');
    await profiles.unlinkAll('s2', 'close');
    expect(archive).not.toHaveBeenCalled();
    await profiles.load();
    expect(profiles.dependencyIds()).toEqual(new Set(['s1', 's2']));
    await profiles.gc(new Set(['s1', 's2']));
    await profiles.unlinkAll('s2', 'archive');
    expect(archive).toHaveBeenCalledExactlyOnceWith(new Set(['s2']));
    await profiles.load();
    await profiles.link('bob', S1);
    expect(profiles.schedule('bob')).toEqual([{ conversationId: 's1', park: { kind: 'tasks', taskIds: ['task'] } }]);
    await profiles.unlink('bob', 's1');
    await profiles.releaseParks(new Set());
    await profiles.load();
    await profiles.releaseParks(new Set(['task']));
    await profiles.link('bob', S1);
    expect(profiles.schedule('bob')).toEqual([]);
  });

  it('releases work depending on a closed conversation when its containing task is archived', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.scheduleConversation('alice', { conversationId: 's1', park: { kind: 'conversations', conversationIds: ['s2'] } });
    await profiles.unlink('alice', 's2');
    await profiles.archiveTaskConversations(new Set(['s2']));
    await profiles.load();
    expect(profiles.schedule('alice')).toEqual([]);
    expect(profiles.get('alice')).toEqual([S1]);
  });

  it('removes archived and deleted targets and releases dependencies for every remaining holder', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    await profiles.link('bob', S1);
    await profiles.link('alice', S2);
    await profiles.scheduleConversation('alice', { conversationId: 's1', park: { kind: 'conversations', conversationIds: ['s2'] } });
    await profiles.scheduleConversation('alice', { conversationId: 's2', park: { kind: 'manual' } });
    await profiles.unlink('alice', 's2');
    expect((await profiles.unlinkAll('s2', 'delete')).sort()).toEqual(['alice', 'bob']);
    await profiles.load();
    await profiles.link('alice', S2);
    expect(profiles.schedule('alice')).toEqual([]);
    expect(profiles.schedule('bob')).toEqual([]);
  });

  it('migrates conflicting legacy parks by prompt then username and consumes only the winning prompt once', async () => {
    const users = {
      zoe: {
        conversations: [S1, S2],
        schedule: [
          { conversationId: 's1', park: { kind: 'tasks', taskIds: ['task'] }, locked: true, dispatched: true },
          { conversationId: 's2', park: { kind: 'conversations', conversationIds: ['s1'] }, followUp: 'Later' },
        ],
        attention: { s1: { mentioned: true, since: 100 } },
      },
      bob: { conversations: [S2], schedule: [{ conversationId: 's2', park: { kind: 'conversations', conversationIds: ['s1'] }, followUp: 'Review' }] },
      alice: { conversations: [S1, S2], schedule: [S1, S2].map(({ conversationId }) => ({ conversationId, park: { kind: 'manual' } })) },
    };
    await writeFile(storePath(), JSON.stringify({ version: 1, users }));
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    const persisted = await readFile(storePath(), 'utf8');
    expect(persisted).not.toContain('attention');
    expect(persisted).not.toContain('Later');
    await profiles.load();
    const source = { conversationId: 's1', park: { kind: 'manual' } };
    const target = { conversationId: 's2', park: { kind: 'conversations', conversationIds: ['s1'] } };
    expect(profiles.schedule('alice')).toEqual([source, target]);
    expect(profiles.schedule('zoe')).toEqual([{ ...source, locked: true, dispatched: true }, target]);
    expect(profiles.schedule('bob')).toEqual([{ ...target, followUp: 'Review' }]);
    const start = vi.fn();
    profiles.onFollowUp = start;
    await Promise.all([profiles.unlinkAll('s1', 'archive'), profiles.unlinkAll('s1', 'archive')]);
    await profiles.load();
    await profiles.unlinkAll('s1', 'archive');
    expect(start).toHaveBeenCalledExactlyOnceWith('bob', S2, 'Review');
    expect(profiles.schedule('alice')).toEqual([]);
    expect(profiles.schedule('bob')).toEqual([]);
  });

  it('starts a fileless draft when boot discovers an archived source before the runtime is ready', async () => {
    const profiles = new UserProfiles(storePath());
    const draft = { conversationId: 'draft', workspacePath: S1.workspacePath };
    await profiles.link('alice', S1);
    await profiles.linkFollowUp('alice', draft, 's1', 'Review');
    await profiles.link('bob', draft);
    await profiles.scheduleConversation('bob', { ...profiles.schedule('bob')[0], locked: true });
    await profiles.load();
    await profiles.gc(new Set(['s1']), new Set(['s1']));
    const start = vi.fn();
    profiles.onFollowUp = start;
    await profiles.unlinkAll('s1', 'archive');
    expect(start).toHaveBeenCalledExactlyOnceWith('alice', draft, 'Review');
    expect(profiles.hasFollowUp('draft')).toBe(false);
    expect(profiles.schedule('bob')).toMatchObject([{ conversationId: 'draft', locked: true }]);
  });

  it('only cancels a private follow-up after another holder’s unpark commits', async () => {
    const profiles = new UserProfiles(storePath());
    const draft = { conversationId: 'draft', workspacePath: S1.workspacePath };
    await profiles.link('alice', S1);
    await profiles.linkFollowUp('alice', draft, 's1', 'Review');
    await profiles.link('bob', draft);
    const changed = vi.fn();
    profiles.onParkChanged = changed;
    const unpark = () => profiles.scheduleConversation('bob', { conversationId: draft.conversationId, park: undefined });
    await rm(storePath());
    await mkdir(storePath());
    await expect(unpark()).rejects.toThrow();
    expect(changed).not.toHaveBeenCalled();
    expect(profiles.schedule('alice')[0].followUp).toBe('Review');
    expect(profiles.schedule('bob')[0].park).toEqual({ kind: 'conversations', conversationIds: ['s1'] });
    await rm(storePath(), { recursive: true });
    await unpark();
    expect(changed).toHaveBeenCalledExactlyOnceWith('draft');
    await profiles.load();
    const start = vi.fn();
    profiles.onFollowUp = start;
    await profiles.unlinkAll('s1', 'archive');
    expect(start).not.toHaveBeenCalled();
    expect(profiles.hasFollowUp('draft')).toBe(false);
  });
});

describe('UserProfiles — unlink', () => {
  it('removes one conversation from one user and keeps their other conversations', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    expect(await profiles.unlink('alice', 's1')).toBe(true);
    expect(profiles.get('alice')).toEqual([S2]);
  });

  it('reports no change when the user does not hold the conversation', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    expect(await profiles.unlink('alice', 's2')).toBe(false);
    expect(await profiles.unlink('nobody', 's1')).toBe(false);
    expect(profiles.get('alice')).toEqual([S1]);
  });

  it("leaves another user's link to the same conversation in place", async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    await profiles.link('bob', S1);
    await profiles.unlink('alice', 's1');

    expect(profiles.get('alice')).toEqual([]);
    expect(profiles.get('bob')).toEqual([S1]);
  });
});

describe('UserProfiles — unlinkAll', () => {
  it('removes a conversation from every user holding it and names the affected users', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.link('bob', S1);
    await profiles.link('carol', S2);

    const affected = await profiles.unlinkAll('s1');
    expect(affected).toHaveLength(2);
    expect(affected).toContain('alice');
    expect(affected).toContain('bob');

    expect(profiles.get('alice')).toEqual([S2]);
    expect(profiles.get('bob')).toEqual([]);
    expect(profiles.get('carol')).toEqual([S2]);
  });

  it('names no users when nobody holds the conversation', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    expect(await profiles.unlinkAll('s9')).toEqual([]);
  });
});

describe('UserProfiles — emptiness', () => {
  it('keeps a user profile listed after its last conversation is unlinked', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();

    await profiles.link('alice', S1);
    await profiles.unlink('alice', 's1');

    expect(profiles.summaries()).toEqual([{ name: 'alice', conversationCount: 0 }]);

    const reloaded = new UserProfiles(path);
    await reloaded.load();
    expect(reloaded.summaries()).toEqual([{ name: 'alice', conversationCount: 0 }]);
    expect(reloaded.isFresh('alice')).toBe(false);
  });
});

describe('UserProfiles — gc', () => {
  it('prunes entries naming conversations outside the valid set', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.link('bob', S1);

    await profiles.gc(new Set(['s1']));

    expect(profiles.get('alice')).toEqual([S1]);
    expect(profiles.get('bob')).toEqual([S1]);
  });

  it('retires old Pi links at a pinned Agent without deleting the disk inventory or the pin', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();
    const agent = { conversationId: agentConversationId(S1.workspacePath), workspacePath: S1.workspacePath };
    await profiles.link('alice', agent);
    await profiles.link('alice', S1);
    await profiles.select('alice', S1.conversationId);
    const records = new Set([S1.conversationId, agent.conversationId]);
    await profiles.gc(records);
    expect(records.has(S1.conversationId)).toBe(true);
    await profiles.load();
    expect(profiles.get('alice')).toEqual([agent]);
  });

  it('keeps the user key when gc empties their conversation list', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('alice', S1);
    await profiles.gc(new Set<string>());

    expect(profiles.get('alice')).toEqual([]);
    expect(profiles.isFresh('alice')).toBe(false);
    expect(profiles.summaries()).toEqual([{ name: 'alice', conversationCount: 0 }]);
  });

  it('prunes orphaned participation entries in gc and unlinkAll', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();

    await profiles.link('alice', S1);
    await profiles.recordParticipation('alice', 's1', 'e1');
    await profiles.recordParticipation('alice', 'orphan', 'e2');

    await profiles.gc(new Set(['s1']));
    expect(profiles.participationAnchor('alice', 's1')).toBe('e1');
    expect(profiles.participationAnchor('alice', 'orphan')).toBeNull();

    await profiles.unlinkAll('s1');
    expect(profiles.participationAnchor('alice', 's1')).toBeNull();

    const reloaded = new UserProfiles(path);
    await reloaded.load();
    expect(reloaded.participationAnchor('alice', 's1')).toBeNull();
    expect(reloaded.participationAnchor('alice', 'orphan')).toBeNull();
  });

  it('coalesces concurrent mutations cleanly onto disk', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();

    await Promise.all([
      profiles.link('alice', { conversationId: 's1', workspacePath: '/a' }),
      profiles.link('alice', { conversationId: 's2', workspacePath: '/b' }),
      profiles.link('alice', { conversationId: 's3', workspacePath: '/c' }),
      profiles.link('bob', { conversationId: 's4', workspacePath: '/d' }),
    ]);

    const reloaded = new UserProfiles(path);
    await reloaded.load();
    expect(reloaded.get('alice').map((s) => s.conversationId)).toEqual(['s1', 's2', 's3']);
    expect(reloaded.get('bob').map((s) => s.conversationId)).toEqual(['s4']);
  });
});

describe('UserProfiles — persistence', () => {
  it('survives a reload from disk', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('bob', S2);

    const reloaded = new UserProfiles(path);
    await reloaded.load();

    expect(reloaded.get('alice')).toEqual([S1]);
    expect(reloaded.get('bob')).toEqual([S2]);
    expect(reloaded.isFresh('alice')).toBe(false);
    expect(reloaded.isFresh('bob')).toBe(false);
  });

  it('preserves open conversations from profiles saved before the workspace rename', async () => {
    const path = storePath();
    await writeFile(path, JSON.stringify({ version: 1, users: { alice: { conversations: [{ conversationId: S1.conversationId, folderPath: S1.workspacePath }] } } }));
    const profiles = new UserProfiles(path);
    await profiles.load();
    expect(profiles.get('alice')).toEqual([S1]);
    await profiles.link('alice', S2);
    const reloaded = new UserProfiles(path);
    await reloaded.load();
    expect(reloaded.get('alice')).toEqual([S1, S2]);
  });

  it('round-trips a persisted document written in the storage shape', async () => {
    const path = storePath();
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        users: {
          alice: { conversations: [{ conversationId: 's1', workspacePath: '/home/user/project-a' }] },
        },
      }),
      'utf8',
    );

    const profiles = new UserProfiles(path);
    await profiles.load();

    expect(profiles.get('alice')).toEqual([S1]);
    expect(profiles.isFresh('alice')).toBe(false);

    await profiles.link('alice', S2);
    const raw = JSON.parse(await readFile(path, 'utf8'));
    expect(raw.users.alice.conversations).toHaveLength(2);
  });

  it('keys profiles by arbitrary user names without encoding them', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();
    const name = 'alice/ops (dev) é';

    await profiles.link(name, S1);

    const reloaded = new UserProfiles(path);
    await reloaded.load();
    expect(reloaded.get(name)).toEqual([S1]);
    expect(reloaded.summaries()).toEqual([{ name, conversationCount: 1 }]);
  });

  it('keys profiles by names colliding with Object prototype members', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();

    for (const name of ['constructor', 'toString', '__proto__']) {
      expect(await profiles.link(name, S1)).toBe(true);
      expect(profiles.get(name)).toEqual([S1]);
      expect(profiles.isFresh(name)).toBe(false);
    }
    expect(profiles.get('alice')).toEqual([]);
    expect(profiles.isFresh('alice')).toBe(true);

    const reloaded = new UserProfiles(path);
    await reloaded.load();
    for (const name of ['constructor', 'toString', '__proto__']) {
      expect(reloaded.get(name)).toEqual([S1]);
      expect(reloaded.isFresh(name)).toBe(false);
    }
  });
});

describe('UserProfiles — summaries', () => {
  it('lists every profile alphabetically with its conversation count', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    await profiles.link('carol', S1);
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.link('bob', S1);
    await profiles.unlink('bob', 's1');

    expect(profiles.summaries()).toEqual([
      { name: 'alice', conversationCount: 2 },
      { name: 'bob', conversationCount: 0 },
      { name: 'carol', conversationCount: 1 },
    ]);
  });
});

describe('UserProfiles — order', () => {
  it('orders conversations as they were linked and appends a new one at the end', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);

    expect(profiles.order('alice')).toEqual(['s1', 's2']);

    await profiles.link('alice', { conversationId: 's3', workspacePath: '/home/user/project-c' });
    expect(profiles.order('alice')).toEqual(['s1', 's2', 's3']);
  });

  it('seeds the order from the stored set for a document written before order existed', async () => {
    const path = storePath();
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        users: {
          alice: {
            conversations: [
              { conversationId: 's2', workspacePath: '/home/user/project-b' },
              { conversationId: 's1', workspacePath: '/home/user/project-a' },
            ],
          },
        },
      }),
      'utf8',
    );

    const profiles = new UserProfiles(path);
    await profiles.load();

    expect(profiles.order('alice')).toEqual(['s2', 's1']);
    expect(profiles.selection('alice')).toBeNull();
    expect(profiles.orderVersion('alice')).toBe(0);
  });

  it('stores a pushed whole order and bumps the version', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);

    expect(await profiles.reorder('alice', ['s2', 's1'], 0)).toEqual({ accepted: true, version: 1 });
    expect(profiles.order('alice')).toEqual(['s2', 's1']);
    expect(profiles.orderVersion('alice')).toBe(1);
  });

  it('refuses a write computed against a superseded order and keeps the stored one', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.reorder('alice', ['s2', 's1'], 0);

    expect(await profiles.reorder('alice', ['s1', 's2'], 0)).toEqual({ accepted: false, version: 1 });
    expect(profiles.order('alice')).toEqual(['s2', 's1']);
  });

  it('never changes the open set: unknown ids drop and omitted members append', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);

    await profiles.reorder('alice', ['ghost', 's2'], 0);

    expect(profiles.order('alice')).toEqual(['s2', 's1']);
    expect(profiles.get('alice').map((ref) => ref.conversationId)).toEqual(['s1', 's2']);
  });

  it('prunes the order when a conversation leaves every profile', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);

    expect(await profiles.unlinkAll('s1')).toEqual(['alice']);
    expect(profiles.order('alice')).toEqual(['s2']);
  });

  it('prunes the order when gc drops a conversation that no longer exists', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);

    await profiles.gc(new Set(['s2']));
    expect(profiles.order('alice')).toEqual(['s2']);
  });

  it('survives a reload', async () => {
    const path = storePath();
    const profiles = new UserProfiles(path);
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.reorder('alice', ['s2', 's1'], 0);

    const reloaded = new UserProfiles(path);
    await reloaded.load();
    expect(reloaded.order('alice')).toEqual(['s2', 's1']);
    expect(reloaded.orderVersion('alice')).toBe(1);
  });
});

describe('UserProfiles — selection', () => {
  it('selects a conversation the user holds and reports the change once', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);

    expect(await profiles.select('alice', 's2')).toBe(true);
    expect(profiles.selection('alice')).toBe('s2');
    expect(await profiles.select('alice', 's2')).toBe(false);
  });

  it('refuses a conversation outside the user set', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);

    expect(await profiles.select('alice', 's2')).toBe(false);
    expect(profiles.selection('alice')).toBeNull();
  });

  it('clears the selection when the selected conversation leaves the set', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.select('alice', 's2');

    await profiles.unlinkAll('s2');
    expect(profiles.selection('alice')).toBeNull();
  });

  it('clears the selection when gc drops the selected conversation', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.select('alice', 's1');

    await profiles.gc(new Set<string>());
    expect(profiles.selection('alice')).toBeNull();
  });

  it('never serves a selection that a hand-edited document left stale', async () => {
    const path = storePath();
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        users: {
          alice: {
            conversations: [{ conversationId: 's1', workspacePath: '/home/user/project-a' }],
            order: ['ghost', 's1'],
            selectedConversationId: 'ghost',
            orderVersion: 4,
          },
        },
      }),
      'utf8',
    );

    const profiles = new UserProfiles(path);
    await profiles.load();
    expect(profiles.order('alice')).toEqual(['s1']);
    expect(profiles.selection('alice')).toBeNull();
  });
});

describe('UserProfiles — persistence failures', () => {
  it('keeps unlinkAll tolerating a failed write while gc aborts the boot sweep', async () => {
    // A file where the store's directory belongs makes every write fail.
    const blocker = join(tempDir, 'blocker');
    await writeFile(blocker, 'not a directory', 'utf8');
    const profiles = new UserProfiles(join(blocker, 'profiles.json'));
    await profiles.load();

    await profiles.link('alice', S1);

    // Runtime mutators keep the mutation applied and report it; the throw
    // must not abort a caller mid-sweep (shared rekey, archive, delete).
    expect(await profiles.unlinkAll('s1')).toEqual(['alice']);
    expect(profiles.get('alice')).toEqual([]);

    // The boot sweep may still abort coherently on the same failure.
    await profiles.link('alice', S1);
    await expect(profiles.gc(new Set<string>())).rejects.toThrow();
  });
});

describe('UserProfiles — open child views', () => {
  const VIEW: ViewRef = { conversationId: 'child-1', rootConversationId: 's1', path: ['worker'], workspacePath: '/home/user/project-a' };

  it('links a view once per root-relative path and reloads it from disk', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();

    expect(await profiles.linkView('alice', VIEW)).toBe(true);
    expect(await profiles.linkView('alice', VIEW)).toBe(false);
    expect(await profiles.linkView('alice', { ...VIEW, conversationId: 'child-2' })).toBe(true);
    expect(profiles.views('alice')).toEqual([{ ...VIEW, conversationId: 'child-2' }]);

    const reloaded = new UserProfiles(storePath());
    await reloaded.load();
    expect(reloaded.views('alice')).toEqual([{ ...VIEW, conversationId: 'child-2' }]);
  });

  it('keeps chip order and selection root-only', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.linkView('alice', VIEW);

    expect(profiles.order('alice')).toEqual(['s1', 's2']);
    await profiles.select('alice', VIEW.conversationId);
    expect(profiles.selection('alice')).toBeNull();
    await profiles.reorder('alice', [VIEW.conversationId], profiles.orderVersion('alice'));
    expect(profiles.order('alice')).toEqual(['s1', 's2']);
  });

  it('drops one view by path and keeps its siblings', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.linkView('alice', VIEW);
    await profiles.linkView('alice', { ...VIEW, path: ['worker', 'scout'], conversationId: 'child-2' });

    expect(await profiles.unlinkView('alice', 's1', ['worker'])).toBe(true);
    expect(await profiles.unlinkView('alice', 's1', ['worker'])).toBe(false);
    expect(profiles.views('alice').map((view) => view.path)).toEqual([['worker', 'scout']]);
  });

  it('removes only the departing user’s views under that root, even without a root link', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    const other = { ...VIEW, rootConversationId: 's2', conversationId: 'child-2' };
    await profiles.linkView('alice', VIEW);
    await profiles.linkView('alice', other);
    await profiles.linkView('bob', VIEW);

    expect(await profiles.unlink('alice', 's1')).toBe(true);
    expect(profiles.views('alice')).toEqual([other]);
    expect(profiles.views('bob')).toEqual([VIEW]);
    expect(await profiles.unlinkAll('s1')).toEqual(['bob']);
    expect(profiles.views('bob')).toEqual([]);
  });

  it('drops a root’s views when the root leaves every profile', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.linkView('alice', VIEW);

    expect(await profiles.unlinkAll('s1')).toEqual(['alice']);
    expect(profiles.views('alice')).toEqual([]);
  });

  it('prunes views whose root the boot sweep rejected', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.link('alice', S2);
    await profiles.linkView('alice', VIEW);
    await profiles.linkView('alice', { ...VIEW, rootConversationId: 's2', conversationId: 'child-2' });

    await profiles.gc(new Set(['s2']));

    expect(profiles.get('alice').map((ref) => ref.conversationId)).toEqual(['s2']);
    expect(profiles.views('alice').map((view) => view.rootConversationId)).toEqual(['s2']);
  });

  it('drops every view at boot because a view needs a live borrowed runtime', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.load();
    await profiles.link('alice', S1);
    await profiles.linkView('alice', VIEW);

    await profiles.dropAllViews();

    expect(profiles.views('alice')).toEqual([]);
    expect(profiles.get('alice').map((ref) => ref.conversationId)).toEqual(['s1']);
  });
});

describe('resolveUserName', () => {
  it('falls back to "user" when the name is absent', () => {
    expect(resolveUserName(null)).toBe('user');
    expect(resolveUserName(undefined)).toBe('user');
  });

  it('falls back to "user" when the name is blank', () => {
    expect(resolveUserName('')).toBe('user');
    expect(resolveUserName('   ')).toBe('user');
  });

  it('trims surrounding whitespace', () => {
    expect(resolveUserName('  bob  ')).toBe('bob');
  });

  it('caps very long names', () => {
    const long = 'a'.repeat(10_000);
    const resolved = resolveUserName(long);
    expect(resolved.length).toBeGreaterThan(0);
    expect(resolved.length).toBeLessThan(long.length);
  });
});
