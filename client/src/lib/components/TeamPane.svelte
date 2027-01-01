<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { ArrowLeft, Check, ChevronDown, Expand, MessageSquareText, MessagesSquare, Minimize2, Network, X } from '@lucide/svelte';
  import type { AgentPath } from '@pimote/shared';
  import { openAgentChat } from '#lib/open-agent-chat.js';
  import { getConversationDisplayName } from '#lib/conversation-summary.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import AgentTree from './AgentTree.svelte';
  import BoardPane from './BoardPane.svelte';
  import { Button } from './ui/button/index.js';
  import * as Popover from './ui/popover/index.js';

  interface Props {
    rootConversationId: string;
    agents: boolean;
    onAgents: () => void;
    onBack: () => void;
    onClose: () => void;
    onExpand?: () => void;
    expanded?: boolean;
  }

  let { rootConversationId, agents, onAgents, onBack, onClose, onExpand, expanded = false }: Props = $props();
  const paneId = $props.id();
  const root = $derived(conversationRegistry.conversations[rootConversationId]);
  const title = $derived(getConversationDisplayName(root) ?? root?.workspaceName ?? 'Root conversation');
  const hierarchy = $derived(conversationRegistry.subagentRoots[rootConversationId]);
  const boards = $derived(hierarchy?.boards);
  const current = $derived(boards?.current);
  const otherUnread = $derived((boards?.unread ?? 0) - (current?.unread ?? 0));
  const combined = $derived(expanded && !!current);
  const backLabel = $derived(agents && current ? 'Back to board' : 'Back to chat');
  const tabClass = 'h-9 px-2 text-[13px] aria-pressed:bg-surface-hover aria-pressed:text-foreground max-md:h-11 @max-[360px]:gap-1 @max-[360px]:px-1';
  let picking = $state(false);
  let boardButton = $state<HTMLButtonElement | null>(null);
  let sizeButton = $state<HTMLButtonElement | null>(null);

  async function toggleSize(): Promise<void> {
    onExpand?.();
    await tick();
    sizeButton?.focus({ preventScroll: true });
  }

  async function back(): Promise<void> {
    if (expanded) return toggleSize();
    if (!agents || !current) return onClose();
    onBack();
    await tick();
    boardButton?.focus({ preventScroll: true });
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || picking) return;
    event.preventDefault();
    event.stopPropagation();
    void back();
  }

  function openChat(path: AgentPath): void {
    if (expanded) onExpand?.();
    void openAgentChat(rootConversationId, path);
  }
</script>

<svelte:document
  onkeydown={(event) => {
    if (expanded && event.target === document.body) onKeyDown(event);
  }}
/>

