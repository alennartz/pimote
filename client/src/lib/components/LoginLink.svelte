<script lang="ts">
  let { url, label }: { url: string; label: string } = $props();
  const linkClass = 'bg-primary text-primary-foreground hover:bg-primary/85 flex-1 rounded-md px-3 py-2 text-center font-medium wrap-anywhere';
  let copied = $state(false);
  let manual = $state(false);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
      manual = false;
    } catch {
      manual = true;
    }
  }
</script>

{#if /^https?:\/\//i.test(url)}
  <div class="flex flex-wrap gap-2 text-sm">
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
    <a class={linkClass} href={url} target="_blank" rel="noopener noreferrer">{label}</a>
    <button class="hover:bg-accent rounded-md border px-3 py-2" onclick={copyLink}>Copy link</button>
  </div>
  {#if manual}
    <label class="text-muted-foreground flex flex-col gap-2 text-xs">
      Copy this link and open it in your browser.
      <input class="bg-secondary text-foreground rounded-md border p-2 text-sm" readonly value={url} onfocus={(event) => event.currentTarget.select()} />
    </label>
  {:else}
    <p class="text-muted-foreground text-xs" role="status">{copied ? 'Link copied. Paste it in your browser.' : 'If the page doesn’t open, copy the link into your browser.'}</p>
  {/if}
{:else}
  <p role="alert">Invalid sign-in link.</p>
{/if}
