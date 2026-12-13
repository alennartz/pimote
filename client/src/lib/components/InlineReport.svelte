<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ExternalLink from '@lucide/svelte/icons/external-link';

  let { title, url }: { title: string; url: string } = $props();
  let expanded = $state(true);
</script>

<div class="border-border my-2 overflow-hidden rounded-lg border">
  <div class="bg-muted/40 flex items-center gap-1 px-1 text-sm">
    <button
      type="button"
      class="hover:bg-muted flex min-w-0 flex-1 items-center gap-1 rounded-md p-2 text-left font-medium"
      aria-expanded={expanded}
      onclick={() => (expanded = !expanded)}
    >
      <ChevronRight size={16} class={expanded ? 'shrink-0 rotate-90' : 'shrink-0'} aria-hidden="true" />
      <span class="truncate">{title}</span>
    </button>
    <!-- eslint-disable svelte/no-navigation-without-resolve -- Reports are served outside SvelteKit. -->
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      class="text-muted-foreground hover:bg-muted hover:text-foreground flex items-center gap-1 rounded-md p-2 text-xs"
      aria-label={`Open ${title} in a new tab`}
    >
      Open <ExternalLink size={14} aria-hidden="true" />
    </a>
    <!-- eslint-enable svelte/no-navigation-without-resolve -->
  </div>
  <iframe {title} src={url} sandbox="allow-scripts" loading="lazy" class="w-full border-0" hidden={!expanded}></iframe>
</div>

<style>
  iframe {
    height: clamp(15rem, 44dvh, 26rem);
    color-scheme: light dark;
  }
</style>
