<script lang="ts">
  import type { AgentPath } from '@pimote/shared';
  import Archive from '@lucide/svelte/icons/archive';
  import Bot from '@lucide/svelte/icons/bot';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import Clock from '@lucide/svelte/icons/clock';
  import FilePen from '@lucide/svelte/icons/file-pen';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import Lock from '@lucide/svelte/icons/lock';
  import MessageCircleQuestionMark from '@lucide/svelte/icons/message-circle-question-mark';
  import X from '@lucide/svelte/icons/x';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry, subagentPathKey } from '#lib/stores/session-registry.svelte.js';
  import { elapsed, rotationClock, type Entry, type Group, type View } from './rotation-view.js';
  import { rotationGesture, type MenuAnchor } from './rotation-gesture.js';
  import SwipeableCard from './SwipeableCard.svelte';

  let {
    view,
    groups,
    menu,
    dismiss,
    surface,
  }: {
    view: View;
    groups: Group[];
    menu: (entry: Entry, anchor: MenuAnchor) => void;
    dismiss?: () => void;
    surface: 'bg-popover' | 'bg-background' | 'bg-sidebar';
  } = $props();

  const headers = {
    waiting: { title: 'Waiting', icon: MessageCircleQuestionMark, color: 'text-status-reconnecting' },
    done: { title: 'Done', icon: CircleCheck, color: 'text-status-connected' },
    working: { title: 'Working', icon: LoaderCircle, color: 'text-status-active' },
    parked: { title: 'Parked', icon: Clock, color: 'text-muted-foreground' },
    draft: { title: 'Drafts', icon: FilePen, color: 'text-muted-foreground' },
  };

  function select(id: string, path: AgentPath | null = null) {
    dismiss?.();
    if (sessionRegistry.viewedSessionId !== id) rotation.select(id);
    sessionRegistry.selectSubagentView(id, path);
  }

  async function archive(entry: Entry) {
    const { action } = entry.archives[0];
    const affectsCurrent = entry === view.current || (action.scope === 'task' && entry.row?.task?.id === view.current?.row?.task?.id);
    if (affectsCurrent) dismiss?.();
    const accepted = await rotation.act(action);
    if (accepted && !affectsCurrent && rotation.snapshot.archives.some((archive) => archive.sessionIds.includes(entry.id))) dismiss?.();
    return 'stay' as const;
  }

  async function close(id: string) {
    if (sessionRegistry.viewedSessionId === id) dismiss?.();
    rotation.close(id);
    return 'stay' as const;
  }
</script>

{#snippet face(entry: Entry)}
  {@const current = entry === view.current && !sessionRegistry.viewedSubagentAttachment}
  <button
    type="button"
    class="hover:bg-accent active:bg-accent flex min-h-12 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm select-none [-webkit-touch-callout:none] {current
      ? 'bg-secondary'
      : surface}"
    aria-label={entry.name}
    aria-current={current ? 'true' : undefined}
    aria-keyshortcuts="Shift+F10"
    title={`${entry.name} · ${entry.subtitle}`}
    onclick={() => select(entry.id)}
    onauxclick={(event) => {
      if (event.button === 1) void close(entry.id);
    }}
    {@attach rotationGesture('row', (anchor) => menu(entry, anchor))}
  >
    <span class="min-w-0 flex-1">
      <span class="block truncate font-medium">{entry.name}</span>
      <span class="text-muted-foreground mt-0.5 block truncate text-xs">{entry.subtitle}</span>
    </span>
    {#if entry.row?.locked}<Lock class="text-muted-foreground size-3.5" />{/if}
    {#if entry.row}
      <time class="text-muted-foreground text-xs tabular-nums" datetime={new Date(entry.row.since).toISOString()}>{elapsed(entry.row.since, $rotationClock)}</time>
    {/if}
  </button>
{/snippet}

{#each groups as group (group)}
  {@const header = headers[group]}
  {@const entries = view.groups[group]}
  {#if group !== 'draft' || entries.length}
    <h3 class="flex items-center gap-1.5 px-2.5 pt-3.5 pb-1.5 text-[13px] font-semibold {header.color}">
      <header.icon class="size-4" />{header.title} · {entries.length}
      {#if group === 'waiting'}<span class="text-muted-foreground ml-auto text-xs font-normal">Oldest first</span>{/if}
    </h3>
    {#each entries as entry (entry.id)}
      {@const first = entry.archives[0]}
      {@const task = first?.action.scope === 'task'}
      {#if isMobileViewport()}
        {#key JSON.stringify(first?.action)}
          <SwipeableCard
            contextMenu={false}
            actionLeft={{ label: 'Close', icon: X, onAction: () => close(entry.id) }}
            actionRight={first && {
              label: task ? 'Archive task' : 'Archive',
              icon: Archive,
              requireTap: task,
              onAction: () => archive(entry),
            }}
          >
            {@render face(entry)}
          </SwipeableCard>
        {/key}
      {:else}
        {@render face(entry)}
      {/if}
      {#each sessionRegistry.getSubagentAttachments(entry.id).filter((view) => !view.closed) as child (subagentPathKey(child.path))}
        {@const name = child.path.join(' / ')}
        {@const active = child === sessionRegistry.viewedSubagentAttachment}
        <div class="ml-3 flex items-center rounded-lg {active ? 'bg-secondary' : ''}">
          <button
            type="button"
            class="hover:bg-accent flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-xs max-md:min-h-11"
            aria-current={active ? 'true' : undefined}
            title={name}
            onclick={() => select(entry.id, child.path)}
          >
            <Bot class="size-4 shrink-0" /><span class="truncate">{name}</span>
          </button>
          <button
            type="button"
            class="text-muted-foreground hover:bg-accent grid size-8 place-items-center rounded-lg max-md:size-11"
            aria-label={`Close view: ${name}`}
            onclick={() => void sessionRegistry.closeSubagentView(entry.id, child.path)}
          >
            <X class="size-4" />
          </button>
        </div>
      {/each}
    {/each}
  {/if}
{/each}
