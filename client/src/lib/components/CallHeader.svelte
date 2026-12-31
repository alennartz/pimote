<script lang="ts">
  import Mic from '@lucide/svelte/icons/mic';
  import MicOff from '@lucide/svelte/icons/mic-off';
  import { voiceCallStore } from '#lib/stores/voice-call-store.js';
  import { formatCallDuration, type AgentState } from './call-state.js';
  import CallStateRow from './CallStateRow.svelte';

  interface Props {
    conversationDisplayName: string | null;
    workspacePath: string | null;
    /** Epoch ms when the call became 'connected'. Null while still connecting. */
    startedAt: number | null;
    micMuted: boolean;
    agentState: AgentState;
    remoteAudioLevel: number;
  }

  let { conversationDisplayName, workspacePath, startedAt, micMuted, agentState, remoteAudioLevel }: Props = $props();

  const phoneCall = $derived(voiceCallStore.phoneCall);
  const connecting = $derived(phoneCall && phoneCall.phase !== 'connected');
  const routeNames: Record<string, string> = {
    earpiece: 'Earpiece',
    speaker: 'Speaker',
    bluetooth: 'Bluetooth',
    wired_headset: 'Wired headset',
    streaming: 'Streaming',
  };

  let now = $state(Date.now());
  $effect(() => {
    if (startedAt === null) return;
    now = Date.now();
    const id = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(id);
  });

  let elapsedMs = $derived(startedAt ? now - startedAt : 0);
  let durationText = $derived(formatCallDuration(elapsedMs));

  let workspaceLabel = $derived.by(() => {
    if (!workspacePath) return 'conversation';
    const trimmed = workspacePath.replace(/\/+$/, '');
    const idx = trimmed.lastIndexOf('/');
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed || 'conversation';
  });

  let conversationLabel = $derived(conversationDisplayName ?? 'Conversation');
</script>

<div class="flex flex-col gap-2 px-4 pt-6 pb-3">
  <div class="text-muted-foreground truncate text-xs">
    {workspaceLabel} · {conversationLabel}
  </div>
  <div class="text-foreground text-3xl tabular-nums">
    {durationText}
  </div>
  <div class="text-muted-foreground flex items-center gap-2 text-sm">
    {#if connecting}
      <span>Connecting…</span>
    {:else if micMuted || phoneCall?.held || phoneCall?.systemMuted}
      <MicOff class="size-4" aria-hidden="true" />
      <span>{phoneCall?.held ? 'On hold' : phoneCall?.systemMuted ? 'Muted by Android' : 'Muted'}</span>
    {:else}
      <Mic class="size-4" aria-hidden="true" />
      <span>Live</span>
    {/if}
    {#if phoneCall && phoneCall.routes.length > 1}
      <select
        class="bg-background text-foreground border-border ml-auto h-11 rounded-md border px-3"
        aria-label="Call audio output"
        value={phoneCall.route}
        onchange={(event) => voiceCallStore.setRoute(event.currentTarget.value)}
      >
        {#each phoneCall.routes as route (route)}
          <option value={route}>{routeNames[route] ?? route}</option>
        {/each}
      </select>
    {/if}
  </div>
  {#if !connecting && !phoneCall?.held}
    <CallStateRow state={agentState} {remoteAudioLevel} />
  {/if}
</div>
