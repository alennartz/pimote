<script lang="ts">
  import { Layers, MessageSquare, Plus } from '@lucide/svelte';
  import ActionMenu from '#lib/home/ActionMenu.svelte';
  import { showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { launchWorkspace, openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
</script>

<ActionMenu
  label="New"
  class="text-muted-foreground size-10 max-md:size-11"
  items={[
    { icon: MessageSquare, label: 'New session…', run: openRotationLauncher },
    { icon: Layers, label: 'New task…', run: () => launchWorkspace({ view: 'task' }) },
    { icon: Plus, label: 'Create workspace', run: () => showWorkspaces({ kind: 'workspace' }) },
  ]}
>
  {#snippet trigger()}<Plus class="size-4" />{/snippet}
</ActionMenu>
