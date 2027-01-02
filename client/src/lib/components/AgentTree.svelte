<script lang="ts">
  import { onDestroy, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { AgentPath, SubagentNodeSnapshot as Agent } from '@pimote/shared';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { agentTree, cwdOverride, foldedSummary, failed, isWorking, type AgentBranch } from '#lib/subagent-view-state.js';
  import { openAgentChat } from '#lib/open-agent-chat.js';
  import { getContextTone, getConversationDisplayName } from '#lib/conversation-summary.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { groupStatus } from './rotation-view.js';
  import { ContextMenu } from 'bits-ui';
  import {
    Check,
    ChevronDown,
    ChevronRight,
    ChevronsDownUp,
    ChevronsUpDown,
    CircleAlert,
    CircleOff,
    Copy,
    Folder,
    Hand,
    MessageSquareText,
    OctagonX,
    Trash2,
    X,
  } from '@lucide/svelte';

  interface Props {
    rootConversationId: string;
    showRoot?: boolean;
    onOpenChat?: (path: AgentPath) => void;
    header?: Snippet<[Snippet]>;
  }

  let { rootConversationId, showRoot = true, onOpenChat, header }: Props = $props();
  const paneId = $props.id();
  const rootConversation = $derived(conversationRegistry.conversations[rootConversationId]);
  const rootState = $derived(conversationRegistry.subagentRoots[rootConversationId]);
  const rootLabel = $derived(getConversationDisplayName(rootConversation) ?? rootConversation?.workspaceName ?? 'Root conversation');
  const viewing = $derived(conversationRegistry.viewedConversationId === rootConversationId);
  const selectedPath = $derived(viewing ? conversationRegistry.getSelectedSubagentPath(rootConversationId) : null);

  const nodes = $derived(rootState?.nodes ?? []);
  const tree = $derived(agentTree(nodes));
  const folded = new SvelteSet<string>();
  const parents = $derived(new Set(nodes.filter((n) => n.path.length > 1).map((n) => n.path.slice(0, -1).join('/'))));
  const expandable = $derived([...parents].some((path) => folded.has(path)));
  const working = $derived(nodes.filter(isWorking));
  let busy = $state(false);
  let actionError = $state('');
  let confirmation = $state<{ root: string; node: Agent }>();
  const states = {
    running: { ...groupStatus.active, title: 'Running' },
    waiting: { ...groupStatus.blocked, title: 'Waiting' },
    idle: { ...groupStatus.done, title: 'Idle' },
    errored: { title: 'Error', icon: CircleAlert, color: 'text-(--error-foreground)' },
    dead: { title: 'Unavailable', icon: CircleOff, color: 'text-(--error-foreground)' },
  } as const;

  $effect(() => {
    if (!confirmation) return;
    const { root, node } = confirmation;
    const current = conversationRegistry.getSubagentNode(rootConversationId, node.path);
    if (root !== rootConversationId || current?.incarnation !== node.incarnation || current.conversationId !== node.conversationId || failed(current)) confirmation = undefined;
  });

  let openMenuKey = $state<string | null>(null);
  let copiedKey = $state<string | null>(null);
  let copiedKeyTimer: ReturnType<typeof setTimeout> | null = null;

  /** Copy a child conversation id and hold the menu open for the confirmation. */
  async function copyIdentity(key: string, conversationId: string | undefined, event?: Event): Promise<void> {
    if (!conversationId) return;
    event?.preventDefault();
    try {
      await navigator.clipboard.writeText(conversationId);
    } catch {
      actionError = 'Could not copy conversation ID.';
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
    if (!path.length) return openAgentChat(rootConversationId, path);
    busy = true;
    try {
      await openAgentChat(rootConversationId, path);
    } finally {
      busy = false;
    }
  }

  async function runAction(agents: Agent[], action: 'interrupt' | 'teardown') {
    const root = rootConversationId;
    busy = true;
    actionError = '';
    confirmation = undefined;
    try {
      const results = await Promise.allSettled(
        agents.map(({ path, incarnation, conversationId }) =>
          action === 'interrupt' ? conversationRegistry.stopSubagent(root, path, incarnation, conversationId) : conversationRegistry.teardownSubagentView(root, path, incarnation),
        ),
      );
      const errors = results.flatMap((result, i) => {
        if (result.status === 'fulfilled' && result.value.success) return [];
        return [agents[i].path.join('/')];
      });
      if (errors.length && root === rootConversationId) actionError = `Could not ${action === 'interrupt' ? 'interrupt' : 'remove'} ${errors.join(', ')}.`;
    } finally {
      busy = false;
    }
  }
</script>

{#snippet identityMenuItems(key: string, node: Agent)}
  {@const conversationId = node.conversationId}
  <ContextMenu.Portal>
    <ContextMenu.Content class="bg-popover text-popover-foreground ring-foreground/10 z-[70] min-w-36 overflow-hidden rounded-lg p-1 shadow-md ring-1">
      <ContextMenu.Item
        class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
        onSelect={(event) => void copyIdentity(key, conversationId, event)}
      >
        {#if copiedKey === key}
          <Check class="size-4" />
          Copied conversation ID
        {:else}
          <Copy class="size-4" />
          Copy conversation ID
        {/if}
      </ContextMenu.Item>
      {#if viewing && selectedPath?.join('/') === key}
        <ContextMenu.Item
          class="focus:bg-accent flex items-center gap-2 rounded-md px-2 py-1.5 text-sm"
          onSelect={() => void conversationRegistry.closeSubagentView(rootConversationId, node.path)}
        >
          <X class="size-4" />Close view
        </ContextMenu.Item>
      {/if}
      {#if !failed(node)}
        <ContextMenu.Item
          class="focus:bg-accent flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-(--error-foreground)"
          disabled={busy}
          onSelect={() => (confirmation = { root: rootConversationId, node })}
        >
          <Trash2 class="size-4" />Remove subagent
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
  {@const status = states[node.state]}
  {@const parent = node.path.length > 1 ? conversationRegistry.getSubagentNode(rootConversationId, node.path.slice(0, -1)) : undefined}
  {@const model = rootConversation?.model}
  {@const differentModel = node.model && (parent ? node.model !== parent.model : ![model?.name, model?.id, model && model.provider + '/' + model.id].includes(node.model))}
  {@const cwd = cwdOverride(node.cwd, node.path.length === 1 ? rootState?.rootCwd : parent?.cwd)}
  <ContextMenu.Root open={openMenuKey === path} onOpenChange={(open) => setMenuOpen(path, open)}>
    <ContextMenu.Trigger class="block">
      <div class="row" class:current data-node={path}>
        {#if children.length}
          <button
            type="button"
            class="fold"
            aria-expanded={!collapsed}
            aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${path} subagents`}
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
            <span class="status {status.color}" title={status.title}>
              <status.icon class={node.state === 'running' ? 'motion-safe:animate-spin' : ''} /><span class="sr-only">{status.title}</span>
            </span>
            <span class="name flex min-w-0" title={node.persona ? node.persona + ': ' + path : path}>
              {#if node.personaIcon}<span class="mr-1">{node.personaIcon}</span>{/if}
              {#if node.persona}
                <span class="text-muted-foreground flex min-w-0"><span class="truncate">{node.persona}</span>:</span>
              {/if}
              <span class="truncate">{node.path.at(-1)}</span>
            </span>
            {#if node.held}<span class="held" title="Results held"><Hand /><span class="sr-only">Held</span></span>{/if}
            <span class="cost">{node.usage ? '$' + node.usage.cost.toFixed(2) : '—'}</span>
            <span class="context" title="Context usage" data-tone={getContextTone(node.contextFill)}>
              {node.contextFill !== undefined ? node.contextFill + '%' : '—'}<span class="sr-only"> context</span>
            </span>
          </span>
          {#if differentModel || cwd}
            <span class="meta overrides">
              {#if differentModel && node.model}
                <span class="truncate" title={node.model}>{node.model.slice(node.model.indexOf('/') + 1)}</span>
              {/if}
              {#if cwd}
                {#if differentModel}<span aria-hidden="true">·</span>{/if}
                <span class="directory" title={node.cwd}><Folder /><bdi dir="rtl" class="truncate"><bdi dir="ltr">{cwd}</bdi></bdi></span>
              {/if}
            </span>
          {/if}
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

{#snippet bulkActions()}
  {#if parents.size}
    {@const label = expandable ? 'Expand all' : 'Collapse all'}
    <Button variant="ghost" size="icon" class="text-muted-foreground max-md:size-11" aria-label={label} title={label} onclick={toggleAll}>
      {#if expandable}<ChevronsUpDown aria-hidden="true" />{:else}<ChevronsDownUp aria-hidden="true" />{/if}
    </Button>
  {/if}
  {#if working.length}
    <Button
      variant="ghost"
      size="icon"
      class="text-(--error-foreground) hover:bg-(--error-foreground)/12 hover:text-(--error-foreground) max-md:size-11"
      aria-label="Interrupt all"
      title="Interrupt all"
      disabled={busy}
      onclick={() => void runAction(working, 'interrupt')}
    >
      <OctagonX aria-hidden="true" />
    </Button>
  {/if}
{/snippet}

{@render header?.(bulkActions)}
<div class="agents">
  {#if showRoot}
    <div class="root-row" class:current={viewing && !selectedPath}>
      <button
        type="button"
        class="root"
        aria-label="Show root conversation"
        aria-describedby={`${paneId}-root`}
        aria-current={viewing && !selectedPath ? 'page' : undefined}
        title={rootLabel}
        disabled={busy}
        onclick={() => void openChat([])}
      >
        <MessageSquareText aria-hidden="true" />
        <span class="name truncate" id={`${paneId}-root`}>{rootLabel}</span>
      </button>
      {#if !header}{@render bulkActions()}{/if}
    </div>
  {/if}
  {#if nodes.length}<div class="list">{@render branches(tree, 0)}</div>{/if}
  {#if actionError}
    <div role="alert" class="bg-background flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-sm text-(--error-foreground)">
      <span class="min-w-0 [overflow-wrap:anywhere]">{actionError}</span>
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" onclick={() => (actionError = '')}><X class="size-4" /></Button>
    </div>
  {/if}
</div>

{#if confirmation}
  {@const node = confirmation.node}
  {@const label = 'Remove ' + node.path.join('/')}
  <Dialog.Root open onOpenChange={(open) => !open && (confirmation = undefined)}>
    <Dialog.Content
      class="z-[70] max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:pb-[max(1.5rem,env(safe-area-inset-bottom))]"
      overlayClass="z-[70]"
    >
      <Dialog.Title>{label}?</Dialog.Title>
      <Dialog.Description>
        This stops the subagent and removes it from the live conversation. The saved chat stays available through Resurrect on its subagent card.
      </Dialog.Description>
      <div class="flex justify-end gap-3">
        <Button variant="secondary" class="max-md:min-h-12" onclick={() => (confirmation = undefined)}>Cancel</Button>
        <Button variant="destructive" class="max-md:min-h-12" aria-label={label} disabled={busy} onclick={() => void runAction([node], 'teardown')}>Remove subagent</Button>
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
  .root-row,
  .line,
  .directory,
  .fold,
  .stop {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .root-row {
    flex-shrink: 0;
    padding: 4px 4px 0;
    gap: 0;
  }
  .root {
    flex: 1;
    min-height: max(36px, var(--hit));
    padding-inline: 10px;
    color: var(--muted-foreground);
    text-align: left;
  }
  .current .name {
    color: var(--link);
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
    align-items: start;
    border-radius: 6px;
  }
  .chat::before {
    content: '';
    position: absolute;
    inset: 0;
  }
  .row .stop {
    grid-area: 1 / 3;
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
  .row.current,
  .current .root {
    background: color-mix(in srgb, var(--link) 11%, transparent);
  }
  .fold,
  .stop {
    justify-content: center;
    min-height: var(--hit);
    color: var(--muted-foreground);
  }
  .chat {
    grid-area: 1 / 2 / 2 / -1;
    text-align: left;
    padding-inline: 3px;
  }
  .line {
    min-height: var(--hit);
    margin-right: var(--hit);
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
  .held {
    color: var(--status-reconnecting);
  }
  .context,
  .meta {
    color: var(--muted-foreground);
  }
  .context[data-tone='warning'] {
    color: var(--status-reconnecting);
  }
  .context[data-tone='critical'],
  .stop {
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
    margin: -4px 4px 4px 21px;
    font-size: 11.5px;
    line-height: 17px;
    overflow-wrap: anywhere;
  }
  .overrides {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .overrides > .truncate {
    flex-shrink: 0;
    max-width: 100%;
  }
  .overrides > .truncate:not(:last-child) {
    max-width: 55%;
  }
  .directory {
    min-width: 0;
    gap: 4px;
  }
  .directory :global(svg) {
    width: 12px;
  }
  @media (hover: hover) {
    .root-row:not(.current) .root:hover,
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
