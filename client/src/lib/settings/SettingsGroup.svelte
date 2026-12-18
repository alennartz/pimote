<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Section } from './fields.js';

  let { title, icon: Icon, children }: { title: string; icon: Section['icon']; children: Snippet } = $props();
</script>

<section aria-label={title}>
  <h3><Icon class="size-4" />{title}</h3>
  <div class="settings-group divide-border/70 divide-y">
    {@render children()}
  </div>
</section>

<style>
  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 22px 0 9px 2px;
    font-size: 0.9rem;
    font-weight: 620;
    letter-spacing: -0.018em;
  }
  h3 :global(svg) {
    color: var(--settings-quiet);
  }
  .settings-group {
    background: var(--card);
    color: var(--card-foreground);
    border: 1px solid var(--border);
    border-radius: calc(var(--radius) + 4px);
    padding-inline: clamp(14px, 3cqi, 22px);
    box-shadow: 0 1px 3px color-mix(in oklab, var(--foreground) 4%, transparent);
  }
  @media (width < 768px) {
    h3 {
      margin-top: 16px;
    }
  }
</style>
