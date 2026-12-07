<script lang="ts">
  let { fraction, held, class: className = '' }: { fraction: number; held: boolean; class?: string } = $props();
</script>

<div class="h-0.5 w-full shrink-0 overflow-hidden {held ? 'bg-warning/25' : 'bg-muted'} {className}" aria-hidden="true">
  <div
    class="h-full w-full origin-left transition-transform duration-[80ms] ease-linear motion-reduce:transition-none {held ? 'bg-warning' : 'bg-primary'}"
    style:transform={`scaleX(${fraction})`}
  ></div>
</div>
