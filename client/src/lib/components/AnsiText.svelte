<script lang="ts">
  import { ansiToHtml } from '#lib/ansi-to-html.js';

  let { text }: { text: string } = $props();
</script>

<!-- ansiToHtml escapes input before creating style spans. -->
<!-- eslint-disable svelte/no-at-html-tags -->
{@html ansiToHtml(text)}
<!-- eslint-enable svelte/no-at-html-tags -->
