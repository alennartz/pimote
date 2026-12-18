<script lang="ts">
  import type { AgentPath } from '@pimote/shared';
  import Archive from '@lucide/svelte/icons/archive';
  import Bot from '@lucide/svelte/icons/bot';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import Clock from '@lucide/svelte/icons/clock';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import FilePen from '@lucide/svelte/icons/file-pen';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import Lock from '@lucide/svelte/icons/lock';
  import MessageCircleQuestionMark from '@lucide/svelte/icons/message-circle-question-mark';
  import X from '@lucide/svelte/icons/x';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry, subagentPathKey } from '#lib/stores/session-registry.svelte.js';
  import { elapsed, groupColor, rotationClock, type Entry, type Group, type View } from './rotation-view.js';
  import { rotationGesture, type MenuAnchor } from './rotation-gesture.js';
  import WorkspaceNatureIcon, { workspaceIconKind, workspaceKindLabels } from './WorkspaceNatureIcon.svelte';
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

  const rail = $derived(surface === 'bg-sidebar');
  const railRow = 'group-hover:bg-foreground/10 focus-visible:bg-foreground/10 aria-current:bg-sidebar-accent aria-current:inset-ring-foreground/10 aria-current:inset-ring-1';
  const railAction =
    'text-muted-foreground hover:text-foreground hover:bg-foreground/10 pointer-events-none absolute top-2 right-1.5 grid size-8 place-items-center rounded-md opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100';
  const headers = {
    waiting: { title: 'Waiting', icon: MessageCircleQuestionMark, color: groupColor.waiting },
    done: { title: 'Done', icon: CircleCheck, color: groupColor.done },
    working: { title: 'Working', icon: LoaderCircle, color: groupColor.working },
    parked: { title: 'Parked', icon: Clock, color: groupColor.parked },
    draft: { title: 'Drafts', icon: FilePen, color: groupColor.draft },
  };

  function select(id: string, path: AgentPath | null = null) {
    dismiss?.();
    if (sessionRegistry.viewedSessionId !== id) rotation.select(id);
    sessionRegistry.selectSubagentView(id, path);
  }

  async function archive(entry: Entry, action: Entry['archives'][number]['action']) {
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

{#snippet face(entry: Entry, group: Group)}
  {@const status = headers[group]}
  {@const current = entry === view.current && !sessionRegistry.viewedSubagentAttachment}
  <button
    type="button"
    data-rotation-row
    class="flex min-h-12 w-full flex-col justify-center gap-0.5 rounded-lg px-2.5 py-1.5 text-left text-sm select-none [-webkit-touch-callout:none] {rail
      ? railRow
      : `hover:bg-accent active:bg-accent ${current ? 'bg-secondary' : surface}`}"
    aria-label={entry.name}
    aria-current={current ? 'true' : undefined}
    aria-keyshortcuts="Shift+F10"
    title={`${rail ? `${status.title} · ` : ''}${entry.name} · ${entry.subtitle}`}
    onclick={() => select(entry.id)}
    onauxclick={(event) => {
      if (event.button === 1) void close(entry.id);
    }}
    {@attach rotationGesture('row', (anchor) => menu(entry, anchor))}
  >
    <span class="flex w-full items-center gap-2">
      {#if rail}
        <span class="mt-0.5 size-4 shrink-0 self-start">
          {#if entry.session.workspace}
            {@const kind = workspaceIconKind(entry.session.workspace)}
            <span title={`${workspaceKindLabels[kind]} · ${entry.session.workspaceName}`}>
              <WorkspaceNatureIcon {kind} class="size-4 {status.color}" />
            </span>
          {/if}
        </span>
      {/if}
      <span class="min-w-0 flex-1">
        <span class="block truncate font-medium">{entry.name}</span>
        <span class="text-muted-foreground mt-0.5 block truncate text-xs">{entry.subtitle}</span>
      </span>
      {#if entry.row?.locked}<Lock class="text-muted-foreground size-3.5" />{/if}
      {#if entry.row}
        <time
          class="text-muted-foreground text-xs tabular-nums {rail ? 'min-w-7 text-right group-focus-within:opacity-0 group-hover:opacity-0' : ''}"
          datetime={new Date(entry.row.since).toISOString()}
        >
          {elapsed(entry.row.since, $rotationClock)}
        </time>
      {:else if rail}
        <span class="w-7 shrink-0"></span>
      {/if}
    </span>
    {#if rail}
      {@const { model, contextUsage, lifetimeCostUsd } = entry.session}
      {@const percent = contextUsage?.percent}
      {@const cost = lifetimeCostUsd == null ? null : formatCostUsd(lifetimeCostUsd)}
      {#if model || percent != null || cost}
        <span class="text-muted-foreground flex w-full items-baseline gap-2 pl-6 text-[11px] leading-4 tabular-nums">
          <span class="flex-1 truncate" title={model?.name}>{model?.name ?? ''}</span>
          {#if percent != null}<span title="Context used">{Math.round(percent)}%</span>{/if}
          {#if cost}<span title="Session cost">{cost}</span>{/if}
        </span>
      {/if}
    {/if}
  </button>
{/snippet}

{#each groups as group (group)}
  {@const header = headers[group]}
  {@const entries = view.groups[group]}
  {#if entries.length || (!rail && group !== 'draft')}
    {#if rail}
      <h3 class="flex items-center gap-2 px-2.5 pt-3 pb-1 text-[13px] font-semibold {header.color}">
        <header.icon class="size-4" />{header.title} <span class="font-normal tabular-nums">{entries.length}</span>
        {#if group === 'waiting' && entries.length > 1}<span class="text-muted-foreground ml-auto text-xs font-normal">Oldest first</span>{/if}
      </h3>
    {:else}
      <h3 class="flex items-center gap-1.5 px-2.5 pt-3.5 pb-1.5 text-[13px] font-semibold {header.color}">
        <header.icon class="size-4" />{header.title} · {entries.length}
        {#if group === 'waiting'}<span class="text-muted-foreground ml-auto text-xs font-normal">Oldest first</span>{/if}
      </h3>
    {/if}
    {#each entries as entry (entry.id)}
      {@const swipe = entry.row?.task?.remaining === 1 ? entry.archives.findLast((choice) => !choice.menuOnly) : entry.archives[0]}
      {@const task = swipe?.action.scope === 'task'}
      {#if isMobileViewport()}
        {#key JSON.stringify(swipe?.action)}
          <SwipeableCard
            contextMenu={false}
            actionLeft={{ label: 'Close', icon: X, onAction: () => close(entry.id) }}
            actionRight={swipe && {
              label: task ? 'Archive task' : 'Archive',
              icon: Archive,
              requireTap: task,
              onAction: () => archive(entry, swipe.action),
            }}
          >
            {@render face(entry, group)}
          </SwipeableCard>
        {/key}
      {:else if rail}
        <div class="group relative">
          {@render face(entry, group)}
          {#if group === 'draft'}
            <button type="button" class={railAction} aria-label={`Close session: ${entry.name}`} title="Close session" onclick={() => void close(entry.id)}>
              <X class="size-4" />
            </button>
          {:else}
            <button
              type="button"
              class={railAction}
              aria-label={`Options for ${entry.name}`}
              aria-haspopup="dialog"
              title="Session options (Shift+F10)"
              onclick={(event) => menu(entry, event.currentTarget)}
            >
              <Ellipsis class="size-4" />
            </button>
          {/if}
        </div>
      {:else}
        {@render face(entry, group)}
      {/if}
      {#each sessionRegistry.getSubagentAttachments(entry.id).filter((view) => !view.closed) as child (subagentPathKey(child.path))}
        {@const name = child.path.join(' / ')}
        {@const active = child === sessionRegistry.viewedSubagentAttachment}
        <div class="flex items-center rounded-lg {rail ? 'group relative' : `ml-3 ${active ? 'bg-secondary' : ''}`}">
          <button
            type="button"
            data-rotation-row
            class="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg text-xs max-md:min-h-11 {rail ? `pr-10 pl-5 ${railRow}` : 'hover:bg-accent px-2'}"
            aria-current={active ? 'true' : undefined}
            title={name}
            onclick={() => select(entry.id, child.path)}
          >
            <Bot class="size-4 shrink-0" /><span class="truncate">{name}</span>
          </button>
          <button
            type="button"
            class="text-muted-foreground grid size-8 place-items-center max-md:size-11 {rail
              ? 'hover:text-foreground hover:bg-foreground/10 absolute right-1.5 rounded-md'
              : 'hover:bg-accent rounded-lg'}"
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
