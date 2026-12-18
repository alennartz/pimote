<script lang="ts">
  import { tick } from 'svelte';
  import { ArrowLeft, Check, ChevronDown, Expand, Minimize2, Network, X } from '@lucide/svelte';
  import type { AgentPath } from '@pimote/shared';
  import { openAgentChat } from '#lib/open-agent-chat.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import AgentTree from './AgentTree.svelte';
  import BoardPane from './BoardPane.svelte';
  import { Button } from './ui/button/index.js';
  import * as Popover from './ui/popover/index.js';

  interface Props {
    rootSessionId: string;
    agents: boolean;
    onAgents: () => void;
    onBack: () => void;
    onClose: () => void;
    onExpand?: () => void;
    expanded?: boolean;
  }

  let { rootSessionId, agents, onAgents, onBack, onClose, onExpand, expanded = false }: Props = $props();
  const paneId = $props.id();
  const boards = $derived(sessionRegistry.subagentRoots[rootSessionId]?.boards);
  const current = $derived(boards?.current);
  const otherUnread = $derived((boards?.unread ?? 0) - (current?.unread ?? 0));
  const showTree = $derived(agents || !current);
  const mobile = $derived(!onExpand);
  const backLabel = $derived(agents && current ? 'Back to board' : 'Back to chat');
  const closeLabel = $derived(showTree ? 'Close pane' : 'Close board');
  const expandLabel = $derived(expanded ? 'Collapse board' : 'Expand board');
  let picking = $state(false);
  let backButton = $state<HTMLButtonElement>();
  let agentsButton = $state<HTMLButtonElement>();

  async function showAgents(): Promise<void> {
    onAgents();
    await tick();
    backButton?.focus({ preventScroll: true });
  }

  async function back(): Promise<void> {
    if (!agents || !current) return onClose();
    onBack();
    await tick();
    agentsButton?.focus({ preventScroll: true });
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || picking) return;
    event.preventDefault();
    event.stopPropagation();
    if (!showTree && current?.composing) current.composing = false;
    else void back();
  }

  function openChat(path: AgentPath): void {
    if (!mobile && agents && current) onBack();
    if (expanded) onExpand?.();
    void openAgentChat(rootSessionId, path);
  }
</script>

<div
  class={['text-foreground flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden text-sm', mobile || expanded ? 'bg-background' : 'bg-sidebar']}
  role="presentation"
  onkeydown={onKeyDown}
>
  <header class="border-border text-muted-foreground flex min-h-[54px] shrink-0 items-center gap-1 border-b pr-3 pl-4 max-md:pt-[env(safe-area-inset-top)] max-md:pl-2.5">
    {#if mobile || (agents && current)}
      <button
        type="button"
        class="hover:bg-surface-hover hover:text-foreground focus-visible:ring-ring flex size-8 shrink-0 items-center justify-center rounded-lg outline-none focus-visible:ring-2 max-md:size-11"
        bind:this={backButton}
        aria-label={backLabel}
        title={backLabel}
        onclick={back}
      >
        <ArrowLeft class="size-[17px]" aria-hidden="true" />
      </button>
    {/if}
    {#if showTree}
      <h2 class="text-foreground min-w-0 flex-1 truncate pl-1 text-[15px] font-semibold">All subagents</h2>
      {#if boards?.unread}
        <span class="shrink-0 text-xs text-(--link) tabular-nums">{boards.unread} unread</span>
      {/if}
    {:else if boards && current}
      <Popover.Root bind:open={picking}>
        <Popover.Trigger
          class="text-foreground hover:bg-surface-hover focus-visible:ring-ring flex min-w-0 items-center gap-1.5 rounded-lg p-1.5 text-sm font-semibold outline-none focus-visible:ring-2 max-md:min-h-11 max-md:text-[15px]"
          aria-label="Switch team"
          aria-describedby={otherUnread ? `${paneId}-team ${paneId}-unread` : `${paneId}-team`}
          title={current.label}
        >
          <span id={`${paneId}-team`} class="truncate">{current.label}</span>
          <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
          {#if otherUnread}
            <span id={`${paneId}-unread`} class="bg-primary text-primary-foreground shrink-0 rounded-full px-1.5 text-[11px] tabular-nums">
              {otherUnread} <span class="sr-only">unread on other teams</span>
            </span>
          {/if}
        </Popover.Trigger>
        <Popover.Content aria-label="Teams" class="max-h-[65dvh] w-60 overflow-y-auto overscroll-contain p-1.5">
          {#each boards.teams as team, index (team.boardId)}
            {@const optionId = `${paneId}-team-${index}`}
            <button
              type="button"
              class="hover:bg-surface-hover focus-visible:ring-ring flex w-full items-center gap-2 rounded-lg p-2.5 text-left text-sm outline-none focus-visible:ring-2"
              aria-label={team.label}
              aria-describedby={team.unread ? `${optionId}-members ${optionId}-unread` : `${optionId}-members`}
              aria-current={team === current ? 'true' : undefined}
              onclick={() => {
                if (current !== team) current.composing = false;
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
      <button
        type="button"
        class="hover:bg-surface-hover hover:text-foreground focus-visible:ring-ring ml-auto flex shrink-0 items-center gap-1.5 rounded-lg p-1.5 text-xs font-medium outline-none focus-visible:ring-2 max-md:min-h-11"
        bind:this={agentsButton}
        title="All subagents"
        onclick={showAgents}
      >
        <Network class="size-4" aria-hidden="true" /> Agents
      </button>
    {/if}
    {#if onExpand}
      <Button variant="ghost" size="icon" aria-label={expandLabel} title={expandLabel} onclick={onExpand}>
        {#if expanded}<Minimize2 aria-hidden="true" />{:else}<Expand aria-hidden="true" />{/if}
      </Button>
      <Button variant="ghost" size="icon" aria-label={closeLabel} title={closeLabel} onclick={onClose}><X aria-hidden="true" /></Button>
    {/if}
  </header>
  {#if showTree}
    <AgentTree {rootSessionId} onOpenChat={openChat} />
  {:else if current}
    {#key current}
      <BoardPane board={current} {expanded} onOpenChat={openChat} />
    {/key}
  {/if}
</div>
