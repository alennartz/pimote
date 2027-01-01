<script lang="ts">
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import type { AgentPath, SubagentAgentOutcome } from '@pimote/shared';
  import WorkspaceNatureIcon from './WorkspaceNatureIcon.svelte';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import Bot from '@lucide/svelte/icons/bot';
  import InlineMention from './InlineMention.svelte';

  let {
    id,
    path,
    agentId,
    username,
    rootConversationId = '',
    name = undefined,
    persona = undefined,
    personaIcon = undefined,
    state = undefined,
    leading = 'status',
    appearance = 'chip',
    title = undefined,
  }: {
    id?: string;
    path: AgentPath;
    agentId?: string;
    username?: string;
    rootConversationId?: string;
    name?: string;
    persona?: string;
    personaIcon?: string;
    state?: SubagentAgentOutcome;
    /** Leading glyph: the live status dot, or a fixed bot or user icon. */
    leading?: 'status' | 'bot' | 'user';
    appearance?: 'chip' | 'avatar' | 'mention';
    /** Hover text. Defaults to the agent path and state. */
    title?: string;
  } = $props();

  let node = $derived(rootConversationId && path.length > 0 ? conversationRegistry.getSubagentNode(rootConversationId, path) : null);
  let closedNode = $derived(rootConversationId && path.length > 0 ? conversationRegistry.getSubagentViewClosedNotice(rootConversationId, path)?.node : undefined);
  let displayName = $derived(name ?? path.at(-1) ?? 'root');
  let displayPersona = $derived(persona ?? node?.persona ?? closedNode?.persona);
  let displayPersonaIcon = $derived(personaIcon ?? node?.personaIcon ?? closedNode?.personaIcon);
  let displayState = $derived(state ?? (leading === 'status' ? node?.state : undefined));
  let label = $derived(displayPersona ? `${displayPersona}:${displayName}` : displayName);
  let fullPath = $derived(path.length > 0 ? path.join('/') : 'root');
</script>

{#if appearance === 'mention'}
  <span data-agent-path={fullPath} title={title ?? fullPath}><InlineMention handle={label} {username} /></span>
{:else}
  <span
    {id}
    class="agent-chip"
    class:avatar={appearance === 'avatar'}
    data-agent-chip
    data-agent-state={displayState ?? (leading === 'status' ? 'unknown' : undefined)}
    data-agent-path={fullPath}
    data-agent-leading={leading}
    aria-label={`${label}${displayState ? `, ${displayState}` : ''}`}
    title={title ?? `${fullPath}${displayState ? `, ${displayState}` : ''}`}
  >
    {#if leading === 'bot' || leading === 'user'}
      <span class="agent-chip-glyph" aria-hidden="true">
        {#if agentId}
          <ParticipantIcon id={agentId} class={appearance === 'avatar' ? 'size-4' : 'size-3'} />
        {:else if leading === 'bot'}
          <Bot class={appearance === 'avatar' ? 'size-4' : 'size-3'} />
        {:else}
          <ParticipantIcon kind="human" id={username ?? ''} class={appearance === 'avatar' ? 'size-4' : 'size-3'} />
        {/if}
      </span>
    {:else if displayPersona}
      <span class="agent-chip-status agent-chip-persona" aria-hidden="true" data-persona-icon>
        {#if displayPersonaIcon}
          {displayPersonaIcon}
        {:else}
          <WorkspaceNatureIcon kind="agent" class="size-3" />
        {/if}
      </span>
    {:else}
      <span class="agent-chip-status" aria-hidden="true"></span>
    {/if}
    {#if displayPersona}
      <span class="agent-chip-persona-name">{displayPersona}</span>
      <span class="agent-chip-separator" aria-hidden="true">:</span>
    {/if}
    <span class="agent-chip-name">{displayName}</span>
  </span>
{/if}

<style>
  .agent-chip {
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
    flex: none;
    align-items: center;
    gap: 0.2rem;
    padding: 0.08rem 0.5rem 0.08rem 0.35rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-raised);
    color: var(--foreground);
    font-size: 0.75rem;
    line-height: 1.4;
    white-space: nowrap;
  }

  .agent-chip-glyph {
    display: inline-flex;
    flex: none;
    align-items: center;
    color: var(--muted-foreground);
  }

  /* Avatar appearance: the chip takes the round avatar's place, so it keeps
   * the avatar's height and colors. Callers set --speaker-bg and --speaker-fg. */
  .agent-chip.avatar {
    height: 1.75rem;
    gap: 0.3rem;
    padding: 0 0.6rem;
    border-color: transparent;
    background: var(--speaker-bg, var(--surface-raised));
    color: var(--speaker-fg, var(--foreground));
    font-size: 0.8rem;
  }

  .agent-chip.avatar .agent-chip-glyph {
    color: inherit;
    opacity: 0.85;
  }

  .agent-chip.avatar .agent-chip-persona-name,
  .agent-chip.avatar .agent-chip-separator {
    color: inherit;
    opacity: 0.7;
  }

  .agent-chip-status {
    display: inline-flex;
    width: 0.48rem;
    height: 0.48rem;
    flex: none;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--muted-foreground);
    color: var(--muted-foreground);
  }

  .agent-chip-persona {
    width: auto;
    height: auto;
    border-radius: 0;
    background: transparent;
    font-size: 0.9rem;
  }

  .agent-chip[data-agent-state='running'] .agent-chip-status:not(.agent-chip-persona) {
    background: var(--status-streaming);
  }

  .agent-chip[data-agent-state='waiting'] .agent-chip-status:not(.agent-chip-persona) {
    background: var(--status-reconnecting);
  }

  .agent-chip[data-agent-state='idle'] .agent-chip-status:not(.agent-chip-persona) {
    background: var(--muted-foreground);
  }

  .agent-chip[data-agent-state='errored'] .agent-chip-status:not(.agent-chip-persona),
  .agent-chip[data-agent-state='dead'] .agent-chip-status:not(.agent-chip-persona) {
    background: var(--status-error);
  }

  .agent-chip[data-agent-state='stopped'] .agent-chip-status:not(.agent-chip-persona) {
    border: 1px solid var(--muted-foreground);
    background: transparent;
  }

  .agent-chip[data-agent-state='running'] .agent-chip-persona {
    color: var(--status-streaming);
  }

  .agent-chip[data-agent-state='waiting'] .agent-chip-persona {
    color: var(--status-reconnecting);
  }

  .agent-chip[data-agent-state='idle'] .agent-chip-persona {
    color: var(--muted-foreground);
  }

  .agent-chip[data-agent-state='errored'] .agent-chip-persona,
  .agent-chip[data-agent-state='dead'] .agent-chip-persona {
    color: var(--status-error);
  }

  .agent-chip-persona-name {
    overflow: hidden;
    color: var(--muted-foreground);
    text-overflow: ellipsis;
  }

  .agent-chip-separator {
    margin-inline: -0.15rem;
    color: var(--muted-foreground);
    opacity: 0.65;
  }

  .agent-chip-name {
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
