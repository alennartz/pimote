<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { AgentPath, SubagentNodeSnapshot as Agent } from '@pimote/shared';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { agentTree, foldedSummary, groupByStatus, isWorking, resultHeld, rowSummary, type AgentBranch } from '#lib/subagent-view-state.js';
  import { openAgentChat } from '#lib/open-agent-chat.js';
  import { getSessionDisplayName } from '#lib/session-summary.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { ContextMenu } from 'bits-ui';
  import {
    Activity,
    Check,
    ChevronDown,
    ChevronUp,
    CircleAlert,
    CircleDashed,
    Clock3,
    Copy,
    Inbox,
    ListFilter,
    MessageSquareText,
    Network,
    SquareMinus,
    SquarePlus,
    X,
  } from '@lucide/svelte';
  import WorkspaceNatureIcon from './WorkspaceNatureIcon.svelte';
  import AgentInspector from './AgentInspector.svelte';

  let { rootSessionId, showRoot = true, onOpenChat }: { rootSessionId: string; showRoot?: boolean; onOpenChat?: (path: AgentPath) => void } = $props();
  const paneId = $props.id();
  const mobile = $derived(isMobileViewport());
  const rootSession = $derived(sessionRegistry.sessions[rootSessionId]);
  const rootState = $derived(sessionRegistry.subagentRoots[rootSessionId]);
  const rootLabel = $derived(getSessionDisplayName(rootSession) ?? rootSession?.workspaceName ?? 'Root session');
  const viewing = $derived(sessionRegistry.viewedSessionId === rootSessionId);
  const selectedPath = $derived(viewing ? sessionRegistry.getSelectedSubagentPath(rootSessionId) : null);

  const nodes = $derived(rootState?.nodes ?? []);
  const tree = $derived(agentTree(nodes));
  const groups = $derived(groupByStatus(nodes));
  const folded = new SvelteSet<string>();
  let byStatus = $state(false);
  let inspected = $derived(mobile ? undefined : selectedPath?.join('/'));
  let busy = $state(false);
  let actionError = $state('');
  let confirmation = $state<{ action: 'interrupt' | 'teardown'; root: string; node: Agent }>();
  const states = {
    running: ['Running', Activity],
    waiting: ['Waiting', Clock3],
    idle: ['Idle', CircleDashed],
    errored: ['Error', CircleAlert],
    dead: ['Unavailable', CircleAlert],
    held: ['Result held', Inbox],
  } as const;

  $effect(() => {
    if (!confirmation) return;
    const { node, root, action } = confirmation;
    const current = sessionRegistry.getSubagentNode(rootSessionId, node.path);
    if (root !== rootSessionId || current?.incarnation !== node.incarnation || (action === 'interrupt' && (!isWorking(current) || current.sessionId !== node.sessionId)))
      confirmation = undefined;
  });

  let openMenuKey = $state<string | null>(null);
  let copiedKey = $state<string | null>(null);
  let copiedKeyTimer: ReturnType<typeof setTimeout> | null = null;

  /** Copy a child session id and hold the menu open for the confirmation. */
  async function copyIdentity(key: string, sessionId: string | undefined, event?: Event): Promise<void> {
    if (!sessionId) return;
    event?.preventDefault();
    try {
      await navigator.clipboard.writeText(sessionId);
    } catch {
      actionError = 'Could not copy session ID.';
      return;
    }
    copiedKey = key;
    if (copiedKeyTimer) clearTimeout(copiedKeyTimer);
    copiedKeyTimer = setTimeout(() => {
      copiedKey = null;
      if (openMenuKey === key) openMenuKey = null;
    }, 900);
  }

  function setMenuOpen(key: string, open: boolean): void {
    if (open) {
      openMenuKey = key;
    } else if (openMenuKey === key) {
      openMenuKey = null;
    }
  }

  onDestroy(() => {
    if (copiedKeyTimer) clearTimeout(copiedKeyTimer);
  });

  function inspect(path: string) {
    inspected = inspected === path ? undefined : path;
    actionError = '';
  }

  async function reveal(path: AgentPath) {
    if (!path.length) return openChat(path);
    for (let depth = 1; depth < path.length; depth++) folded.delete(path.slice(0, depth).join('/'));
    inspected = path.join('/');
    await tick();
    document.getElementById(paneId + '-' + path.join('/'))?.focus();
  }

  function toggleBranch(path: string) {
    if (folded.has(path)) folded.delete(path);
    else {
      folded.add(path);
      if (inspected?.startsWith(path + '/')) inspected = undefined;
    }
  }

  async function openChat(path: AgentPath): Promise<void> {
    if (!path.length) inspected = undefined;
    if (onOpenChat) return onOpenChat(path);
    if (!path.length) return openAgentChat(rootSessionId, path);
    busy = true;
    try {
      await openAgentChat(rootSessionId, path);
    } finally {
      busy = false;
    }
  }

  async function runAction(node: Agent, action: 'hold' | 'interrupt' | 'teardown'): Promise<void> {
    busy = true;
    actionError = '';
    const { path, incarnation } = node;
    try {
      const response =
        action === 'hold'
          ? await sessionRegistry.setSubagentHold(rootSessionId, path, incarnation, !node.held)
          : action === 'interrupt'
            ? await sessionRegistry.stopSubagent(rootSessionId, path, incarnation, node.sessionId)
            : await sessionRegistry.teardownSubagentView(rootSessionId, path, incarnation);
      if (!response.success) actionError = response.error || `${path.join('/')} is no longer available.`;
    } catch {
      actionError = `Unable to update ${path.join('/')}.`;
    } finally {
      confirmation = undefined;
      busy = false;
    }
  }
