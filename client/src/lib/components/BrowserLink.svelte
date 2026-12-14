<script lang="ts">
  import { resolve } from '$app/paths';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import PanelsTopLeft from '@lucide/svelte/icons/panels-top-left';
  import { sessionBrowsers } from '#lib/stores/session-browsers.svelte.js';

  const mobile = $derived(isMobileViewport());
  const label = $derived(mobile ? 'Open live browser' : 'Open live browser in a new tab');
  const directory = $derived(sessionBrowsers.current);
</script>

{#if directory?.names.length}
  <a
    href={resolve(mobile ? '/browser/[sessionId]' : `/browser/[sessionId]#from=${rotation.feedbackTab}`, { sessionId: directory.sessionId })}
    target={mobile ? undefined : '_blank'}
    rel={mobile ? undefined : 'noopener noreferrer'}
    title={label}
    aria-label={label}
    class="text-foreground hover:bg-accent inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-xs max-md:size-10"
  >
    <PanelsTopLeft class="size-4" />
    <span class="hidden md:inline">Browser</span>
    <span class="size-1.5 rounded-full bg-emerald-500" aria-hidden="true"></span>
  </a>
{/if}
