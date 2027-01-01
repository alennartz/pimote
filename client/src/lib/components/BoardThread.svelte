<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { ArrowDown, ArrowRight, MessagesSquare } from '@lucide/svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import InlineMention from './InlineMention.svelte';
  import { boardMention } from '#lib/board-mentions.js';
  import type { AgentPath, SubagentBoardPost } from '@pimote/shared';
  import type { TeamBoard } from '#lib/stores/team-boards.svelte.js';
  import { Button } from './ui/button/index.js';

  let { board, expanded, onOpenChat }: { board: TeamBoard; expanded: boolean; onOpenChat: (path: AgentPath) => void } = $props();
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const history = $derived(board.history);
  const posts = $derived(history.posts);
  let log: HTMLDivElement;
  let logHeight = $state(0);
  let visible = $state(false);
  let seenOnEntry = $state(0);
  let unreadOnEntry = $state(0);

  onMount(() => {
    seenOnEntry = board.seen;
    unreadOnEntry = board.unread;
    if (board.scrollTop !== null) log.scrollTop = board.scrollTop;
    visible = !document.hidden;
    return board.watch();
  });

  $effect(() => {
    if (connection.ready && !history.loading && !history.error && history.latest < board.latest) void history.read();
  });

  $effect(() => {
    logHeight;
    if (!visible || board.scrollTop !== null || !history.latest) return;
    log.scrollTop = log.scrollHeight;
    board.markRead(history.latest);
  });

  function trackScroll(): void {
    board.scrollTop = log.scrollHeight - log.clientHeight - log.scrollTop < 32 ? null : log.scrollTop;
  }

  async function loadEarlier(before: number, button: HTMLButtonElement): Promise<void> {
    const anchor = button.nextElementSibling;
    const top = anchor?.getBoundingClientRect().top;
    board.scrollTop = log.scrollTop;
    await history.read(before);
    await tick();
    if (!anchor?.isConnected || top === undefined) return;
    log.scrollTop += anchor.getBoundingClientRect().top - top;
    trackScroll();
  }
</script>

<svelte:document onvisibilitychange={() => (visible = !document.hidden)} />

