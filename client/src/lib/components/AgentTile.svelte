<script lang="ts">
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import Clock from '@lucide/svelte/icons/clock';
  import CornerDownRight from '@lucide/svelte/icons/corner-down-right';
  import Cpu from '@lucide/svelte/icons/cpu';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import Network from '@lucide/svelte/icons/network';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { recentTurnCost, type LiveGuest, type AgentPath, type SubagentStepEvent, type SubagentNodeSnapshot } from '@pimote/shared';
  import AgentTile from './AgentTile.svelte';
  import { isActiveSubagent, subagentGrid } from './agent-grid.js';
  import BoardTraces from './BoardTraces.svelte';
  import { agentHue, type Visit } from './live-visits.svelte.js';
  import LiveAgentFeed from './LiveAgentFeed.svelte';
  import { conversationPrice } from '#lib/conversation-price.js';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import { conversationUsage } from '#lib/usage-summary.js';
  import WorkingAgentDetails from './WorkingAgentDetails.svelte';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { formatTokenCount, getContextTone } from '#lib/conversation-summary.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { conversationRegistry, subagentPathKey, type TrackedSubagent } from '#lib/stores/conversation-registry.svelte.js';
  import { elapsed, groupStatus, rotationClock, type Entry } from './rotation-view.js';

  let {
    entry,
    node,
    nodes,
    guests = [],
    teamRun,
    onOpenChat,
  }: {
    entry: Entry;
    node?: SubagentNodeSnapshot;
    nodes: TrackedSubagent[];
    guests?: Visit[];
    teamRun?: LiveGuest;
    onOpenChat: (path: AgentPath) => void;
  } = $props();
  const present = $derived(guests.filter((guest) => guest.running));
  const guestStatus = $derived(
    !guests.length || entry.row?.phase === 'active' || entry.conversation.isStreaming
      ? undefined
      : present.length > 1
        ? `${present.length} guests working`
        : present.length
          ? `${present[0].name} is working…`
          : `${guests[0].name} replied`,
  );
  const depth = $derived(node?.path.length ?? 0);
  const children = $derived(nodes.filter((child) => child.path.length === depth + 1));
  const branches = $derived(
    Map.groupBy(
      nodes.filter((child) => child.path.length > depth + 1),
      (child) => child.path[depth],
    ),
  );
  let article = $state<HTMLElement>();
  let group = $state<HTMLElement>();
  let tileWidth = $state(0);
  let tileHeight = $state(0);
  const narrow = $derived(tileWidth < 554);
  const side = $derived(tileWidth >= 800 && tileWidth > tileHeight * 1.5);
  const grid = $derived.by(() => {
    const w = tileWidth * (side ? 0.3 : 1);
    const h = narrow ? Math.min(tileHeight - 144, tileHeight * 0.4) : tileHeight * (side ? 1 : 0.3);
    const hasNestedWork = children.some((child) => isActiveSubagent(child) && branches.get(child.path[depth])?.some(isActiveSubagent));
    return subagentGrid(children, Math.max(0, w - 12), Math.max(0, h - 12), narrow, hasNestedWork);
  });
  const shown = $derived(grid.shown);
  const board = $derived.by(() => {
    if (!shown.length) return;
    const path = subagentPathKey(node?.path ?? []);
    return conversationRegistry.subagentRoots[entry.id]?.boards.teams.find((team) => subagentPathKey(team.parentPath) === path);
  });
  const traceLayout = $derived(JSON.stringify([board?.boardId, tileWidth, tileHeight, shown.map((child) => [child.path[depth], child.incarnation])]));
  const hiddenActive = $derived.by(() => {
    if (!node) return 0;
    const visible = new Set(shown.map((child) => child.path[depth]));
    return nodes.filter((child) => isActiveSubagent(child) && !visible.has(child.path[depth])).length;
  });
  const id = $props.id();
  const root = $derived(entry.conversation);
  const conversation = $derived.by(() => {
    if (!node) return root;
    const child = conversationRegistry.getSubagentAttachment(entry.id, node.path);
    if (child && !child.closed && child.conversationId === node.conversationId && child.incarnation === node.incarnation) return child;
  });
  const name = $derived(node ? node.path.at(-1) : entry.name);
  const parent = $derived(node ? [entry.name, ...node.path.slice(0, -1)].join(' / ') : entry.subtitle);
  const task = $derived(node ? undefined : rotation.snapshot.tasks.find((item) => item.path === root.workspacePath));
  const primary = $derived(task?.primary.split('/').at(-1));
  const label = $derived(node ? `${parent} / ${name}` : entry.name);
  const phase = $derived(node?.state ?? entry.row?.phase);
  const waiting = $derived(phase === 'waiting' || phase === 'blocked');
  const settled = $derived(node?.state === 'idle' || node?.state === 'errored');
  let width = $state(0);
  let height = $state(0);
  const sidebar = $derived(width >= 720 && height >= 340);
  const roomy = $derived(sidebar || (width >= 470 && height >= 600));
  const updated = $derived(roomy && conversation?.lastBotActivityTimestamp ? new Date(conversation.lastBotActivityTimestamp).toLocaleTimeString() : null);
  const model = $derived(node ? node.model : root.model?.name);
  const level = $derived(node ? node.thinkingLevel : root.thinkingLevel);
  const usage = $derived(conversationUsage(root, null));
  const context = $derived(node ? node.contextFill : usage.percent);
  const cost = $derived(node ? node.usage?.cost : usage.totalCostUsd);
  const price = $derived(conversationPrice(cost, rotation.snapshot.costBands));
  let observed = $state.raw<SubagentStepEvent['step']>(null);
  const mean = $derived(conversation ? recentTurnCost(conversation.messages, (message) => message) : observed?.recentCost);
  const tokens = $derived(node ? node.usage : usage.tokenBreakdown);