{#snippet count()}
  <span id={`${paneId}-count`} class="bg-foreground/10 text-muted-foreground rounded-md px-1.5 py-px text-xs font-medium tabular-nums">{hierarchy?.nodes.length ?? 0}</span>
{/snippet}

<div class="bg-sidebar text-foreground @container flex min-h-0 w-full min-w-0 flex-1 overflow-hidden text-sm" class:flex-col={!expanded} role="presentation" onkeydown={onKeyDown}>
  {#if !expanded}
    <header
      class="border-border text-muted-foreground flex min-h-[54px] shrink-0 items-center gap-1.5 border-b px-2.5 max-md:pt-[env(safe-area-inset-top)] @max-[340px]:gap-0.5 @max-[340px]:px-1.5"
    >
      {#if !onExpand}
        <Button variant="ghost" size="icon" class="size-11" aria-label={backLabel} title={backLabel} onclick={back}>
          <ArrowLeft class="size-[17px]" aria-hidden="true" />
        </Button>
      {/if}
      {#if current}
        <Button
          variant="ghost"
          class={tabClass}
          bind:ref={boardButton}
          aria-pressed={!agents}
          aria-label="Subagent board"
          aria-describedby={agents && boards?.unread ? `${paneId}-total` : undefined}
          onclick={() => agents && onBack()}
        >
          <MessagesSquare class="size-[15px] @max-[400px]:hidden" aria-hidden="true" />
          <span class="@max-[360px]:capitalize"><span class="@max-[360px]:hidden">Subagent </span>board</span>
          {#if agents && boards?.unread}
            <span id={`${paneId}-total`} class="bg-primary text-primary-foreground rounded-full px-1.5 text-[11px] tabular-nums">
              <span aria-hidden="true">{boards.unread > 99 ? '99+' : boards.unread}</span>
              <span class="sr-only">{boards.unread} unread</span>
            </span>
          {/if}
        </Button>
        <Button variant="ghost" class={tabClass} aria-pressed={agents} aria-label="Subagents" aria-describedby={`${paneId}-count`} onclick={onAgents}>
          <Network class="size-[15px] @max-[400px]:hidden" aria-hidden="true" /> Subagents {@render count()}
        </Button>
      {:else}
        <h2 class="text-foreground flex items-center gap-2 pl-1 text-[15px] font-semibold"><Network class="size-4" aria-hidden="true" /> Subagents {@render count()}</h2>
      {/if}
      {#if onExpand}
        <div class="ml-auto flex gap-0.5">
          <Button variant="ghost" size="icon" bind:ref={sizeButton} aria-label="Maximize pane" title="Maximize pane" onclick={toggleSize}><Expand aria-hidden="true" /></Button>
          <Button variant="ghost" size="icon" aria-label="Close pane" title="Close pane" onclick={onClose}><X aria-hidden="true" /></Button>
        </div>
      {/if}
    </header>
  {/if}
  {#if boards && current && (expanded || !agents)}
    <section class="flex min-h-0 min-w-0 flex-1 flex-col" class:bg-background={expanded}>
      {#if expanded}
        <header class="border-border flex min-h-[54px] shrink-0 items-center gap-2.5 border-b px-4">
          <MessagesSquare class="size-[19px] shrink-0" aria-hidden="true" />
          <h2 class="shrink-0 text-[17px] font-semibold tracking-tight">Subagent board</h2>
          <span class="text-muted-foreground border-foreground/20 ml-1 truncate border-l pl-3 text-[13px]" {title}>{title}</span>
          <Button variant="ghost" size="sm" class="ml-auto text-xs" onclick={() => openChat([])}><MessageSquareText aria-hidden="true" />Root chat</Button>
        </header>
      {/if}
      <div class="border-border mx-auto flex w-[94%] max-w-[740px] shrink-0 items-center gap-2 border-b py-3">
        <Popover.Root bind:open={picking}>
          <Popover.Trigger
            class="hover:bg-surface-hover focus-visible:ring-ring flex min-w-0 items-center gap-1.5 rounded-lg p-1.5 text-sm font-semibold outline-none focus-visible:ring-2 max-md:min-h-11 max-md:text-[15px]"
            aria-label="Switch board"
            aria-describedby={otherUnread ? `${paneId}-team ${paneId}-unread` : `${paneId}-team`}
            title={current.label}
          >
            <span id={`${paneId}-team`} class="truncate">{current.label}</span>
            <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
            {#if otherUnread}
              <span id={`${paneId}-unread`} class="bg-primary text-primary-foreground shrink-0 rounded-full px-1.5 text-[11px] tabular-nums">
                {otherUnread} <span class="sr-only">unread on other boards</span>
              </span>
            {/if}
          </Popover.Trigger>
          <Popover.Content aria-label="Subagent boards" class="max-h-[65dvh] w-60 overflow-y-auto overscroll-contain p-1.5">
            {#each boards.teams as team, index (team.boardId)}
              {@const optionId = `${paneId}-team-${index}`}
              <button
                type="button"
                class="hover:bg-surface-hover focus-visible:ring-ring flex w-full items-center gap-2 rounded-lg p-2.5 text-left text-sm outline-none focus-visible:ring-2"
                aria-label={team.label}
                aria-describedby={team.unread ? `${optionId}-members ${optionId}-unread` : `${optionId}-members`}
                aria-current={team === current ? 'true' : undefined}
                onclick={() => {
                  boards.selectedId = team.boardId;
                  picking = false;
                }}
              >
                <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {team.label}
                  <small id={`${optionId}-members`} class="text-muted-foreground block text-xs">{team.members.map((member) => team.memberName(member)).join(' · ')}</small>
                </span>
                {#if team.unread}<span id={`${optionId}-unread`} class="shrink-0 text-xs text-(--link) tabular-nums">{team.unread} unread</span>{/if}
                {#if team === current}<Check class="size-4 shrink-0" aria-hidden="true" />{/if}
              </button>
            {/each}
          </Popover.Content>
        </Popover.Root>
        <span class="text-muted-foreground shrink-0 text-xs">{current.members.length} {current.members.length === 1 ? 'member' : 'members'}</span>
      </div>
      {#key current}
        <BoardPane board={current} {expanded} onOpenChat={openChat} />
      {/key}
    </section>
  {/if}
  {#if expanded || agents || !current}
    <aside class={['flex min-h-0 min-w-0 flex-col', combined ? 'border-border w-[clamp(344px,32%,400px)] shrink-0 border-l' : 'mx-auto w-full max-w-[640px] flex-1']}>
      {#snippet expandedHeader(actions: Snippet)}
        <header class="border-border flex min-h-[54px] shrink-0 items-center gap-2.5 border-b px-4">
          <Network class="size-[19px]" aria-hidden="true" />
          <h2 class="flex items-center gap-2 text-[17px] font-semibold tracking-tight">Subagents {@render count()}</h2>
          <div class="ml-auto flex items-center">
            {@render actions()}
            <Button variant="ghost" size="icon" class="text-muted-foreground" bind:ref={sizeButton} aria-label="Restore right pane" title="Restore right pane" onclick={toggleSize}>
              <Minimize2 aria-hidden="true" />
            </Button>
          </div>
        </header>
      {/snippet}
      {#key rootConversationId}<AgentTree {rootConversationId} showRoot={!combined} onOpenChat={openChat} header={expanded ? expandedHeader : undefined} />{/key}
    </aside>
  {/if}
</div>
