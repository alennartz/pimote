<script lang="ts">
  import { untrack } from 'svelte';
  import type { SubagentNodeSnapshot, SubagentStepEvent } from '@pimote/shared';
  import Bot from '@lucide/svelte/icons/bot';
  import User from '@lucide/svelte/icons/user';
  import { childStep, currentStep, describeStep, lastRequest, textMessage } from '#lib/agent-activity.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import type { PerSessionState } from '#lib/stores/session-registry.svelte.js';
  import Message from './Message.svelte';

  let { id, rootId, session, node }: { id: string; rootId: string; session?: PerSessionState; node?: SubagentNodeSnapshot } = $props();
  let height = $state(0);
  let width = $state(0);
  const detailed = $derived(height >= 126 && width >= 230);
  const request = $derived(node ? (node.task ? textMessage(node.task) : undefined) : session && lastRequest(session));
  const prompt = $derived(request?.content.find((block) => block.type === 'text')?.text || (request ? 'Attachment' : ''));
  const childId = $derived(node?.sessionId);
  const waiting = $derived(node?.state === 'waiting' && node.waitingFor.length > 0);
  let observed = $state.raw<SubagentStepEvent['step']>(null);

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
  const execution = $derived(step?.execution);
  const summaryOnly = $derived(step?.block.type === 'tool_call' && !step.block.streaming && !step.block.args && !step.block.presentation && !!step.block.text);
  const executions = $derived(execution && step?.block.toolCallId ? { [step.block.toolCallId]: execution } : {});
</script>

<div class="snapshot" bind:clientHeight={height} bind:clientWidth={width}>
  <span class="sr-only" {id}>{prompt.slice(0, 300)} {summary}</span>
  {#if detailed}
    <div class="pair" inert>
      {#if request}
        <div class="request">
          <Message message={request} readOnly snapshot showUsernames={!node && height >= 500 && (session?.chat?.participants.length ?? 0) > 1} />
        </div>
      {/if}
      <div class="current" data-tool={step?.block.toolName}>
        {#if step && step.block.type !== 'thinking' && !summaryOnly}
          {#key step.key}
            <Message
              message={{ role: 'assistant', content: [step.block] }}
              streaming={step.block.streaming}
              messageKey={step.key}
              toolExecutions={executions}
              subagentRootSessionId={rootId}
              agentPath={height >= 500 ? node?.path : undefined}
              readOnly
              snapshot
            />
          {/key}
        {:else}
          <div class="text-muted-foreground flex items-center gap-2 text-sm"><Bot class="size-4 shrink-0" />{summary}</div>
        {/if}
      </div>
    </div>
  {:else}
    <div class="compact" aria-hidden="true">
      {#if prompt}<div class="text-muted-foreground flex min-w-0 items-center gap-2"><User class="size-[1em] shrink-0" /><span class="truncate">{prompt}</span></div>{/if}
      <div class="flex min-w-0 items-center gap-2" class:text-status-error={execution?.isError}>
        <Bot class="text-status-active size-[1em] shrink-0" />
        <span class="truncate" class:font-mono={step?.block.type === 'tool_call'}>{summary}</span>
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
    overflow: hidden;
    margin-top: clamp(5px, 2.5cqh, 24px);
  }
  .pair,
  .compact {
    height: 100%;
    display: flex;
    flex-direction: column;
    gap: clamp(6px, 4cqh, 20px);
  }
  .compact {
    font-size: clamp(12px, 12cqh, 14px);
    line-height: 1.3;
    gap: clamp(1px, 6cqh, 9px);
    justify-content: center;
  }
  .request {
    flex: none;
    max-height: 36%;
    overflow: hidden;
  }
  .current {
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .pair :global(.message) {
    padding: 0;
  }
  .pair :global(.message-body) {
    min-width: 0;
    min-height: 0;
  }
  .pair :global(.user-text) {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: var(--lines, 5);
    line-clamp: var(--lines, 5);
    overflow: hidden;
  }
  .pair :global(.tool-chevron),
  .pair :global(.collapsible-toggle),
  .pair :global(.code-copy-btn),
  .pair :global(.output-copy-btn) {
    display: none;
  }
  .current :global(.assistant-message),
  .current :global(.assistant-message .message-body),
  .current :global(.tool-block) {
    display: flex;
    flex-direction: column;
    max-height: 100%;
    min-height: 0;
  }
  .current :global(.tool-block) {
    margin: 0;
  }
  .current :global(.tool-header) {
    flex: none;
  }
  .current :global(.bounded-output .collapsible-body[data-state='capped']),
  .current :global(.bounded-output .collapsible-body[data-state='expanded']) {
    max-height: max(160px, 50cqh);
  }
  .current :global(.bounded-output.copyable .bounded-output-text) {
    padding-right: 0;
  }
  .current :global(.tool-name) {
    max-width: 50%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .current[data-tool='read'] :global(.tool-section:has(+ .tool-section)) {
    display: none;
  }
  .current[data-tool='read'] :global(.tool-content) {
    justify-content: start;
  }
  .current :global(.tool-content),
  .current :global(.markdown-content) {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    min-height: 0;
    overflow: hidden;
  }
  .current :global(.tool-content > *),
  .current :global(.markdown-content > *) {
    flex: none;
  }
  @container (height < 500px) {
    .pair {
      --lines: 3;
    }
    .pair :global(.message) {
      flex-direction: row;
      gap: 9px;
    }
    .pair :global(.assistant-meta) {
      align-self: flex-start;
    }
    .pair :global(.user-body) {
      padding: 7px 10px;
    }
  }
  @container (height < 370px) {
    .current[data-tool='bash'] :global(.tool-section-code:has(+ .tool-section)) {
      display: none;
    }
  }
  @container (height < 260px) {
    .pair {
      --lines: 2;
    }
    .pair :global(.message-body) {
      font-size: 13px;
    }
    .pair :global(.tool-status) {
      display: none;
    }
  }
  @container (height < 182px) {
    .pair {
      --lines: 1;
    }
  }
</style>
