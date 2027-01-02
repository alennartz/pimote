<script lang="ts">
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import type { AgentPath } from '@pimote/shared';
  import Archive from '@lucide/svelte/icons/archive';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import Bot from '@lucide/svelte/icons/bot';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import Lock from '@lucide/svelte/icons/lock';
  import Users from '@lucide/svelte/icons/users';
  import X from '@lucide/svelte/icons/x';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { conversationRegistry, subagentPathKey } from '#lib/stores/conversation-registry.svelte.js';
  import { elapsed, groupStatus, rotationClock, type Entry, type Group, type View } from './rotation-view.js';
  import { rotationGesture, type MenuAnchor } from './rotation-gesture.js';
  import WorkspaceNatureIcon, { workspaceIconKind, workspaceKindLabels } from './WorkspaceNatureIcon.svelte';
  import SwipeableCard from './SwipeableCard.svelte';

  let {
    view,
    groups,
    menu,
    dismiss,
  }: {
    view: View;
    groups: readonly Group[];
    menu: (entry: Entry, anchor: MenuAnchor) => void;
    dismiss?: () => void;
  } = $props();

  const highestAtTop = $derived(view.highestAtTop);
  const displayGroups = $derived(highestAtTop ? groups : groups.toReversed());
  const desktop = $derived(!isMobileViewport());
  const desktopRow = 'group-hover:bg-foreground/10 focus-visible:bg-foreground/10 aria-current:bg-sidebar-accent aria-current:inset-ring-foreground/10 aria-current:inset-ring-1';
  const desktopAction =
    'text-muted-foreground hover:text-foreground hover:bg-foreground/10 pointer-events-none absolute top-2 right-1.5 grid size-8 place-items-center rounded-md opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100';
  function select(id: string, path: AgentPath | null = null) {
    dismiss?.();
    if (conversationRegistry.viewedConversationId !== id) rotation.select(id);
    conversationRegistry.selectSubagentView(id, path);
  }

  async function archive(entry: Entry, action: Entry['archives'][number]['action']) {
    const affectsCurrent = entry === view.current || (action.scope === 'task' && entry.row?.task?.id === view.current?.row?.task?.id);
    if (affectsCurrent) dismiss?.();
    const accepted = await rotation.act(action);
    if (accepted && !affectsCurrent && rotation.snapshot.archives.some((archive) => archive.conversationIds.includes(entry.id))) dismiss?.();
    return 'stay' as const;
  }

  async function close(id: string) {
    if (conversationRegistry.viewedConversationId === id) dismiss?.();
    rotation.close(id);
    return 'stay' as const;
  }
</script>

