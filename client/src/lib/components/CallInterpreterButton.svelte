<script lang="ts">
  import Phone from '@lucide/svelte/icons/phone';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { voiceCallStore } from '#lib/stores/voice-call-store.js';
  import { Button } from './ui/button/index.js';

  let { variant, dismiss }: { variant: 'home' | 'queue' | 'inline' | 'icon'; dismiss?: () => void } = $props();

  const styles = {
    home: 'mx-auto my-3 flex min-h-11 rounded-full border border-status-connected/30 bg-status-connected/10 px-4 hover:bg-status-connected/20 md:min-h-10',
    queue: 'h-11 w-full justify-start md:h-9',
    inline: 'h-11 flex-1 justify-start',
    icon: 'size-10',
  };

  async function call() {
    dismiss?.();
    try {
      await voiceCallStore.startInterpreterCall();
    } catch (error) {
      console.warn('[voice] Interpreter call failed', error);
    }
  }
</script>

{#if serverCapabilities.voice && voiceCallStore.state.phase === 'idle'}
  <Button variant="ghost" class="cursor-pointer {styles[variant]}" aria-label="Call" title="Call about your work queue" onclick={() => void call()}>
    <Phone class="text-status-connected size-4" aria-hidden="true" />
    {#if variant !== 'icon'}Call{/if}
  </Button>
{/if}
