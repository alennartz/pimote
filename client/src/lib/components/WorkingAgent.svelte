<script lang="ts">
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import Braces from '@lucide/svelte/icons/braces';
  import Clock from '@lucide/svelte/icons/clock';
  import CornerDownRight from '@lucide/svelte/icons/corner-down-right';
  import Cpu from '@lucide/svelte/icons/cpu';
  import FilePen from '@lucide/svelte/icons/file-pen';
  import FileText from '@lucide/svelte/icons/file-text';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import Hourglass from '@lucide/svelte/icons/hourglass';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import Search from '@lucide/svelte/icons/search';
  import SquareTerminal from '@lucide/svelte/icons/square-terminal';
  import Users from '@lucide/svelte/icons/users';
  import Zap from '@lucide/svelte/icons/zap';
  import { lastRequest, sessionActivity, subagentActivity } from '#lib/agent-activity.js';
  import WorkingAgentDetails from './WorkingAgentDetails.svelte';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { formatTokenCount, getContextTone } from '#lib/session-summary.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry, type ObservedSubagent } from '#lib/stores/session-registry.svelte.js';
  import { formatCompactToolDuration } from '#lib/tool-call-rendering.js';
  import { elapsed, rotationClock, type Entry } from './rotation-view.js';

  let { entry, node }: { entry: Entry; node?: ObservedSubagent } = $props();
  const id = $props.id();
  const session = $derived(entry.session);
  const name = $derived(node ? node.path.at(-1) : entry.name);
  const parent = $derived(node ? [entry.name, ...node.path.slice(0, -1)].join(' / ') : entry.subtitle);
  const label = $derived(node ? `${parent} / ${name}` : entry.name);
  const waiting = $derived(node?.state === 'waiting');
  const thinking = $derived(!node && session.streamingMessage?.content.at(-1)?.type === 'thinking');
  let width = $state(0);
  let height = $state(0);
  const roomy = $derived(width >= 470 && height >= 600);
  const limit = $derived(roomy ? Math.ceil(height / 40) : 9);
  const trail = $derived(node ? subagentActivity(node, limit) : sessionActivity(session, limit));
  const current = $derived(trail[0] ?? { action: 'Working', detail: 'Starting…' });
  const assignment = $derived(node ? node.task : lastRequest(session));
  const brief = $derived(roomy && current.action !== 'Task' && current.action !== 'Request' ? assignment : null);
  const earlier = $derived(trail.slice(1).filter((item) => !brief || (item.action !== 'Task' && item.action !== 'Request')));
  const updated = $derived(roomy && !node && session.lastBotActivityTimestamp ? new Date(session.lastBotActivityTimestamp).toLocaleTimeString() : null);
  const model = $derived(node ? node.model : session.model?.name);
  const level = $derived(node ? node.thinkingLevel : session.thinkingLevel);
  const context = $derived(node ? node.contextFill : session.contextUsage?.percent);
  const cost = $derived(node ? node.usage?.cost : session.lifetimeCostUsd);
  const tokens = $derived(node ? node.usage : session.usageBreakdown?.tokens);

  function symbol(action: string) {
    switch (action) {
      case 'bash':
        return SquareTerminal;
      case 'edit':
      case 'write':
        return FilePen;
      case 'read':
        return FileText;
      case 'grep':
      case 'find':
      case 'web_search':
        return Search;
      case 'codemode':
        return Braces;
      case 'subagent':
      case 'spawn':
        return Users;
      case 'Waiting for':
      case 'board_wait':
      case 'await':
      case 'await_agents':
        return Hourglass;
      case 'Reply':
      case 'Request':
      case 'Update':
      case 'Task':
        return MessageSquare;
      default:
        return Zap;
    }
  }

  const CurrentIcon = $derived(symbol(current.action));

  function open() {
    rotation.select(entry.id);
    if (!node) return;
    const child = sessionRegistry.getSubagentAttachment(entry.id, node.path);
    if (child && !child.closed) sessionRegistry.selectSubagentView(entry.id, node.path);
    else void sessionRegistry.openSubagentView(entry.id, node.path);
  }
</script>

