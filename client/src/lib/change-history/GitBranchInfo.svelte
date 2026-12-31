<script lang="ts">
  import { GitBranch } from '@lucide/svelte';
  import { resolve } from '$app/paths';
  import BranchPreview from './BranchPreview.svelte';
  import { watchBranchPreview } from './branch-preview.svelte.js';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { previewReviewPath } from './route.js';

  interface Props {
    conversationId: string;
    childConversationId?: string;
    label: string;
    desktop?: boolean;
    workspace?: string;
    changes?: { badge: string; summary: string };
  }
  let { conversationId, childConversationId, label, desktop = false, workspace, changes }: Props = $props();
  let open = $state(false);
  const history = watchBranchPreview(
    () => ({ conversationId, childConversationId, ...(desktop && { details: true }) }),
    () => open,
  );
  const preview = $derived(history.preview);
  const message = $derived(history.message);
  const name = $derived(label === 'Git branch info' ? label : `Git branch info: ${label}`);
  const hub = $derived((preview?.repositories.length ?? 0) > 1);
  const trigger = $derived(desktop && label === 'Git branch info' ? (hub ? `${preview?.repositories.length} repos` : 'Repos') : label);
</script>

<Popover.Root {open} onOpenChange={(value) => (open = value)}>
  <Popover.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        class:desktop
        title={changes ? `${trigger} · ${changes.summary}` : trigger}
        class="branch-trigger text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50"
        aria-label={changes ? `${name} · ${changes.summary}` : name}
      >
        <GitBranch class="size-3.5 shrink-0" aria-hidden="true" /><span class="max-w-[8rem] truncate">{trigger}</span>
        {#if changes}<span class="bg-muted text-foreground shrink-0 rounded px-1.5 text-xs tabular-nums">{changes.badge}</span>{/if}
      </button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content
    class={desktop ? 'max-w-[calc(100vw-1rem)] overflow-hidden rounded-xl p-0 shadow-xl ' + (hub ? 'w-[432px]' : 'w-80') : 'w-72 max-w-[calc(100vw-1rem)] p-3'}
    role="dialog"
    aria-label="Git branch info"
    align="end"
  >
    {#if desktop && preview}
      <BranchPreview {preview} {label} {workspace} {conversationId} />
    {:else}
      <div class:p-4={desktop}>
        <h2 class="text-sm font-semibold">Git branch info</h2>
        <p class="text-muted-foreground mt-1 text-xs">{label}</p>
        <h3 class="mt-3 text-xs font-semibold">Conversation change stats</h3>
        {#if connection.status !== 'connected'}
          <p class="text-muted-foreground mt-1 text-xs">Connect to view conversation changes.</p>
        {:else if message}
          <p class="text-muted-foreground mt-1 text-xs">{message}</p>
        {:else if preview === undefined}
          <p class="text-muted-foreground mt-1 text-xs">Loading conversation changes…</p>
        {:else if preview === null}
          <p class="text-muted-foreground mt-1 text-xs">
            {childConversationId ? 'No recorded history is available for this checkout.' : 'No conversation changes have been recorded yet.'}
          </p>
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
          <a class="text-primary mt-3 inline-block text-sm font-medium underline" href={resolve(previewReviewPath(conversationId, preview))} data-sveltekit-preload-data="off">
            View conversation changes →
          </a>
        {/if}
      </div>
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
  .branch-trigger.desktop {
    max-width: 100%;
    gap: 0.375rem;
    padding: 0.375rem 0.5rem;
    font-size: 0.8125rem;
    border-radius: 0.5rem;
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
