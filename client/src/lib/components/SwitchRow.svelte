<script lang="ts">
  let { label, checked, disabled = false, toggle }: { label: string; checked: boolean; disabled?: boolean; toggle: () => void } = $props();
</script>

<button
  type="button"
  role="switch"
  aria-checked={checked}
  {disabled}
  class="text-foreground flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 text-left disabled:cursor-default disabled:opacity-50"
  onkeydown={(event) => {
    if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
  }}
  onclick={toggle}
>
  {label}
  <span aria-hidden="true" class="flex w-[34px] shrink-0 rounded-full p-[3px] {checked ? 'bg-primary justify-end' : 'bg-muted-foreground'}">
    <span class="bg-background size-3.5 rounded-full"></span>
  </span>
</button>
