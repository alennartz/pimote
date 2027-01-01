<script lang="ts">
  import FileDiff from '@lucide/svelte/icons/file-diff';
  import Lock from '@lucide/svelte/icons/lock';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import Quote from '@lucide/svelte/icons/quote';
  import X from '@lucide/svelte/icons/x';
  import type { PimoteAgentMessage } from '@pimote/shared';
  import { splitFeedback } from '#lib/browser/feedback.js';
  import { projectReferences } from '#lib/conversation-reference.js';
  import { getConversationDisplayName } from '#lib/conversation-summary.js';
  import { imageToDataUrl } from '#lib/image-content.js';
  import { replyParts } from '#lib/rich/interactive/replies.js';
  import { getExtensionUiQueue } from '#lib/stores/extension-ui-queue.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { conversationRegistry, type PerConversationState } from '#lib/stores/conversation-registry.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { questionFromToolData } from '#lib/tool-call-rendering.js';

  const queue = getExtensionUiQueue();
  const conversation = $derived(conversationRegistry.viewed);
  const visit = $derived(conversationRegistry.automaticVisit);
  const blocked = $derived(!!conversation && queue.hasRequestForConversation(conversation.conversationId));
  let reminder = $state<HTMLDivElement>();
  let dismissed = $state<number>();
  let seconds = $state(0);

  const interaction = $derived(conversation && visit !== undefined && dismissed !== visit ? lastInteraction(conversation) : undefined);
  const reminderMs = $derived(readingTimeMs(interaction));

  function readingTimeMs(preview: ReturnType<typeof lastInteraction>) {
    const { text, chips, files, images } = preview ?? { text: '', chips: [], files: [], images: [] };
    const prose = [text, ...chips.flatMap((chip) => [chip.title, chip.body]), ...files.map((file) => file.name)].join(' ');
    const words = (prose.match(/\S+/g)?.length ?? 0) + images.length;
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

  function messagePreview(message: PimoteAgentMessage) {
    const raw = message.content.flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n');
    const { text, chips, files } = replyParts(raw);
    const images = message.content.filter((block) => block.type === 'image');
    const feedback = images.length ? splitFeedback(text) : undefined;
    const replies = chips.slice(0, 2).map((chip) => ({
      icon: chip.passage ? Quote : chip.diff ? FileDiff : MessageSquare,
      title: chip.passage?.edited || chip.title,
      body: chip.body,
    }));
    const thumbnails = images.slice(0, 3);
    const attachments = files.slice(0, 2);
    return {
      createdAtMs: message.createdAtMs,
      text: projectReferences(feedback?.message ?? text).text,
      chips: replies,
      extraChips: chips.length - replies.length,
      files: attachments,
      images: thumbnails,
      extraAttachments: files.length + images.length - attachments.length - thumbnails.length,
    };
  }

  function answerPreview(createdAtMs: number | undefined, answer: string, note?: string) {
    return { createdAtMs, text: [answer, note].filter(Boolean).join(' — '), chips: [], files: [], images: [], extraChips: 0, extraAttachments: 0 };
  }

  function lastInteraction(current: PerConversationState) {
    const username = userIdentity.connectionName;
    for (let i = current.messages.length - 1; i >= 0; i--) {
      const message = current.messages[i];
      if (message.display === false) continue;
      const { createdAtMs } = message;
      if (message.role === 'user' && (!message.username || message.username === username)) {
        return messagePreview(message);
      }
      if (message.role !== 'toolResult') continue;
      for (const block of message.content) {
        if (block.type !== 'tool_result') continue;
        const outcome = questionFromToolData(block.data)?.outcome;
        if (outcome?.kind === 'solo') return answerPreview(createdAtMs, outcome.answer, outcome.note);
        if (outcome?.kind === 'shared') {
          for (const choice of outcome.choices) {
            const vote = choice.votes.find((item) => item.username === username);
            if (vote) return answerPreview(createdAtMs, choice.answer, vote.note);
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

{#if !blocked}
  {#if rotation.countingDown}
    <div class="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center">
      <button
        class="bg-popover text-popover-foreground border-border hover:bg-accent pointer-events-auto flex items-center gap-3 rounded-full border px-4 py-2.5 text-sm shadow-lg"
        onclick={() => rotation.lockHere()}
      >
        <span class="tabular-nums">Switching in {seconds}s</span>
        <span class="flex items-center gap-1 font-semibold"><Lock size={14} />Lock here</span>
      </button>
    </div>
  {:else if conversation && visit !== undefined && dismissed !== visit}
    {#key visit}
      {@const task = rotation.snapshot.tasks.find((item) => item.path === conversation?.workspacePath)}
      {#if interaction?.createdAtMs !== undefined && conversationRegistry.automaticVisitAtMs - interaction.createdAtMs > 60_000}
        <div class="pointer-events-none absolute inset-0 z-20 grid place-items-center overflow-hidden p-4">
          <div
            bind:this={reminder}
            role="status"
            style:--reminder-duration="{reminderMs}ms"
            class="arrival border-border bg-popover/95 text-popover-foreground pointer-events-auto relative max-h-full w-full max-w-md overflow-hidden rounded-2xl border p-5 shadow-xl backdrop-blur-sm"
          >
            <button
              type="button"
              aria-label="Dismiss conversation reminder"
              class="text-muted-foreground hover:bg-accent hover:text-foreground pointer-events-auto absolute top-1 right-1 grid size-11 place-items-center rounded-full"
              onclick={dismiss}
            >
              <X size={18} />
            </button>
            <p class="text-muted-foreground truncate pr-8 text-sm">
              {task?.name ?? conversation.workspaceName}{#if task}
                · from {task.primary.split('/').at(-1)}{/if}
            </p>
            <p class="mt-1 truncate pr-8 text-xl font-semibold">{getConversationDisplayName(conversation) ?? 'Untitled conversation'}</p>
            <p class="text-muted-foreground mt-4 text-xs font-medium">Your last interaction</p>
            {#each interaction.chips as chip, index (index)}
              <div class="mt-2 border-l-2 border-(--link)/50 pl-2">
                <div class="flex items-center gap-1.5 text-xs font-medium text-(--link)">
                  <chip.icon size={14} class="shrink-0" />
                  <span class="truncate">{chip.title}</span>
                  {#if interaction.extraChips && index === interaction.chips.length - 1}<span class="ml-auto shrink-0">+{interaction.extraChips}</span>{/if}
                </div>
                {#if chip.body}<p class="mt-0.5 line-clamp-2 text-sm break-words">{chip.body}</p>{/if}
              </div>
            {/each}
            {#if interaction.text}<p class="mt-1 line-clamp-3 text-sm break-words">{interaction.text}</p>{/if}
            {#if interaction.images.length || interaction.files.length}
              <div class="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                {#each interaction.images as block, index (index)}
                  <img class="border-border size-10 rounded-md border object-cover" src={imageToDataUrl(block.image)} alt="Attachment {index + 1}" />
                {/each}
                {#each interaction.files as file, index (index)}
                  <span class="bg-secondary flex max-w-full items-center gap-1 rounded-md px-2 py-1.5">
                    <Paperclip size={13} class="text-muted-foreground shrink-0" />
                    <span class="truncate">{file.name}</span>
                  </span>
                {/each}
                {#if interaction.extraAttachments}<span class="text-muted-foreground shrink-0">+{interaction.extraAttachments}</span>{/if}
              </div>
            {/if}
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
