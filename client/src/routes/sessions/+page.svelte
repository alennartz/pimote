<script lang="ts">
  import ActiveSessionBar from '#lib/components/ActiveSessionBar.svelte';
  import RotationIdle from '#lib/components/RotationIdle.svelte';
  import RotationTransition from '#lib/components/RotationTransition.svelte';
</script>

<div class="relative flex min-h-0 flex-1 flex-col">
  <RotationIdle />
  <RotationTransition />
</div>
<ActiveSessionBar />
