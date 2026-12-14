<script lang="ts">
  import type { AgentPath, PimoteSubagentPresentation, SubagentAgentOutcome, SubagentAgentStatus, SubagentResurrectItem, SubagentUsage } from '@pimote/shared';
  import type { ComponentProps } from 'svelte';
  import SubagentCost from './SubagentCost.svelte';
  import { observeFullyOffscreen } from '#lib/auto-collapse.js';
  import { formatCompactToolDuration, formatToolDuration } from '#lib/tool-call-rendering.js';
  import { sessionRegistry, type SubagentResurrectionDraft } from '#lib/stores/session-registry.svelte.js';
  import { panelStore } from '#lib/stores/panel-store.svelte.js';
  import {
    agentPathFromId,
    boardMemberPath,
    lifecycleAgents,
    outcomeLabel,
    boardPostLabel,
    subagentCardError,
    subagentCardFailed,
    subagentCardInterrupted,
    subagentCardReferences,
    subagentCardStatus,
    subagentRowTitle,
    type SubagentLifecycleAgent,
    type SubagentCardReference,
  } from '#lib/subagent-card.js';
  import AgentChip from './AgentChip.svelte';
  import SubagentMarkdown from './SubagentMarkdown.svelte';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import CircleSlash from '@lucide/svelte/icons/circle-slash';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import Lock from '@lucide/svelte/icons/lock';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import XCircle from '@lucide/svelte/icons/x-circle';

  type AwaitedAgent = {
    path: AgentPath;
    report?: SubagentAgentStatus;
    state?: SubagentAgentOutcome;
    activity?: string;
    liveError?: string;
    usage?: SubagentUsage;
    held?: boolean;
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
    readOnly = false,
    boardLabelInHeader = false,
    embedded,
  }: {
    presentation: PimoteSubagentPresentation;
    rootSessionId?: string;
    durationMs?: number;
    readOnly?: boolean;
    boardLabelInHeader?: boolean;
    /** Fold the settled card once it scrolls fully out of view. */
    foldWhenOffscreen?: boolean;
    embedded?: { expanded: boolean; onToggle: () => void };
  } = $props();

  const panelId = $props.id();
  let cardExpanded = $state(true);
  let expanded = $derived(embedded?.expanded ?? cardExpanded);
  let rootEl: HTMLElement | undefined = $state();
  let startedAt = $state<number | undefined>();
  let measuredDurationMs = $state<number | undefined>();

  let data = $derived(presentation.data);
  let active = $derived(presentation.state === 'active');
  let status = $derived(subagentCardStatus(presentation));
  let headerOutcome = $derived(data.operation === 'completion' ? data.result.state : undefined);
  let resultError = $derived(subagentCardError(presentation));
  let unreportedFailure = $derived(presentation.state === 'error' && resultError === undefined);
  let effectiveDurationMs = $derived(durationMs ?? measuredDurationMs);
  let durationText = $derived(effectiveDurationMs === undefined ? '' : ` · ${embedded ? formatCompactToolDuration(effectiveDurationMs) : formatToolDuration(effectiveDurationMs)}`);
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
      const state = settled ? report.state : (node?.state ?? report?.state);
      const liveError = !settled && (state === 'errored' || state === 'dead') ? node?.lastError?.trim() : undefined;
      const usage = settled ? report.usage : (node?.usage ?? report?.usage);
      return {
        path,
        report,
        state,
        activity: settled ? undefined : node?.activity?.trim(),
        liveError,
        usage: usage ? { ...usage } : undefined,
        held: report?.state === 'held' || (!settled && !!node?.heldSettlement),
        holding: !settled && node?.held,
        persona: node?.persona,
        personaIcon: node?.personaIcon,
        chipRootSessionId: node ? rootSessionId : '',
      };
    });
  });
  let lastAwaitAgents = $state.raw<AwaitedAgent[]>([]);
  let awaitedAgents = $derived.by((): AwaitedAgent[] => {
    if (data.operation !== 'await') return [];
    if (activeAwait) return liveAwaitAgents;
    const previous = new Map((aborted ? lastAwaitAgents : []).map((agent) => [agent.path.join('/'), agent]));
    const reported = data.result.statuses.map((report) => {
      const key = report.path.join('/');
      const last = previous.get(key);
      const settled = report.state !== 'running' && report.state !== 'waiting' && report.state !== 'held';
      return [
        key,
        {
          ...last,
          path: report.path,
          report,
          state: report.state,
          held: report.state === 'held' || (!settled && last?.held),
          holding: !settled && last?.holding,
          usage: report.usage ?? last?.usage,
        },
      ] as const;
    });
    const agents = [...new Map([...previous, ...reported]).values()];
    return agents.length > 0 ? agents : requestedAwaitPaths.map((path) => ({ path }));
  });
  let awaitedAgentsByPath = $derived(new Map(awaitedAgents.map((agent) => [agent.path.join('/'), agent])));
  let title = $derived(subagentRowTitle(presentation, awaitedAgents.length));
  let references = $derived<SubagentCardReference[]>(data.operation === 'await' ? awaitedAgents.map(({ path }) => ({ path })) : subagentCardReferences(presentation));
  let headerReferences = $derived(expanded && data.operation !== 'completion' && !(data.operation === 'await' && awaitedAgents.length === 1) ? [] : references.slice(0, 2));
  let extraReferenceCount = $derived(expanded ? 0 : Math.max(0, references.length - headerReferences.length));
  let usageAgents = $derived(data.operation === 'completion' ? [data.result] : data.operation === 'await' ? awaitedAgents : agents);

  $effect(() => {
    if (activeAwait) lastAwaitAgents = liveAwaitAgents;
    else if (!aborted) lastAwaitAgents = [];
  });

  $effect(() => {
    if (embedded) return;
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
    if (embedded) return;
    if (active) {
      cardExpanded = true;
      return;
    }
    if (!foldWhenOffscreen) return;
    if (!cardExpanded || !rootEl) return;
    return observeFullyOffscreen(rootEl, () => {
      cardExpanded = false;
    });
  });

  function toggle(): void {
    if (embedded) embedded.onToggle();
    else cardExpanded = !cardExpanded;
  }

  function canOpenAgentView(path: AgentPath, sessionId?: string): boolean {
    if (!rootSessionId || readOnly) return false;
    if (path.length === 0) return true;
    const attachment = sessionRegistry.getSubagentAttachment(rootSessionId, path);
    const view = attachment && !attachment.closed ? attachment : sessionRegistry.getSubagentNode(rootSessionId, path);
    return !!view && (sessionId === undefined || view.sessionId === sessionId);
  }

  async function openAgentView(path: AgentPath): Promise<void> {
    if (!rootSessionId || readOnly) return;
    if (path.length === 0) {
      sessionRegistry.selectSubagentView(rootSessionId, null);
    } else {
      const attachment = sessionRegistry.getSubagentAttachment(rootSessionId, path);
      if (attachment && !attachment.closed) sessionRegistry.selectSubagentView(rootSessionId, path);
      else await sessionRegistry.openSubagentView(rootSessionId, path);
    }
    if (panelStore.isDrawer) panelStore.closePanel();
  }

  function requestResurrection(agent: SubagentLifecycleAgent): void {
    if (!rootSessionId || readOnly || agent.path.length === 0) return;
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

{#snippet awaitResult(report: SubagentAgentStatus | undefined)}
  {#if report}
    {@render replacedNote(report.replacedHeldResult)}
    <SubagentMarkdown label="Output" text={report.output} streaming={activeAwait} />
    {#if report.error}
      <div class="subagent-await-error"><strong>Error:</strong><SubagentMarkdown label="Error" text={report.error} /></div>
    {/if}
    {#if report.sessionId}<div class="subagent-meta">Session {report.sessionId}</div>{/if}
  {/if}
{/snippet}

{#snippet replacedNote(replaced: boolean | undefined)}
  {#if replaced}<div class="subagent-meta subagent-replaced-note">Replaced an undelivered held result</div>{/if}
{/snippet}

{#snippet agentIdentity(chip: ComponentProps<typeof AgentChip>, navigable: boolean)}
  {#if navigable}
    {@const label = chip.path.length === 0 ? 'Open root session' : `Open ${chip.path.join('/')} view`}
    <button type="button" class="subagent-identity-button" aria-label={label} title={label} onclick={() => void openAgentView(chip.path)}>
      <AgentChip {...chip} />
    </button>
  {:else}
    <AgentChip {...chip} />
  {/if}
{/snippet}

{#snippet agentLink(path: AgentPath, persona?: string, created = false)}
  {@render agentIdentity(
    { path, rootSessionId, persona, name: path.length === 0 ? 'Root' : undefined, leading: 'bot' },
    created ? !!rootSessionId && !readOnly : canOpenAgentView(path),
  )}
{/snippet}

{#snippet boardMember(board: 'local' | 'downstream', member: string)}
  {#if member === 'user'}
    <AgentChip path={[]} leading="user" name="User" title="User" />
  {:else}
    {@render agentLink(boardMemberPath(presentation.path, board, member))}
  {/if}
{/snippet}

{#snippet mention(board: 'local' | 'downstream', member: string)}
  <span class="board-mention">{@render boardMember(board, member)}</span>
{/snippet}

{#snippet boardLabel(board: 'local' | 'downstream' | undefined, sequence?: number)}
  <span class="route-label">{board === 'local' ? 'Local board' : board === 'downstream' ? 'Downstream board' : 'Team board'}{sequence ? ` · #${sequence}` : ''}</span>
{/snippet}

{#snippet awaitIdentity(agent: AwaitedAgent)}
  {@render agentIdentity(
    { path: agent.path, leading: 'bot', rootSessionId: activeAwait ? agent.chipRootSessionId : '', persona: agent.persona, personaIcon: agent.personaIcon, state: agent.state },
    agent.state !== 'removed' && canOpenAgentView(agent.path, agent.report?.sessionId),
  )}
{/snippet}

{#snippet hold(agent: AwaitedAgent)}
  {#if agent.held || agent.holding}
    <span class="subagent-await-hold"><Lock size={13} aria-hidden="true" />{agent.held ? 'Held' : 'On hold'}</span>
  {/if}
{/snippet}

{#snippet boardPost()}
  {#if data.operation === 'board_post'}
    <SubagentMarkdown
      label="Message"
      text={data.parameters.message || undefined}
      streaming={active}
      board={data.parameters.board}
      mentions={data.result.mentions}
      identity={mention}
    />
  {/if}
{/snippet}

{#snippet errorNote()}
  {#if resultError}
    <SubagentMarkdown label="Error" text={resultError} />
  {:else if unreportedFailure}
    <div class="subagent-row-status subagent-failure-note">The tool call failed without an error message.</div>
  {/if}
{/snippet}

<article
  bind:this={rootEl}
  class="subagent-card"
  class:embedded={embedded !== undefined}
  data-subagent-kind={presentation.kind}
  data-subagent-state={presentation.state}
  data-expanded={expanded}
  aria-label={data.operation === 'board_post' ? 'Board post' : data.operation === 'board_mention' ? 'Board mention' : `${title} subagent operation`}
>
  {#if data.operation === 'board_post' && !embedded}
    {#if !boardLabelInHeader}
      <div class="board-post-meta" class:failed><MessageSquare size={13} aria-hidden="true" />{boardPostLabel(presentation)}</div>
    {/if}
    {@render boardPost()}
    {@render errorNote()}
  {:else if data.operation === 'board_mention'}
    <div class="board-notice">
      <div class="subagent-agent-row">
        <span class="board-author">{@render boardMember(data.parameters.board, data.parameters.author)}</span>
        <span>mentioned you · {@render boardLabel(data.parameters.board, data.parameters.sequence)}</span>
      </div>
      <SubagentMarkdown label="Message" text={data.parameters.message} board={data.parameters.board} identity={mention} />
      {@render errorNote()}
    </div>
  {:else}
    <div class="subagent-header">
      <button
        type="button"
        class="subagent-header-toggle"
        aria-label={[
          title,
          ...headerReferences.map((reference) => ('path' in reference ? reference.path.join('/') || 'Root' : reference.label)),
          extraReferenceCount ? `+${extraReferenceCount}` : '',
          `${status}${durationText}`,
        ]
          .filter(Boolean)
          .join(' · ')}
        aria-expanded={expanded}
        aria-controls={panelId}
        title={`${status}${durationText}`}
        onclick={toggle}
      ></button>
      <ChevronRight class="subagent-chevron {expanded ? 'rotated' : ''}" size={14} aria-hidden="true" />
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
      <span class="subagent-detail">
        {#each headerReferences as reference, index (`${'path' in reference ? reference.path.join('/') : reference.label}:${index}`)}
          {#if 'path' in reference}
            {#if data.operation === 'await'}
              {@const agent = awaitedAgentsByPath.get(reference.path.join('/')) ?? reference}
              {@render awaitIdentity(agent)}
              {@render hold(agent)}
            {:else}
              {@render agentLink(reference.path, reference.persona, data.operation === 'delegation' || data.operation === 'resurrect')}
            {/if}
          {:else}
            <span class="subagent-agent-label">{reference.label}</span>
          {/if}
        {/each}
        {#if extraReferenceCount > 0}<span class="subagent-more-agents">+{extraReferenceCount}</span>{/if}
      </span>
      <span
        class="subagent-status"
        class:active
        class:quiet={!embedded && !failed && !aborted && data.operation !== 'board_read' && data.operation !== 'board_wait' && (!headerOutcome || headerOutcome === 'idle')}
        data-outcome={headerOutcome}
      >
        {status}{durationText}
      </span>
      <SubagentCost agents={usageAgents} />
    </div>

    {#if expanded}
      <div class="subagent-body" id={panelId}>
        {#if data.operation === 'delegation'}
          {#if data.result.children.length > 0}
            {#each data.result.children as child (child.path.join('/'))}
              <div class="subagent-child">
                <div class="subagent-agent-row">
                  {@render agentLink(child.path, child.persona, true)}
                  {#if child.status && child.status !== 'running'}{@render outcome(child.status)}{/if}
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
        {:else if data.operation === 'board_post'}
          <div class="board-post-meta">{boardPostLabel(presentation)}</div>
          {@render boardPost()}
        {:else if data.operation === 'board_wait'}
          {#if active}
            <div class="subagent-meta">Waiting for a board mention or a child notice.</div>
          {:else if aborted && !data.result.explanation}
            <div class="subagent-meta">Wait interrupted.</div>
          {:else if data.result.explanation}
            <div class="subagent-meta">{data.result.explanation}</div>
          {/if}
        {:else if data.operation === 'board_read'}
          {@const board = data.parameters.board}
          <div class="subagent-agent-row subagent-message-route">
            {@render boardLabel(board)}
            {#if data.parameters.before}<span class="route-label">Before #{data.parameters.before}</span>{/if}
            {#if data.parameters.limit}<span class="route-label">Limit {data.parameters.limit}</span>{/if}
            {#if data.result.latest}<span class="route-label">Latest #{data.result.latest}</span>{/if}
          </div>
          {#if board && data.result.members?.length}
            <div class="subagent-agent-row subagent-message-route">
              <span class="route-label">Members</span>
              {#each data.result.members as member, index (index)}
                {@render boardMember(board, member)}
              {/each}
            </div>
          {/if}
          {#if board && data.result.posts.length}
            {#if data.result.nextBefore}<div class="subagent-meta">Earlier posts available before #{data.result.nextBefore}</div>{/if}
            <ol class="subagent-board-posts" aria-label="Board posts">
              {#each data.result.posts as post, index (index)}
                <li class="subagent-agent-block">
                  <div class="subagent-agent-row subagent-message-route">
                    <span class="route-label">#{post.sequence}</span>
                    {@render boardMember(board, post.author)}
                    {#if post.kind === 'assignment'}
                      <span class="route-label">Assigned to</span>
                      {#each post.mentions as member, i (i)}
                        {@render boardMember(board, member)}
                      {/each}
                    {/if}
                  </div>
                  <SubagentMarkdown text={post.message} board={post.kind === 'post' ? board : undefined} mentions={post.mentions} identity={mention} />
                </li>
              {/each}
            </ol>
          {:else if presentation.state === 'complete'}
            <div class="subagent-meta">{data.parameters.before ? 'No earlier posts.' : 'No posts yet.'}</div>
          {/if}
        {:else if data.operation === 'await'}
          <ul class="subagent-await-list" aria-label="Awaited agents">
            {#each awaitedAgents as agent (agent.path.join('/'))}
              <li class="subagent-agent-block">
                {#if awaitedAgents.length > 1}
                  <div class="subagent-agent-row subagent-await-row">
                    {@render awaitIdentity(agent)}
                    {@render hold(agent)}
                  </div>
                {/if}
                {#if agent.activity && agent.activity !== agent.liveError && agent.activity !== agent.report?.error}
                  <p class="subagent-await-activity">{agent.activity}</p>
                {/if}
                {#if agent.liveError && !agent.report?.error}
                  <p class="subagent-await-error"><strong>Error:</strong> {agent.liveError}</p>
                {/if}
                {@render awaitResult(agent.report)}
              </li>
            {/each}
          </ul>
        {:else if data.operation === 'completion'}
          {@render replacedNote(data.result.replacedHeldResult)}
          <SubagentMarkdown text={data.result.output} />
        {:else if data.operation === 'interrupt'}
          {#if data.result.interrupted.length === 0 && data.result.pending.length === 0 && data.result.failed.length === 0}
            {#each (data.parameters.agents ?? []).filter((id) => id.length > 0) as id, index (index)}
              <div class="subagent-agent-row"><AgentChip path={[...presentation.path, id]} {rootSessionId} /></div>
            {/each}
          {/if}
          {#each data.result.interrupted as agent (agent.path.join('/'))}
            <div class="subagent-agent-block">
              <div class="subagent-agent-row">{@render agentLink(agent.path)}<span class="subagent-row-status">Interrupted</span></div>
              <SubagentMarkdown label="Output" text={agent.output} />
              <SubagentMarkdown label="Error" text={agent.error} />
            </div>
          {/each}
          {#each data.result.pending as agent (agent.path.join('/'))}
            <div class="subagent-agent-block">
              <div class="subagent-agent-row">{@render agentLink(agent.path)}<span class="subagent-row-status">Pending</span></div>
              <SubagentMarkdown label="Output" text={agent.output} />
            </div>
          {/each}
          {#each data.result.failed as agent (agent.path.join('/'))}
            <div class="subagent-agent-block">
              <div class="subagent-agent-row">{@render agentLink(agent.path)}<span class="subagent-row-status">Failed</span></div>
              <SubagentMarkdown label="Error" text={agent.error} />
            </div>
          {/each}
        {:else if data.operation === 'teardown'}
          {#each agents as agent (agent.path.join('/'))}
            <div class="subagent-agent-block">
              <div class="subagent-agent-row subagent-lifecycle-row">
                <AgentChip path={agent.path} {rootSessionId} />
                {#if agent.state}{@render outcome(agent.state)}{/if}
                {#if presentation.state === 'complete' && rootSessionId && !readOnly && agent.path.length > 0}
                  <button
                    type="button"
                    class="subagent-resurrect-button"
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
                  {@render agentLink(agent.path, undefined, true)}
                  {@render outcome(agent.state)}
                </div>
                <div class="subagent-meta">Session {agent.sessionId}</div>
                <SubagentMarkdown label="Task" text={resurrectionTask(presentation.path, agent.path, data.parameters.agents)} streaming={active} />
                <SubagentMarkdown label="Output" text={agent.output} />
                <SubagentMarkdown label="Error" text={agent.error} />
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
        {@render errorNote()}
      </div>
    {:else}
      <div id={panelId} hidden></div>
    {/if}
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
    position: relative;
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
    transition: background-color 0.15s;
  }

  .subagent-header-toggle {
    position: absolute;
    inset: 0;
    z-index: 1;
    border: 0;
    background: transparent;
    cursor: pointer;
  }

  .subagent-header-toggle:focus-visible,
  .subagent-identity-button:focus-visible {
    outline: 2px solid var(--custom-accent);
    outline-offset: -2px;
  }

  .subagent-header :global(.subagent-usage),
  .subagent-header .subagent-identity-button {
    position: relative;
    z-index: 2;
    pointer-events: auto;
  }

  .subagent-identity-button {
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }

  .subagent-identity-button:hover :global(.agent-chip) {
    border-color: var(--custom-accent);
  }

  .subagent-card.embedded {
    margin: 0;
    border: 0;
    border-radius: 0;
  }

  .embedded[data-expanded='true'] {
    background: var(--surface-sunken);
  }

  @media (width < 48rem) {
    .subagent-card:not(.embedded)[data-subagent-kind='completion'] {
      border-left: 3px solid var(--custom-accent);
      background: color-mix(in oklch, var(--custom-surface) 40%, transparent);
    }

    .subagent-card:not(.embedded)[data-subagent-kind='completion'] .subagent-header {
      background: color-mix(in oklch, var(--custom-surface) 55%, transparent);
    }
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

  .embedded .subagent-header {
    height: var(--call-row-height);
    padding: 0 11px;
    background: transparent;
  }

  .embedded .subagent-header:hover,
  .embedded[data-expanded='true'] .subagent-header {
    background: var(--surface-hover);
  }

  .embedded :global(.subagent-chevron) {
    order: 1;
    transform: rotate(90deg);
  }

  .embedded :global(.subagent-chevron.rotated) {
    transform: rotate(-90deg);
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

  .embedded .subagent-body {
    margin: 0 11px 9px;
    border-top: 0;
    border-inline-start: 2px solid var(--avatar-bg);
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
  .subagent-await-row {
    flex-wrap: wrap;
  }

  .subagent-board-posts {
    max-height: min(55dvh, 32rem);
    overflow-x: hidden;
    overflow-y: auto;
    scrollbar-gutter: stable;
  }

  .subagent-board-posts,
  .subagent-await-list {
    min-width: 0;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .subagent-await-activity,
  .subagent-await-error {
    margin: 0.3rem 0 0;
    overflow-wrap: anywhere;
    font-size: 0.8125rem;
  }

  .subagent-await-error {
    color: var(--error-foreground);
  }

  .subagent-await-hold {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    color: var(--status-reconnecting);
    font-size: 0.75rem;
    font-weight: 600;
  }

  .route-label,
  .subagent-row-status,
  .subagent-meta {
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }

  .subagent-resurrect-button {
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

  .subagent-resurrect-button:hover {
    border-color: var(--custom-accent);
    color: var(--foreground);
  }

  .subagent-failure-note {
    margin-top: 0.55rem;
    color: var(--status-error);
  }

  .subagent-lifecycle-row {
    margin: 0;
    padding: 0.3rem 0;
  }

  .subagent-lifecycle-row .subagent-resurrect-button {
    margin-left: auto;
  }

  .board-post-meta,
  .board-notice .subagent-agent-row {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--muted-foreground);
    font-size: 0.75rem;
    margin-bottom: 4px;
  }

  .board-post-meta.failed {
    color: var(--status-error);
  }

  .subagent-card:not(.embedded):is([data-subagent-kind='board_post'], [data-subagent-kind='board_mention']) {
    border: none;
    border-radius: 0;
    padding: 0;
  }

  .board-notice {
    border-left: 3px solid var(--custom-accent);
    background: color-mix(in oklch, var(--custom-surface) 50%, transparent);
    border-radius: 4px;
    padding: 8px 14px;
  }

  .board-mention,
  .board-author {
    display: inline-flex;
    max-width: 100%;
    color: var(--primary);
  }

  .board-author {
    color: var(--custom-foreground);
    font-weight: 600;
  }

  .subagent-card :is(.board-mention, .board-author) :global(.agent-chip) {
    background: none;
    border: 0;
    padding: 0;
    font-size: inherit;
    line-height: inherit;
    color: inherit;
    gap: 0;
  }

  .subagent-card :is(.board-mention, .board-author) :global(.agent-chip-glyph) {
    display: none;
  }

  .subagent-card :is(.board-mention, .board-author) :global(.agent-chip)::before {
    content: '@';
  }

  :is(.board-mention, .board-author) .subagent-identity-button:hover {
    text-decoration: underline;
  }

  @media (min-width: 48rem) {
    .subagent-card:not(.embedded) {
      --rule: color-mix(in srgb, var(--border) 60%, transparent);
      margin: 6px 0;
      border: 0;
      border-radius: 0;
      overflow: visible;
      font-size: 0.875rem;
    }

    .subagent-card:not(.embedded) .subagent-header {
      padding: 4px 0;
      min-height: 34px;
      gap: 6px;
      border-radius: 7px;
      background: none;
      transition: none;
    }

    .subagent-card:not(.embedded) .subagent-header:hover {
      background: var(--muted);
    }

    .subagent-card:not(.embedded) .subagent-name {
      font: 500 0.875rem/1.5 var(--font-sans, sans-serif);
    }

    .subagent-status.quiet {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }

    .subagent-status {
      font-style: normal;
    }

    .subagent-card:not(.embedded) .subagent-body {
      padding: 3px 0 4px 20px;
      background: none;
      border: 0;
    }

    .subagent-card:not(.embedded)[data-subagent-kind='delegation'] .subagent-body,
    .subagent-board-posts {
      display: grid;
      gap: 10px;
      margin: 4px 0 5px 26px;
      padding: 2px 0 2px 15px;
      border-left: 1px solid var(--rule);
    }

    .subagent-board-posts {
      margin-left: 6px;
    }

    .subagent-card:not(.embedded) .subagent-child {
      display: flex;
      align-items: baseline;
      gap: 12px;
      padding: 0;
      margin: 0;
      border: 0;
      color: color-mix(in srgb, var(--foreground) 85%, transparent);
    }

    .subagent-child .subagent-agent-row {
      min-width: 86px;
      max-width: 40%;
      flex: none;
      margin: 0;
    }

    .subagent-agent-block + .subagent-agent-block {
      border: 0;
      padding-top: 0;
    }

    .subagent-board-posts .subagent-agent-block {
      margin: 0;
      padding: 0;
    }

    .subagent-await-activity {
      margin: 0;
      font-size: 0.875rem;
      line-height: 1.6;
      color: color-mix(in srgb, var(--foreground) 70%, transparent);
    }

    .subagent-card :global(.agent-chip) {
      color: var(--primary);
      border: 0;
      background: color-mix(in srgb, var(--primary) 14%, transparent);
      padding: 3px 8px;
      font-size: 0.75rem;
      line-height: 18px;
      font-weight: 500;
    }

    .subagent-card :global(.agent-chip-glyph) {
      color: inherit;
    }

    .subagent-card :global(.agent-chip[data-agent-state='errored']),
    .subagent-card :global(.agent-chip[data-agent-state='dead']) {
      color: var(--status-error);
    }

    .subagent-identity-button:hover :global(.agent-chip) {
      background: color-mix(in srgb, var(--primary) 26%, transparent);
    }
  }

  @media (max-width: 640px) {
    .subagent-header {
      gap: 5px;
      padding-inline: 8px;
    }

    .subagent-status {
      font-size: 0.7rem;
    }

    .subagent-lifecycle-row {
      flex-wrap: wrap;
    }
  }
</style>
