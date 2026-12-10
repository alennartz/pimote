<script lang="ts">
  import { GitBranch } from '@lucide/svelte';
  import { resolve } from '$app/paths';
  import { untrack } from 'svelte';
  import type { ChangeHistoryBranchPreview, GetChangeHistoryPreviewResponseData, PimoteEvent } from '@pimote/shared';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { reviewHref } from './route.js';

  interface Props {
    sessionId: string;
    childSessionId?: string;
    label: string;
  }
  let { sessionId, childSessionId, label }: Props = $props();
  let open = $state(false);
  let preview = $state.raw<ChangeHistoryBranchPreview | null>();
  let message = $state<string | null>(null);

  $effect(() => {
    const rootId = sessionId;
    const childId = childSessionId;
    preview = undefined;
    message = null;
    if (connection.status !== 'connected') return;

    let active = true;
    let pending = false;
    let invalidated = false;
    let historyId: string | undefined;
    let unsubscribe: (() => void) | undefined;

    function invalidate(event: PimoteEvent): void {
      if (event.type !== 'change_history_changed' || event.sessionId !== rootId || (historyId && event.historyId !== historyId)) return;
      invalidated = true;
      preview = undefined;
      if (open) void load();
    }

    async function load(): Promise<void> {
      if (pending || preview !== undefined) return;
      unsubscribe ??= connection.onEvent(invalidate);
      pending = true;
      do {
        invalidated = false;
        message = null;
        try {
          const result = await connection.send({ type: 'get_change_history_preview', sessionId: rootId, ...(childId === undefined ? {} : { childSessionId: childId }) });
          if (!result.success) throw new Error(result.error ?? 'Session changes are unavailable.');
          const data = result.data as GetChangeHistoryPreviewResponseData | undefined;
          if (!data || (data.preview !== null && !Array.isArray(data.preview?.repositories))) throw new Error('Session changes are unavailable.');
          if (active && !invalidated) {
            preview = data.preview;
            historyId = preview?.historyId;
          }
        } catch (error) {
          if (active && !invalidated) message = error instanceof Error ? error.message : 'Session changes are unavailable.';
        }
      } while (active && open && invalidated);
      pending = false;
    }

    $effect(() => {
      if (open) void untrack(load);
    });

    return () => {
      active = false;
      unsubscribe?.();
    };
  });
</script>

<Popover.Root {open} onOpenChange={(value) => (open = value)}>
  <Popover.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        class="branch-trigger text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50"
        aria-label={label === 'Git branch info' ? label : `Git branch info: ${label}`}
      >
        <GitBranch class="size-3.5 shrink-0" aria-hidden="true" /><span class="max-w-[8rem] truncate">{label}</span>
      </button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content class="w-72 max-w-[calc(100vw-1rem)] p-3" role="dialog" aria-label="Git branch info" align="end">
    <h2 class="text-sm font-semibold">Git branch info</h2>
    <p class="text-muted-foreground mt-1 text-xs">{label}</p>
    <h3 class="mt-3 text-xs font-semibold">Session change stats</h3>
    {#if connection.status !== 'connected'}
      <p class="text-muted-foreground mt-1 text-xs">Connect to view session changes.</p>
    {:else if message}
      <p class="text-muted-foreground mt-1 text-xs">{message}</p>
    {:else if preview === undefined}
      <p class="text-muted-foreground mt-1 text-xs">Loading session changes…</p>
    {:else if preview === null}
      <p class="text-muted-foreground mt-1 text-xs">{childSessionId ? 'No recorded history is available for this checkout.' : 'No session changes have been recorded yet.'}</p>
    {:else}
      <div class="mt-2 grid gap-2">
        {#each preview.repositories as repo (repo)}
          <div class="text-xs">
            {#if preview.repositories.length > 1 || repo.label !== '.'}<h4 class="mb-1 font-medium">{repo.label === '.' ? 'Root checkout' : repo.label}</h4>{/if}
            {#if repo.counts === null}
              <p class="text-muted-foreground">Capture unavailable.</p>
            {:else}
              <p class="text-muted-foreground">
                Added {repo.counts.addedFiles} · Modified {repo.counts.modifiedFiles} · Deleted {repo.counts.deletedFiles}{#if repo.counts.renamedFiles}
                  · Renamed {repo.counts.renamedFiles}{/if}
              </p>
              {#if repo.counts.unknownContents}<p class="text-muted-foreground mt-1">Some file contents are unknown.</p>{/if}
            {/if}
          </div>
        {/each}
      </div>
      <a
        class="text-primary mt-3 inline-block text-sm font-medium underline"
        href={resolve(reviewHref(sessionId, preview.historyId, preview.repoIds).slice(1) as `change-history/${string}/${string}`)}
        data-sveltekit-preload-data="off"
      >
        View session changes →
      </a>
    {/if}
  </Popover.Content>
</Popover.Root>

<style>
  .branch-trigger {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-width: 0;
    padding: 0.2rem 0.25rem;
    border-radius: 0.25rem;
    font-size: 0.75rem;
    outline: none;
  }
  .branch-trigger:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: 2px;
  }
  @media (max-width: 740px) {
    .branch-trigger {
      min-height: 2.75rem;
      padding-inline: 0.5rem;
      font-size: 0.875rem;
    }
  }
</style>
