<script lang="ts">
  import ConversationReferences from './ConversationReferences.svelte';
  import { setContext } from 'svelte';
  import { directoryFor, participantScope } from '#lib/stores/conversation-directory.svelte.js';
  import { projectReferences } from '#lib/conversation-reference.js';
  import type {
    AgentPath,
    AssistantRowUsage,
    ConversationMember,
    PimoteAgentMessage,
    PimoteCodemodeCall,
    PimoteImageContent,
    PimoteSubagentPresentation,
    PimoteTokenTotals,
    StreamingMessage,
  } from '@pimote/shared';
  import { GUEST_LEFT_PREFIX, splitAttachments } from '@pimote/shared';
  import { decodeReply, type ReplyChip, type ShowPassage } from '#lib/rich/interactive/replies.js';
  import AttachmentChip from './AttachmentChip.svelte';
  import ReplyChips from '#lib/rich/interactive/ReplyChips.svelte';
  import TextBlock from './TextBlock.svelte';
  import ThinkingBlock from './ThinkingBlock.svelte';
  import { splitFeedback } from '#lib/browser/feedback.js';
  import ToolCall from './ToolCall.svelte';
  import ImagePreview from './ImagePreview.svelte';
  import BoundedOutput from './BoundedOutput.svelte';
  import CollapsibleText from './CollapsibleText.svelte';
  import BashExecution, { type FinalBashExecutionMessage } from './BashExecution.svelte';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import { openResponseWindow } from '#lib/rich/response-window.js';
  import MessageActionMenu from './MessageActionMenu.svelte';
  import type { BranchTreeStore } from '#lib/stores/branch-tree-store.svelte.js';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import InlineMention from './InlineMention.svelte';
  import { markdownMentions } from '#lib/markdown-mentions.js';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import CircleSlash from '@lucide/svelte/icons/circle-slash';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import { parseAssistantError } from '#lib/assistant-error.js';
  import { collapseDuplicateTextBlocks } from '#lib/assistant-text-dedupe.js';
  import CostBreakdownPopover from './CostBreakdownPopover.svelte';
  import { observeFullyOffscreen } from '#lib/auto-collapse.js';
  import SubagentContent from './SubagentContent.svelte';
  import { hasSubagentRenderer } from '#lib/subagent-card.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import AgentChip from './AgentChip.svelte';
  import HarnessIcon from './HarnessIcon.svelte';
  import ConversationSender, { readConversationMessage } from './ConversationSender.svelte';

  const MAX_COLLAPSED_LINES = 10;
  const SKILL_COLLAPSED_LINES = 3;

  export type MessageToolExecution = {
    name: string;
    args: unknown;
    partialResult: string;
    status: 'pending' | 'running' | 'completed';
    result?: unknown;
    data?: unknown;
    images?: PimoteImageContent[];
    isError?: boolean;
    durationMs?: number;
    codemodeCalls?: ReadonlyArray<PimoteCodemodeCall>;
    codemodeCallsByMessageKey?: Readonly<Record<string, ReadonlyArray<PimoteCodemodeCall>>>;
  };

  let {
    message,
    streaming = false,
    messageKey = '',
    assistantRowUsage = null,
    turnTokenUsage,
    conversationId = '',
    cwd,
    subagentRootConversationId = '',
    agentPath = undefined,
    abandonedBranchCount = 0,
    manager = false,
    showUsernames = false,
    members: addresses = [],
    defaultAgent,
    hideSpeaker = false,
    readOnly = false,
    historyBusy = false,
    forkBusy = false,
    store,
    onRedo,
    onFork,
    addToReply,
    showPassage,
    toolExecutions = {},
  }: {
    message: PimoteAgentMessage | StreamingMessage;
    streaming?: boolean;
    messageKey?: string;
    assistantRowUsage?: AssistantRowUsage | null;
    turnTokenUsage?: PimoteTokenTotals;
    conversationId?: string;
    cwd?: string | null;
    /** Root identity for resolving subagent metadata from a child transcript. */
    subagentRootConversationId?: string;
    /** The speaker path when this message belongs to a child view. */
    agentPath?: AgentPath;
    abandonedBranchCount?: number;
    manager?: boolean;
    showUsernames?: boolean;
    members?: ConversationMember[];
    defaultAgent?: ConversationMember;
    hideSpeaker?: boolean;
    readOnly?: boolean;
    historyBusy?: boolean;
    forkBusy?: boolean;
    store?: Pick<BranchTreeStore, 'navigate' | 'openFocused'>;
    onRedo?: (entryId: string, opts?: { compactionPrompt?: string }) => void | Promise<void>;
    onFork?: (entryId: string) => void | Promise<void>;
    addToReply?: (chip: ReplyChip, focus?: boolean) => boolean;
    showPassage?: ShowPassage;
    /** Tool executions for the selected surface, not the root registry by default. */
    toolExecutions?: Readonly<Record<string, MessageToolExecution>>;
  } = $props();
  let userMenuOpen = $state(false);
  let userCompactionOpen = $state(false);
  let customExpanded = $state(false);
  let customCollapsed = $state(false);
  let summaryExpanded = $state(false);
  let customRootEl: HTMLDivElement | undefined = $state();
  let systemExpanded = $state(false);
  let skillExpanded = $state(false);
  // Reasoning bodies outlive the streaming handoff: key by block position so
  // open state survives even if a block is ever replaced.
  let thinkingOpen = $state<Record<number, boolean>>({});
  let actionsOpen = $state(false);
  let compactionOpen = $state(false);
  let popupBlocked = $state(false);
  let actionsButton = $state<HTMLButtonElement>();

  function closeActions() {
    actionsOpen = false;
    popupBlocked = false;
  }

  $effect(() => {
    if (!actionsOpen && !popupBlocked) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !actionsButton?.parentElement?.contains(event.target)) closeActions();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (actionsOpen) actionsButton?.focus();
      closeActions();
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
    };
  });

  // Some models emit the answer twice (an extra message item repeating the
  // final answer); collapse the duplicate before rendering, copying, or
  // speaking it.
  let visibleContent = $derived(message.role === 'assistant' ? collapseDuplicateTextBlocks(message.content) : message.content);

  // Stable per-block keys across the streaming -> message_end handoff.
  // Key tool calls by toolCallId (disambiguating duplicates) and other blocks
  // by (type, per-type ordinal) so TextBlock, ThinkingBlock, and ToolCall stay
  // mounted instead of re-parsing/re-highlighting when message_end delivers
  // fresh block objects.
  let keyedContent = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local ephemeral sets inside $derived
    const seenCallIds = new Set<string>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local ephemeral sets inside $derived
    const duplicateCallIds = new Set<string>();
    for (const block of visibleContent) {
      if (block.type !== 'tool_call' || !block.toolCallId) continue;
      if (seenCallIds.has(block.toolCallId)) duplicateCallIds.add(block.toolCallId);
      else seenCallIds.add(block.toolCallId);
    }
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local ephemeral map inside $derived
    const typeCounts = new Map<string, number>();
    return visibleContent.map((block, index) => {
      if (block.type === 'tool_call' && block.toolCallId) {
        const key = duplicateCallIds.has(block.toolCallId) ? `duplicate-call:${JSON.stringify([block.toolCallId, index])}` : `call:${block.toolCallId}`;
        return { block, key };
      }
      const ordinal = typeCounts.get(block.type) ?? 0;
      typeCounts.set(block.type, ordinal + 1);
      return { block, key: `${block.type}:${ordinal}` };
    });
  });

  function toolExecution(toolCallId: string | undefined): MessageToolExecution | undefined {
    return toolCallId && Object.hasOwn(toolExecutions, toolCallId) ? toolExecutions[toolCallId] : undefined;
  }

  function interactionKeys(key: string, text?: string) {
    return {
      passageSource: conversationId && (entryId || messageKey) ? { conversationId, message: entryId ? `entry:${entryId}` : `row:${messageKey}`, block: key } : undefined,
      interactionKey: addToReply ? JSON.stringify([conversationId, messageKey, key]) : undefined,
      savedInteractionKey: addToReply && entryId && text?.includes('interactive') ? JSON.stringify([conversationId, 'entry', entryId, key]) : undefined,
    };
  }

  function popOut() {
    const blocks = keyedContent.flatMap(({ block, key }) => (block.type === 'text' && block.text ? [{ text: block.text, ...interactionKeys(key, block.text) }] : []));
    popupBlocked = !openResponseWindow(blocks, cwd, addToReply);
    if (!popupBlocked) actionsOpen = false;
  }

  const agentSpeakerPath = $derived(!hideSpeaker && agentPath?.length ? agentPath : null);
  const speaker = $derived('author' in message ? message.author : undefined);
  const agentSpeaker = $derived(speaker && speaker.kind !== 'human' ? speaker : undefined);
  const author = $derived(speaker?.id ?? ('username' in message ? message.username : undefined));
  const members = $derived.by(() => {
    const current = author && !agentSpeaker ? addresses.filter((member) => member.kind !== 'human' || member.id !== author) : addresses;
    if (!('teamRecipients' in message) || !message.teamRecipients) return current;
    return [...current, ...message.teamRecipients.filter((member) => member.handle)];
  });
  const scope = setContext(participantScope, () => subagentRootConversationId || conversationId);
  const currentUser = $derived(directoryFor(scope())?.projectedUser ?? userIdentity.connectionName);
  const username = $derived(author ?? currentUser);
  function decorateMentions(container: HTMLElement, text: string) {
    if (text.includes('@')) return markdownMentions(container, () => members, scope);
  }
  const userSpeakerName = $derived(speaker?.name ?? (showUsernames || author !== currentUser ? author : undefined));

  let isAbortedAssistant = $derived(message.role === 'assistant' && (message as PimoteAgentMessage).aborted === true);
  let abortedIsEmpty = $derived(
    isAbortedAssistant &&
      message.content.every(
        (c) =>
          (c.type === 'text' && (!c.text || c.text.length === 0)) ||
          (c.type !== 'text' && c.type !== 'tool_call' && c.type !== 'tool_result' && c.type !== 'thinking' && c.type !== 'image'),
      ),
  );

  let textContent = $derived(
    visibleContent
      .filter((content) => content.type === 'text' && content.text)
      .map((content) => content.text!)
      .join('\n\n'),
  );

  const agentLabel = $derived(agentSpeaker ?? (message.role === 'assistant' && textContent ? defaultAgent : undefined));
  const popOutPlacement = $derived.by(() => {
    const text = textContent.trim();
    if (!text || typeof BroadcastChannel === 'undefined') return null;

    // Estimate two screens of text at a fixed width so resizing never moves the action.
    const longReplyLines = 60;
    const charactersPerLine = 80;
    let lines = 0;
    for (const line of text.split('\n', longReplyLines)) {
      lines += Math.max(1, Math.ceil(line.length / charactersPerLine));
      if (lines >= longReplyLines) return 'inline';
    }
    return 'menu';
  });

  let assistantError = $derived.by(() => {
    if (message.role !== 'assistant') return null;
    const raw = 'errorMessage' in message && typeof message.errorMessage === 'string' ? message.errorMessage : undefined;
    if (!raw) return null;
    return parseAssistantError(raw);
  });

  let entryId = $derived('entryId' in message && typeof message.entryId === 'string' ? message.entryId : undefined);

  const assistantUsage = $derived(
    assistantRowUsage
      ? { ...assistantRowUsage, contextLabel: abortedIsEmpty ? 'Interrupted assistant response' : 'Assistant response' }
      : turnTokenUsage && { totalCostUsd: undefined, tokenBreakdown: turnTokenUsage, contextLabel: 'Turn' },
  );

  let navigationConfigured = $derived(Boolean(entryId && (store || onRedo || onFork) && conversationId));
  let showNavigationMenu = $derived(navigationConfigured && !manager && !readOnly && !agentSpeaker);
  const hasAssistantMenu = $derived(!hideSpeaker && !streaming && (textContent.length > 0 || showNavigationMenu));

  function getUserText(msg: PimoteAgentMessage | StreamingMessage): string {
    return msg.content
      .filter((c) => c.type === 'text' && c.text)
      .map((c) => c.text!)
      .join('\n');
  }

  /** Parse a skill block from user message text. Returns null if no skill block found. */
  function parseSkillBlock(text: string): { name: string; body: string; after: string } | null {
    const match = text.match(/^<skill\s+name="([^"]+)"[^>]*>\n?([\s\S]*?)\n?<\/skill>\s*([\s\S]*)$/);
    if (!match) return null;
    return { name: match[1], body: match[2], after: match[3].trim() };
  }

  const attached = $derived(message.role === 'user' ? splitAttachments(getUserText(message)) : undefined);
  const userReply = $derived(attached ? decodeReply(attached.text) : undefined);
  const incoming = $derived(readConversationMessage(message));
  let userText = $derived(incoming?.text ?? userReply?.text ?? getUserText(message));
  type CustomRow = PimoteSubagentPresentation | { label: string; text: string };
  let customRows = $derived.by((): ReadonlyArray<CustomRow> => {
    if (message.role !== 'custom') return [];
    const cards = message.presentations ?? [];
    if (!cards.every(hasSubagentRenderer)) return [];
    if (streaming || message.customType !== 'subagents' || !('details' in message)) return cards;
    // Only older presenters leave board posts out of the ordered cards.
    if (cards.some((card) => card.kind === 'board_mention')) return cards;
    const details = message.details;
    if (!details || typeof details !== 'object' || !('boardPosts' in details) || !Array.isArray(details.boardPosts) || !details.boardPosts.length) return cards;

    // Fall back to the original message if any part of the batch would be hidden.
    if (!cards.length && !('boardPostsOnly' in details && details.boardPostsOnly === true)) return [];
    if ('noticeCount' in details && details.noticeCount !== cards.length + details.boardPosts.length) return [];

    const rows: CustomRow[] = [...cards];
    for (const [index, post] of details.boardPosts.entries()) {
      if (
        !post ||
        (post.board !== 'local' && post.board !== 'upstream' && post.board !== 'downstream') ||
        !Number.isSafeInteger(post.sequence) ||
        typeof post.author !== 'string' ||
        typeof post.message !== 'string'
      )
        return [];
      const author = post.author === 'user' ? 'User' : `@${post.author}`;
      // Older conversations stored the two lists separately without their relative positions.
      const position = post.noticeIndex ?? index;
      if (!Number.isSafeInteger(position) || position < index || position > rows.length) return [];
      rows.splice(position, 0, { label: `${post.board === 'downstream' ? 'Downstream' : 'Local'} board · #${post.sequence} · ${author}`, text: post.message });
    }
    return rows;
  });
  let userImages = $derived(message.content.filter((content) => content.type === 'image'));
  const browserFeedback = $derived(message.role === 'user' && userImages.length ? splitFeedback(userText) : undefined);
  let skillBlock = $derived(message.role === 'user' ? parseSkillBlock(userText) : null);
  let skillLines = $derived(skillBlock ? skillBlock.body.split('\n') : []);
  let skillNeedsCollapse = $derived(skillLines.length > SKILL_COLLAPSED_LINES);

  // Custom messages share the user text fold — same content shape, same join.
  let customLines = $derived(userText.split('\n'));
  let customNeedsCollapse = $derived(customLines.length > MAX_COLLAPSED_LINES);
  let systemSections = $derived(message.role === 'system' ? ((message as PimoteAgentMessage).sections ?? {}) : {});
  let systemSectionNames = $derived(Object.keys(systemSections));
  const harnessSwitch = $derived(message.role === 'compactionSummary' && 'harnessSwitch' in message ? message.harnessSwitch : undefined);

  // Custom messages stay open while they stream. After streaming ends, keep
  // the body open until it first scrolls fully out of view.
  $effect(() => {
    if (message.role === 'custom' && streaming) {
      customExpanded = true;
    }
  });

  $effect(() => {
    if (message.role !== 'custom' || streaming || customCollapsed || !customRootEl) return;
    return observeFullyOffscreen(customRootEl, () => {
      customCollapsed = true;
    });
  });
