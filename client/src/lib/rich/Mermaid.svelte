<script lang="ts">
  import { ScrollArea } from '../components/ui/scroll-area/index.js';
  import { onMount } from 'svelte';
  import { themeRuntime } from '../theme-runtime.svelte.js';
  import { diagramImage } from './mermaid-theme.js';
  import Expand from '@lucide/svelte/icons/expand';
  import CopyButton from '../components/CopyButton.svelte';
  import ImagePreview from '../components/ImagePreview.svelte';

  let { source }: { source: string } = $props();
  let figure: HTMLElement;
  let svg = $state<string>();
  const image = $derived(svg && diagramImage(svg, themeRuntime.activeTheme));
  let loaded = $state(false);

  function requestDiagram(signal: AbortSignal) {
    // A source limit alone doesn't bound layout time for a dense graph.
    let worker: Worker;
    try {
      worker = new Worker(new URL('./mermaid.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      return;
    }

    const timeout = setTimeout(stop, 5000);
    function stop() {
      clearTimeout(timeout);
      worker.terminate();
      signal.removeEventListener('abort', stop);
    }
    signal.addEventListener('abort', stop);
    worker.onerror = stop;
    worker.onmessage = ({ data }: MessageEvent<string | null>) => {
      stop();
      if (data && !signal.aborted) svg = data;
    };
    worker.postMessage(source);
  }

  onMount(() => {
    const controller = new AbortController();
    if (typeof IntersectionObserver === 'undefined') {
      requestDiagram(controller.signal);
    } else {
      const observer = new IntersectionObserver(
        (entries) => {
          if (controller.signal.aborted || !entries.some((entry) => entry.isIntersecting)) return;
          observer.disconnect();
          requestDiagram(controller.signal);
        },
        { rootMargin: '200px' },
      );
      controller.signal.addEventListener('abort', () => observer.disconnect());
      observer.observe(figure);
    }
    return () => controller.abort();
  });
</script>

<figure bind:this={figure} class="border-border my-3 overflow-hidden rounded-xl border">
  {#if image}
    <ImagePreview {image} alt="Mermaid diagram" scalable>
      {#snippet preview(openViewer)}
        <ScrollArea hidden={!loaded} orientation="both" class="bg-[var(--surface-sunken)]" viewportProps={{ class: 'max-h-[70vh] min-h-24 p-2', 'aria-label': 'Mermaid diagram' }}>
          <button
            type="button"
            class="group focus-visible:outline-ring relative block min-h-20 w-full cursor-zoom-in rounded-md pr-8 focus-visible:outline-2"
            aria-label="Open Mermaid diagram full screen"
            aria-haspopup="dialog"
            title="Open Mermaid diagram full screen"
            onclick={openViewer}
          >
            <img class="mx-auto block max-w-none" src={image} alt="Mermaid diagram" onload={() => (loaded = true)} />
            <span class="bg-secondary text-muted-foreground group-hover:text-foreground absolute top-0 right-0 grid size-7 place-items-center rounded-full">
              <Expand size={14} aria-hidden="true" />
            </span>
          </button>
        </ScrollArea>
      {/snippet}
    </ImagePreview>
  {/if}
  <div class="relative">
    <details open={!loaded}>
      <summary class="text-muted-foreground cursor-pointer py-2 pr-12 pl-3 text-xs">Mermaid source</summary>
      <ScrollArea orientation="both" viewportProps={{ class: loaded ? '' : 'max-h-24', 'aria-label': 'Mermaid source' }}>
        <pre><code>{source}</code></pre>
      </ScrollArea>
    </details>
    <div class="absolute top-1 right-1">
      <CopyButton text={source} title="Copy Mermaid source" />
    </div>
  </div>
</figure>
