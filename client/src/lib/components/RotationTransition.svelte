<script lang="ts">
  import Lock from '@lucide/svelte/icons/lock';
  import X from '@lucide/svelte/icons/x';
  import { getSessionDisplayName } from '#lib/session-summary.js';
  import { getExtensionUiQueue } from '#lib/stores/extension-ui-queue.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry, type PerSessionState } from '#lib/stores/session-registry.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { questionFromToolData } from '#lib/tool-call-rendering.js';

  const queue = getExtensionUiQueue();
  const session = $derived(sessionRegistry.viewed);
  const visit = $derived(sessionRegistry.automaticVisit);
  const blocked = $derived(!!session && queue.hasRequestForSession(session.sessionId));
  let reminder = $state<HTMLDivElement>();
  let dismissed = $state<number>();
  let seconds = $state(0);

  const interaction = $derived(session && visit !== undefined && dismissed !== visit ? lastInteraction(session) : undefined);
  const reminderMs = $derived(readingTimeMs(interaction?.text ?? ''));

  function readingTimeMs(text: string) {
    const words = text.match(/\S+/g)?.length ?? 0;
    const wordsPerMinute = 200;
    return Math.min(7500, Math.max(5, words) * (60_000 / wordsPerMinute));
  }

  function dismiss() {
    dismissed = visit;
  }

  $effect(() => {
    if (visit === undefined || dismissed === visit) return;
    if (blocked || rotation.countingDown) {
      dismiss();
      return;
    }
    const timer = setTimeout(dismiss, reminderMs);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const deadline = rotation.deadline;
    if (!deadline || !rotation.countingDown) return;
    const update = () => (seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    update();
    const timer = setInterval(update, 100);
    return () => clearInterval(timer);
  });

  function lastInteraction(current: PerSessionState) {
    const username = userIdentity.connectionName;
    for (let i = current.messages.length - 1; i >= 0; i--) {
      const message = current.messages[i];
      if (message.display === false) continue;
      const { createdAtMs } = message;
      if (message.role === 'user' && (!message.username || message.username === username)) {
        return { createdAtMs, text: message.content.find((block) => block.type === 'text')?.text || 'Sent an attachment' };
      }
      if (message.role !== 'toolResult') continue;
      for (const block of message.content) {
        if (block.type !== 'tool_result') continue;
        const outcome = questionFromToolData(block.data)?.outcome;
        if (outcome?.kind === 'solo') return { createdAtMs, text: [outcome.answer, outcome.note].filter(Boolean).join(' — ') };
        if (outcome?.kind === 'shared') {
          for (const choice of outcome.choices) {
            const vote = choice.votes.find((item) => item.username === username);
            if (vote) return { createdAtMs, text: [choice.answer, vote.note].filter(Boolean).join(' — ') };
          }
        }
      }
    }
  }
</script>

<svelte:window
  onclickcapture={(event) => {
    if (reminder && !event.composedPath().includes(reminder)) dismiss();
  }}
  onbeforeinput={dismiss}
  oninput={dismiss}
  onkeydown={(event) => {
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey) dismiss();
  }}
/>

{#if session && !blocked}
  {#if rotation.countingDown}
    {@const sessionId = session.sessionId}
    <div class="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center">
      <button
        class="bg-popover text-popover-foreground border-border hover:bg-accent pointer-events-auto flex items-center gap-3 rounded-full border px-4 py-2.5 text-sm shadow-lg"
        onclick={() => void rotation.act({ op: 'lock', sessionId, locked: true })}
      >
        <span class="tabular-nums">Switching in {seconds}s</span>
        <span class="flex items-center gap-1 font-semibold"><Lock size={14} />Lock here</span>
      </button>
    </div>
  {:else if visit !== undefined && dismissed !== visit}
    {#key visit}
      {@const task = rotation.snapshot.tasks.find((item) => item.path === session?.workspacePath)}
      {#if interaction?.createdAtMs !== undefined && sessionRegistry.automaticVisitAtMs - interaction.createdAtMs > 60_000}
        <div class="pointer-events-none absolute inset-0 z-20 grid place-items-center overflow-hidden p-4">
          <div
            bind:this={reminder}
            role="status"
            style:--reminder-duration="{reminderMs}ms"
            class="arrival border-border bg-popover/95 text-popover-foreground pointer-events-auto relative max-h-full w-full max-w-md overflow-hidden rounded-2xl border p-5 shadow-xl backdrop-blur-sm"
          >
            <button
              type="button"
              aria-label="Dismiss session reminder"
              class="text-muted-foreground hover:bg-accent hover:text-foreground pointer-events-auto absolute top-1 right-1 grid size-11 place-items-center rounded-full"
              onclick={dismiss}
            >
              <X size={18} />
            </button>
            <p class="text-muted-foreground truncate pr-8 text-sm">
              {task?.name ?? session.workspaceName}{#if task}
                · from {task.primary.split('/').at(-1)}{/if}
            </p>
            <p class="mt-1 truncate pr-8 text-xl font-semibold">{getSessionDisplayName(session) ?? 'Untitled session'}</p>
            <p class="text-muted-foreground mt-4 text-xs font-medium">Your last interaction</p>
            <p class="mt-1 line-clamp-3 text-sm break-words">{interaction.text}</p>
          </div>
        </div>
      {/if}
    {/key}
  {/if}
{/if}

<style>
  .arrival {
    animation: fade 300ms ease-in calc(var(--reminder-duration) - 300ms) forwards;
  }
  @keyframes fade {
    to {
      opacity: 0;
    }
  }
</style>
