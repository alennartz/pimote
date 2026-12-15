<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';

  let { taskName, reason, onConfirm }: { taskName: string; reason: string; onConfirm: () => void } = $props();
</script>

<div class="space-y-2">
  <p><strong>{taskName}</strong> — {reason}</p>
  <p class="text-muted-foreground text-sm">
    Keep the commits locally in Git without creating a branch. This removes the task’s worktrees and their ignored files. It does not merge the work.
  </p>
  <Button class="h-11" onclick={onConfirm}>Archive and preserve commits</Button>
</div>