<button type="button" class="agent" aria-label={`Open ${label}`} aria-describedby={id} onclick={open} bind:clientWidth={width} bind:clientHeight={height}>
  <span class="panel" class:waiting class:roomy>
    <span class="heading">
      <span class="signal"></span>
      <strong class="truncate" title={label}>
        {name}{#if node}<span class="compact-parent"> · {parent}</span>{/if}
      </strong>
      {#if node?.held}<span class="held">Held</span>{/if}
      {#if waiting || thinking || roomy}<span class="state">{waiting ? 'Waiting' : thinking ? 'Thinking' : 'Working'}</span>{/if}
      {#if !node && entry.row}
        <span class="elapsed" title="Time working"><Clock class="size-3" />{$rotationClock - entry.row.since < 60_000 ? '<1m' : elapsed(entry.row.since, $rotationClock)}</span>
      {/if}
      <ArrowUpRight class="open size-4 shrink-0" />
    </span>
    <span class="lineage">
      {#if node}<CornerDownRight class="size-3 shrink-0" />{/if}
      <span class="truncate">{parent}</span>
      {#if node?.persona}<span class="truncate">· {node.persona}</span>
      {:else if !roomy && !node && session.gitBranch}<GitBranch class="size-3 shrink-0" /><span class="truncate">{session.gitBranch}</span>{/if}
      {#if roomy && !node}
        {#if entry.row?.locked}<span>· Locked</span>{/if}
        {@const queued = session.chat?.pending.length ?? session.pendingSteeringMessages.length}
        {#if queued}<span>· {queued} queued</span>{/if}
      {/if}
    </span>

    <span class="timeline">
      <span class="latest" data-action={current.action} class:failed={current.failed} {id}>
        <span class="glyph"><CurrentIcon class="size-[1.1em]" /></span>
        <span class="action truncate">{current.action}</span>
        <span class="result">
          {#if current.failed}Failed
          {:else if current.durationMs != null}{formatCompactToolDuration(current.durationMs)}{/if}
          {#if updated}<span class="ml-3">Last activity {updated}</span>{/if}
        </span>
        {#if current.detail}
          <span class="detail" class:font-mono={CurrentIcon !== MessageSquare && CurrentIcon !== Hourglass} title={current.detail}>{current.detail}</span>
        {/if}
      </span>
      <span class="history">
        {#each earlier as step, i (i)}
          {@const Icon = symbol(step.action)}
          <span class="step" class:failed={step.failed} title={`${step.action} ${step.detail}`}>
            <span class="track"><Icon class="size-3.5" /></span>
            <span class="verb truncate">{step.action}</span>
            <span class="step-detail truncate">{step.detail}</span>
            {#if step.failed}<span>Failed</span>
            {:else if step.durationMs != null}<span class="duration">{formatCompactToolDuration(step.durationMs)}</span>{/if}
          </span>
        {/each}
      </span>
      {#if brief}
        <span class="brief">
          <span class="mb-1 flex items-center gap-2 text-xs font-semibold"><MessageSquare class="size-3.5" />{node ? 'Task' : 'Request'}</span>
          <span class="line-clamp-3 [overflow-wrap:anywhere]">{brief.slice(0, 1000)}</span>
        </span>
      {/if}
    </span>

    {#if roomy}
      <WorkingAgentDetails {entry} {node} />
    {:else if model || context != null || cost != null}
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
        {#if cost != null}<span title="Session cost">{formatCostUsd(cost)}</span>{/if}
      </span>
    {/if}
  </span>
</button>

<style>
  .agent {
    container-type: size;
    display: block;
    width: 100%;
    height: 100%;
    text-align: left;
    cursor: pointer;
    overflow: hidden;
    background: var(--card);
    color: var(--card-foreground);
    border: 1px solid var(--border);
    border-radius: calc(var(--radius) + 3px);
    box-shadow: 0 1px 3px color-mix(in oklab, var(--foreground) 5%, transparent);
    transition: border-color 150ms;
  }
  .agent:hover {
    border-color: color-mix(in oklab, var(--status-active) 65%, var(--border));
  }
  .agent:focus-visible {
    outline: 2px solid var(--status-active);
    outline-offset: 1px;
  }
  .panel {
    --pad: clamp(14px, 5cqmin, 32px);
    --track: 30px;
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
  .heading,
  .lineage,
  .step,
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
    background: var(--live);
    box-shadow: 0 0 0 4px color-mix(in oklab, var(--live) 12%, transparent);
  }
  @media (prefers-reduced-motion: no-preference) {
    .signal {
      animation: pulse 2.5s ease-in-out infinite;
    }
    @keyframes pulse {
      50% {
        box-shadow: 0 0 0 2px color-mix(in oklab, var(--live) 24%, transparent);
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
  .compact-parent {
    display: none;
    font-weight: 400;
    color: var(--quiet);
  }
  .agent:hover :global(.open) {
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
  .timeline {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    overflow: hidden;
    margin: clamp(14px, 6cqh, 40px) 0 0;
  }
  .latest {
    --accent: var(--status-active);
    display: grid;
    grid-template-columns: var(--track) minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 10px;
    flex: none;
  }
  .latest[data-action='bash'] {
    --accent: var(--bash-accent);
  }
  .latest[data-action='edit'],
  .latest[data-action='write'],
  .latest[data-action='codemode'] {
    --accent: var(--custom-foreground);
  }
  .waiting .latest {
    --accent: var(--status-reconnecting);
  }
  .latest.failed,
  .step.failed {
    --accent: var(--status-error);
    color: var(--status-error);
  }
  .glyph {
    font-size: 16px;
    width: var(--track);
    height: var(--track);
    display: grid;
    place-items: center;
    border-radius: 9px;
    color: var(--accent);
    background: color-mix(in oklab, var(--accent) 11%, var(--card));
  }
  .action,
  .verb {
    text-transform: capitalize;
    font-weight: 590;
  }
  .action {
    color: color-mix(in oklab, var(--accent) 80%, currentColor);
    font-size: clamp(13px, 3.4cqmin, 16px);
  }
  .result {
    color: var(--quiet);
  }
  .failed .result {
    color: inherit;
  }
  .detail {
    grid-column: 2 / -1;
    font-size: clamp(15px, 4cqmin, 24px);
    line-height: 1.5;
    letter-spacing: -0.02em;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    line-clamp: var(--lines, 3);
    -webkit-line-clamp: var(--lines, 3);
    overflow: hidden;
  }
  .history {
    container: history / size;
    flex: 1;
    min-height: 0;
    margin-top: clamp(8px, 4cqh, 28px);
    display: grid;
    grid-template-rows: repeat(auto-fill, clamp(30px, 7cqh, 46px));
    grid-auto-rows: 0;
    grid-template-columns: minmax(0, 1fr);
    overflow: hidden;
  }
  .step {
    gap: 10px;
    overflow: hidden;
    font-size: clamp(12px, 3cqmin, 15px);
  }
  .track {
    flex: none;
    width: var(--track);
    display: grid;
    place-items: center;
  }
  .verb {
    flex: none;
    width: clamp(56px, 16%, 100px);
  }
  .step-detail {
    flex: 1;
  }
  .duration {
    font-size: 12px;
  }
  .stats {
    border-top: 1px solid var(--border);
    padding-top: clamp(10px, 4cqh, 19px);
    margin-top: 8px;
    gap: clamp(10px, 4cqw, 24px);
    white-space: nowrap;
  }
  .model {
    flex: 1;
    gap: 5px;
  }
  .context[data-tone='warning'] {
    color: var(--status-reconnecting);
  }
  .context[data-tone='critical'] {
    color: var(--status-error);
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
  .roomy .state {
    color: var(--live);
  }
  .roomy .lineage,
  .roomy .heading {
    font-size: 14px;
  }
  .roomy .timeline {
    margin-top: clamp(18px, 3.5cqh, 38px);
  }
  .roomy .detail {
    --lines: 4;
  }
  .roomy .history {
    grid-template-rows: repeat(auto-fill, 49px);
    margin-top: clamp(10px, 2cqh, 22px);
  }
  .roomy .step {
    font-size: 14px;
  }
  .roomy .step-detail {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .brief {
    flex: none;
    margin: 10px 0 6px;
    background: color-mix(in oklab, var(--surface-raised) 70%, var(--card));
    border-radius: var(--radius);
    font-size: 14px;
    line-height: 1.5;
    padding: 14px 16px;
  }
  .brief > :first-child {
    color: var(--quiet);
  }
  @container (width < 940px) and (height < 740px) {
    .roomy .detail {
      --lines: 2;
      font-size: 18px;
    }
    .brief {
      padding: 10px 12px;
    }
    .brief > :last-child {
      line-clamp: 1;
      -webkit-line-clamp: 1;
    }
  }
  @container (width >= 940px) {
    .roomy {
      display: grid;
      grid-template-columns: minmax(0, 1fr) clamp(280px, 27cqw, 410px);
      grid-template-rows: auto auto minmax(0, 1fr);
      column-gap: var(--pad);
    }
    .roomy .heading,
    .roomy .lineage {
      grid-column: 1 / -1;
    }
    .roomy .lineage {
      margin-bottom: 28px;
    }
    .roomy .timeline {
      margin: 0;
    }
  }
  @container history (height < 49px) {
    .roomy .step {
      display: none;
    }
  }
  @container history (height < 30px) {
    .step {
      display: none;
    }
  }
  @container history (width < 280px) {
    .verb,
    .duration {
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
    .state,
    .elapsed {
      display: none;
    }
  }
  @container (width < 280px) {
    .meter,
    .result,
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
      --track: 24px;
    }
    .glyph {
      font-size: 14px;
      border-radius: 7px;
    }
    .timeline {
      margin-top: 10px;
    }
    .detail {
      --lines: 2;
      font-size: 14px;
    }
  }
  @container (height < 216px) {
    .stats {
      display: none;
    }
  }
  @container (height < 180px) {
    .lineage {
      display: none;
    }
    .compact-parent {
      display: inline;
    }
  }
  @container (height < 130px) {
    .panel {
      --pad: 9px;
      --track: 20px;
    }
    .heading {
      gap: 7px;
    }
    strong {
      font-size: 13px;
    }
    .timeline {
      margin-top: 6px;
    }
    .latest {
      display: flex;
      gap: 6px;
      align-items: flex-start;
    }
    .action,
    .result {
      display: none;
    }
    .latest:not(:has(.detail)) .action {
      display: block;
    }
    .detail {
      font-size: 13px;
      line-height: 18px;
    }
    .glyph {
      flex: none;
      font-size: 13px;
    }
  }
  @container (height < 84px) {
    .detail {
      --lines: 1;
    }
  }
</style>
