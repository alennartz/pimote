<script module lang="ts">
  import { readable } from 'svelte/store';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { fileCount, watchBranchPreview } from './branch-preview.svelte.js';

  // The header count and Done action share one live preview of the viewed conversation.
  const changes = readable<ReturnType<typeof watchBranchPreview> | null>(null, (set) =>
    $effect.root(() => {
      const target = $derived.by(() => {
        const conversationId = conversationRegistry.viewedConversationId;
        if (!conversationId) return null;
        const child = conversationRegistry.getSelectedSubagentPath(conversationId);
        const conversation = child ? conversationRegistry.viewedSubagentAttachment : conversationRegistry.viewed;
        if (!conversation || conversation.gitScope === 'none' || !hasConversationFeature(conversation, 'changeHistory')) return null;
        return { conversationId, childConversationId: child ? conversation.conversationId : undefined };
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
  const conversationId = $derived(conversationRegistry.viewedConversationId);
  const preview = $derived($changes?.preview);
  const files = $derived(preview?.repositories.reduce((total, repo) => total + fileCount(repo), 0) ?? 0);
  const partial = $derived(preview?.repositories.some(({ counts }) => !counts || counts.unknownContents));
  const count = $derived(files.toLocaleString());
  const badge = $derived(partial ? (files ? `${count}+` : '?') : count);
  const summary = $derived(partial && !files ? 'File count unavailable' : `${count} ${files === 1 ? 'file' : 'files'}${partial ? ' · Partial capture' : ''}`);
</script>

{#if desktop && conversationId && (branch || preview?.repositories.length)}
  <GitBranchInfo
    desktop
    {conversationId}
    childConversationId={conversationRegistry.viewedSubagentAttachment?.conversationId}
    label={branch ?? 'Git branch info'}
    {workspace}
    changes={preview?.repositories.length ? { badge, summary } : undefined}
  />
{:else if conversationId && preview?.repositories.length}
  {@const label = `Review conversation changes · ${summary}`}
  <a
    class={labeled
      ? buttonVariants({ variant: 'ghost', class: 'h-9 px-2 text-[13px] md:h-8' })
      : 'text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 inline-flex h-[30px] shrink-0 items-center justify-center gap-1.5 rounded-lg px-1.5 text-xs tabular-nums outline-none focus-visible:ring-2 max-md:h-[42px] max-md:min-w-10'}
    aria-label={labeled ? undefined : label}
    title={label}
    href={resolve(previewReviewPath(conversationId, preview))}
    data-sveltekit-preload-data="off"
  >
    <GitCompareArrows size={17} aria-hidden="true" />{#if labeled}<span class="max-md:sr-only">Review changes</span>{:else}{badge}{/if}
  </a>
{/if}
