<script lang="ts">
  import { tick } from 'svelte';
  import { MessagesSquare } from '@lucide/svelte';
  import type { AgentPath } from '@pimote/shared';
  import { connection } from '#lib/stores/connection.svelte.js';
  import type { TeamBoard } from '#lib/stores/team-boards.svelte.js';
  import BoardThread from './BoardThread.svelte';
  import { Button } from './ui/button/index.js';

  let { board, expanded, onOpenChat }: { board: TeamBoard; expanded: boolean; onOpenChat: (path: AgentPath) => void } = $props();
  const remaining = $derived(board.remaining);
  const helpId = $props.id();
  let composer = $state<HTMLTextAreaElement>();
  let postButton = $state<HTMLButtonElement>();

  async function compose(open: boolean): Promise<void> {
    board.composing = open;
    await tick();
    (open ? composer : postButton)?.focus({ preventScroll: true });
  }

  function mention(name: string): void {
    if (!composer) return;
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

<div class={['flex min-h-0 min-w-0 flex-1 flex-col', expanded && 'mx-auto w-[min(740px,95%)]']}>
  <BoardThread {board} {expanded} {onOpenChat} />
  {#if board.composing}
    <form
      class="bg-sidebar border-border max-h-[65%] shrink-0 overflow-y-auto overscroll-contain border-t px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      onsubmit={(event) => {
        event.preventDefault();
        void board.publish();
      }}
    >
      {#if board.postError}
        <p class="text-destructive mb-2 text-xs [overflow-wrap:anywhere]" role="alert">{board.postError}</p>
      {/if}
      <textarea
        class="border-input bg-background placeholder:text-muted-foreground focus:ring-ring mb-2 block [field-sizing:content] max-h-[20dvh] min-h-14 w-full resize-none rounded-lg border px-2.5 py-2 text-base outline-none focus:ring-1 md:text-sm"
        rows="2"
        bind:this={composer}
        bind:value={board.draft}
        onkeydown={onComposeKey}
        placeholder={`Message ${board.label}…`}
        aria-label="Board message"
        aria-describedby={helpId}
        aria-invalid={remaining < 0}></textarea>
      <div class="mb-2 flex max-h-[min(8rem,15dvh)] flex-wrap gap-1 overflow-y-auto overscroll-contain" role="group" aria-label="Mention a team member">
        {#each ['all', ...board.members] as member (member)}
          <button
            type="button"
            class="hover:bg-surface-hover focus-visible:ring-ring focus-visible:-ring-offset-2 min-w-0 rounded-lg px-1.5 py-1 text-xs font-medium [overflow-wrap:anywhere] text-(--link) outline-none focus-visible:ring-2 max-md:min-h-9"
            aria-label={`Mention ${member}`}
            title={member === 'all' ? 'Notify everyone on this team' : member === 'parent' ? `Notify the owner of ${board.label}` : `Notify ${member}`}
            onclick={() => mention(member)}
          >
            @{member}
          </button>
        {/each}
      </div>
      <p id={helpId} class="text-muted-foreground text-xs" class:text-destructive={remaining < 0}>
        {#if remaining < 0}
          {Math.abs(remaining)} characters over limit
        {:else if remaining < 500}
          {remaining} characters left
        {:else}
          <span class="sr-only">Visible to this team. Mention to notify.</span>
        {/if}
      </p>
      <div class="flex items-center justify-between gap-2">
        <Button variant="ghost" size="sm" class="text-muted-foreground max-md:min-h-11" onclick={() => compose(false)}>Cancel</Button>
        <Button type="submit" size="sm" class="min-w-0 shrink max-md:min-h-11" title="Post (Ctrl or ⌘ + Enter)" disabled={!connection.ready || !board.canPost}>
          <span class="truncate">{board.posting ? 'Posting…' : `Post to ${board.label}`}</span>
        </Button>
      </div>
    </form>
  {:else}
    <button
      type="button"
      class="focus-visible:ring-ring bg-primary/10 text-primary hover:bg-primary/15 mx-4 mt-2 mb-[max(1rem,env(safe-area-inset-bottom))] flex min-h-[42px] shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 text-[13px] font-medium outline-none focus-visible:ring-2 max-md:min-h-11"
      bind:this={postButton}
      onclick={() => compose(true)}
    >
      <MessagesSquare class="size-4 shrink-0" aria-hidden="true" /><span class="truncate">Post to {board.label}</span>
    </button>
  {/if}
</div>
