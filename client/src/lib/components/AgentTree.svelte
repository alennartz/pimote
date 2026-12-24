<script lang="ts">
  import { onDestroy } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { AgentPath, SubagentNodeSnapshot as Agent } from '@pimote/shared';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { agentTree, foldedSummary, failed, isWorking, type AgentBranch } from '#lib/subagent-view-state.js';
  import { openAgentChat } from '#lib/open-agent-chat.js';
  import { getContextTone, getSessionDisplayName } from '#lib/session-summary.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { ContextMenu } from 'bits-ui';
  import {
    Activity,
    Check,
    ChevronDown,
    ChevronRight,
    ChevronsDownUp,
    ChevronsUpDown,
    CircleAlert,
    CircleDashed,
    CircleOff,
    Clock3,
    Copy,
    Folder,
    Hand,
    MessageSquareText,
    OctagonX,
    Trash2,
    X,
  } from '@lucide/svelte';

  let { rootSessionId, showRoot = true, onOpenChat }: { rootSessionId: string; showRoot?: boolean; onOpenChat?: (path: AgentPath) => void } = $props();
  const paneId = $props.id();
  const rootSession = $derived(sessionRegistry.sessions[rootSessionId]);
  const rootState = $derived(sessionRegistry.subagentRoots[rootSessionId]);
  const rootLabel = $derived(getSessionDisplayName(rootSession) ?? rootSession?.workspaceName ?? 'Root session');
  const viewing = $derived(sessionRegistry.viewedSessionId === rootSessionId);
  const selectedPath = $derived(viewing ? sessionRegistry.getSelectedSubagentPath(rootSessionId) : null);

  const nodes = $derived(rootState?.nodes ?? []);
  const tree = $derived(agentTree(nodes));
  const folded = new SvelteSet<string>();
  const parents = $derived(new Set(nodes.filter((n) => n.path.length > 1).map((n) => n.path.slice(0, -1).join('/'))));
  const expandable = $derived([...parents].some((path) => folded.has(path)));
  const working = $derived(nodes.filter(isWorking));
  let busy = $state(false);
  let actionError = $state('');
  let confirmation = $state<{ root: string; action: 'interrupt' | 'teardown'; targets: Agent[] }>();
  const targets = $derived(
    confirmation?.root === rootSessionId
      ? confirmation.targets.filter((target) => {
          const current = sessionRegistry.getSubagentNode(rootSessionId, target.path);
          return (
            current?.incarnation === target.incarnation && current.sessionId === target.sessionId && (confirmation?.action === 'teardown' ? !failed(current) : isWorking(current))
          );
        })
      : [],
  );
  const states = {
    running: ['Running', Activity],
    waiting: ['Waiting', Clock3],
    idle: ['Idle', CircleDashed],
    errored: ['Error', CircleAlert],
    dead: ['Unavailable', CircleOff],
  } as const;

  $effect(() => {
    if (confirmation && !targets.length) confirmation = undefined;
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

  function toggleAll() {
    if (expandable) folded.clear();
    else for (const path of parents) folded.add(path);
  }

  async function openChat(path: AgentPath): Promise<void> {
    if (onOpenChat) return onOpenChat(path);
    if (!path.length) return openAgentChat(rootSessionId, path);
    busy = true;
    try {
      await openAgentChat(rootSessionId, path);
    } finally {
      busy = false;
    }
  }

  async function runAction(agents: Agent[], action: 'interrupt' | 'teardown') {
    const root = rootSessionId;
    busy = true;
    actionError = '';
    confirmation = undefined;
    try {
      const results = await Promise.allSettled(
        agents.map(({ path, incarnation, sessionId }) =>
          action === 'interrupt' ? sessionRegistry.stopSubagent(root, path, incarnation, sessionId) : sessionRegistry.teardownSubagentView(root, path, incarnation),
        ),
      );
      const errors = results.flatMap((result, i) => {
        if (result.status === 'fulfilled' && result.value.success) return [];
        return [agents[i].path.join('/')];
      });
      if (errors.length && root === rootSessionId) actionError = `Could not ${action === 'interrupt' ? 'interrupt' : 'remove'} ${errors.join(', ')}.`;
    } finally {
      busy = false;
    }
  }
</script>

{#snippet identityMenuItems(key: string, node: Agent)}
  {@const sessionId = node.sessionId}
  <ContextMenu.Portal>
    <ContextMenu.Content class="bg-popover text-popover-foreground ring-foreground/10 z-[70] min-w-36 overflow-hidden rounded-lg p-1 shadow-md ring-1">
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
      {#if viewing && selectedPath?.join('/') === key}
        <ContextMenu.Item
          class="focus:bg-accent flex items-center gap-2 rounded-md px-2 py-1.5 text-sm"
          onSelect={() => void sessionRegistry.closeSubagentView(rootSessionId, node.path)}
        >
          <X class="size-4" />Close view
        </ContextMenu.Item>
      {/if}
      {#if !failed(node)}
        <ContextMenu.Item
          class="focus:bg-accent flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-(--error-foreground)"
          disabled={busy}
          onSelect={() => (confirmation = { root: rootSessionId, action: 'teardown', targets: [node] })}
        >
          <Trash2 class="size-4" />Remove agent
        </ContextMenu.Item>
      {/if}
    </ContextMenu.Content>
  </ContextMenu.Portal>
{/snippet}

{#snippet row(node: Agent, children: AgentBranch[])}
  {@const path = node.path.join('/')}
  {@const id = paneId + '-' + path}
  {@const current = viewing && selectedPath?.join('/') === path}
  {@const collapsed = children.length > 0 && folded.has(path)}
  {@const [label, Icon] = states[node.state]}
  {@const parent = node.path.length > 1 ? sessionRegistry.getSubagentNode(rootSessionId, node.path.slice(0, -1)) : undefined}
  {@const model = rootSession?.model}
  {@const differentModel = node.model && (parent ? node.model !== parent.model : ![model?.name, model?.id, model && model.provider + '/' + model.id].includes(node.model))}
  {@const cwd = node.cwd !== (parent ? parent.cwd : rootState?.rootCwd) ? node.cwd : undefined}
  <ContextMenu.Root open={openMenuKey === path} onOpenChange={(open) => setMenuOpen(path, open)}>
    <ContextMenu.Trigger class="block">
      <div class="row" class:current data-node={path}>
        {#if children.length}
          <button
            type="button"
            class="fold"
            aria-expanded={!collapsed}
            aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${path} team`}
            onclick={() => (collapsed ? folded.delete(path) : folded.add(path))}
          >
            {#if collapsed}<ChevronRight />{:else}<ChevronDown />{/if}
          </button>
        {/if}
        <button
          type="button"
          class="chat"
          aria-current={current ? 'page' : undefined}
          aria-label={`${current ? 'Return to' : 'Open'} ${path} chat`}
          aria-describedby={id}
          onclick={() => void openChat(node.path)}
        >
          <span class="line" {id}>
            <span class="status" data-state={node.state} title={label}><Icon /><span class="sr-only">{label}</span></span>
            <span class="name truncate" title={node.persona ? node.persona + ': ' + path : path}>
              {#if node.personaIcon}{node.personaIcon}
              {/if}{node.path.at(-1)}
            </span>
            {#if node.held}<span class="held" title="Results held"><Hand /><span class="sr-only">Held</span></span>{/if}
            <span class="cost">{node.usage ? '$' + node.usage.cost.toFixed(2) : '—'}</span>
            <span class="context" title="Context usage" data-tone={getContextTone(node.contextFill)}>
              {node.contextFill !== undefined ? node.contextFill + '%' : '—'}<span class="sr-only"> context</span>
            </span>
          </span>
          {#if differentModel}<span class="meta truncate" title={node.model}>{node.model}</span>{/if}
          {#if cwd}<span class="meta directory" title={cwd}><Folder /><bdi dir="rtl" class="truncate"><bdi dir="ltr">{cwd}</bdi></bdi></span>{/if}
          {#if collapsed}<span class="meta">{foldedSummary(children)}</span>{/if}
        </button>
        {#if isWorking(node)}
          <button type="button" class="stop" title="Interrupt" aria-label={'Interrupt ' + path} disabled={busy} onclick={() => void runAction([node], 'interrupt')}>
            <OctagonX />
          </button>
        {/if}
      </div>
    </ContextMenu.Trigger>
    {@render identityMenuItems(path, node)}
  </ContextMenu.Root>
{/snippet}

{#snippet branches(items: AgentBranch[], depth: number)}
  <ul class="tree" class:deep={depth >= 4} aria-label={depth === 0 ? 'Subagents' : undefined}>
    {#each items as { node, children } (node.incarnation)}
      <li>
        {@render row(node, children)}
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
    <div class="toolbar">
      {#if parents.size}<button type="button" onclick={toggleAll}>
          {#if expandable}<ChevronsUpDown />Expand all{:else}<ChevronsDownUp />Collapse all{/if}
        </button>{/if}
      {#if working.length}<button type="button" class="stop" disabled={busy} onclick={() => (confirmation = { root: rootSessionId, action: 'interrupt', targets: working })}>
          <OctagonX />Interrupt all
        </button>{/if}
    </div>
    <div class="list">{@render branches(tree, 0)}</div>
  {/if}
  {#if actionError}
    <div role="alert" class="bg-background flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-sm text-(--error-foreground)">
      <span class="min-w-0 [overflow-wrap:anywhere]">{actionError}</span>
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" onclick={() => (actionError = '')}><X class="size-4" /></Button>
    </div>
  {/if}
</div>

{#if confirmation && targets.length}
  {@const removing = confirmation.action === 'teardown'}
  {@const label = removing ? 'Remove ' + targets[0].path.join('/') : 'Interrupt all'}
  <Dialog.Root open onOpenChange={(open) => !open && (confirmation = undefined)}>
    <Dialog.Content
      class="z-[70] max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:pb-[max(1.5rem,env(safe-area-inset-bottom))]"
      overlayClass="z-[70]"
    >
      <Dialog.Title>{label}?</Dialog.Title>
      <Dialog.Description>
        {#if removing}This stops the agent and removes it from the live session. The saved chat stays available through Resurrect on its subagent card.
        {:else}Stop work for {targets.length} active {targets.length === 1 ? 'subagent' : 'subagents'}, including those in collapsed branches. Their chats stay available. The root
          session keeps running.{/if}
      </Dialog.Description>
      <div class="flex justify-end gap-3">
        <Button variant="secondary" class="max-md:min-h-12" onclick={() => (confirmation = undefined)}>Cancel</Button>
        <Button variant="destructive" class="max-md:min-h-12" aria-label={label} disabled={busy} onclick={() => void runAction(targets, removing ? 'teardown' : 'interrupt')}>
          {removing ? 'Remove agent' : 'Interrupt all'}
        </Button>
      </div>
    </Dialog.Content>
  </Dialog.Root>
{/if}

<style>
  .agents {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
    font-size: 13px;
    --soft: color-mix(in srgb, var(--foreground) 5%, transparent);
    --hit: 32px;
  }
  button {
    cursor: pointer;
    border-radius: 6px;
    min-width: 0;
  }
  button:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .agents :global(svg) {
    width: 15px;
    height: 15px;
    flex: none;
  }
  .root,
  .root span,
  .toolbar,
  .toolbar button,
  .line,
  .directory,
  .fold,
  .stop {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .root,
  .toolbar {
    justify-content: space-between;
    padding: 4px 6px;
  }
  .root {
    min-height: 40px;
    padding-inline: 12px;
  }
  .root span,
  .toolbar button {
    font-size: 12px;
    white-space: nowrap;
    color: var(--muted-foreground);
  }
  .root .viewing,
  .current .name {
    color: var(--link);
  }
  .toolbar {
    border-block: 1px solid var(--border);
  }
  .toolbar:empty {
    display: none;
  }
  .toolbar button {
    min-height: var(--hit);
    padding-inline: 6px;
  }
  .toolbar .stop {
    margin-left: auto;
  }
  .list {
    overflow: auto;
    min-height: 0;
    padding: 4px;
  }
  .tree .tree {
    margin-left: 12px;
    border-left: 1px solid var(--border);
  }
  .tree.deep {
    margin-left: 3px;
  }
  .row {
    position: relative;
    display: grid;
    grid-template-columns: 24px minmax(0, 1fr) var(--hit);
    align-items: center;
    border-radius: 6px;
  }
  .chat::before {
    content: '';
    position: absolute;
    inset: 0;
  }
  .row .stop,
  .fold {
    position: relative;
    z-index: 1;
  }
  .line,
  .meta {
    position: relative;
  }
  .row.current {
    background: color-mix(in srgb, var(--link) 11%, transparent);
  }
  .fold,
  .stop {
    justify-content: center;
    min-height: var(--hit);
    color: var(--muted-foreground);
  }
  .chat {
    grid-column: 2;
    text-align: left;
    min-height: var(--hit);
    padding: 5px 3px;
  }
  .line {
    font-variant-numeric: tabular-nums;
  }
  .name {
    font-weight: 500;
    flex: 1;
  }
  .status,
  .held {
    flex: none;
  }
  .status[data-state='running'] {
    color: var(--status-streaming);
  }
  .status[data-state='waiting'] {
    color: var(--link);
  }
  .held {
    color: var(--status-reconnecting);
  }
  .status[data-state='idle'],
  .context,
  .meta {
    color: var(--muted-foreground);
  }
  .context[data-tone='warning'] {
    color: var(--status-reconnecting);
  }
  .context[data-tone='critical'],
  .status[data-state='dead'],
  .status[data-state='errored'],
  .stop,
  .toolbar .stop {
    color: var(--error-foreground);
  }
  .cost,
  .context {
    font-size: 12px;
    text-align: right;
  }
  .context {
    min-width: 4ch;
    margin-right: 4px;
  }
  .meta {
    display: block;
    margin-left: 21px;
    font-size: 11.5px;
    line-height: 17px;
    overflow-wrap: anywhere;
  }
  .directory {
    display: flex;
  }
  .directory :global(svg) {
    width: 12px;
  }
  @media (hover: hover) {
    .root:hover,
    .toolbar button:hover,
    .row:not(.current):hover,
    .fold:hover {
      background: var(--soft);
    }
    .stop:hover {
      background: color-mix(in srgb, var(--error-foreground) 12%, transparent);
    }
  }
  @media (max-width: 767px), (pointer: coarse) {
    .agents {
      --hit: 40px;
      font-size: 14px;
    }
    .row {
      grid-template-columns: 30px minmax(0, 1fr) var(--hit);
    }
    .tree .tree {
      margin-left: 14px;
    }
    .tree.deep {
      margin-left: 3px;
    }
    .agents :global(svg) {
      width: 17px;
      height: 17px;
    }
  }
</style>
