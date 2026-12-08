<script lang="ts">
  import { GitBranch } from '@lucide/svelte';
  import { resolve } from '$app/paths';
  import type { ChangeHistoryData, ChangeHistoryRepositoryComparison, ChangeHistorySummary, ListChangeHistoriesResponseData } from '@pimote/shared';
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
  let loading = $state(false);
  let message = $state<string | null>(null);
  let repositories = $state<ReadonlyArray<ChangeHistoryRepositoryComparison>>([]);
  let history = $state<ChangeHistoryData | null>(null);
  let target = $state<{ historyId: string; repoIds?: ReadonlyArray<string> } | null>(null);
  const requests = { version: 0 };

  function checkoutLabel(id: string): string {
    const name = history?.scope.find((item) => item.id === id)?.label;
    return name === '.' ? 'Root checkout' : (name ?? id);
  }

  async function load(rootId: string, childId: string | undefined): Promise<void> {
    const version = ++requests.version;
    loading = true;
    message = null;
    repositories = [];
    history = null;
    target = null;
    try {
      const list = await connection.send({ type: 'list_change_histories', sessionId: rootId, ...(childId ? { childSessionId: childId } : {}) });
      if (version !== requests.version) return;
      if (!list.success) throw new Error(list.error ?? 'Session changes are unavailable.');
      const data = list.data as ListChangeHistoriesResponseData | undefined;
      if (!data || !Array.isArray(data.histories)) throw new Error('Session changes are unavailable.');
      const selected = childId ? data.selection : undefined;
      const summary: ChangeHistorySummary | undefined = childId
        ? selected?.kind === 'available'
          ? data.histories.find((item) => item.id === selected.historyId)
          : undefined
        : data.histories.find((item) => item.kind === 'root');
      if (!summary) {
        if (version === requests.version) message = childId ? 'No recorded history is available for this checkout.' : 'No session changes have been recorded yet.';
        return;
      }
      const repoIds = selected?.kind === 'available' ? [...selected.repoIds] : summary.checkouts.map((item) => item.id);
      const statsIds = childId && summary.kind === 'root' && repoIds.length > 1 ? summary.checkouts.filter((item) => item.label === '.').map((item) => item.id) : repoIds;
      const result = await connection.send({ type: 'get_change_history', sessionId: rootId, historyId: summary.id });
      if (version !== requests.version) return;
      if (!result.success) throw new Error(result.error ?? 'Session changes are unavailable.');
      const loaded = (result.data as { history?: ChangeHistoryData } | undefined)?.history;
      if (!loaded?.points.length) throw new Error('Session changes are unavailable.');
      const latest = loaded.points.at(-1);
      if (!latest) throw new Error('Session changes are unavailable.');
      const compared = await connection.send({
        type: 'compare_change_history',
        sessionId: rootId,
        historyId: summary.id,
        from: loaded.baselineId,
        to: latest.id,
        repoIds: statsIds,
      });
      if (version !== requests.version) return;
      if (!compared.success) throw new Error(compared.error ?? 'Session changes are unavailable.');
      const comparison = (compared.data as { comparison?: { repositories: ReadonlyArray<ChangeHistoryRepositoryComparison> } } | undefined)?.comparison;
      if (!comparison || !Array.isArray(comparison.repositories)) throw new Error('Session changes are unavailable.');
      history = loaded;
      repositories = comparison.repositories;
      target = { historyId: summary.id, repoIds: childId ? repoIds : undefined };
    } catch (error) {
      if (version === requests.version) message = error instanceof Error ? error.message : 'Session changes are unavailable.';
    } finally {
      if (version === requests.version) loading = false;
    }
  }

  $effect(() => {
    const rootId = sessionId;
    const childId = childSessionId;
    const connected = connection.status === 'connected';
    if (open && connected) void load(rootId, childId);
    else {
      requests.version += 1;
      if (open) {
        loading = false;
        repositories = [];
        target = null;
        message = 'Connect to view session changes.';
      }
    }
    return () => {
      requests.version += 1;
    };
  });

  $effect(() => {
    const rootId = sessionId;
    const childId = childSessionId;
    if (!open) return;
    return connection.onEvent((event) => {
      if (event.type === 'change_history_changed' && event.sessionId === rootId && (!target || event.historyId === target.historyId)) void load(rootId, childId);
    });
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
    {#if loading}
      <p class="text-muted-foreground mt-1 text-xs">Loading session changes…</p>
    {:else if message}
      <p class="text-muted-foreground mt-1 text-xs">{message}</p>
    {:else}
      <div class="mt-2 grid gap-2">
        {#each repositories as repo (repo.checkoutId)}
          <div class="text-xs">
            {#if repositories.length > 1 || history?.scope.find((item) => item.id === repo.checkoutId)?.label !== '.'}<h4 class="mb-1 font-medium">
                {checkoutLabel(repo.checkoutId)}
              </h4>{/if}
            {#if repo.kind === 'unavailable'}
              <p class="text-muted-foreground">Capture unavailable.</p>
            {:else}
              <p class="text-muted-foreground">
                Added {repo.summary.addedFiles} · Modified {repo.summary.modifiedFiles} · Deleted {repo.summary.deletedFiles}{#if repo.summary.renamedFiles}
                  · Renamed {repo.summary.renamedFiles}{/if}
              </p>
              {#if repo.summary.unknownContents}<p class="text-muted-foreground mt-1">Some file contents are unknown.</p>{/if}
            {/if}
          </div>
        {/each}
      </div>
      {#if target}<a
          class="text-primary mt-3 inline-block text-sm font-medium underline"
          href={resolve(reviewHref(sessionId, target.historyId, target.repoIds).slice(1) as `change-history/${string}/${string}`)}
        >
          View session changes →
        </a>{/if}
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
