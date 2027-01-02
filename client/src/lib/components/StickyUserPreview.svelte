<script lang="ts">
  import InlineMentions from './InlineMentions.svelte';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { setContext } from 'svelte';
  import { directoryFor, participantScope } from '#lib/stores/conversation-directory.svelte.js';
  import type { ConversationMember, PimoteAgentMessage, StreamingMessage } from '@pimote/shared';
  import type { BranchTreeStore } from '#lib/stores/branch-tree-store.svelte.js';
  import MessageActionMenu from './MessageActionMenu.svelte';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';

  interface Props {
    message: PimoteAgentMessage | StreamingMessage;
    conversationId: string;
    showUsernames?: boolean;
    members: ConversationMember[];
    abandonedBranchCount?: number;
    manager?: boolean;
    readOnly?: boolean;
    historyBusy?: boolean;
    forkBusy?: boolean;
    store?: Pick<BranchTreeStore, 'navigate' | 'openFocused'>;
    onRedo?: (entryId: string, opts?: { compactionPrompt?: string }) => void | Promise<void>;
    onFork?: (entryId: string) => void | Promise<void>;
    onJump?: () => void;
  }

  let {
    message,
    conversationId,
    showUsernames = false,
    members,
    abandonedBranchCount = 0,
    manager = false,
    readOnly = false,
    historyBusy = false,
    forkBusy = false,
    store,
    onRedo,
    onFork,
    onJump,
  }: Props = $props();
  let menuOpen = $state(false);
  let anchor = $state<HTMLDivElement>();
  let authorButton = $state<HTMLButtonElement>();

  setContext(participantScope, () => conversationId);
  const currentUser = $derived(directoryFor(conversationId)?.projectedUser ?? userIdentity.connectionName);
  const author = $derived.by(() => {
    if ('author' in message && message.author) return message.author.name;
    if ('username' in message && (showUsernames || message.username !== currentUser)) return message.username;
  });
  const hasActions = $derived(!manager && !readOnly && !!(store || onRedo || onFork));
  let entryId = $derived('entryId' in message && typeof message.entryId === 'string' ? message.entryId : '');
  let text = $derived(
    message.content
      .filter((block) => block.type === 'text' && block.text)
      .map((block) => block.text!)
      .join('\n\n'),
  );
</script>

<svelte:window
  onpointerdown={(event) => {
    if (menuOpen && anchor && !event.composedPath().includes(anchor)) menuOpen = false;
  }}
  onkeydown={(event) => {
    if (menuOpen && event.key === 'Escape') {
      menuOpen = false;
      authorButton?.focus();
    }
  }}
/>

{#snippet speaker()}
  {@const member = 'author' in message ? message.author : undefined}
  <ParticipantIcon kind={member?.kind ?? 'human'} id={member?.id ?? author ?? currentUser} class="mr-1 inline-block size-3.5 align-text-bottom" />{author || 'You'}
{/snippet}

{#if entryId}
  <div class="sticky-preview">
    <div class="author-anchor" bind:this={anchor}>
      {#if hasActions}
        <button
          bind:this={authorButton}
          type="button"
          class="author"
          aria-label={author ? `Message actions for ${author}` : 'Message actions'}
          title="Message actions"
          aria-expanded={menuOpen}
          onclick={() => (menuOpen = !menuOpen)}
        >
          <span>{@render speaker()}</span>
          <ChevronDown size={14} />
        </button>
        <div class="menu-pop" hidden={!menuOpen}>
          <MessageActionMenu
            open={menuOpen}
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
            onClose={() => (menuOpen = false)}
          />
        </div>
      {:else}
        <span class="author">{@render speaker()}</span>
      {/if}
    </div>
    <button type="button" class="jump" aria-label="Jump to previous message" title={text || 'Jump to previous message'} onclick={onJump}>
      <span><InlineMentions text={text || 'View message'} {members} /></span>
      <ArrowUp size={16} />
    </button>
  </div>
{/if}

<style>
  .sticky-preview {
    margin: 6px auto 0;
    display: flex;
    align-items: center;
    gap: 5px;
    width: var(--conversation-column, min(852px, 100% - 32px));
    padding: 4px 7px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: color-mix(in oklch, var(--card) 96%, transparent);
    backdrop-filter: blur(12px);
    box-shadow:
      0 5px 18px var(--shadow-color),
      0 -8px 16px var(--background);
    pointer-events: auto;
  }

  .author-anchor {
    position: relative;
    max-width: 40%;
  }

  button,
  .author {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 5px 7px;
    border-radius: 7px;
    color: var(--primary);
    line-height: 16px;
    cursor: pointer;
  }

  span.author {
    display: block;
    cursor: default;
  }

  button span,
  span.author {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  button :global(svg) {
    flex: none;
  }

  .author {
    max-width: 100%;
    background: color-mix(in oklch, var(--primary) 7%, transparent);
    font-size: 12px;
    font-weight: 600;
  }

  .menu-pop {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    padding: 0.3rem;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    background: var(--card);
    box-shadow: 0 5px 18px var(--shadow-color);
  }

  .jump {
    flex: 1;
    min-width: 0;
    gap: 16px;
    font-size: 13px;
    text-align: left;
  }

  .jump span {
    flex: 1;
    color: color-mix(in oklch, var(--card-foreground) 88%, var(--card));
  }

  button:hover,
  .author[aria-expanded='true'] {
    background: color-mix(in oklch, var(--primary) 12%, transparent);
  }

  .jump:hover span {
    color: var(--card-foreground);
  }

  @media (max-width: 640px) {
    .sticky-preview {
      display: none;
    }
  }
</style>
