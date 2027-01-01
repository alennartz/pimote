import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatKickoff } from '../../shared/dist/index.js';
import { ExternalChatKickoff } from './external-chat-kickoff.js';

type Options = ConstructorParameters<typeof ExternalChatKickoff>[0];

function fixture({ ready = () => true, admit = (action) => action(), launch }: Partial<Omit<Options, 'changed'>> = {}) {
  const launches: Array<string> = [];
  const snapshots: Array<ChatKickoff | undefined> = [];
  const kickoff = new ExternalChatKickoff({
    ready,
    admit,
    async launch(starterId) {
      launches.push(starterId);
      await launch?.(starterId);
    },
    changed: () => snapshots.push(kickoff.snapshot()),
  });
  return { kickoff, launches, snapshots };
}

function blockedAdmission() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    async admit(action: () => Promise<void>) {
      entered.resolve();
      await released.promise;
      await action();
    },
  };
}

async function reachDeadline(kickoff: ExternalChatKickoff): Promise<void> {
  await vi.advanceTimersByTimeAsync(kickoff.snapshot()!.deadlineMs - Date.now());
}

describe('external chat kickoff', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 30_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds the kickoff through expiry and resumes with time from a later contribution', async () => {
    const admission = blockedAdmission();
    const { kickoff, launches, snapshots } = fixture(admission);
    const startedAtMs = Date.now();
    kickoff.start('starter', 'Begin now', startedAtMs);
    expect(kickoff.snapshot()).toMatchObject({ held: false, startedAtMs });
    expect(kickoff.snapshot()!.deadlineMs).toBeGreaterThan(startedAtMs);
    await reachDeadline(kickoff);
    await admission.entered;
    kickoff.hold(true);
    admission.release();
    await vi.advanceTimersByTimeAsync(5000);
    expect(launches).toEqual([]);

    kickoff.contribute('extra context');
    expect(kickoff.snapshot()?.held).toBe(true);
    kickoff.hold(false);
    await vi.advanceTimersByTimeAsync(kickoff.snapshot()!.deadlineMs - Date.now() - 1);
    expect(launches).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(launches).toEqual(['starter']);
    expect(kickoff.starterId).toBeUndefined();
    expect(snapshots.at(-1)).toBeUndefined();
  });

  it('restores a held kickoff at zero and rechecks attachment before Run now', async () => {
    const admission = blockedAdmission();
    const { kickoff, launches } = fixture(admission);
    const now = Date.now();
    kickoff.restore('saved', now - 5000);
    expect(kickoff.snapshot()).toMatchObject({ held: true, startedAtMs: now - 5000, deadlineMs: now });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(launches).toEqual([]);

    let attached = true;
    const request = kickoff.runNow(() => {
      if (!attached) {
        throw new Error('Open the conversation first');
      }
    });
    const denied = expect(request).rejects.toThrow('Open the conversation first');
    await admission.entered;
    attached = false;
    admission.release();
    await denied;
    expect(launches).toEqual([]);
    expect(kickoff.snapshot()?.held).toBe(true);

    await kickoff.runNow(() => {});
    expect(launches).toEqual(['saved']);
    expect(kickoff.snapshot()).toBeUndefined();
  });

  it('discards a due automatic admission when a contribution changes its plan', async () => {
    const admission = blockedAdmission();
    const { kickoff, launches } = fixture(admission);
    kickoff.start('starter', 'Begin', Date.now());
    await reachDeadline(kickoff);
    await admission.entered;
    kickoff.contribute('Wait for more context');
    admission.release();
    await vi.advanceTimersByTimeAsync(kickoff.snapshot()!.deadlineMs - Date.now() - 1);
    expect(launches).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(launches).toEqual(['starter']);
  });

  it('does not run or publish a due kickoff after the conversation closes during admission', async () => {
    const admission = blockedAdmission();
    const { kickoff, launches, snapshots } = fixture(admission);
    kickoff.start('starter', 'Begin', Date.now());
    await reachDeadline(kickoff);
    await admission.entered;
    const last = snapshots.at(-1);
    kickoff.close();
    admission.release();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(launches).toEqual([]);
    expect(snapshots.at(-1)).toBe(last);
    expect(kickoff.snapshot()).toBeUndefined();
  });

  it('does not retry a failed launch until someone selects Run now', async () => {
    let unavailable = true;
    const { kickoff, launches } = fixture({
      async launch() {
        if (unavailable) {
          throw new Error('Harness unavailable');
        }
      },
    });
    kickoff.start('starter', 'Begin', Date.now());
    await reachDeadline(kickoff);
    expect(kickoff.snapshot()?.error).toBe('Harness unavailable');
    unavailable = false;
    kickoff.contribute('More context');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(launches).toEqual(['starter']);

    await kickoff.runNow(() => {});
    expect(launches).toEqual(['starter', 'starter']);
    expect(kickoff.snapshot()).toBeUndefined();
  });

  it('keeps a newly restored held plan when a previous launch finishes', async () => {
    const launched = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { kickoff, launches } = fixture({
      async launch() {
        launched.resolve();
        await release.promise;
      },
    });
    const startedAtMs = Date.now();
    kickoff.restore('starter', startedAtMs);
    const running = kickoff.runNow(() => {});
    await launched.promise;
    kickoff.restore('starter', startedAtMs);
    release.resolve();
    await running;
    expect(kickoff.starterId).toBe('starter');
    expect(kickoff.snapshot()?.held).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(launches).toEqual(['starter']);
  });
});