</script>

<div class="conversation" class:side class:expanded={shown.length > 0} class:narrow bind:clientWidth={tileWidth} bind:clientHeight={tileHeight}>
  <article class="agent" bind:this={article} bind:clientWidth={width} bind:clientHeight={height}>
    {#if teamRun}
      {@const run = teamRun}
      {@const post = run.requestId ? root.messages.findLast((message) => message.entryId === run.requestId) : undefined}
      <div class="panel" class:waiting={run.queued}>
        <div class="heading">
          <ParticipantIcon id={run.agentId} class="size-6 shrink-0 rounded-full" />
          <strong class="truncate">{run.name}</strong>
          {#if run.since}
            <span class="inline-flex items-center gap-1" title="Time since request">
              <Clock class="size-3" />{$rotationClock - run.since < 60_000 ? '<1m' : elapsed(run.since, $rotationClock)}
            </span>
          {/if}
        </div>
        <div class="mt-2 flex items-center gap-2.5">
          <span class="signal"></span>
          <span class="truncate">{run.queued ? 'Queued' : run.activity ? `${run.activity}…` : 'Working…'}</span>
        </div>
        {#if post}
          <LiveAgentFeed {id} rootId={entry.id} teamPost={post} />
        {/if}
      </div>
      {#if run.requestId}
        <button
          type="button"
          class="absolute inset-0 size-full cursor-pointer"
          aria-label={`Show request for ${run.name}`}
          aria-describedby={post ? id : undefined}
          onclick={() => onOpenChat([])}
        ></button>
      {/if}
    {:else}
      <div class="panel" class:waiting class:settled class:errored={phase === 'errored'} class:roomy class:sidebar>
        <div class="heading">
          {#if !node && entry.agentChat}
            <span data-resident={entry.id} class="size-6 shrink-0"></span>
          {:else}
            <span class="signal"></span>
          {/if}
          <strong class="truncate">
            {name}
          </strong>
          {#if !node && nodes.length}
            {@const count = nodes.length === 1 ? '1 subagent' : `All ${nodes.length} subagents`}
            <span
              class="subagent-count text-status-active relative z-10 inline-flex shrink-0 cursor-default items-center px-1.5 font-medium"
              aria-label={`${count} for ${label}`}
              title={count}
            >
              <span class="all">{count}</span>
              <span class="compact"><Network class="size-3.5" />{nodes.length}</span>
            </span>
          {:else if hiddenActive}
            {@const count = `${hiddenActive} ${hiddenActive === 1 ? 'subagent' : 'subagents'}`}
            <span class="descendants" title={count} aria-label={count}><CornerDownRight class="size-3" />{hiddenActive}</span>
          {/if}
          {#if node?.held}<span class="held">Held</span>{/if}
          {#if settled}<span class="state">{phase === 'errored' ? 'Errored' : 'Idle'}</span>
          {:else if waiting || roomy}<span class="state">{node ? (waiting ? 'Waiting' : 'Running') : groupStatus[entry.row?.phase ?? 'active'].title}</span>{/if}
          {#if !node && entry.row?.phase === 'active'}
            <span class="elapsed" title="Time working"><Clock class="size-3" />{$rotationClock - entry.row.since < 60_000 ? '<1m' : elapsed(entry.row.since, $rotationClock)}</span>
          {/if}
          {#if price}<span class="price" data-band={price.band} style:--price-color={price.color} title="Total cost" aria-label={`Total cost: ${price.label}`}>
              {price.label}
            </span>{/if}
          <ArrowUpRight class="open size-4 shrink-0" />
        </div>
        <div class="lineage">
          {#if node}<CornerDownRight class="size-3 shrink-0" />{/if}
          {#if present.length}
            <span class="presence" title={present.map((guest) => guest.name).join(', ')}>
              {#each present.slice(0, 4) as guest (guest.agentId)}<i class="live-agent-tone" style:--agent-hue={agentHue(guest.agentId)} aria-label="{guest.name} active here"
                ></i>{/each}
              {#if present.length > 4}+{present.length - 4}{/if}
            </span>
          {/if}
          {#if primary}<span class="primary truncate">{primary}</span><span>›</span>{/if}
          <span class="truncate">{task?.name ?? parent}</span>
          {#if node?.persona}<span class="truncate">· {node.persona}</span>
          {:else if !roomy && !node && !primary && root.gitBranch && hasConversationFeature(root, 'changeHistory')}
            <GitBranch class="size-3 shrink-0" /><span class="truncate">{root.gitBranch}</span>
          {/if}
          {#if roomy && !node}
            {#if entry.row?.locked}<span>· Locked</span>{/if}
            {@const queued = root.chat?.pending.length ?? root.pendingSteeringMessages.length}
            {#if queued}<span>· {queued} queued</span>{/if}
          {/if}
          <span class="ml-auto flex shrink-0 items-center gap-3 text-xs">
            {#if updated}<span class="updated">Last activity {updated}</span>{/if}
            {#if mean}<span class="turn-cost">Avg {formatCostUsd(mean.meanUsd)}/turn · last {mean.turns}</span>{/if}
          </span>
        </div>

        <LiveAgentFeed {id} rootId={entry.id} {conversation} {node} {guestStatus} bind:observed />
        {#if guests.length}
          <div data-visit={entry.id}></div>
        {/if}
        {#if roomy}
          <WorkingAgentDetails {entry} {node} {conversation} {sidebar} compact={height < 600} />
        {:else if model || context != null || tokens}
          <span class="stats">
            <span class="model truncate" title={model}>
              {#if model}<Cpu class="size-3.5 shrink-0" /><span class="truncate">{model}</span>{/if}
              {#if level && level !== 'off'}<span class="level">· {level}</span>{/if}
            </span>
            {#if node?.usage}<span class="turns">{node.usage.turns} {node.usage.turns === 1 ? 'turn' : 'turns'}</span>{/if}
            {#if tokens}<span class="tokens" title="Input and output tokens">↑{formatTokenCount(tokens.input)} ↓{formatTokenCount(tokens.output)}</span>{/if}
            {#if context != null}
              <span class="context" data-tone={getContextTone(context)} title="Context used">
                <span class="meter"><span style:width={`${Math.min(context, 100)}%`}></span></span>{Math.round(context)}%
              </span>
            {/if}
          </span>
        {/if}
      </div>
      <button type="button" class="absolute inset-0 size-full cursor-pointer" aria-label={`Open ${label}`} aria-describedby={id} onclick={() => onOpenChat(node?.path ?? [])}
      ></button>
    {/if}
  </article>
  {#if shown.length}
    <section bind:this={group} aria-label={`Subagents of ${label}`} style:grid-template={grid.tracks}>
      {#each shown as child, i (JSON.stringify([child.path, child.incarnation]))}
        <div class="tile" data-member={child.path[depth]} style:grid-column={`span ${grid.spans[i]}`}>
          <AgentTile {entry} {onOpenChat} node={child} nodes={branches.get(child.path[depth]) ?? []} />
        </div>
      {/each}
    </section>
    {#if board && article && group}
      {#key traceLayout}
        <BoardTraces {board} parent={article} {group} />
      {/key}
    {/if}
  {/if}
</div>

<style>
  .conversation {
    width: 100%;
    height: 100%;
  }
  .expanded {
    position: relative;
    display: grid;
    grid-template: 70% 30% / 100%;
    border-radius: calc(var(--radius) + 3px);
    background: color-mix(in oklab, var(--border) 55%, var(--card));
    box-shadow: 0 0 0 1px var(--border);
  }
  .expanded.side {
    grid-template: 100% / 70% 30%;
  }
  .expanded.narrow {
    grid-template-rows: minmax(0, 1fr) minmax(30%, max-content);
  }
  .tile {
    min-width: 0;
    min-height: 0;
  }
  section {
    display: grid;
    padding: 6px;
    gap: 6px;
  }

  .agent {
    container-type: size;
    position: relative;
    display: block;
    width: 100%;
    height: 100%;
    text-align: left;
    overflow: hidden;
    background: var(--card);
    color: var(--card-foreground);
    border: 1px solid var(--border);
    border-radius: calc(var(--radius) + 3px);
    box-shadow: 0 1px 3px color-mix(in oklab, var(--foreground) 5%, transparent);
    transition: border-color 150ms;
  }
  .agent :global(*) {
    scrollbar-width: none;
  }
  .agent :global(*::-webkit-scrollbar) {
    display: none;
  }
  .agent:has(> button:hover) {
    border-color: color-mix(in oklab, var(--status-active) 65%, var(--border));
  }
  .agent:has(> button:focus-visible) {
    outline: 2px solid var(--status-active);
    outline-offset: 1px;
  }
  .panel {
    --pad: clamp(14px, 5cqmin, 32px);
    --live: var(--status-streaming);
    --quiet: color-mix(in oklab, var(--muted-foreground) 85%, var(--card-foreground));
    padding: var(--pad);
    height: 100%;
    display: flex;
    flex-direction: column;
    font-size: 12px;
    line-height: 1.4;
    font-variant-numeric: tabular-nums;
  }
  .waiting {
    --live: var(--status-reconnecting);
  }
  .settled {
    --live: var(--muted-foreground);
    color: var(--quiet);
  }
  .errored {
    --live: var(--status-error);
  }
  .settled .state {
    color: var(--live);
  }
  .heading,
  .lineage,
  .stats,
  .model,
  .context,
  .elapsed {
    display: flex;
    align-items: center;
    gap: 7px;
    color: var(--quiet);
  }
  .heading {
    gap: 10px;
  }
  .signal {
    flex: none;
    width: 7px;
    height: 7px;
    margin-left: 3px;
    border-radius: 50%;
    position: relative;
    background: var(--live);
  }
  .signal::before {
    content: '';
    position: absolute;
    inset: -4px;
    border-radius: inherit;
    background: inherit;
    opacity: 0.12;
  }
  @media (prefers-reduced-motion: no-preference) {
    .panel:not(.settled) .signal::before {
      animation: pulse 2.5s ease-in-out infinite;
    }
    @keyframes pulse {
      50% {
        transform: scale(0.73);
        opacity: 0.24;
      }
    }
  }
  strong {
    flex: 1;
    font-size: clamp(15px, 4cqmin, 22px);
    color: var(--card-foreground);
    font-weight: 620;
    letter-spacing: -0.025em;
  }
  .descendants {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 5px;
    border-radius: 6px;
    background: var(--muted);
  }
  .subagent-count {
    height: 36px;
    margin-block: -9px;
    white-space: nowrap;
  }
  .compact {
    display: none;
  }
  @container (width < 540px) {
    .all {
      display: none;
    }
    .compact {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
  }
  .agent:has(> button:hover) :global(.open) {
    color: var(--status-active);
  }
  .lineage {
    margin: 3px 0 0 20px;
    gap: 5px;
  }
  .elapsed {
    gap: 4px;
  }
  .held,
  .waiting .state {
    color: var(--status-reconnecting);
  }
  .stats {
    padding-top: clamp(10px, 4cqh, 19px);
    margin-top: 8px;
    gap: clamp(10px, 4cqw, 24px);
    white-space: nowrap;
  }
  .model {
    flex: 1;
    gap: 5px;
  }
  .price {
    flex: none;
    font-size: clamp(18px, 5.5cqmin, 42px);
    font-weight: 640;
    letter-spacing: -0.045em;
    line-height: 1.05;
    color: color-mix(in oklab, var(--price-color, var(--muted-foreground)) 85%, var(--card-foreground));
  }
  .context {
    color: var(--status-streaming);
    font-size: 14px;
    font-weight: 600;
  }
  .context[data-tone='warning'] {
    color: var(--status-reconnecting);
  }
  .context[data-tone='critical'] {
    color: var(--error-foreground);
  }
  .meter {
    overflow: hidden;
    width: clamp(32px, 10cqw, 76px);
    height: 5px;
    background: var(--border);
    border-radius: 8px;
  }
  .meter span {
    display: block;
    height: 100%;
    background: currentColor;
    border-radius: inherit;
  }
  .roomy {
    --pad: clamp(22px, 4cqmin, 36px);
  }
  [data-visit] {
    height: clamp(64px, 22cqh, 88px);
    flex-shrink: 0;
  }
  .sidebar [data-visit] {
    grid-area: 3 / 1;
    align-self: end;
  }
  .sidebar:has([data-visit]) :global(.feed) {
    grid-area: 3 / 1;
    margin-bottom: 88px;
  }
  .presence {
    display: flex;
    align-items: center;
    gap: 6px;
    padding-right: 4px;
  }
  .presence i {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--tone);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--tone) 15%, transparent);
  }
  .roomy .state {
    color: var(--live);
  }
  .roomy .lineage,
  .roomy .heading {
    font-size: 14px;
  }
  .sidebar {
    display: grid;
    grid-template-columns: minmax(0, 1fr) clamp(280px, 27cqw, 410px);
    grid-template-rows: auto auto minmax(0, 1fr);
    column-gap: var(--pad);
  }
  .sidebar .heading,
  .sidebar .lineage {
    grid-column: 1 / -1;
  }
  @container (width < 560px) {
    .updated:has(+ .turn-cost) {
      display: none;
    }
  }
  @container (width < 285px) {
    .turn-cost {
      display: none;
    }
  }
  @container (width < 580px) {
    .tokens {
      display: none;
    }
  }
  @container (width < 430px) {
    .turns,
    .level {
      display: none;
    }
  }
  @container (width < 340px) {
    .panel:not(.settled) .state,
    .elapsed {
      display: none;
    }
  }
  @container (width < 280px) {
    .meter,
    .model,
    .heading :global(.open) {
      display: none;
    }
    .stats {
      justify-content: space-between;
    }
  }
  @container (height < 280px) {
    .panel {
      --pad: 12px;
    }
  }
  @container (height < 268px) {
    .stats {
      display: none;
    }
  }
  @container (220px <= height < 268px) and (width >= 320px) {
    .stats {
      display: flex;
      padding-top: 6px;
      margin-top: 4px;
    }
  }
  .primary {
    max-width: 42%;
  }
  @container (height < 138px) {
    .lineage {
      display: none;
    }
  }
  @container (width < 230px) {
    .settled .price,
    .heading:has(.descendants, .subagent-count) .price,
    .held {
      display: none;
    }
    .price {
      font-size: 15px;
    }
  }
  @container (height < 165px) {
    .price {
      font-size: 15px;
    }
    .panel {
      --pad: 8px;
    }
    .heading {
      gap: 7px;
    }
    strong {
      font-size: 13px;
    }
  }
</style>