</script>

{#snippet identityMenuItems(key: string, sessionId: string | undefined)}
  <ContextMenu.Portal>
    <ContextMenu.Content class="bg-popover text-popover-foreground ring-foreground/10 z-50 min-w-36 overflow-hidden rounded-lg p-1 shadow-md ring-1">
      <ContextMenu.Item
        class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
        onSelect={(event) => void copyIdentity(key, sessionId, event)}
      >
        {#if copiedKey === key}
          <Check class="size-4" />
          Copied session ID
        {:else}
          <Copy class="size-4" />
          Copy session ID
        {/if}
      </ContextMenu.Item>
    </ContextMenu.Content>
  </ContextMenu.Portal>
{/snippet}

{#snippet row(node: Agent, children: AgentBranch[])}
  {@const path = node.path.join('/')}
  {@const id = paneId + '-' + path}
  {@const current = viewing && showRoot && selectedPath?.join('/') === path}
  {@const expanded = inspected === path}
  {@const collapsed = children.length > 0 && folded.has(path)}
  {@const summary = collapsed ? foldedSummary(children) : rowSummary(node)}
  {@const state = resultHeld(node) ? 'held' : node.state}
  {@const [label, Icon] = states[state]}
  <div class="row" class:expanded data-node={path}>
    {#if children.length}
      <button type="button" class="fold" aria-expanded={!collapsed} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${path} team`} onclick={() => toggleBranch(path)}>
        {#if collapsed}<SquarePlus />{:else}<SquareMinus />{/if}
      </button>
    {/if}
    <button
      type="button"
      {id}
      class="inspect"
      aria-label={`Inspect ${path}`}
      aria-describedby={id + '-summary'}
      aria-expanded={expanded}
      aria-controls={expanded ? id + '-details' : undefined}
      onclick={() => inspect(path)}
    >
      <span class="name" title={path}>
        {#if node.persona}
          {#if node.personaIcon}<span data-persona-icon>{node.personaIcon}</span>{:else}<WorkspaceNatureIcon kind="persona" class="text-muted-foreground size-3.5 shrink-0" />{/if}
        {/if}
        {#if (byStatus && node.path.length > 1) || node.persona}
          <span class="secondary max-w-1/2 truncate">
            {byStatus && node.path.length > 1 ? node.path.slice(0, -1).join(' / ') + ' / ' : ''}{node.persona ? node.persona + ':' : ''}
          </span>
        {/if}
        <span class="truncate">{node.path.at(-1)}</span>
        {#if expanded}<ChevronUp />{:else}<ChevronDown />{/if}
      </span>
      <span class="summary" id={id + '-summary'} title={summary}><span class="sr-only">{node.persona ? node.persona + ', ' : ''}{label}. </span>{summary}</span>
      <span class="status" data-state={state} aria-hidden="true"><Icon />{label}</span>
    </button>
    <button
      type="button"
      class="chat"
      aria-current={current ? 'page' : undefined}
      aria-label={`${current ? 'Return to' : 'Open'} ${path} chat`}
      disabled={busy}
      onclick={() => void openChat(node.path)}
    >
      {#if current}Viewing{:else}<MessageSquareText /> Chat{/if}
    </button>
    {#if expanded}
      <section id={id + '-details'} class="col-span-full min-w-0" aria-label="Selected subagent details">
        <AgentInspector
          {rootSessionId}
          {node}
          {busy}
          {current}
          copied={copiedKey === path}
          onCopy={() => void copyIdentity(path, node.sessionId)}
          onHold={() => void runAction(node, 'hold')}
          onConfirm={(action) => (confirmation = { action, root: rootSessionId, node })}
          onJump={(target) => void reveal(target)}
        />
      </section>
    {/if}
  </div>
{/snippet}

{#snippet entry(node: Agent, children: AgentBranch[])}
  {@const path = node.path.join('/')}
  {#if mobile}
    {@render row(node, children)}
  {:else}
    <ContextMenu.Root open={openMenuKey === path} onOpenChange={(open) => setMenuOpen(path, open)}>
      <ContextMenu.Trigger class="block">{@render row(node, children)}</ContextMenu.Trigger>
      {@render identityMenuItems(path, node.sessionId)}
    </ContextMenu.Root>
  {/if}
{/snippet}

{#snippet branches(items: AgentBranch[], depth: number)}
  <ul class="tree" class:deep={depth >= 4} aria-label={depth === 0 ? 'Subagents' : undefined}>
    {#each items as { node, children } (node.incarnation)}
      <li>
        {@render entry(node, children)}
        {#if children.length && !folded.has(node.path.join('/'))}{@render branches(children, depth + 1)}{/if}
      </li>
    {/each}
  </ul>
{/snippet}

<div class="agents">
  {#if showRoot}
    <button
      type="button"
      class="root"
      aria-label="Show root session"
      aria-current={viewing && !selectedPath ? 'page' : undefined}
      disabled={busy}
      onclick={() => void openChat([])}
    >
      <b class="truncate" title={rootLabel}>{rootLabel}</b>
      {#if viewing && !selectedPath}<span class="viewing">Viewing root</span>{:else}<span><MessageSquareText /> Root chat</span>{/if}
    </button>
  {/if}
  {#if nodes.length}
    <div class="switch" role="group" aria-label="Group subagents">
      <button
        type="button"
        aria-pressed={!byStatus}
        onclick={() => {
          byStatus = false;
          if (inspected) void reveal(inspected.split('/'));
        }}
      >
        <Network />Tree
      </button>
      <button type="button" aria-pressed={byStatus} onclick={() => (byStatus = true)}><ListFilter />By status</button>
    </div>
    <div class="list">
      {#if byStatus}
        {#each groups as group (group.label)}
          <h3>{group.label} <span>{group.nodes.length}</span></h3>
          <ul aria-label={group.label}>
            {#each group.nodes as node (node.incarnation)}
              <li>{@render entry(node, [])}</li>
            {/each}
          </ul>
        {/each}
      {:else}
        {@render branches(tree, 0)}
      {/if}
    </div>
  {/if}
  {#if actionError}
    <div role="alert" class="bg-background flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-sm text-(--error-foreground)">
      <span class="min-w-0 [overflow-wrap:anywhere]">{actionError}</span>
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" onclick={() => (actionError = '')}><X class="size-4" /></Button>
    </div>
  {/if}
</div>

{#if confirmation}
  {@const { node, action } = confirmation}
  {@const removing = action === 'teardown'}
  {@const label = (removing ? 'Remove ' : 'Interrupt ') + node.path.join('/')}
  <Dialog.Root open onOpenChange={(open) => !open && (confirmation = undefined)}>
    <Dialog.Content
      class="z-[70] max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:pb-[max(1.5rem,env(safe-area-inset-bottom))]"
      overlayClass="z-[70]"
    >
      <Dialog.Title>{label}?</Dialog.Title>
      <Dialog.Description>
        {#if removing}This stops the agent and removes it from the live session. The saved chat stays available through Resurrect on its subagent card.
        {:else}This stops the current work. The subagent stays on the team and you can continue in its chat.{/if}
      </Dialog.Description>
      <div class="flex justify-end gap-3">
        <Button variant="secondary" class="max-md:min-h-12" onclick={() => (confirmation = undefined)}>Cancel</Button>
        <Button variant="destructive" class="max-md:min-h-12" aria-label={label} disabled={busy} onclick={() => void runAction(node, action)}>
          {removing ? 'Remove agent' : 'Interrupt'}
        </Button>
      </div>
    </Dialog.Content>
  </Dialog.Root>
{/if}

<style>
  .agents {
    --rail: color-mix(in srgb, var(--foreground) 22%, var(--sidebar));
    --soft: color-mix(in srgb, var(--foreground) 5%, transparent);
    display: flex;
    flex: 1;
    min-height: 0;
    min-width: 0;
    flex-direction: column;
    font-size: 13px;
    container-type: inline-size;
  }
  button {
    cursor: pointer;
    border-radius: 6px;
    min-width: 0;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  button:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .root,
  .switch,
  .switch button,
  .root span,
  .name,
  .status,
  .chat,
  .fold,
  h3 {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .root {
    margin: 8px 12px 0;
    padding: 0 4px;
    min-height: 34px;
    justify-content: space-between;
  }
  .root span,
  .chat,
  .switch button,
  h3 {
    font-size: 12px;
    white-space: nowrap;
    font-weight: 500;
  }
  .viewing,
  .chat[aria-current] {
    color: var(--link);
  }
  .viewing:before {
    content: '';
    width: 6px;
    height: 6px;
    background: currentColor;
    border-radius: 50%;
  }
  .switch {
    margin: 11px 12px 7px;
    gap: 2px;
    border: 1px solid var(--border);
    padding: 3px;
    background: var(--soft);
    border-radius: 9px;
  }
  .switch button {
    flex: 1;
    justify-content: center;
    color: var(--muted-foreground);
    min-height: 28px;
  }
  .switch button[aria-pressed='true'] {
    background: var(--background);
    color: var(--foreground);
    box-shadow:
      0 1px 4px var(--shadow-color),
      inset 0 0 0 1px var(--border);
  }
  .switch :global(svg) {
    width: 15px;
    height: 15px;
  }
  .list {
    flex: 1;
    overflow: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    padding: 0 8px max(12px, env(safe-area-inset-bottom));
  }
  h3 {
    margin: 14px 12px 4px;
    color: var(--muted-foreground);
    font-weight: 600;
  }
  h3:first-child {
    margin-top: 6px;
  }
  h3:not(:first-child) {
    border-top: 1px solid var(--border);
    padding-top: 13px;
  }
  h3 span {
    background: var(--soft);
    padding: 1px 6px;
    border-radius: 6px;
  }
  .tree {
    padding-left: 22px;
  }
  .tree.deep {
    padding-left: 0;
  }
  li {
    position: relative;
    min-width: 0;
    margin: 2px 0;
  }
  .tree:not(.deep) > li:before,
  .tree:not(.deep) > li:after {
    content: '';
    position: absolute;
    pointer-events: none;
    left: -11px;
    border-left: 1px solid var(--rail);
  }
  .tree > li:before {
    top: -3px;
    bottom: -3px;
  }
  .tree > li:last-child:before {
    bottom: calc(100% - 21px);
  }
  .tree > li:after {
    top: 14px;
    height: 7px;
    width: 12px;
    border-bottom: 1px solid var(--rail);
    border-radius: 0 0 0 5px;
  }
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    border-radius: 9px;
    padding: 0 5px 0 6px;
    position: relative;
  }
  .fold {
    position: absolute;
    top: 4px;
    left: -23px;
    width: 24px;
    height: 32px;
    justify-content: center;
    z-index: 1;
  }
  .fold :global(svg) {
    background: var(--sidebar);
    color: var(--muted-foreground);
    width: 17px;
    height: 17px;
  }
  .fold:hover :global(svg) {
    color: var(--link);
  }
  .row:hover,
  .root:hover,
  .switch button:hover,
  .chat {
    background: var(--soft);
  }
  .expanded {
    background: color-mix(in srgb, var(--link) 10%, var(--sidebar));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--link) 30%, transparent);
  }
  .inspect {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 3px 8px;
    padding: 10px 4px;
    text-align: left;
  }
  .name {
    min-width: 0;
    font-size: 14px;
    line-height: 20px;
    font-weight: 600;
    gap: 4px;
  }
  .name :global(svg),
  .status :global(svg),
  .chat :global(svg),
  .root :global(svg) {
    width: 13px;
    height: 13px;
    flex: none;
  }
  .name :global(svg),
  .secondary,
  .summary {
    color: var(--muted-foreground);
    font-weight: 400;
  }
  .summary {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
    font-size: 12px;
    line-height: 1.35;
  }
  .status {
    grid-column: 2;
    grid-row: 1/3;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--muted-foreground);
    gap: 4px;
    white-space: nowrap;
  }
  [data-state='running'] {
    color: var(--status-streaming);
  }
  [data-state='waiting'] {
    color: var(--link);
  }
  [data-state='held'] {
    color: var(--status-reconnecting);
  }
  [data-state='errored'],
  [data-state='dead'] {
    color: var(--error-foreground);
  }
  .chat {
    position: relative;
    padding: 3px 7px;
    margin-left: 8px;
    min-height: 26px;
    gap: 4px;
  }
  .chat:hover {
    background: var(--surface-hover);
  }
  @container (width<330px) {
    .chat :global(svg) {
      display: none;
    }
    .chat {
      margin-left: 2px;
      padding-inline: 4px;
    }
    .inspect {
      gap: 3px;
    }
  }
  @container (width<300px) {
    .status {
      grid-column: 1;
      grid-row: auto;
    }
    .inspect {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (width<768px) {
    .switch button,
    .root {
      min-height: 44px;
    }
    .inspect {
      padding-block: 12px;
    }
    .summary,
    .switch button {
      font-size: 13px;
    }
    .name {
      font-size: 15px;
    }
    .fold {
      top: 0;
      height: 44px;
    }
    .chat {
      min-height: 30px;
    }
    .chat::before,
    .chat::after {
      content: '';
      position: absolute;
      inset-inline: 0;
      height: 7px;
    }
    .chat::before {
      bottom: 100%;
    }
    .chat::after {
      top: 100%;
    }
  }
</style>
