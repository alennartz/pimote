<script lang="ts">
  import { ArrowUp } from '@lucide/svelte';
  import type { AgentPath } from '@pimote/shared';
  import { connection } from '#lib/stores/connection.svelte.js';
  import type { TeamBoard } from '#lib/stores/team-boards.svelte.js';
  import InlineMention from './InlineMention.svelte';
  import BoardThread from './BoardThread.svelte';
  import { Button } from './ui/button/index.js';

  let { board, expanded, onOpenChat }: { board: TeamBoard; expanded: boolean; onOpenChat: (path: AgentPath) => void } = $props();
  const remaining = $derived(board.remaining);
  const helpId = $props.id();
  let composer: HTMLTextAreaElement;

  function mention(name: string): void {
    const { selectionStart: start, selectionEnd: end } = composer;
    const partial = board.draft.slice(0, start).match(/(?:^|\s)(@\S*)$/)?.[1];
    const from = start - (partial?.length ?? 0);
    const prefix = from && !/\s/.test(board.draft[from - 1]) ? ' ' : '';
    composer.setRangeText(`${prefix}@${name} `, from, end, 'end');
    board.draft = composer.value;
    composer.focus();
  }

  function onComposeKey(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    void board.publish();
  }
</script>

<div class="mx-auto flex min-h-0 w-full max-w-[800px] min-w-0 flex-1 flex-col">
  <BoardThread {board} {expanded} {onOpenChat} />
  <form
    class="border-foreground/20 mx-auto mt-2.5 mb-[max(1rem,env(safe-area-inset-bottom))] max-h-[65%] w-[94%] max-w-[740px] shrink-0 overflow-y-auto overscroll-contain rounded-[13px] border p-2.5 focus-within:border-(--link)"
    class:bg-sidebar={expanded}
    class:bg-background={!expanded}
    onsubmit={(event) => {
      event.preventDefault();
      void board.publish();
      composer.focus({ preventScroll: true });
    }}
  >
    {#if board.postError}
      <p class="text-destructive mb-2 text-xs [overflow-wrap:anywhere]" role="alert">{board.postError}</p>
    {/if}
    <textarea
      class="placeholder:text-muted-foreground mb-1 block [field-sizing:content] max-h-[20dvh] min-h-14 w-full resize-none bg-transparent p-1 text-base outline-none md:text-sm"
      rows="2"
      bind:this={composer}
      bind:value={board.draft}
      onkeydown={onComposeKey}
      placeholder={`Message ${board.label}…`}
      aria-label="Board message"
      aria-describedby={helpId}
      aria-invalid={remaining < 0}></textarea>
    <p id={helpId} class="text-muted-foreground text-xs" class:text-destructive={remaining < 0}>
      {#if remaining < 0}
        {Math.abs(remaining)} characters over limit
      {:else if remaining < 500}
        {remaining} characters left
      {:else}
        <span class="sr-only">Visible to everyone on this board. Mention to notify.</span>
      {/if}
    </p>
    <div class="flex items-center justify-between gap-2">
      <div class="flex min-w-0 overflow-x-auto overscroll-x-contain" role="group" aria-label="Mention a board member">
        {#each ['all', ...board.members] as member (member)}
          <button
            type="button"
            class="hover:bg-surface-hover focus-visible:ring-ring focus-visible:-ring-offset-2 min-h-7 shrink-0 rounded-lg px-1.5 py-1 text-xs font-medium whitespace-nowrap text-(--link) outline-none focus-visible:ring-2"
            aria-label={`Mention ${member}`}
            title={member === 'all' ? 'Notify everyone on this board' : member === 'parent' ? `Notify the owner of ${board.label}` : `Notify ${member}`}
            onclick={() => mention(member)}
          >
            <InlineMention handle={member} />
          </button>
        {/each}
      </div>
      <Button
        type="submit"
        class="max-w-1/2 shrink-0 text-[13px] max-md:min-h-11"
        title="Post (Ctrl or ⌘ + Enter)"
        aria-label={`Post to ${board.label}`}
        disabled={!connection.ready || !board.canPost}
      >
        <ArrowUp aria-hidden="true" />
        <span class="truncate">{board.posting ? 'Posting…' : expanded ? `Post to ${board.label}` : 'Post'}</span>
      </Button>
    </div>
  </form>
</div>