</script>

{#snippet userAvatar()}
  {#if userSpeakerName}
    <AgentChip leading="user" {username} appearance="avatar" path={[]} name={userSpeakerName} title={userSpeakerName} />
  {:else}
    <ParticipantIcon kind="human" id={username} />
  {/if}
{/snippet}

{#if message.role === 'toolResult'}
  <!-- Tool results are displayed inline with their tool calls — skip standalone rendering -->
{:else if message.role === 'user' && agentSpeaker && 'submissionId' in message && message.submissionId?.startsWith(GUEST_LEFT_PREFIX)}
  <div class="text-muted-foreground py-2 text-center text-xs wrap-anywhere">{textContent}</div>
{:else if message.role === 'user' && !agentSpeaker}
  <div class="message user-message" class:own={!author || author === currentUser}>
    {#if entryId && showNavigationMenu}
      <div class={userSpeakerName ? 'user-icon-col speaker-col' : 'user-icon-col'}>
        <button
          class={userSpeakerName ? 'speaker-chip-button speaker-user' : 'message-icon user-icon'}
          aria-label="Message actions"
          aria-expanded={userMenuOpen}
          onclick={() => (userMenuOpen = !userMenuOpen)}
        >
          {@render userAvatar()}
        </button>
        {#if userMenuOpen || userCompactionOpen}
          <MessageActionMenu
            open={userMenuOpen}
            bind:compactionOpen={userCompactionOpen}
            {entryId}
            {conversationId}
            {abandonedBranchCount}
            {manager}
            {readOnly}
            {historyBusy}
            {forkBusy}
            {store}
            {onRedo}
            {onFork}
            onClose={() => (userMenuOpen = false)}
          />
        {/if}
      </div>
    {:else if !hideSpeaker}
      <div class={userSpeakerName ? 'user-icon-col speaker-col' : 'message-icon user-icon'}>
        {@render userAvatar()}
      </div>
    {/if}
    <div class="message-body">
      {#if userReply?.chips.length}
        <div class="user-body">
          <ReplyChips chips={userReply.chips} {showPassage} />
          {#if userText}<div class="user-text"><ConversationReferences projection={projectReferences(userText, members)} /></div>{/if}
        </div>
      {:else if skillBlock}
        <!-- Skill-expanded user message: collapsible skill block + optional user text -->
        <div class="skill-body">
          <button class="skill-header" onclick={() => (skillExpanded = !skillExpanded)}>
            {#if skillNeedsCollapse}
              {#if skillExpanded}
                <ChevronDown size={14} />
              {:else}
                <ChevronRight size={14} />
              {/if}
            {/if}
            <span class="skill-label">[skill: {skillBlock.name}]</span>
            {#if skillNeedsCollapse}
              <span class="skill-line-count">{skillLines.length} lines</span>
            {/if}
          </button>
          <div class="skill-content">
            <CollapsibleText bind:expanded={skillExpanded} needsCollapse={skillNeedsCollapse} collapsedHeight="65px" fade>
              {#snippet body()}
                <TextBlock text={skillBlock.body} />
              {/snippet}
            </CollapsibleText>
          </div>
        </div>
        {#if skillBlock.after}
          <div class="user-body skill-after">
            <div class="user-text"><ConversationReferences projection={projectReferences(skillBlock.after, members)} /></div>
          </div>
        {/if}
      {:else if browserFeedback}
        <div class="user-body">
          <div class="user-text"><ConversationReferences projection={projectReferences(browserFeedback.message, members)} /></div>
          <details class="text-muted-foreground mt-2 text-xs">
            <summary class="cursor-pointer">Browser context</summary>
            <div class="mt-1 font-mono wrap-anywhere whitespace-pre-wrap">{browserFeedback.context}</div>
          </details>
        </div>
      {:else if userText}
        <div class="user-body">
          <div class="user-text"><ConversationReferences projection={projectReferences(userText, members)} /></div>
        </div>
      {/if}
      {#if attached?.files.length}
        <div class="message-images">
          {#each attached.files as file, index (index)}
            <AttachmentChip {file} />
          {/each}
        </div>
      {/if}
      {#if userImages.length > 0}
        <div class="message-images">
          {#each userImages as block, i (`user-image-${i}`)}
            {#if block.type === 'image'}
              <ImagePreview image={block.image} alt={`User attachment ${i + 1}`} />
            {/if}
          {/each}
        </div>
      {/if}
      {#if 'implicitTeamHandles' in message && message.implicitTeamHandles?.length}
        <div class="team-recipients text-muted-foreground mt-1 w-fit max-w-full px-1 text-[11px] leading-4 wrap-anywhere select-none">
          To {#each message.implicitTeamHandles as handle, i (i)}{i ? ' ' : ''}<InlineMention {handle} member={members.findLast((member) => member.handle === handle)} />{/each}
        </div>
      {/if}
    </div>
  </div>
{:else if message.role === 'assistant' || agentSpeaker}
  <div class="message assistant-message">
    {#if agentLabel && !hideSpeaker}
      <div class="mb-1.5 flex min-w-0">
        <AgentChip
          leading="bot"
          agentId={agentLabel.kind === 'agent' ? agentLabel.id : undefined}
          appearance="avatar"
          path={[]}
          name={agentLabel.name}
          title="@{agentLabel.handle}"
        />
      </div>
    {/if}
    {#if abortedIsEmpty}
      <div class="text-muted-foreground flex items-center gap-2 text-xs italic">
        <CircleSlash size={12} />
        <span>interrupted</span>
      </div>
    {:else}
      <div class="message-body">
        {#if assistantError}
          <div class="assistant-error">
            <div class="assistant-error-header">
              <TriangleAlert size={14} />
              <span>provider error</span>
            </div>
            <div class="assistant-error-summary">{assistantError.summary}</div>
            {#if assistantError.requestId}
              <div class="assistant-error-meta">request id: {assistantError.requestId}</div>
            {/if}
          </div>
        {/if}
        {#each keyedContent as { block, key }, i (key)}
          {@const blockStreaming = block.streaming ?? false}
          {#if block.type === 'tool_call' && block.presentation && hasSubagentRenderer(block.presentation)}
            <SubagentContent
              presentation={block.presentation}
              rootConversationId={subagentRootConversationId}
              durationMs={toolExecution(block.toolCallId)?.durationMs}
              {readOnly}
              foldWhenOffscreen
            />
          {:else if block.type === 'text'}
            <TextBlock {cwd} text={block.text ?? ''} streaming={blockStreaming} decorate={decorateMentions} rich={true} {addToReply} {...interactionKeys(key, block.text)} />
          {:else if block.type === 'thinking'}
            <ThinkingBlock text={block.text ?? ''} streaming={blockStreaming} expanded={thinkingOpen[i] ?? false} onExpandedChange={(value) => (thinkingOpen[i] = value)} />
          {:else if block.type === 'image'}
            <ImagePreview image={block.image} alt="Image in assistant response" />
          {:else if block.type === 'tool_call'}
            {@const exec = toolExecution(block.toolCallId)}
            <ToolCall
              content={block}
              args={!blockStreaming && (exec?.status === 'running' || exec?.status === 'completed') && exec.args !== undefined ? exec.args : block.args}
              {conversationId}
              streaming={blockStreaming}
              inProgress={exec?.status === 'running'}
              completed={exec?.status === 'completed'}
              partialResult={exec?.partialResult ?? ''}
              result={exec?.status === 'completed' ? exec.result : undefined}
              data={exec?.data}
              images={exec?.images}
              isError={exec?.isError}
              durationMs={exec?.durationMs}
              codemodeCalls={exec?.codemodeCallsByMessageKey?.[messageKey] ?? exec?.codemodeCalls}
              rootConversationId={subagentRootConversationId}
              {readOnly}
            />
          {:else if block.type === 'tool_result'}
            <ToolCall content={block} {conversationId} />
          {/if}
        {/each}
        {#if isAbortedAssistant}
          <div class="text-muted-foreground mt-1 flex items-center gap-1.5 text-xs italic opacity-70">
            <CircleSlash size={12} />
            <span>interrupted</span>
          </div>
        {/if}
      </div>
    {/if}
    {#if hasAssistantMenu || assistantUsage || agentSpeakerPath}
      <div class="assistant-actions">
        {#if agentSpeakerPath}
          <span class="text-muted-foreground truncate text-xs"><AgentChip appearance="mention" path={agentSpeakerPath} rootConversationId={subagentRootConversationId} /></span>
        {/if}
        {#if hasAssistantMenu}
          <div class="assistant-menu">
            <button
              bind:this={actionsButton}
              type="button"
              class="actions-trigger"
              aria-label="Assistant message actions"
              aria-expanded={actionsOpen}
              title="Message actions"
              onclick={() => {
                popupBlocked = false;
                actionsOpen = !actionsOpen;
              }}
            >
              <Ellipsis size={17} />
            </button>
            {#if popOutPlacement === 'inline'}
              <button type="button" class="actions-trigger" title="Pop out" aria-label="Pop out" onclick={popOut}>
                <ExternalLink size={15} aria-hidden="true" />
              </button>
            {/if}
            {#if actionsOpen || compactionOpen}
              <MessageActionMenu
                open={actionsOpen}
                bind:compactionOpen
                entryId={entryId ?? ''}
                {conversationId}
                {abandonedBranchCount}
                readOnly={!showNavigationMenu}
                {historyBusy}
                forkBusy={forkBusy || message.content.some((block) => block.type === 'tool_call' && toolExecution(block.toolCallId)?.status !== 'completed')}
                {store}
                {onRedo}
                {onFork}
                onClose={closeActions}
                copyText={textContent || undefined}
                ttsText={textContent || undefined}
                onPopOut={popOutPlacement === 'menu' ? popOut : undefined}
                {messageKey}
              />
            {/if}
          </div>
        {/if}
        {#if assistantUsage}
          <div class="assistant-cost">
            <CostBreakdownPopover {...assistantUsage} align="end" />
          </div>
        {/if}
      </div>
      {#if popupBlocked}
        <p class="text-muted-foreground text-right text-xs" role="alert">Allow pop-ups for this site, then try again.</p>
      {/if}
    {/if}
  </div>
{:else if message.role === 'bashExecution'}
  <BashExecution execution={message as FinalBashExecutionMessage} />
{:else if message.role === 'custom'}
  {#if customRows.length}
    <div class="message custom-message">
      {#each customRows as row, index (index)}
        {#if 'kind' in row}
          <SubagentContent presentation={row} rootConversationId={subagentRootConversationId} {readOnly} />
        {:else}
          <div class="custom-body">
            <div class="custom-label">{row.label}</div>
            <div class="custom-content [overflow-wrap:anywhere] whitespace-pre-wrap">{row.text}</div>
          </div>
        {/if}
      {/each}
    </div>
  {:else}
    <!-- Custom message (extension-injected, e.g. subagent results) -->
    <div class="message custom-message">
      <div class="custom-body" bind:this={customRootEl}>
        <div class="flex items-center">
          <button
            type="button"
            class="custom-header transcript-disclosure"
            class:sender-toggle={incoming}
            aria-label={incoming ? 'Conversation message' : undefined}
            aria-expanded={!customCollapsed}
            onclick={() => (customCollapsed = !customCollapsed)}
          >
            <ChevronRight class="shrink-0 transition-transform duration-150 {!customCollapsed ? 'rotate-90' : ''}" size={14} />
            {#if !incoming}
              <span class="custom-label">[{streaming ? 'custom' : (message.customType ?? 'custom')}]</span>
              {#if !streaming && customNeedsCollapse}
                <span class="custom-line-count">{customLines.length} lines</span>
              {/if}
            {/if}
          </button>
          {#if incoming}
            <ConversationSender sender={incoming.sender} />
          {/if}
        </div>
        {#if !customCollapsed}
          <div class="custom-content">
            {#if streaming}
              <BoundedOutput text={userText} {streaming} accent="purple" />
            {:else}
              <CollapsibleText bind:expanded={customExpanded} needsCollapse={customNeedsCollapse} collapsedHeight="200px" fade>
                {#snippet body()}
                  <TextBlock text={userText} decorate={incoming ? decorateMentions : undefined} />
                {/snippet}
              </CollapsibleText>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {/if}
{:else if message.role === 'system'}
  <!-- System prompt bookkeeping (pi 0.87+): collapsed chip over named prompt-section deltas. -->
  <div class="message system-chip">
    <button class="system-chip-header transcript-disclosure" onclick={() => (systemExpanded = !systemExpanded)}>
      {#if systemExpanded}
        <ChevronDown size={12} />
      {:else}
        <ChevronRight size={12} />
      {/if}
      <span>system prompt{systemSectionNames.length > 0 ? `: ${systemSectionNames.join(', ')}` : ' updated'}</span>
    </button>
    {#if systemExpanded}
      <div class="system-chip-body">
        {#each systemSectionNames as name (name)}
          {#if systemSections[name] === null}
            <div class="system-section"><span class="system-section-name">{name}</span> <span class="text-muted-foreground">removed</span></div>
          {:else}
            <div class="system-section">
              <div class="system-section-name">{name}</div>
              <TextBlock text={systemSections[name] ?? ''} />
            </div>
          {/if}
        {/each}
        {#if systemSectionNames.length === 0}
          <TextBlock text={getUserText(message)} />
        {/if}
      </div>
    {/if}
  </div>
{:else if message.role === 'branchSummary' || message.role === 'compactionSummary'}
  <!-- Compaction and branch summaries: collapsed chip over the summary text. -->
  <div class="message system-chip">
    <button class="system-chip-header transcript-disclosure" onclick={() => (summaryExpanded = !summaryExpanded)}>
      {#if summaryExpanded}
        <ChevronDown size={12} />
      {:else}
        <ChevronRight size={12} />
      {/if}
      {#if harnessSwitch}
        <span class="inline-flex flex-wrap items-center gap-1.5">
          <HarnessIcon harnessId={harnessSwitch.toHarnessId} icon={serverCapabilities.harnessById(harnessSwitch.toHarnessId)?.icon} class="size-3 shrink-0" />
          <span>
            <span class="text-foreground font-medium">
              {harnessSwitch.freshSessionOnly
                ? `fresh ${harnessSwitch.toHarnessLabel} conversation`
                : `switched to ${harnessSwitch.toHarnessLabel}${harnessSwitch.toModel ? ` · ${harnessSwitch.toModel}` : ''}`}
            </span>
            <span class="text-muted-foreground"> · context compacted</span>
          </span>
        </span>
      {:else}
        <span>{message.role === 'branchSummary' ? 'branch summary' : 'context compacted'}</span>
      {/if}
    </button>
    {#if summaryExpanded}
      <div class="system-chip-body">
        <TextBlock text={getUserText(message)} />
      </div>
    {/if}
  </div>
{:else}
  <div class="message system-message">
    <div class="message-body">
      <div class="system-text">{getUserText(message)}</div>
    </div>
  </div>
{/if}

<style>
  .message {
    --transcript-indent: 20px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 0;
  }

  .system-chip {
    flex-direction: column;
    gap: 4px;
    padding: 6px 0;
  }

  .system-chip-body {
    margin-inline-start: var(--transcript-indent);
    padding-inline-start: 14px;
    border-inline-start: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 0.875rem;
    max-width: 100%;
  }

  .system-section {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .system-section-name {
    font-weight: 600;
  }

  .message-icon {
    flex-shrink: 0;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .user-icon {
    background: var(--avatar-bg);
    color: var(--avatar-fg);
  }

  button.user-icon {
    border: none;
    cursor: pointer;
    transition: background-color 0.15s;
  }

  button.user-icon:active {
    background: color-mix(in oklch, var(--avatar-bg) 89%, white);
  }

  .user-icon-col {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .assistant-message {
    padding-block: 2px;
    gap: 0;
  }

  .assistant-actions {
    display: flex;
    align-items: center;
    align-self: flex-end;
    max-width: 100%;
    gap: 4px;
  }

  .assistant-menu {
    display: flex;
    flex-direction: row-reverse;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }

  .assistant-cost {
    flex: none;
    display: flex;
    align-items: center;
    min-height: 28px;
  }

  .actions-trigger {
    display: grid;
    place-items: center;
    flex: none;
    width: 34px;
    height: 28px;
    border-radius: 0.4rem;
    cursor: pointer;
    color: color-mix(in srgb, var(--muted-foreground) 65%, transparent);
    transition:
      color 0.15s,
      background-color 0.15s;
  }

  .actions-trigger:is(:hover, :focus-visible, [aria-expanded='true']) {
    background: var(--secondary);
    color: var(--foreground);
  }

  @media (pointer: coarse) {
    .actions-trigger {
      width: 44px;
      height: 40px;
    }
  }

  .speaker-col {
    min-width: 0;
    max-width: 100%;
  }

  .speaker-user {
    --speaker-bg: var(--avatar-bg);
    --speaker-fg: var(--avatar-fg);
  }

  .speaker-chip-button {
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
    align-items: center;
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
  }

  .message-body {
    flex: 1;
    min-width: 0;
    font-size: 0.9rem;
  }

  .assistant-error {
    margin-bottom: 8px;
    border-left: 3px solid var(--error-accent);
    background: color-mix(in oklch, var(--error-surface) 55%, transparent);
    border-radius: 4px 10px 10px 4px;
    padding: 10px 14px;
    overflow-wrap: anywhere;
  }

  .assistant-error-header {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--error-foreground);
    font-size: 0.8125rem;
    font-weight: 600;
  }

  .assistant-error-summary {
    margin-top: 4px;
    white-space: pre-wrap;
    word-wrap: break-word;
    line-height: 1.45;
  }

  .assistant-error-meta {
    margin-top: 6px;
    color: var(--muted-foreground);
    font-family: var(--font-mono, monospace);
    font-variant-ligatures: none;
    font-size: 0.75rem;
  }

  .user-body {
    background: var(--secondary);
    padding: 10px 14px;
    width: fit-content;
    max-width: 100%;
    overflow-wrap: anywhere;
    border-radius: 4px 12px 12px 12px;
  }

  .user-text {
    white-space: pre-wrap;
    word-wrap: break-word;
    line-height: 1.5;
  }

  .message-images {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    max-width: 100%;
    margin-top: 8px;
  }

  .own .user-icon-col {
    flex-direction: row-reverse;
  }

  .own .message-icon.user-icon:not(button),
  .own .team-recipients,
  .own .user-body {
    margin-inline-start: auto;
  }

  .own .user-body {
    border-radius: 12px 4px 12px 12px;
  }

  .own .message-images {
    justify-content: flex-end;
  }

  .system-message {
    justify-content: center;
    padding: 8px 0;
  }

  .system-message .message-body {
    text-align: center;
  }

  .system-text {
    font-size: 0.8rem;
    color: var(--muted-foreground);
    font-style: italic;
  }

  /* Skill block (inside user messages) */

  .skill-body {
    border-left: 3px solid var(--skill-accent);
    background: color-mix(in oklch, var(--skill-surface) 50%, transparent);
    border-radius: 4px;
    overflow: hidden;
  }

  .skill-header {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 6px 10px;
    background: none;
    border: none;
    cursor: pointer;
    color: var(--skill-foreground);
    font-size: 0.75rem;
    font-weight: 600;
    text-align: left;
  }

  .skill-header:hover {
    background: color-mix(in oklch, color-mix(in oklch, var(--skill-surface) 94%, white) 50%, transparent);
  }

  .skill-label {
    font-family: var(--font-mono, monospace);
    font-variant-ligatures: none;
  }

  .skill-line-count {
    color: var(--muted-foreground);
    font-weight: 400;
  }

  .skill-content {
    padding: 0 10px 8px;
    font-size: 0.85rem;
    --collapsible-fade: color-mix(in oklch, var(--skill-surface) 95%, transparent);
    --collapsible-fade-height: 32px;
    --collapsible-toggle-color: color-mix(in oklch, var(--skill-foreground) 92%, black);
    --collapsible-toggle-hover: var(--skill-foreground-hover);
  }

  .skill-after {
    margin-top: 6px;
  }

  /* Custom messages */

  .custom-message {
    flex-direction: column;
    gap: 0;
    padding: 8px 0;
  }

  .custom-body {
    border-left: 3px solid var(--custom-accent);
    background: color-mix(in oklch, var(--custom-surface) 50%, transparent);
    border-radius: 4px;
    overflow: hidden;
  }

  .custom-header {
    padding-inline: 10px;
    color: var(--custom-foreground);
    font-weight: 600;
  }

  .custom-header.sender-toggle {
    width: auto;
    flex: none;
  }

  .custom-header:hover {
    background: color-mix(in oklch, color-mix(in oklch, var(--custom-surface) 94%, white) 50%, transparent);
  }

  .custom-label {
    font-family: var(--font-mono, monospace);
    font-variant-ligatures: none;
  }

  .custom-line-count {
    color: var(--muted-foreground);
    font-weight: 400;
  }

  .custom-content {
    padding: 0 10px 8px;
    font-size: 0.85rem;
    --collapsible-fade: color-mix(in oklch, var(--custom-surface) 95%, transparent);
    --collapsible-fade-height: 48px;
    --collapsible-toggle-color: color-mix(in oklch, var(--custom-foreground) 92%, black);
    --collapsible-toggle-hover: var(--custom-foreground-hover);
  }
</style>
