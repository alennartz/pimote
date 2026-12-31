<script module lang="ts">
  import { SESSION_MESSAGE_TYPE, type PimoteAgentMessage, type SessionMessageDetails } from '@pimote/shared';

  export function readSessionMessage(message: PimoteAgentMessage) {
    if (message.role !== 'custom' || message.customType !== SESSION_MESSAGE_TYPE || message.content.length !== 2) return;
    const [header, body] = message.content;
    const sender = message.details;
    if (header.type !== 'text' || body.type !== 'text' || !body.text || !sender || typeof sender !== 'object') return;
    if (!('sessionId' in sender) || typeof sender.sessionId !== 'string' || !sender.sessionId) return;
    if (!('workspacePath' in sender) || typeof sender.workspacePath !== 'string') return;
    const sessionName = 'sessionName' in sender && typeof sender.sessionName === 'string' ? sender.sessionName : undefined;
    return { sender: { sessionId: sender.sessionId, sessionName, workspacePath: sender.workspacePath }, text: body.text };
  }
</script>

<script lang="ts">
  import { resolve } from '$app/paths';
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import Copy from '@lucide/svelte/icons/copy';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import ActionMenu from '#lib/home/ActionMenu.svelte';
  import { getWorkingDirectoryName, shortSessionId } from '#lib/session-summary.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { rotationGesture } from './rotation-gesture.js';
  import { groupColor } from './rotation-view.js';

  let { sender }: { sender: SessionMessageDetails } = $props();
  const id = $derived(sender.sessionId);
  const session = $derived(sessionRegistry.sessions[id]);
  const row = $derived(rotation.snapshot.rows.find((item) => item.sessionId === id));
  const phase = $derived(row?.park ? 'parked' : (row?.phase ?? (session?.isStreaming ? 'working' : undefined)));
  const name = $derived(session?.sessionName || sender.sessionName || `Conversation ${shortSessionId(id)}`);
  const path = $derived(session?.workspacePath || sender.workspacePath);
  const location = $derived(row?.task?.name || getWorkingDirectoryName(path, session?.workspace));
  const title = $derived([name, phase, path].filter(Boolean).join(' · '));
  let menu: ActionMenu;
  let feedback = $state('');

  async function copyId() {
    try {
      await navigator.clipboard.writeText(id);
      feedback = 'Copied conversation ID';
    } catch {
      feedback = 'Could not copy conversation ID';
    }
  }

  $effect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => (feedback = ''), 1800);
    return () => clearTimeout(timer);
  });
</script>

<a
  class="hover:bg-accent focus-visible:ring-ring flex min-w-0 items-center gap-1.5 rounded-md px-1 py-1 text-xs focus-visible:ring-2"
  href={resolve('/sessions/[sessionId]', { sessionId: encodeURIComponent(id) })}
  {title}
  aria-label="Open conversation: {title}"
  {@attach rotationGesture('row', (anchor) => menu.open(anchor))}
>
  <MessageSquare class="size-3.5 shrink-0 {phase ? groupColor[phase] : 'text-muted-foreground'}" />
  <span class="truncate font-semibold">{name}</span>
  {#if location && location !== name}
    <span class="text-muted-foreground">·</span>
    <span class="text-muted-foreground max-w-[35%] truncate">{location}</span>
  {/if}
  <ArrowUpRight class="text-muted-foreground size-3.5 shrink-0" />
</a>
<span class="text-muted-foreground ml-auto truncate text-xs" role="status">{feedback}</span>
<ActionMenu bind:this={menu} label={title} class="size-8 max-md:size-10" items={[{ label: 'Copy conversation ID', detail: id, icon: Copy, run: copyId }]} />
