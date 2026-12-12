<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { ArrowDown, ArrowRight, MessagesSquare, SendHorizontal } from '@lucide/svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import type { SubagentBoardPost } from '@pimote/shared';
  import type { TeamBoard } from '#lib/stores/team-boards.svelte.js';
  import AgentChip from './AgentChip.svelte';
  import { Button } from './ui/button/index.js';

  let { board }: { board: TeamBoard } = $props();
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const history = $derived(board.history);
  const posts = $derived(history?.posts ?? []);
  const remaining = $derived(board.remaining);
  const helpId = $props.id();
  let composer: HTMLTextAreaElement;
  let log: HTMLDivElement;
  let logHeight = $state(0);
  let following = $state(true);
  let visible = $state(false);

  onMount(() => {
    visible = !document.hidden;
    return board.watch();
  });

  $effect(() => {
    if (connection.ready && history && !history.loading && !history.error && history.latest < board.latest) void history.read();
  });

  $effect(() => {
    logHeight;
    if (!visible || !following || !history?.latest) return;
    log.scrollTop = log.scrollHeight;
    board.markRead(history.latest);
  });

  function trackScroll(): void {
    following = log.scrollHeight - log.clientHeight - log.scrollTop < 32;
  }

  async function loadEarlier(before: number, button: HTMLButtonElement): Promise<void> {
    const anchor = button.nextElementSibling;
    const top = anchor?.getBoundingClientRect().top;
    following = false;
    await history?.read(before);
    await tick();
    if (!anchor?.isConnected || top === undefined) return;
    log.scrollTop += anchor.getBoundingClientRect().top - top;
    trackScroll();
  }

  function mention(name: string): void {
    const { selectionStart: start, selectionEnd: end } = composer;
    const partial = board.draft.slice(0, start).match(/(?:^|\s)(@\S*)$/)?.[1];
    const from = start - (partial?.length ?? 0);
    const prefix = from && !/\s/.test(board.draft[from - 1]) ? ' ' : '';
    composer.setRangeText(`${prefix}@${name} `, from, end, 'end');
    board.draft = composer.value;
    composer.focus();
  }

  function onComposeKey(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    void board.publish();
  }
</script>

<svelte:document onvisibilitychange={() => (visible = !document.hidden)} />

