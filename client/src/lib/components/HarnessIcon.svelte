<script module lang="ts">
  import piLogo from '#lib/assets/harnesses/pi.svg';
  import claudeLogo from '#lib/assets/harnesses/claude.svg';
  import antigravityLogo from '#lib/assets/harnesses/antigravity.svg';

  const logos = new Map([
    ['pi', piLogo],
    ['claude', claudeLogo],
    ['antigravity', antigravityLogo],
  ]);

  function logoFor(value?: string) {
    return value ? logos.get(value.trim().toLowerCase()) : undefined;
  }
</script>

<script lang="ts">
  import { cn } from '#lib/utils.js';

  let {
    harnessId,
    icon,
    class: className = '',
  }: {
    harnessId?: string;
    icon?: string;
    class?: string;
  } = $props();

  const src = $derived(logoFor(icon) ?? logoFor(harnessId));
  const iconClass = $derived(cn('size-3.5 shrink-0', className));
</script>

{#if src}
  <img {src} alt="" draggable="false" class={iconClass} />
{:else}
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class={iconClass}>
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="m8 10 3 2-3 2M13 14h3" />
  </svg>
{/if}
