<script lang="ts">
  import { resolve } from '$app/paths';
  import PanelsTopLeft from '@lucide/svelte/icons/panels-top-left';
  import { sessionBrowsers } from '#lib/stores/session-browsers.svelte.js';

  const directory = $derived(sessionBrowsers.current);
</script>

{#if directory?.names.length}
  <a
    href={resolve('/browser/[sessionId]', { sessionId: directory.sessionId })}
    target="_blank"
    rel="noopener noreferrer"
    title="Open live browser in a new tab"
    aria-label="Open live browser in a new tab"
    class="text-foreground hover:bg-accent inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-xs max-md:size-10"
  >
    <PanelsTopLeft class="size-4" />
    <span class="hidden md:inline">Browser</span>
    <span class="size-1.5 rounded-full bg-emerald-500" aria-hidden="true"></span>
  </a>
{/if}
