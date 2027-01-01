<script module lang="ts">
  import type { HubInfo } from '@pimote/shared';

  export const workspaceKindLabels = { repository: 'Repository', agent: 'Agent', hub: 'Hub' } as const;
  export type WorkspaceIconKind = keyof typeof workspaceKindLabels;

  export function workspaceIconKind(workspace: { nature: 'code' | 'agent'; shortcutCount: number; hub?: HubInfo }): WorkspaceIconKind {
    if (workspace.nature === 'agent') return 'agent';
    return workspace.hub !== undefined || workspace.shortcutCount > 0 ? 'hub' : 'repository';
  }
</script>

<script lang="ts">
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  let { kind, workspacePath, class: className = '', strokeWidth = 2 }: { kind: WorkspaceIconKind; workspacePath?: string; class?: string; strokeWidth?: number } = $props();
</script>

{#if kind === 'repository'}
  <svg
    class={className}
    data-workspace-icon="repository"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width={strokeWidth}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="m8 6-5 6 5 6" />
    <path d="m16 6 5 6-5 6" />
    <path d="m13.5 4-3 16" />
  </svg>
{:else if kind === 'hub'}
  <svg
    class={className}
    data-workspace-icon="hub"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width={strokeWidth}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="2.5" y="9" width="6" height="6" rx="1.5" />
    <rect x="15.5" y="2.5" width="6" height="6" rx="1.5" />
    <rect x="15.5" y="15.5" width="6" height="6" rx="1.5" />
    <path d="M8.5 12h3.5v-6h3.5" />
    <path d="M12 12v6h3.5" />
  </svg>
{:else if workspacePath}
  <ParticipantIcon {workspacePath} class={className} />
{:else}
  <svg
    class={className}
    data-workspace-icon="agent"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width={strokeWidth}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="8" r="3.5" />
    <path d="M5 20a7 7 0 0 1 14 0" />
  </svg>
{/if}
