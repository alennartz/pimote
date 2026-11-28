<script lang="ts">
  import type { AgentPath, PimoteSubagentPresentation, SubagentAgentOutcome, SubagentAgentStatus, SubagentResurrectItem, SubagentUsage } from '@pimote/shared';
  import { formatTokenCount } from '$lib/session-summary.js';
  import { formatCacheHitRate } from '$lib/usage-summary.js';
  import { observeFullyOffscreen } from '$lib/auto-collapse.js';
  import { sessionRegistry, type SubagentResurrectionDraft } from '$lib/stores/session-registry.svelte.js';
  import { panelStore } from '$lib/stores/panel-store.svelte.js';
  import {
    agentPathFromId,
    lifecycleAgents,
    outcomeLabel,
    subagentCardDetail,
    subagentCardError,
    subagentCardFailed,
    subagentCardInterrupted,
    subagentCardReferences,
    subagentCardStatus,
    subagentCardTitle,
    type SubagentLifecycleAgent,
  } from '$lib/subagent-card.js';
  import AgentChip from './AgentChip.svelte';
  import SubagentMarkdown from './SubagentMarkdown.svelte';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import CircleSlash from '@lucide/svelte/icons/circle-slash';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import Lock from '@lucide/svelte/icons/lock';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import XCircle from '@lucide/svelte/icons/x-circle';

  type AwaitedAgent = {
    path: AgentPath;
    report?: SubagentAgentStatus;
    state: SubagentAgentOutcome;
    activity?: string;
    liveError?: string;
    usage: ReturnType<typeof cumulativeUsageFields>;
    holding?: boolean;
    persona?: string;
    personaIcon?: string;
    chipRootSessionId?: string;
  };

  let {
    presentation,
    rootSessionId = '',
    durationMs = undefined,
    foldWhenOffscreen = false,
  }: {
    presentation: PimoteSubagentPresentation;
    rootSessionId?: string;
    durationMs?: number;
    /** Fold the settled card once it scrolls fully out of view. */
    foldWhenOffscreen?: boolean;
  } = $props();

  let expanded = $state(true);
  let rootEl: HTMLElement | undefined = $state();
  let startedAt = $state<number | undefined>();
  let measuredDurationMs = $state<number | undefined>();

  let data = $derived(presentation.data);
  let active = $derived(presentation.state === 'active');
  let title = $derived(subagentCardTitle(presentation));
  let status = $derived(subagentCardStatus(presentation));
  let headerOutcome = $derived(data.operation === 'completion' ? data.result.state : undefined);
  let references = $derived(subagentCardReferences(presentation));
  let headerReferences = $derived(references.slice(0, 2));
  let extraReferenceCount = $derived(Math.max(0, references.length - headerReferences.length));
  let resultError = $derived(subagentCardError(presentation));
  let detail = $derived(subagentCardDetail(presentation) || resultError || '');
  let unreportedFailure = $derived(presentation.state === 'error' && resultError === undefined);
  let effectiveDurationMs = $derived(durationMs ?? measuredDurationMs);
  let durationText = $derived(effectiveDurationMs === undefined ? '' : ` · ${formatDuration(effectiveDurationMs)}`);
  let failed = $derived(subagentCardFailed(presentation));
  let aborted = $derived(subagentCardInterrupted(presentation));
  let agents = $derived(lifecycleAgents(presentation));
  let activeAwait = $derived(active && data.operation === 'await' && !aborted);
  let requestedAwaitPaths = $derived(
    data.operation === 'await'
      ? (data.parameters.agents ?? [])
          .filter((id) => id.split('/').some((part) => part.trim()))
          .map((id) => agentPathFromId(presentation.path, id))
          .filter((path) => path.length > 0)
      : [],
  );
  let liveAwaitAgents = $derived.by((): AwaitedAgent[] => {
    if (!activeAwait || data.operation !== 'await') return [];
    const reports = new Map(data.result.statuses.map((report) => [report.path.join('/'), report]));
    const paths = new Map([...data.result.statuses.map((report) => report.path), ...requestedAwaitPaths].map((path) => [path.join('/'), path]));
    return Array.from(paths, ([key, path]) => {
      const report = reports.get(key);
      const live = rootSessionId && path.length > 0 && report?.state !== 'removed' ? sessionRegistry.getSubagentNode(rootSessionId, path) : null;
      const node = report?.sessionId && live?.sessionId !== report.sessionId ? null : live;
      const settled = report && report.state !== 'running' && report.state !== 'waiting' && report.state !== 'held';
      const state: SubagentAgentOutcome = settled ? report.state : report?.state === 'held' || node?.heldSettlement ? 'held' : (node?.state ?? report?.state ?? 'waiting');
      const liveError = !settled && (state === 'errored' || state === 'dead') ? node?.lastError?.trim() : undefined;
      return {
        path,
        report,
        state,
        activity: settled ? undefined : node?.activity?.trim(),
        liveError,
        usage: cumulativeUsageFields(settled ? report.usage : (node?.usage ?? report?.usage)),
        holding: !settled && node?.held,
        persona: node?.persona,
        personaIcon: node?.personaIcon,
        chipRootSessionId: node ? rootSessionId : '',
      };
    });
  });
  let lastAwaitAgents = $state.raw<AwaitedAgent[]>([]);
  let showAwaitDetails = $derived(activeAwait || (aborted && lastAwaitAgents.length > 0));
  let awaitedAgents = $derived.by(() => {
    if (activeAwait) return liveAwaitAgents;
    if (!showAwaitDetails || data.operation !== 'await') return [];
    const previous = new Map(lastAwaitAgents.map((agent) => [agent.path.join('/'), agent]));
    const reported = data.result.statuses.map((report) => {
      const key = report.path.join('/');
      const last = previous.get(key);
      return [
        key,
        {
          ...last,
          path: report.path,
          report,
          state: report.state,
          usage: report.usage ? cumulativeUsageFields(report.usage) : (last?.usage ?? []),
        },
      ] as const;
    });
    return [...new Map([...previous, ...reported]).values()];
  });

  $effect(() => {
    if (activeAwait) lastAwaitAgents = liveAwaitAgents;
    else if (!aborted) lastAwaitAgents = [];
  });

  $effect(() => {
    if (active) {
      if (startedAt === undefined) startedAt = performance.now();
      return;
    }
    if (startedAt !== undefined) {
      measuredDurationMs = Math.max(0, performance.now() - startedAt);
      startedAt = undefined;
    }
  });

  $effect(() => {
    if (active) {
      expanded = true;
      return;
    }
    if (!foldWhenOffscreen) return;
    if (!expanded || !rootEl) return;
    return observeFullyOffscreen(rootEl, () => {
      expanded = false;
    });
  });

  function formatDuration(ms: number): string {
    if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  }

  function usageLabel(usage: SubagentUsage): string {
    const cacheRate = formatCacheHitRate(usage);
    const cacheText = cacheRate ? ` · cache: ${cacheRate}` : '';
    return `↑${formatTokenCount(usage.input)} ↓${formatTokenCount(usage.output)}${cacheText} · $${usage.cost.toFixed(4)} · ${usage.turns} ${usage.turns === 1 ? 'turn' : 'turns'}`;
  }

  function cumulativeUsageFields(usage: SubagentUsage | undefined): Array<{ label: string; value: number; includesCache?: boolean }> {
    if (!usage) return [];
    const { turns, input, output, cacheRead, cacheWrite } = usage;
    const includesCache = [input, cacheRead, cacheWrite].every(Number.isFinite);
    return [
      { label: 'Turns', value: turns },
      { label: includesCache ? 'Input tokens' : 'Uncached input tokens', value: includesCache ? input + cacheRead + cacheWrite : input, includesCache },
      { label: 'Output tokens', value: output },
    ].filter(({ value }) => Number.isFinite(value));
  }

  async function openAgentView(path: AgentPath): Promise<void> {
    if (!rootSessionId || path.length === 0) return;
    const attachment = sessionRegistry.getSubagentAttachment(rootSessionId, path);
    if (attachment && !attachment.closed) sessionRegistry.selectSubagentView(rootSessionId, path);
    else await sessionRegistry.openSubagentView(rootSessionId, path);
    if (panelStore.isDrawer) panelStore.closePanel();
  }

  function requestResurrection(agent: SubagentLifecycleAgent): void {
    if (!rootSessionId || agent.path.length === 0) return;
    const draft: SubagentResurrectionDraft = {
      ...(agent.sessionId ? { savedSessionId: agent.sessionId } : {}),
      ...(agent.task ? { task: agent.task } : {}),
      ...(agent.channels ? { channels: [...agent.channels] } : {}),
      ...(agent.model ? { model: agent.model } : {}),
    };
    sessionRegistry.requestSubagentResurrection(rootSessionId, agent.path, draft);
  }

  function resurrectionTask(owner: AgentPath, path: AgentPath, requests: ReadonlyArray<SubagentResurrectItem>): string | undefined {
    if (path.length !== owner.length + 1 || !owner.every((segment, index) => segment === path[index])) return undefined;
    return requests.find((request) => request.id === path.at(-1))?.task || undefined;
  }