{#snippet face(entry: Entry, group: Group)}
  {@const status = groupStatus[group]}
  {@const current = entry === view.current && !conversationRegistry.viewedSubagentAttachment}
  <button
    type="button"
    data-rotation-row
    data-rotation-conversation={entry.id}
    class="flex min-h-12 w-full flex-col justify-center gap-0.5 rounded-lg px-2.5 py-1.5 text-left text-sm select-none [-webkit-touch-callout:none] {desktop
      ? desktopRow
      : `hover:bg-accent active:bg-accent ${current ? 'bg-secondary' : 'bg-popover'}`}"
    aria-label={entry.archived ? `Archived: ${entry.name}` : entry.name}
    aria-current={current ? 'true' : undefined}
    aria-keyshortcuts={desktop ? 'ArrowRight Shift+F10' : 'Shift+F10'}
    title={`${entry.archived ? 'Archived · ' : desktop ? `${status.title} · ` : ''}${entry.name} · ${entry.subtitle}`}
    onclick={() => select(entry.id)}
    onauxclick={(event) => {
      if (event.button === 1) void close(entry.id);
    }}
    {@attach rotationGesture('row', (anchor) => menu(entry, anchor))}
  >
    <span class="flex w-full items-center gap-2">
      {#if entry.archived}
        <Archive class="text-muted-foreground mt-0.5 size-4 shrink-0 self-start" />
      {:else if desktop || entry.agentChat}
        <span class="mt-0.5 size-4 shrink-0 self-start">
          {#if entry.conversation.team}
            <Users class="size-4 {status.color}" />
          {:else if entry.agentChat}
            <ParticipantIcon id={entry.id} class="size-4 {status.color}" />
          {:else if entry.conversation.workspace}
            {@const kind = workspaceIconKind(entry.conversation.workspace)}
            <span title={`${workspaceKindLabels[kind]} · ${entry.conversation.workspaceName}`}>
              <WorkspaceNatureIcon {kind} class="size-4 {status.color}" />
            </span>
          {/if}
        </span>
      {/if}
      <span class="min-w-0 flex-1">
        <span class="block truncate font-medium">{entry.name}</span>
        <span class="text-muted-foreground mt-0.5 block text-xs {!desktop && group === 'parked' ? 'wrap-anywhere' : 'truncate'}">{entry.subtitle}</span>
      </span>
      {#if entry.row?.locked}<Lock class="text-muted-foreground size-3.5" />{/if}
      {#if entry.row}
        <time
          class="text-muted-foreground text-xs tabular-nums {desktop ? 'min-w-7 text-right group-focus-within:opacity-0 group-hover:opacity-0' : ''}"
          datetime={new Date(entry.row.since).toISOString()}
        >
          {elapsed(entry.row.since, $rotationClock)}
        </time>
      {:else if desktop}
        <span class="w-7 shrink-0"></span>
      {/if}
    </span>
    {#if desktop}
      {@const { model, contextUsage, lifetimeCostUsd } = entry.conversation}
      {@const percent = contextUsage?.percent}
      {@const cost = lifetimeCostUsd == null ? null : formatCostUsd(lifetimeCostUsd)}
      {#if model || percent != null || cost}
        <span class="text-muted-foreground flex w-full items-baseline gap-2 pl-6 text-[11px] leading-4 tabular-nums">
          <span class="flex-1 truncate" title={model?.name}>{model?.name ?? ''}</span>
          {#if percent != null}<span title="Context used">{Math.round(percent)}%</span>{/if}
          {#if cost}<span title="Conversation cost">{cost}</span>{/if}
        </span>
      {/if}
    {/if}
  </button>
{/snippet}

{#each displayGroups as group (group)}
  {@const header = groupStatus[group]}
  {@const entries = highestAtTop ? view.groups[group] : view.groups[group].toReversed()}
  {#if entries.length}
    <h3 class="flex items-center gap-2 px-2.5 pt-3 pb-1 text-[13px] font-semibold {header.color}">
      <header.icon class="size-4 {group === 'active' ? 'motion-safe:animate-spin' : ''}" />{header.title} <span class="font-normal tabular-nums">{entries.length}</span>
      {#if group === 'blocked' && entries.length > 1}<span class="text-muted-foreground ml-auto text-xs font-normal">{highestAtTop ? 'Oldest first' : 'Newest first'}</span>{/if}
    </h3>
    {#each entries as entry ('conversation' in entry ? `conversation:${entry.id}` : `item:${entry.id}`)}
      {#if !('conversation' in entry)}
        {@const item = entry.row}
        <div class="group">
          <button
            type="button"
            data-rotation-row
            data-work-item={item.id}
            class="flex min-h-12 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm {desktop ? desktopRow : 'hover:bg-accent active:bg-accent'}"
            aria-label={item.title}
            title={`${header.title} · ${item.title} · ${item.source}`}
            onclick={() => {
              dismiss?.();
              rotation.openWork(item.id);
            }}
          >
            <ListTodo class="size-4 shrink-0 {header.color}" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium">{item.title}</span>
              <span class="text-muted-foreground mt-0.5 block truncate text-xs">{item.source}</span>
            </span>
            {#if item.locked}<Lock class="text-muted-foreground size-3.5" />{/if}
            <time class="text-muted-foreground text-xs tabular-nums" datetime={new Date(item.since).toISOString()}>{elapsed(item.since, $rotationClock)}</time>
          </button>
        </div>
      {:else}
        {@const swipe = entry.row?.task?.remaining === 1 ? entry.archives.findLast((choice) => !choice.menuOnly) : entry.archives[0]}
        {@const task = swipe?.action.scope === 'task'}
        {#if !desktop}
          {@const closeAction = { label: 'Close', icon: X, onAction: () => close(entry.id) }}
          {#key JSON.stringify(swipe?.action)}
            <SwipeableCard
              contextMenu={false}
              actionLeft={closeAction}
              actionRight={entry.archived || entry.agentChat
                ? closeAction
                : swipe && {
                    label: task ? 'Archive task' : swipe.action.abort ? swipe.label : 'Archive',
                    icon: Archive,
                    requireTap: task || swipe.action.abort,
                    onAction: () => archive(entry, swipe.action),
                  }}
            >
              {@render face(entry, group)}
            </SwipeableCard>
          {/key}
        {:else}
          <div class="group relative">
            {@render face(entry, group)}
            {#if group === 'new' || entry.archived}
              <button type="button" class={desktopAction} aria-label={`Close conversation: ${entry.name}`} title="Close conversation" onclick={() => void close(entry.id)}>
                <X class="size-4" />
              </button>
            {:else}
              <button
                type="button"
                class={desktopAction}
                aria-label={`Options for ${entry.name}`}
                aria-haspopup="dialog"
                title="Conversation options (Shift+F10)"
                onclick={(event) => menu(entry, event.currentTarget)}
              >
                <Ellipsis class="size-4" />
              </button>
            {/if}
          </div>
        {/if}
        {#each conversationRegistry.getSubagentAttachments(entry.id).filter((view) => !view.closed) as child (subagentPathKey(child.path))}
          {@const name = child.path.join(' / ')}
          {@const active = child === conversationRegistry.viewedSubagentAttachment}
          <div class="flex items-center rounded-lg {desktop ? 'group relative' : `ml-3 ${active ? 'bg-secondary' : ''}`}">
            <button
              type="button"
              data-rotation-row
              class="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg text-xs max-md:min-h-11 {desktop ? `pr-10 pl-5 ${desktopRow}` : 'hover:bg-accent px-2'}"
              aria-current={active ? 'true' : undefined}
              title={name}
              onclick={() => select(entry.id, child.path)}
            >
              <Bot class="size-4 shrink-0" /><span class="truncate">{name}</span>
            </button>
            <button
              type="button"
              class="text-muted-foreground grid size-8 place-items-center max-md:size-11 {desktop
                ? 'hover:text-foreground hover:bg-foreground/10 absolute right-1.5 rounded-md'
                : 'hover:bg-accent rounded-lg'}"
              aria-label={`Close view: ${name}`}
              onclick={() => void conversationRegistry.closeSubagentView(entry.id, child.path)}
            >
              <X class="size-4" />
            </button>
          </div>
        {/each}
      {/if}
    {/each}
  {/if}
{/each}
