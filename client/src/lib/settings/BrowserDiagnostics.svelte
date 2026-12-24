<script lang="ts">
  import CopyButton from '#lib/components/CopyButton.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { clearBrowserError, readBrowserError } from '#lib/browser-error-report.js';

  let report = $state(readBrowserError());

  function clear() {
    clearBrowserError();
    report = null;
  }
</script>

<section aria-label="Browser diagnostics" class="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-6">
  <h3 class="font-semibold">Latest browser error</h3>
  {#if report}
    <p class="text-muted-foreground text-sm">This report stays in this browser. Review it for sensitive details before sharing.</p>
    <pre class="bg-muted rounded-md p-3 text-xs break-words whitespace-pre-wrap">{report}</pre>
    <div class="flex flex-wrap items-center gap-2">
      <CopyButton text={report} title="Copy error report" label="Copy error report" />
      <Button variant="ghost" class="min-h-11" onclick={clear}>Clear report</Button>
    </div>
  {:else}
    <p class="text-muted-foreground text-sm">No browser error report has been saved.</p>
  {/if}
</section>