{#snippet message(post: SubagentBoardPost)}
  {#if post.kind === 'post' && post.mentions.length}
    {#each post.message.split(boardMention) as part, index (index)}
      {#if index % 2 && (part === '@all' || post.mentions.includes(part.slice(1)))}<InlineMention handle={part.slice(1)} />{:else}{part}{/if}
    {/each}
  {:else}
    {post.message}
  {/if}
{/snippet}

{#snippet author(member: string)}
  {@const name = board.memberName(member)}
  <span
    class={[
      'grid size-[23px] shrink-0 place-items-center rounded-[7px] text-[11px] font-semibold',
      member === 'user' || member === 'parent'
        ? 'bg-(--avatar-bg) text-(--avatar-fg)'
        : name.charCodeAt(0) % 2
          ? 'bg-(--custom-surface) text-(--custom-foreground)'
          : 'bg-(--skill-surface) text-(--skill-foreground)',
    ]}
    aria-hidden="true"
  >
    {#if member === 'user'}<ParticipantIcon kind="human" id={userIdentity.connectionName} />{:else}{name.charAt(0).toUpperCase()}{/if}
  </span>
  <span class="truncate text-[13px] font-semibold">{name}</span>
{/snippet}

<div class="relative flex min-h-0 flex-1 flex-col">
  {#if !connection.ready}
    <div class="bg-muted text-muted-foreground px-4 py-1.5 text-center text-xs" role="status">{connection.phaseLabel} · Posting paused</div>
  {:else if history.error}
    <div class="bg-destructive/5 text-destructive flex items-center justify-between gap-2 px-4 py-1.5 text-xs [overflow-wrap:anywhere]" role="alert">
      {history.error.message}
      <Button variant="outline" size="sm" onclick={() => void history.read(history.error?.before)}>Retry</Button>
    </div>
  {/if}
  <div
    class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-3 [overflow-anchor:none] max-md:pt-1.5"
    bind:this={log}
    bind:clientHeight={logHeight}
    role="log"
    aria-label={`${board.label} posts`}
    aria-busy={history.loading}
    onscroll={trackScroll}
  >
    {#if !posts.length}
      <div class="text-muted-foreground flex min-h-full flex-col items-center justify-center gap-2 text-center">
        {#if history.loading}
          <p role="status">Loading posts…</p>
        {:else if !board.latest}
          <MessagesSquare class="size-6" aria-hidden="true" />
          <p class="text-foreground font-medium">No posts yet</p>
          <p class="max-w-52 text-xs">Share an update or mention someone to get their attention.</p>
        {/if}
      </div>
    {/if}
    {#each posts as post, i (post.sequence)}
      {@const previous = posts[i - 1]}
      {@const day = date.format(post.timestamp)}
      {@const path = board.authorPath(post.author)}
      {#if post.sequence > (previous?.sequence ?? 0) + 1}
        <button
          type="button"
          class="text-primary hover:bg-accent/50 focus-visible:ring-ring block w-full rounded-lg py-2 text-xs font-medium outline-none focus-visible:ring-2 disabled:opacity-60 max-md:min-h-11"
          disabled={!connection.ready || history.loading}
          onclick={(event) => void loadEarlier(post.sequence, event.currentTarget)}
        >
          {history.loading ? 'Loading…' : previous ? 'Load missing posts' : 'Load earlier posts'}
        </button>
      {/if}
      <div>
        {#if previous ? date.format(previous.timestamp) !== day : day !== date.format(Date.now())}
          <div class="text-muted-foreground flex items-center gap-3 py-2 text-xs font-medium">
            <span class="bg-border h-px flex-1"></span>{day}<span class="bg-border h-px flex-1"></span>
          </div>
        {/if}
        {#if unreadOnEntry && post.sequence > seenOnEntry && (previous?.sequence ?? 0) <= seenOnEntry}
          <div class="my-1 flex items-center gap-2.5 text-[11px] text-(--link)">
            <span class="h-px flex-1 bg-current/40"></span>{unreadOnEntry} unread<span class="h-px flex-1 bg-current/40"></span>
          </div>
        {/if}
        <article class={['min-w-0 py-2 leading-[1.55] [overflow-wrap:anywhere]', expanded ? 'mb-2.5' : 'md:mb-1 md:text-[13.5px]']}>
          <header class="flex items-center gap-2.5">
            {#if path}
              <button
                type="button"
                class="hover:bg-surface-hover focus-visible:ring-ring flex min-w-0 items-center gap-[9px] rounded-lg outline-none focus-visible:ring-2"
                aria-label={`Open ${path.join('/') || 'root'} chat`}
                title={path.join('/') || 'Root chat'}
                onclick={() => onOpenChat(path)}
              >
                {@render author(post.author)}
              </button>
            {:else}
              <span class="flex min-w-0 items-center gap-[9px]">{@render author(post.author)}</span>
            {/if}
            {#if post.kind === 'assignment'}<span class="text-primary text-xs font-medium">Assignment</span>{/if}
            <time
              class="text-muted-foreground shrink-0 text-[11px] tabular-nums"
              title={new Date(post.timestamp).toLocaleString()}
              datetime={new Date(post.timestamp).toISOString()}
            >
              {clock.format(post.timestamp)}
            </time>
          </header>
          {#if post.kind === 'assignment' && post.mentions.length}
            <p class="text-primary mt-1 ml-8 flex items-start gap-1 text-xs">
              <ArrowRight class="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>
                <span class="sr-only">Mentions: </span>{#each post.mentions as handle, i (i)}{i ? ' ' : ''}<InlineMention {handle} />{/each}
              </span>
            </p>
          {/if}
          <p class="text-foreground/90 mt-1 ml-8 whitespace-pre-wrap" class:assignment={post.kind === 'assignment'}>{@render message(post)}</p>
        </article>
      </div>
    {/each}
  </div>
  {#if board.scrollTop !== null}
    <Button class="absolute right-4 bottom-3 gap-1.5 rounded-full shadow-md max-md:min-h-10" size="sm" onclick={() => (board.scrollTop = null)}>
      <ArrowDown class="size-3.5" aria-hidden="true" />{board.unread ? `${board.unread} new` : 'Latest'}
    </Button>
  {/if}
</div>

<style>
  .assignment {
    border-inline-start: 2px solid color-mix(in oklab, var(--primary) 55%, transparent);
    padding-inline-start: 0.625rem;
  }
</style>