{#snippet message(post: SubagentBoardPost)}
  {#if post.kind === 'post' && post.mentions.length}
    {#each post.message.split(/(?<!\S)(@[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)(?=$|\s|[,:;!?)\]}]|\.(?:$|\s))/gu) as part, index (index)}
      {#if index % 2 && (part === '@all' || post.mentions.includes(part.slice(1)))}<mark class="rounded px-0.5 font-medium">{part}</mark>{:else}{part}{/if}
    {/each}
  {:else}
    {post.message}
  {/if}
{/snippet}

<div class="mx-4 my-2 flex max-h-[min(8rem,20dvh)] shrink-0 flex-wrap gap-1 overflow-y-auto overscroll-contain" role="group" aria-label="Mention a team member">
  {#each ['all', ...board.members] as member (member)}
    <button
      type="button"
      class="text-primary bg-primary/5 hover:bg-primary/15 focus-visible:ring-ring focus-visible:-ring-offset-2 min-w-0 rounded-lg px-2 py-1 text-xs font-medium [overflow-wrap:anywhere] outline-none focus-visible:ring-2 max-md:min-h-9"
      aria-label={`Mention ${member}`}
      title={member === 'all' ? 'Notify everyone on this team' : member === 'parent' ? `Notify the owner of ${board.label}` : `Notify ${member}`}
      onclick={() => mention(member)}
    >
      @{member}
    </button>
  {/each}
</div>

<div class="border-border bg-background/60 relative flex min-h-0 flex-1 flex-col border-y">
  {#if !connection.ready}
    <div class="bg-muted text-muted-foreground px-4 py-1.5 text-center text-xs" role="status">{connection.phaseLabel} · Posting paused</div>
  {:else if history?.error}
    <div class="bg-destructive/5 text-destructive flex items-center justify-between gap-2 px-4 py-1.5 text-xs [overflow-wrap:anywhere]" role="alert">
      {history.error.message}
      <Button variant="outline" size="sm" onclick={() => void history?.read(history.error?.before)}>Retry</Button>
    </div>
  {/if}
  <div
    class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-2 pb-4 [overflow-anchor:none]"
    bind:this={log}
    bind:clientHeight={logHeight}
    role="log"
    aria-label={`${board.label} posts`}
    aria-busy={history?.loading}
    onscroll={trackScroll}
  >
    {#if !posts.length}
      <div class="text-muted-foreground flex min-h-full flex-col items-center justify-center gap-2 text-center">
        {#if history?.loading}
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
      {#if post.sequence > (previous?.sequence ?? 0) + 1}
        <button
          type="button"
          class="text-primary hover:bg-accent/50 focus-visible:ring-ring block w-full rounded-lg py-2 text-xs font-medium outline-none focus-visible:ring-2 disabled:opacity-60 max-md:min-h-11"
          disabled={!connection.ready || history?.loading}
          onclick={(event) => void loadEarlier(post.sequence, event.currentTarget)}
        >
          {history?.loading ? 'Loading…' : previous ? 'Load missing posts' : 'Load earlier posts'}
        </button>
      {/if}
      <div>
        {#if !previous || date.format(previous.timestamp) !== day}
          <div class="text-muted-foreground flex items-center gap-3 py-2 text-xs font-medium">
            <span class="bg-border h-px flex-1"></span>{day}<span class="bg-border h-px flex-1"></span>
          </div>
        {/if}
        <article class="min-w-0 py-2.5 [overflow-wrap:anywhere]">
          <header class="flex flex-wrap items-center gap-1.5">
            {#if post.author === 'user'}
              <AgentChip path={[]} name="User" leading="user" appearance="avatar" />
            {:else}
              <AgentChip path={[post.author]} leading="bot" />
            {/if}
            {#if post.kind === 'assignment'}<span class="text-primary text-xs font-medium">Assignment</span>{/if}
            <time
              class="text-muted-foreground ml-auto text-[11px] tabular-nums"
              title={new Date(post.timestamp).toLocaleString()}
              datetime={new Date(post.timestamp).toISOString()}
            >
              {clock.format(post.timestamp)}
            </time>
          </header>
          {#if post.kind === 'assignment' && post.mentions.length}
            <p class="text-primary mt-1 flex items-start gap-1 text-xs">
              <ArrowRight class="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span><span class="sr-only">Mentions: </span>{post.mentions.map((name) => `@${name}`).join(' ')}</span>
            </p>
          {/if}
          <p class="mt-1.5 leading-relaxed whitespace-pre-wrap" class:assignment={post.kind === 'assignment'}>{@render message(post)}</p>
        </article>
      </div>
    {/each}
  </div>
  {#if !following}
    <Button class="absolute right-4 bottom-3 gap-1.5 rounded-full shadow-md max-md:min-h-10" size="sm" onclick={() => (following = true)}>
      <ArrowDown class="size-3.5" aria-hidden="true" />{board.unread ? `${board.unread} new` : 'Latest'}
    </Button>
  {/if}
</div>

<div class="shrink-0 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
  {#if board.postError}
    <p class="text-destructive mb-2 text-xs [overflow-wrap:anywhere]" role="alert">{board.postError}</p>
  {/if}
  <div class="border-input bg-background focus-within:ring-ring rounded-xl border p-2 focus-within:ring-2">
    <textarea
      class="placeholder:text-muted-foreground block [field-sizing:content] max-h-[20dvh] min-h-10 w-full resize-none px-1 text-base outline-none md:text-sm"
      rows="2"
      bind:this={composer}
      bind:value={board.draft}
      onkeydown={onComposeKey}
      placeholder="Post to this team…"
      aria-label="Board message"
      aria-describedby={helpId}
      aria-invalid={remaining < 0}></textarea>
    <div class="mt-1 flex min-w-0 items-center justify-between gap-2 pl-1">
      <p id={helpId} class="text-muted-foreground text-xs" class:text-destructive={remaining < 0}>
        {#if remaining < 0}
          {Math.abs(remaining)} characters over limit
        {:else if remaining < 500}
          {remaining} characters left
        {:else}
          Visible to this team. Mention to notify.
        {/if}
      </p>
      <Button size="sm" class="max-md:min-h-11" title="Post (Ctrl or ⌘ + Enter)" disabled={!connection.ready || !board.canPost} onclick={() => void board.publish()}>
        <SendHorizontal class="size-3.5" aria-hidden="true" />{board.posting ? 'Posting…' : 'Post'}
      </Button>
    </div>
  </div>
</div>

<style>
  article {
    --speaker-bg: var(--avatar-bg);
    --speaker-fg: var(--avatar-fg);
  }

  mark {
    background: var(--avatar-bg);
    color: var(--avatar-fg);
  }

  .assignment {
    border-inline-start: 2px solid color-mix(in oklab, var(--primary) 55%, transparent);
    padding-inline-start: 0.625rem;
  }
</style>
