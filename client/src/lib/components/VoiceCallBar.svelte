<script lang="ts">
  import Mic from '@lucide/svelte/icons/mic';
  import MicOff from '@lucide/svelte/icons/mic-off';
  import OctagonX from '@lucide/svelte/icons/octagon-x';
  import Phone from '@lucide/svelte/icons/phone';
  import PhoneOff from '@lucide/svelte/icons/phone-off';
  import X from '@lucide/svelte/icons/x';
  import { getSessionDisplayName } from '#lib/session-summary.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { voiceCallStore } from '#lib/stores/voice-call-store.js';
  import { formatCallDuration } from './call-state.js';
  import { Button } from './ui/button/index.js';

  const call = $derived(voiceCallStore.state);
  const name = $derived(call.interpreter ? 'Voice Interpreter' : (getSessionDisplayName(call.sessionId ? sessionRegistry.sessions[call.sessionId] : null) ?? 'Voice call'));
  const ending = $derived(call.phase === 'ending');
  const mute = $derived(call.micMuted ? 'Unmute microphone' : 'Mute microphone');
  const abort = $derived(call.interpreter ? 'Abort interpreter work' : 'Abort session work');
  let now = $state(Date.now());
  $effect(() => {
    if (call.startedAt === null) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });

  function failureMessage(error: string) {
    switch (error) {
      case 'call_bind_failed_owned':
        return 'Another device is already on this call.';
      case 'call_displaced':
        return 'Another device took over the call.';
      case 'voice_disconnected':
        return 'The call ended because the server connection was lost.';
      case 'voice_disabled':
        return 'Voice calling is disabled on this server.';
      case 'microphone_denied':
        return 'Allow microphone access in your browser to start a call.';
      case 'call_abort_failed':
        return 'Could not stop the agent. Try aborting again.';
      case 'open_voice_interpreter_failed':
        return 'Could not open the Voice Interpreter. Try again.';
      case 'call_ended_error':
        return 'The voice call ended unexpectedly.';
      default:
        return 'Could not connect the voice call. Check your microphone and connection, then try again.';
    }
  }
</script>

{#if call.phase !== 'idle'}
  <section
    aria-label="Voice call"
    data-mobile-layout-banner
    data-rotation-protected
    class="border-status-connected/25 bg-status-connected/10 flex shrink-0 items-center justify-center gap-1 border-b px-2 pt-[max(env(safe-area-inset-top),0.25rem)] pb-1 text-sm md:gap-3"
  >
    <Phone class="text-status-connected size-4 shrink-0 max-sm:hidden" aria-hidden="true" />
    <div class="flex min-w-0 items-center gap-x-3 pl-1 max-sm:mr-auto max-sm:flex-col max-sm:items-start">
      <strong class="max-w-full truncate font-semibold">{name}</strong>
      <span role="status" class="text-muted-foreground whitespace-nowrap max-sm:text-xs">
        {ending ? 'Ending…' : call.phase !== 'connected' ? 'Connecting…' : call.micMuted ? 'Muted' : 'Connected'}
        {#if call.startedAt !== null}
          <span aria-hidden="true" class="ml-1 tabular-nums">{formatCallDuration(now - call.startedAt)}</span>
        {/if}
      </span>
    </div>
    <Button
      variant="ghost"
      class="size-11 rounded-full md:h-9 md:w-auto md:px-3 {call.micMuted ? 'bg-status-reconnecting/20' : ''}"
      title={mute}
      aria-label={mute}
      disabled={ending}
      onclick={() => voiceCallStore.toggleMute()}
    >
      {#if call.micMuted}<MicOff />{:else}<Mic />{/if}
      <span class="max-md:hidden">{call.micMuted ? 'Unmute' : 'Mute'}</span>
    </Button>
    <Button
      variant="ghost"
      class="size-11 rounded-full md:h-9 md:w-auto md:px-3"
      title={abort}
      aria-label={abort}
      disabled={call.phase !== 'connected'}
      onclick={() => void voiceCallStore.abortAgent()}
    >
      <OctagonX /><span class="max-md:hidden">Abort</span>
    </Button>
    <Button
      variant="destructive"
      class="size-11 rounded-full md:h-9 md:w-auto md:px-4"
      title="Hang up"
      aria-label="Hang up"
      disabled={ending}
      onclick={() => void voiceCallStore.endCall()}
    >
      <PhoneOff /><span class="max-md:hidden">Hang up</span>
    </Button>
  </section>
{/if}
{#if call.lastError && !ending}
  <div
    role="alert"
    data-mobile-layout-banner
    class="border-destructive/30 bg-destructive/10 flex shrink-0 items-center justify-center gap-2 border-b px-3 pt-[env(safe-area-inset-top)] text-sm"
  >
    <span>{failureMessage(call.lastError)}</span>
    <Button variant="ghost" class="size-11 md:size-9" aria-label="Dismiss call error" onclick={() => (call.lastError = null)}><X /></Button>
  </div>
{/if}
