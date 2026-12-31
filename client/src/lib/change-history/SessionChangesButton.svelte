<script module lang="ts">
  import { readable } from 'svelte/store';
  import { hasSessionFeature } from '#lib/session-harness.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { fileCount, watchBranchPreview } from './branch-preview.svelte.js';

  // The header count and Done action share one live preview of the viewed conversation.
  const changes = readable<ReturnType<typeof watchBranchPreview> | null>(null, (set) =>
    $effect.root(() => {
      const target = $derived.by(() => {
        const sessionId = sessionRegistry.viewedSessionId;
        if (!sessionId) return null;
        const child = sessionRegistry.getSelectedSubagentPath(sessionId);
        const conversation = child ? sessionRegistry.viewedSubagentAttachment : sessionRegistry.viewed;
        if (!conversation || conversation.gitScope === 'none' || !hasSessionFeature(conversation, 'changeHistory')) return null;
        return { sessionId, childSessionId: child ? conversation.sessionId : undefined };
      });
      set(watchBranchPreview(() => target));
      return () => set(null);
    }),
  );
</script>

<script lang="ts">
  import { resolve } from '$app/paths';
  import GitCompareArrows from '@lucide/svelte/icons/git-compare-arrows';
  import { buttonVariants } from '#lib/components/ui/button/index.js';
  import { previewReviewPath } from './route.js';

  import GitBranchInfo from './GitBranchInfo.svelte';

  let { labeled = false, desktop = false, branch, workspace }: { labeled?: boolean; desktop?: boolean; branch?: string | null; workspace?: string } = $props();
  const sessionId = $derived(sessionRegistry.viewedSessionId);
  const preview = $derived($changes?.preview);
  const files = $derived(preview?.repositories.reduce((total, repo) => total + fileCount(repo), 0) ?? 0);
  const partial = $derived(preview?.repositories.some(({ counts }) => !counts || counts.unknownContents));
  const count = $derived(files.toLocaleString());
  const badge = $derived(partial ? (files ? `${count}+` : '?') : count);
  const summary = $derived(partial && !files ? 'File count unavailable' : `${count} ${files === 1 ? 'file' : 'files'}${partial ? ' · Partial capture' : ''}`);
</script>

{#if desktop && sessionId && (branch || preview?.repositories.length)}
  <GitBranchInfo
    desktop
    {sessionId}
    childSessionId={sessionRegistry.viewedSubagentAttachment?.sessionId}
    label={branch ?? 'Git branch info'}
    {workspace}
    changes={preview?.repositories.length ? { badge, summary } : undefined}
  />
{:else if sessionId && preview?.repositories.length}
  {@const label = `Review conversation changes · ${summary}`}
  <a
    class={labeled
      ? buttonVariants({ variant: 'ghost', class: 'h-9 px-2 text-[13px] md:h-8' })
      : 'text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 inline-flex h-[30px] shrink-0 items-center justify-center gap-1.5 rounded-lg px-1.5 text-xs tabular-nums outline-none focus-visible:ring-2 max-md:h-[42px] max-md:min-w-10'}
    aria-label={labeled ? undefined : label}
    title={label}
    href={resolve(previewReviewPath(sessionId, preview))}
    data-sveltekit-preload-data="off"
  >
    <GitCompareArrows size={17} aria-hidden="true" />{#if labeled}<span class="max-md:sr-only">Review changes</span>{:else}{badge}{/if}
  </a>
{/if}
