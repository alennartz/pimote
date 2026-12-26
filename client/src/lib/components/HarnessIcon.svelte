<script lang="ts">
  import { cn } from '#lib/utils.js';

  type BuiltInIcon = 'pi' | 'claude' | 'antigravity' | 'generic';

  let {
    harnessId,
    icon,
    class: className = '',
  }: {
    harnessId?: string;
    icon?: string;
    class?: string;
  } = $props();

  function resolveIcon(iconValue?: string, harnessValue?: string): BuiltInIcon {
    const primary = iconValue?.trim().toLowerCase();
    if (primary === 'pi' || primary === 'claude' || primary === 'antigravity') {
      return primary;
    }
    const fallback = harnessValue?.trim().toLowerCase();
    if (fallback === 'pi' || fallback === 'claude' || fallback === 'antigravity') {
      return fallback;
    }
    return 'generic';
  }

  const kind = $derived(resolveIcon(icon, harnessId));
  const svgClass = $derived(cn('size-3.5 shrink-0', className));
</script>

{#if kind === 'pi'}
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class={svgClass}>
    <path d="M5 7h14" />
    <path d="M9 7v11" />
    <path d="M15 7v8.5c0 1.4.8 2.5 2 2.5" />
  </svg>
{:else if kind === 'claude'}
  <svg viewBox="0 0 24 24" fill="none" stroke="var(--harness-claude)" stroke-width="2" stroke-linecap="round" aria-hidden="true" class={svgClass}>
    <path d="M12 2.5v19M3.8 7.2l16.4 9.6M20.2 7.2 3.8 16.8M7.2 3.8l9.6 16.4M16.8 3.8 7.2 20.2" />
  </svg>
{:else if kind === 'antigravity'}
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="var(--harness-antigravity, var(--primary))"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    class={svgClass}
  >
    <path d="M5 19 12 4l7 15" />
    <path d="M8.5 14.5c2.2-1.8 4.8-1.8 7 0" />
  </svg>
{:else}
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class={svgClass}>
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="m8 10 3 2-3 2M13 14h3" />
  </svg>
{/if}