</script>

{#snippet outcome(state: SubagentAgentOutcome, label = outcomeLabel(state))}
  <span class="subagent-row-status subagent-outcome" data-outcome={state}>{label}</span>
{/snippet}

{#snippet awaitResultText(label: 'Output' | 'Error', text: string | undefined, streaming = false)}
  {#if text !== undefined}
    {#snippet markdown()}
      <SubagentMarkdown {label} {text} {streaming} />
    {/snippet}
    {#if showAwaitDetails}
      <div class="subagent-await-callout" data-kind={label === 'Output' ? 'output' : 'error'}>
        <strong class="subagent-await-label">{label}</strong>
        {@render markdown()}
      </div>
    {:else}
      {@render markdown()}
    {/if}
  {/if}
{/snippet}

{#snippet awaitResult(report: SubagentAgentStatus | undefined)}
  {#if report}
    {@render replacedNote(report.replacedHeldResult)}
    {@render awaitResultText('Output', report.output, activeAwait)}
    {@render awaitResultText('Error', report.error)}
    {#if report.sessionId}<div class="subagent-meta">Session {report.sessionId}</div>{/if}
  {/if}
{/snippet}

{#snippet replacedNote(replaced: boolean | undefined)}
  {#if replaced}<div class="subagent-meta subagent-replaced-note">Replaced an undelivered held result</div>{/if}
{/snippet}

{#snippet viewButton(path: AgentPath)}
  {#if rootSessionId && path.length > 0}
    <button type="button" class="subagent-view-button" aria-label={`Open ${path.join('/')} view`} title="Open agent view" onclick={() => void openAgentView(path)}>
      <ExternalLink size={12} />
      <span>View</span>
    </button>
  {/if}
{/snippet}

<article
  bind:this={rootEl}
  class="subagent-card"
  data-subagent-kind={presentation.kind}
  data-subagent-state={presentation.state}
  data-expanded={expanded}
  aria-label={`${title} subagent operation`}
>
  <button type="button" class="subagent-header" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
    <ChevronRight class="subagent-chevron {expanded ? 'rotated' : ''}" size={14} />
    {#if active}
      <Loader2 class="subagent-state-icon spinning" size={14} aria-label="Active" />
    {:else if aborted}
      <CircleSlash class="subagent-state-icon" size={14} aria-label="Interrupted" />
    {:else if failed}
      <XCircle class="subagent-state-icon failed" size={14} aria-label="Failed" />
    {:else}
      <CheckCircle class="subagent-state-icon succeeded" size={14} aria-label="Succeeded" />
    {/if}
    <span class="subagent-name">{title}</span>
    <span class="subagent-detail" title={detail.replace(/\s+/g, ' ').trim()}>
      {#each headerReferences as reference, index (`${'path' in reference ? reference.path.join('/') : reference.label}:${index}`)}
        {#if 'path' in reference}
          <AgentChip path={reference.path} rootSessionId={data.operation === 'await' && !activeAwait ? '' : rootSessionId} persona={reference.persona} />
        {:else}
          <span class="subagent-agent-label">{reference.label}</span>
        {/if}
      {/each}
      {#if extraReferenceCount > 0}<span class="subagent-more-agents">+{extraReferenceCount}</span>{/if}
      {#if detail}<span class="subagent-detail-text">{detail.replace(/\s+/g, ' ').trim()}</span>{/if}
    </span>
    <span class="subagent-status" class:active data-outcome={headerOutcome}>{status}{durationText}</span>
  </button>

  {#if expanded}
    <div class="subagent-body">
      {#if data.operation === 'delegation'}
        {#if data.result.children.length > 0}
          {#each data.result.children as child (child.path.join('/'))}
            <div class="subagent-child">
              <div class="subagent-agent-row">
                <AgentChip path={child.path} {rootSessionId} persona={child.persona} />
                {#if child.status && child.status !== 'running'}{@render outcome(child.status)}{/if}
                {@render viewButton(child.path)}
              </div>
              <SubagentMarkdown text={child.task} streaming={active} />
            </div>
          {/each}
        {:else}
          {#each data.parameters.agents as agent, index (index)}
            <div class="subagent-child">
              {#if agent.id}
                <div class="subagent-agent-row"><AgentChip path={[...presentation.path, agent.id]} persona={agent.persona} /></div>
              {/if}
              <SubagentMarkdown text={agent.task || undefined} streaming={active} />
            </div>
          {/each}
        {/if}
      {:else if data.operation === 'message_received'}
        <div class="subagent-agent-row subagent-message-route">
          <span class="route-label">From</span><AgentChip path={data.parameters.from} {rootSessionId} />
        </div>
        <SubagentMarkdown label="Message" text={data.parameters.message} streaming={active} />
        {#if data.parameters.expectResponse}<div class="subagent-meta">Response expected</div>{/if}
      {:else if data.operation === 'send'}
        <SubagentMarkdown label="Message" text={data.parameters.message} streaming={active} />
        <SubagentMarkdown
          label="Response"
          text={data.result.response === '' ? undefined : data.result.response}
          separated={data.parameters.expectResponse}
          streaming={active && data.result.phase === 'responding'}
        />
      {:else if data.operation === 'respond'}
        <SubagentMarkdown label="Reply" text={data.parameters.message} streaming={active} />
      {:else if data.operation === 'await'}
        {#if showAwaitDetails}
          <div class="subagent-await-heading">
            <h3>{activeAwait ? 'Awaited agents' : 'Awaited agents at interruption'}</h3>
            {#if awaitedAgents.some((agent) => agent.usage.length > 0)}<span>Cumulative usage</span>{/if}
          </div>
          {#if awaitedAgents.length > 0}
            <ul class="subagent-await-list" aria-label="Awaited agents">
              {#each awaitedAgents as agent (agent.path.join('/'))}
                <li class="subagent-agent-block">
                  <div class="subagent-agent-row subagent-await-activity-row">
                    <AgentChip path={agent.path} rootSessionId={activeAwait ? agent.chipRootSessionId : ''} persona={agent.persona} personaIcon={agent.personaIcon} />
                    {@render outcome(agent.state, activeAwait && agent.state === 'running' ? 'Working' : agent.state === 'errored' ? 'Failed' : outcomeLabel(agent.state))}
                    {#if activeAwait && agent.chipRootSessionId}{@render viewButton(agent.path)}{/if}
                  </div>
                  {#if agent.state === 'held' || agent.holding}
                    <p class="subagent-await-callout subagent-await-hold" data-kind="held">
                      <Lock size={13} aria-hidden="true" />
                      <span>{agent.state === 'held' ? 'Result held. Not delivered to the parent.' : 'Results on hold'}</span>
                    </p>
                  {/if}
                  {#if agent.activity && agent.activity !== agent.liveError && agent.activity !== agent.report?.error}
                    <p class="subagent-await-activity"><strong class="subagent-await-label">Last activity:</strong> {agent.activity}</p>
                  {/if}
                  {#if agent.liveError && !agent.report?.error}
                    <p class="subagent-await-callout" data-kind="error"><strong class="subagent-await-label">Error:</strong> {agent.liveError}</p>
                  {/if}
                  {@render awaitResult(agent.report)}
                  {#if agent.usage.length > 0}
                    <dl class="subagent-await-usage" aria-label="Cumulative usage">
                      {#each agent.usage as metric (metric.label)}
                        <div>
                          <dt>{metric.label}</dt>
                          <dd>
                            {metric.value.toLocaleString()}{#if metric.includesCache}
                              <span class="subagent-await-cache">(incl. cache)</span>{/if}
                          </dd>
                        </div>
                      {/each}
                    </dl>
                  {/if}
                </li>
              {/each}
            </ul>
          {:else}
            <div class="subagent-meta">Waiting for all agents</div>
          {/if}
        {:else if data.result.statuses.length > 0}
          {#each data.result.statuses as agent (agent.path.join('/'))}
            <div class="subagent-agent-block">
              <div class="subagent-agent-row subagent-await-row">
                <AgentChip path={agent.path} />
                {@render outcome(agent.state)}
                {#if agent.usage}<span class="subagent-usage">{usageLabel(agent.usage)}</span>{/if}
              </div>
              {@render awaitResult(agent)}
            </div>
          {/each}
        {:else}
          {#each requestedAwaitPaths as path (path.join('/'))}
            <div class="subagent-agent-row"><AgentChip {path} /></div>
          {/each}
          <div class="subagent-meta">No recorded results</div>
        {/if}
      {:else if data.operation === 'completion'}
        {@render replacedNote(data.result.replacedHeldResult)}
        <SubagentMarkdown text={data.result.output} />
        {#if data.result.usage}<div class="subagent-usage">{usageLabel(data.result.usage)}</div>{/if}
      {:else if data.operation === 'interrupt'}
        {#if data.result.interrupted.length === 0 && data.result.pending.length === 0 && data.result.failed.length === 0}
          {#each (data.parameters.agents ?? []).filter((id) => id.length > 0) as id, index (index)}
            <div class="subagent-agent-row"><AgentChip path={[...presentation.path, id]} {rootSessionId} /></div>
          {/each}
        {/if}
        {#each data.result.interrupted as agent (agent.path.join('/'))}
          <div class="subagent-agent-block">
            <div class="subagent-agent-row"><AgentChip path={agent.path} {rootSessionId} /><span class="subagent-row-status">Interrupted</span></div>
            <SubagentMarkdown label="Output" text={agent.output} />
            <SubagentMarkdown label="Error" text={agent.error} />
          </div>
        {/each}
        {#each data.result.pending as agent (agent.path.join('/'))}
          <div class="subagent-agent-block">
            <div class="subagent-agent-row"><AgentChip path={agent.path} {rootSessionId} /><span class="subagent-row-status">Pending</span></div>
            <SubagentMarkdown label="Output" text={agent.output} />
          </div>
        {/each}
        {#each data.result.failed as agent (agent.path.join('/'))}
          <div class="subagent-agent-block">
            <div class="subagent-agent-row"><AgentChip path={agent.path} {rootSessionId} /><span class="subagent-row-status">Failed</span></div>
            <SubagentMarkdown label="Error" text={agent.error} />
          </div>
        {/each}
      {:else if data.operation === 'teardown'}
        {#each agents as agent (agent.path.join('/'))}
          <div class="subagent-agent-block">
            <div class="subagent-agent-row subagent-lifecycle-row">
              <AgentChip path={agent.path} {rootSessionId} />
              {#if agent.state}{@render outcome(agent.state)}{/if}
              {#if agent.usage}<span class="subagent-usage">{usageLabel(agent.usage)}</span>{/if}
              {#if presentation.state === 'complete' && rootSessionId && agent.path.length > 0}
                <button
                  type="button"
                  class="subagent-view-button subagent-resurrect-button"
                  aria-label={`Resurrect ${agent.path.join('/')}`}
                  title="Resurrect saved session"
                  onclick={() => requestResurrection(agent)}
                >
                  <RotateCcw size={12} />
                  <span>Resurrect</span>
                </button>
              {/if}
            </div>
            <SubagentMarkdown label="Output" text={agent.output} />
            <SubagentMarkdown label="Error" text={agent.error} />
          </div>
        {/each}
      {:else if data.operation === 'resurrect'}
        {#if data.result.affectedAgents.length > 0}
          {#each data.result.affectedAgents as agent (agent.path.join('/'))}
            <div class="subagent-agent-block">
              <div class="subagent-agent-row">
                <AgentChip path={agent.path} {rootSessionId} />
                {@render outcome(agent.state)}
                {@render viewButton(agent.path)}
              </div>
              <div class="subagent-meta">Session {agent.sessionId}</div>
              <SubagentMarkdown label="Task" text={resurrectionTask(presentation.path, agent.path, data.parameters.agents)} streaming={active} />
              <SubagentMarkdown label="Output" text={agent.output} />
              <SubagentMarkdown label="Error" text={agent.error} />
              {#if agent.usage}<div class="subagent-usage">{usageLabel(agent.usage)}</div>{/if}
            </div>
          {/each}
        {:else}
          {#each data.parameters.agents as agent, index (index)}
            <div class="subagent-agent-block">
              {#if agent.id}
                <div class="subagent-agent-row"><AgentChip path={[...presentation.path, agent.id]} /></div>
              {/if}
              {#if agent.sessionId}<div class="subagent-meta">Session {agent.sessionId}</div>{/if}
              <SubagentMarkdown label="Task" text={agent.task || undefined} streaming={active} />
            </div>
          {/each}
        {/if}
      {/if}
      {#if resultError}
        <SubagentMarkdown label="Error" text={resultError} />
      {:else if unreportedFailure}
        <div class="subagent-row-status subagent-failure-note">The tool call failed without an error message.</div>
      {/if}
    </div>
  {/if}
</article>

<style>
  .subagent-card {
    min-width: 0;
    margin: 0.25em 0;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 6px;
    font-size: 0.9rem;
  }

  .subagent-header {
    display: flex;
    width: 100%;
    min-width: 0;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border: none;
    background: var(--surface-raised);
    color: var(--muted-foreground);
    font: inherit;
    font-size: 0.8rem;
    text-align: left;
    cursor: pointer;
    transition: background-color 0.15s;
  }

  .subagent-card[data-subagent-kind='completion'] {
    border-left: 3px solid var(--custom-accent);
    background: color-mix(in oklch, var(--custom-surface) 40%, transparent);
  }

  .subagent-card[data-subagent-kind='completion'] .subagent-header {
    background: color-mix(in oklch, var(--custom-surface) 55%, transparent);
  }

  .subagent-header:hover {
    background: var(--surface-hover);
  }

  :global(.subagent-chevron) {
    flex: none;
    transition: transform 0.15s;
  }

  :global(.subagent-chevron.rotated) {
    transform: rotate(90deg);
  }

  :global(.subagent-state-icon) {
    flex: none;
  }

  :global(.subagent-state-icon.succeeded) {
    color: var(--status-connected);
  }

  :global(.subagent-state-icon.failed) {
    color: var(--status-error);
  }

  :global(.subagent-state-icon.spinning) {
    animation: subagent-spin 1s linear infinite;
    color: var(--status-active);
  }

  @keyframes subagent-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .subagent-name {
    flex: none;
    color: var(--foreground);
    font-family: var(--font-mono);
    font-size: 0.8rem;
    font-variant-ligatures: none;
    font-weight: 500;
  }

  .subagent-detail {
    display: flex;
    min-width: 0;
    flex: 1;
    align-items: center;
    gap: 0.35rem;
    overflow: hidden;
    font-size: 0.75rem;
  }

  .subagent-agent-label {
    flex: none;
    color: var(--foreground);
    font-weight: 500;
  }

  .subagent-detail-text {
    min-width: 0;
    overflow: hidden;
    color: var(--muted-foreground);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .subagent-more-agents {
    flex: none;
    color: var(--muted-foreground);
    font-size: 0.7rem;
  }

  .subagent-status {
    flex: none;
    margin-left: auto;
    color: var(--muted-foreground);
    font-size: 0.75rem;
    font-style: italic;
    white-space: nowrap;
  }

  .subagent-status.active,
  .subagent-outcome[data-outcome='running'],
  .subagent-outcome[data-outcome='waiting'] {
    color: var(--status-active);
  }

  .subagent-status[data-outcome='held'],
  .subagent-outcome[data-outcome='held'] {
    color: var(--status-reconnecting);
    font-weight: 600;
  }

  .subagent-outcome[data-outcome='errored'],
  .subagent-outcome[data-outcome='dead'] {
    color: var(--status-error);
  }

  .subagent-outcome[data-outcome='removed'] {
    font-style: italic;
  }

  .subagent-meta.subagent-replaced-note {
    color: var(--status-reconnecting);
  }

  .subagent-body {
    min-width: 0;
    padding: 6px 12px;
    border-top: 1px solid var(--border);
    background: var(--surface-sunken);
  }

  .subagent-child,
  .subagent-agent-block {
    min-width: 0;
    padding: 0.3rem 0;
  }

  .subagent-child + .subagent-child,
  .subagent-agent-block + .subagent-agent-block {
    margin-top: 0.45rem;
    padding-top: 0.55rem;
    border-top: 1px solid var(--border);
  }

  .subagent-agent-row {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 0.45rem;
    margin-bottom: 0.35rem;
  }

  .subagent-message-route,
  .subagent-await-activity-row {
    flex-wrap: wrap;
  }

  .subagent-await-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.15rem 0.75rem;
    margin-bottom: 0.3rem;
    padding: 0.2rem 0 0.45rem;
    border-bottom: 1px solid var(--border);
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }

  .subagent-await-heading h3 {
    margin: 0;
    color: var(--foreground);
    font-size: 0.8125rem;
    font-weight: 650;
  }

  .subagent-await-list {
    min-width: 0;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .subagent-await-activity-row {
    min-height: 1.65rem;
    margin-bottom: 0.25rem;
  }

  .subagent-await-activity-row .subagent-view-button {
    min-height: 2.25rem;
    margin-left: auto;
  }

  .subagent-await-activity-row .subagent-outcome:is([data-outcome='errored'], [data-outcome='dead']) {
    color: var(--error-foreground);
    font-weight: 600;
  }

  .subagent-await-activity,
  .subagent-await-callout {
    margin: 0.3rem 0 0;
    overflow-wrap: anywhere;
    font-size: 0.8125rem;
  }

  .subagent-await-label {
    color: var(--muted-foreground);
    font-weight: 600;
  }

  .subagent-await-callout {
    padding: 0.35rem 0.55rem;
    border-inline-start: 2px solid var(--await-accent);
    border-radius: 0 4px 4px 0;
    background: var(--await-fill);
  }

  .subagent-await-callout[data-kind='output'] {
    --await-accent: var(--status-connected);
    --await-fill: color-mix(in oklch, var(--status-connected) 8%, var(--surface-sunken));
  }

  .subagent-await-callout[data-kind='held'] {
    --await-accent: var(--status-reconnecting);
    --await-fill: color-mix(in oklch, var(--status-reconnecting) 10%, var(--surface-sunken));
  }

  .subagent-await-callout[data-kind='error'] {
    --await-accent: var(--error-accent);
    --await-fill: var(--error-surface);
  }

  .subagent-await-callout :global(.subagent-text-section) {
    --surface-sunken: var(--await-fill);
    margin-top: 0.15rem;
  }

  .subagent-await-callout :global(.code-block-body) {
    min-height: 2rem;
    padding: 0.25rem 2.35rem 0.25rem 0;
  }

  .subagent-await-callout :global(.code-copy-btn) {
    top: 0;
    inset-inline-end: 0;
  }

  .subagent-await-callout[data-kind='error'] .subagent-await-label {
    color: var(--error-foreground);
  }

  .subagent-await-hold {
    display: flex;
    align-items: baseline;
    gap: 0.4rem;
  }

  .subagent-await-hold :global(svg) {
    flex: none;
    align-self: start;
    margin-top: 0.14em;
    color: var(--status-reconnecting);
  }

  .subagent-await-usage {
    display: flex;
    flex-wrap: wrap;
    gap: 0.15rem 0.8rem;
    margin: 0.35rem 0 0;
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }

  .subagent-await-usage > div {
    display: flex;
    align-items: baseline;
    gap: 0.25rem;
  }

  .subagent-await-usage dd {
    margin: 0;
    color: var(--foreground);
    font-variant-numeric: tabular-nums;
    font-weight: 600;
  }

  .subagent-await-cache {
    margin-inline-start: 0.25em;
    color: var(--muted-foreground);
    font-weight: 400;
  }

  .route-label,
  .subagent-row-status,
  .subagent-meta {
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }

  .subagent-view-button {
    display: inline-flex;
    min-height: 1.5rem;
    flex: none;
    align-items: center;
    gap: 0.25rem;
    padding: 0.1rem 0.4rem;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: transparent;
    color: var(--muted-foreground);
    font-size: 0.7rem;
    cursor: pointer;
  }

  .subagent-view-button:hover {
    border-color: var(--custom-accent);
    color: var(--foreground);
  }

  .subagent-usage {
    min-width: 0;
    margin-left: auto;
    color: var(--muted-foreground);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    text-align: right;
  }

  .subagent-failure-note {
    margin-top: 0.55rem;
    color: var(--status-error);
  }

  .subagent-lifecycle-row {
    margin: 0;
    padding: 0.3rem 0;
  }

  @media (max-width: 640px) {
    .subagent-header {
      gap: 5px;
      padding-inline: 8px;
    }

    .subagent-status {
      font-size: 0.7rem;
    }

    .subagent-await-row,
    .subagent-lifecycle-row {
      flex-wrap: wrap;
    }

    .subagent-usage {
      width: 100%;
      margin-left: 1.2rem;
      text-align: left;
    }
  }
</style>
