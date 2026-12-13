<script lang="ts">
  import { untrack } from 'svelte';
  import type { SubagentNodeSnapshot, SubagentStepEvent } from '@pimote/shared';
  import { childStep, currentStep, describeStep, lastRequest, textMessage, transcriptTail, type SnapshotRow } from '#lib/agent-activity.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import type { PerSessionState } from '#lib/stores/session-registry.svelte.js';
  import Message from './Message.svelte';

  let {
    id,
    rootId,
    session,
    node,
    observed = $bindable(null),
  }: {
    id: string;
    rootId: string;
    session?: PerSessionState;
    node?: SubagentNodeSnapshot;
    observed?: SubagentStepEvent['step'];
  } = $props();
  let height = $state(0);
  let width = $state(0);
  let tailHeight = $state(0);
  let contentHeight = $state(0);
  let scrollTop = $state(0);
  const detailed = $derived(height >= 230 && width >= 230);
  const labeled = $derived(!node && height >= 54 && width >= 230 && width < 540);
  const request = $derived(node ? (node.task ? textMessage(node.task) : undefined) : session && lastRequest(session));
  const prompt = $derived(request?.content.find((block) => block.type === 'text')?.text || (request ? 'Attachment' : ''));
  const childId = $derived(node?.sessionId);
  const waiting = $derived(node?.state === 'waiting' && node.waitingFor.length > 0);

  // The tile is keyed by root, path and incarnation. A rebind changes only the runtime id.
  $effect(() => {
    observed = null;
    if (!detailed || !childId || session || waiting || !connection.ready) return;
    const target = untrack(() => node);
    if (!target) return;
    const watchId = crypto.randomUUID();
    const command = { type: 'subagent_watch_step' as const, sessionId: rootId, path: target.path, incarnation: target.incarnation, expectedSessionId: childId, watchId };
    const off = connection.onEvent((event) => {
      if (event.type === 'subagent_step' && event.sessionId === command.sessionId && event.watchId === watchId) observed = event.step;
    });
    void connection.send({ ...command, enabled: true }).catch(() => {});
    return () => {
      off();
      if (connection.ready) void connection.send({ ...command, enabled: false }).catch(() => {});
    };
  });

  const step = $derived(waiting ? undefined : session ? currentStep(session) : observed ? childStep(observed) : undefined);
  const summary = $derived(describeStep(step, node));
  const executions = $derived(session?.toolExecutions ?? (step?.execution && step.block.toolCallId ? { [step.block.toolCallId]: step.execution } : {}));
  const rows = $derived.by((): SnapshotRow[] => {
    if (!detailed || waiting) return [];
    const limit = Math.max(1, Math.ceil(tailHeight / 64));
    if (session && !session.isCompacting) return transcriptTail(session, limit);
    const preceding = limit > 1 ? (observed?.preceding?.slice(1 - limit) ?? []) : [];
    const previous = preceding.map((block, i) => ({ key: `previous:${i}:${block.toolCallId ?? block.type}`, message: { role: 'assistant', content: [block] } }));
    if (step && step.block.type !== 'thinking') previous.push({ key: step.key, message: { role: 'assistant', content: [step.block] } });
    return previous;
  });
  const clipped = $derived(contentHeight > tailHeight + 1);
</script>

<div class="snapshot" class:labeled bind:clientHeight={height} bind:clientWidth={width}>
  <span class="sr-only" {id}>{prompt.slice(0, 300)} {summary}</span>
  {#if detailed}
    {#if request}
      <div class="request">
        {#if labeled}<span class="speaker">You</span>{/if}
        <Message message={request} readOnly hideSpeaker />
      </div>
    {/if}
    {#if labeled}<span class="speaker">Agent</span>{/if}
    <div
      class="tail"
      class:clipped
      class:fade={clipped && contentHeight + scrollTop > tailHeight + 1}
      bind:clientHeight={tailHeight}
      onscroll={(event) => (scrollTop = event.currentTarget.scrollTop)}
    >
      <div class="messages" bind:clientHeight={contentHeight}>
        {#each rows as row (row.key)}
          <Message
            message={row.message}
            streaming={row.streaming ?? row.message.content.some((block) => block.streaming)}
            messageKey={row.key}
            assistantRowUsage={row.usage}
            toolExecutions={executions}
            subagentRootSessionId={rootId}
            agentPath={node?.path}
            readOnly
            hideSpeaker
          />
        {/each}
        {#if !rows.length || step?.block.type === 'thinking'}
          <div class="text-muted-foreground py-2 text-sm">{summary}</div>
        {/if}
      </div>
    </div>
  {:else}
    <div class="compact" aria-hidden="true">
      {#if prompt}
        <div class="preview question">
          {#if labeled}<span class="speaker">You</span>{/if}
          <span class="excerpt">{prompt}</span>
        </div>
      {/if}
      <div class="preview">
        {#if labeled}<span class="speaker">Agent</span>{/if}
        <span class="excerpt" class:text-status-error={step?.execution?.isError} class:font-mono={step?.block.type === 'tool_call'}>{summary}</span>
      </div>
    </div>
  {/if}
</div>

<style>
  .snapshot {
    container-type: size;
    min-height: 0;
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    margin-top: clamp(5px, 2.5cqh, 24px);
    position: relative;
    z-index: 1;
    pointer-events: none;
  }
  .compact {
    height: 100%;
    display: flex;
    flex-direction: column;
    font-size: clamp(12px, 12cqh, 14px);
    line-height: 1.3;
    gap: clamp(1px, 6cqh, 9px);
    justify-content: center;
  }
  .speaker {
    color: var(--quiet);
    font-size: 10px;
    font-weight: 600;
    line-height: 18px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .question {
    color: var(--muted-foreground);
  }
  .labeled .preview {
    display: grid;
    grid-template-columns: 46px minmax(0, 1fr);
    padding: 3px 6px;
  }
  .labeled :is(.question, .request) {
    background: color-mix(in oklab, var(--muted) 65%, transparent);
    border-radius: var(--radius);
    color: var(--card-foreground);
  }
  .labeled .request {
    padding: 4px 8px;
    margin-bottom: 8px;
  }
  .excerpt {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: var(--lines, 1);
    line-clamp: var(--lines, 1);
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  @container (height >= 100px) {
    .labeled .excerpt {
      --lines: 2;
    }
  }
  @container (height >= 145px) {
    .labeled .excerpt {
      --lines: 3;
    }
  }
  @container (height >= 180px) {
    .labeled .excerpt {
      --lines: 4;
    }
  }
  .request {
    flex: none;
    max-height: max(124px, 36%);
    pointer-events: auto;
    overflow-y: auto;
  }
  /* One chronological stack anchored at its newest edge as live output grows. */
  .tail {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column-reverse;
    overflow-y: auto;
  }
  .messages {
    flex: none;
    margin-bottom: auto;
  }
  .fade {
    mask-image: linear-gradient(to bottom, transparent, rgb(0 0 0 / 8%) min(24px, 9%), rgb(0 0 0 / 45%) min(60px, 20%), black min(120px, 36%));
  }
  .clipped,
  .snapshot :global(:is(button, a, input, [role='region'], .collapsible-body[data-state='expanded'])) {
    pointer-events: auto;
  }
</style>
