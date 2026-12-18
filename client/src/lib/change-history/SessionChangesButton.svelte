<script lang="ts">
  import { resolve } from '$app/paths';
  import GitCompareArrows from '@lucide/svelte/icons/git-compare-arrows';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { fileCount, watchBranchPreview } from './branch-preview.svelte.js';
  import { previewReviewPath } from './route.js';

  const target = $derived.by(() => {
    const sessionId = sessionRegistry.viewedSessionId;
    if (!sessionId) return null;
    const child = sessionRegistry.getSelectedSubagentPath(sessionId);
    const conversation = child ? sessionRegistry.viewedSubagentAttachment : sessionRegistry.viewed;
    if (!conversation || conversation.gitScope === 'none') return null;
    return { sessionId, childSessionId: child ? conversation.sessionId : undefined };
  });
  const history = watchBranchPreview(() => target);
  const preview = $derived(history.preview);
</script>

{#if target && preview?.repositories.length}
  {@const files = preview.repositories.reduce((total, repo) => total + fileCount(repo), 0)}
  {@const partial = preview.repositories.some(({ counts }) => !counts || counts.unknownContents)}
  {@const count = files.toLocaleString()}
  {@const summary = partial && !files ? 'File count unavailable' : `${count} ${files === 1 ? 'file' : 'files'}${partial ? ' · Partial capture' : ''}`}
  {@const label = `Review session changes · ${summary}`}
  <a
    class="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 inline-flex h-[30px] shrink-0 items-center justify-center gap-1.5 rounded-lg px-1.5 text-xs tabular-nums outline-none focus-visible:ring-2 max-md:h-[42px] max-md:min-w-10"
    aria-label={label}
    title={label}
    href={resolve(previewReviewPath(target.sessionId, preview))}
    data-sveltekit-preload-data="off"
  >
    <GitCompareArrows size={17} aria-hidden="true" />{partial ? (files ? `${count}+` : '?') : count}
  </a>
{/if}
