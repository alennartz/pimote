<script lang="ts">
  import { untrack } from 'svelte';
  import type { PimoteAgentMessage, SubagentNodeSnapshot, SubagentStepEvent } from '@pimote/shared';
  import { childStep, currentStep, describeStep, lastRequest, textMessage, transcriptTail, type FeedRow } from '#lib/agent-activity.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import type { PerConversationState } from '#lib/stores/conversation-registry.svelte.js';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import InlineMentions from './InlineMentions.svelte';
  import Message from './Message.svelte';
  import { replyPreview } from '#lib/rich/interactive/replies.js';

  let {
    id,
    rootId,
    conversation,
    node,
    observed = $bindable(null),
    guestStatus,
    teamPost,
  }: {
    id: string;
    rootId: string;
    conversation?: PerConversationState;
    node?: SubagentNodeSnapshot;
    observed?: SubagentStepEvent['step'];
    guestStatus?: string;
    teamPost?: PimoteAgentMessage;
  } = $props();
  let height = $state(0);
  let width = $state(0);
  let tailHeight = $state(0);
  let contentHeight = $state(0);
  const detailed = $derived(!teamPost && height >= 230 && width >= 230);
  const labeled = $derived(!!teamPost || (!detailed && height >= 54 && width >= 190));
  const request = $derived(teamPost ?? (conversation && lastRequest(conversation)) ?? (node?.task ? textMessage(node.task) : undefined));
  const prompt = $derived(replyPreview(request?.content.find((block) => block.type === 'text')?.text || (request ? 'Attachment' : '')));
  const childId = $derived(node?.conversationId);
  const showSummary = $derived(node?.state === 'idle' || node?.state === 'errored' || (node?.state === 'waiting' && node.waitingFor.length > 0));

  // The tile is keyed by root, path and incarnation. A rebind changes only the runtime id.
  $effect(() => {
    observed = null;
    if (!detailed || !childId || conversation || showSummary || !connection.ready) return;
    const { conversationId, target } = untrack(() => ({ conversationId: rootId, target: node }));
    if (!target) return;
    const watchId = crypto.randomUUID();
    const command = { type: 'subagent_watch_step' as const, conversationId, path: target.path, incarnation: target.incarnation, expectedConversationId: childId, watchId };
    const off = connection.onEvent((event) => {
      if (event.type === 'subagent_step' && event.conversationId === command.conversationId && event.watchId === watchId) observed = event.step;
    });
    void connection.send({ ...command, enabled: true }).catch(() => {});
    return () => {
      off();
      if (connection.ready) void connection.send({ ...command, enabled: false }).catch(() => {});
    };
  });

  const step = $derived(showSummary || guestStatus ? undefined : conversation ? currentStep(conversation) : observed ? childStep(observed) : undefined);
  const summary = $derived(guestStatus ?? describeStep(step, node));
  const executions = $derived(conversation?.toolExecutions ?? (step?.execution && step.block.toolCallId ? { [step.block.toolCallId]: step.execution } : {}));
  const rows = $derived.by((): FeedRow[] => {
    if (!detailed || showSummary || guestStatus) return [];
    const limit = Math.max(1, Math.ceil(tailHeight / 64));
    if (conversation && !conversation.isCompacting) return transcriptTail(conversation, limit);
    const preceding = limit > 1 ? (observed?.preceding?.slice(1 - limit) ?? []) : [];
    const previous = preceding.map((block, i) => ({ key: `previous:${i}:${block.toolCallId ?? block.type}`, message: { role: 'assistant', content: [block] } }));
    if (step && step.block.type !== 'thinking') previous.push({ key: step.key, message: { role: 'assistant', content: [step.block] } });
    return previous;
  });
  const clipped = $derived(contentHeight > tailHeight + 1);
</script>

<span class="sr-only" {id}>{prompt.slice(0, 300)} {teamPost ? '' : summary}</span>
<div class="feed" inert class:labeled bind:clientHeight={height} bind:clientWidth={width}>
  {#if detailed}
    {#if request}
      <div class="request">
        <Message message={request} readOnly hideSpeaker />
      </div>
    {/if}
    <div class="tail" class:fade={clipped} bind:clientHeight={tailHeight}>
      <div class="messages" bind:clientHeight={contentHeight}>
        {#each rows as row (row.key)}
          <Message
            message={row.message}
            streaming={row.streaming ?? row.message.content.some((block) => block.streaming)}
            messageKey={row.key}
            assistantRowUsage={row.usage}
            toolExecutions={executions}
            subagentRootConversationId={rootId}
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
          {#if labeled}
            <span class="speaker truncate">
              {#if teamPost?.author}<ParticipantIcon kind={teamPost.author.kind} id={teamPost.author.id} class="mr-1 inline-block size-[1em] align-[-0.15em]" />{/if}{teamPost
                ? (teamPost.author?.name ?? teamPost.username)
                : node
                  ? 'Task'
                  : 'You'}
            </span>
          {/if}
          <span class="excerpt">
            {#if teamPost?.teamRecipients}<InlineMentions text={prompt} members={teamPost.teamRecipients.filter((member) => member.handle)} />{:else}{prompt}{/if}
          </span>
        </div>
      {/if}
      {#if !teamPost}
        <div class="preview">
          {#if labeled && !guestStatus}<span class="speaker">Agent</span>{/if}
          <span class="excerpt" class:text-status-error={step?.execution?.isError} class:font-mono={step?.block.type === 'tool_call'}>{summary}</span>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .feed {
    container-type: size;
    min-height: 0;
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: clip;
    margin-top: clamp(5px, 2.5cqh, 24px);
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
    display: block;
    color: var(--muted-foreground);
    font-size: 10px;
    font-weight: 600;
    line-height: 14px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .feed:not(.labeled) .question {
    color: var(--muted-foreground);
  }
  .labeled .compact {
    justify-content: flex-start;
  }
  @container (height < 76px) {
    .labeled .preview {
      display: grid;
      grid-template-columns: 46px minmax(0, 1fr);
      align-items: center;
    }
  }
  .excerpt {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: var(--lines, 1);
    line-clamp: var(--lines, 1);
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  @container (height >= 112px) {
    .labeled .excerpt {
      --lines: 2;
    }
  }
  @container (height >= 150px) {
    .labeled .excerpt {
      --lines: 3;
    }
  }
  @container (height >= 188px) {
    .labeled .excerpt {
      --lines: 4;
    }
  }
  .request {
    flex: none;
    max-height: 36%;
    overflow: clip;
  }
  /* One chronological stack anchored at its newest edge as live output grows. */
  .tail {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column-reverse;
    overflow: clip;
  }
  .messages {
    flex: none;
    margin-bottom: auto;
  }
  .fade {
    mask-image: linear-gradient(to bottom, transparent, rgb(0 0 0 / 8%) min(24px, 4%), rgb(0 0 0 / 45%) min(60px, 10%), black min(120px, 20%));
  }
</style>
