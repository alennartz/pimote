<script lang="ts">
  import type { AgentPath, SubagentNodeSnapshot } from '@pimote/shared';
  import { ArrowUpRight, Check, ChevronDown, Copy, Hand, Inbox, OctagonX, Trash2, X } from '@lucide/svelte';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { getContextTone } from '#lib/session-summary.js';
  import { failed, isWorking, resultHeld } from '#lib/subagent-view-state.js';
  import { usageBreakdownForNode, usageTokensForNode } from '#lib/usage-summary.js';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';

  let {
    rootSessionId,
    node,
    current,
    busy,
    copied,
    onCopy,
    onHold,
    onConfirm,
    onJump,
  }: {
    rootSessionId: string;
    node: SubagentNodeSnapshot;
    current: boolean;
    busy: boolean;
    copied: boolean;
    onCopy: () => void;
    onHold: () => void;
    onConfirm: (action: 'teardown' | 'interrupt') => void;
    onJump: (path: AgentPath) => void;
  } = $props();
  const path = $derived(node.path.join('/'));
  const parent = $derived(node.path.at(-2) ?? 'root');
  const parentCwd = $derived(
    node.path.length === 1 ? sessionRegistry.subagentRoots[rootSessionId]?.rootCwd : sessionRegistry.getSubagentNode(rootSessionId, node.path.slice(0, -1))?.cwd,
  );
  const attached = $derived(sessionRegistry.getSubagentAttachment(rootSessionId, node.path));
  const activity = $derived(failed(node) && node.lastError ? node.lastError : node.activity);
  const held = $derived(resultHeld(node));
  const usage = $derived(node.usage);
</script>

<div role="group" aria-label="Subagent actions" class="inspector">
  {#if node.state === 'waiting' && node.waitingFor.length}
    <div class="waits">
      Waiting on
      {#each node.waitingFor as target (target.join('/'))}
        {@const label = target.join('/') || 'Root session'}
        {#if !target.length || sessionRegistry.getSubagentNode(rootSessionId, target)}
          <button type="button" class="text-(--link)" onclick={() => onJump(target)}>{label}<ArrowUpRight /></button>
        {:else}{label}{/if}
      {/each}
    </div>
  {/if}
  {#if node.held || !failed(node)}
    <div class="control" class:holding={node.held}>
      {#if held}
        {#if activity && !isWorking(node)}<p class="result">{activity}</p>{/if}
        <p>Result held · Not yet sent to <b>{parent}</b></p>
      {:else if node.held}
        <p>Future results stay here until you release them. Work can continue.</p>
      {:else}
        <p>Hold results to review them before they reach <b>{parent}</b>. Work continues.</p>
      {/if}
      <div class="actions">
        <button type="button" class:release={node.held} aria-pressed={node.held} aria-label={`${node.held ? 'Release' : 'Hold'} ${path} results`} disabled={busy} onclick={onHold}>
          {#if node.held}<Inbox />{held ? `Release to ${parent}` : 'Release hold'}{:else}<Hand />Hold results{/if}
        </button>
        {#if isWorking(node)}
          <button type="button" class="danger" aria-label={`Interrupt ${path}`} disabled={busy} onclick={() => onConfirm('interrupt')}><OctagonX />Interrupt</button>
        {/if}
      </div>
    </div>
  {/if}
  <details>
    <summary>
      Details {#if usage}
        · ${usage.cost.toFixed(2)}{/if}
      {#if node.contextFill !== undefined}<span class:text-warning={getContextTone(node.contextFill) !== 'normal'}>· {node.contextFill}% context</span>{/if}
      <ChevronDown class="ml-auto" />
    </summary>
    {#if node.task}<div>
        <span class="metadata-label">Assignment</span>
        <p>{node.task}</p>
      </div>{/if}
    {#if activity}
      <dl class="agent-inspector-command">
        <dt class="metadata-label">Last activity</dt>
        <dd class:danger={failed(node)}><code>{activity}</code></dd>
      </dl>
    {/if}
    <div class="facts">
      {#if node.path.length > 1 || node.persona}<span class="metadata-label">Agent</span><span>{node.persona ? node.persona + ':' : ''}{path}</span>{/if}
      <span class="metadata-label">Model</span><span>{node.model ?? '—'}{node.thinkingLevel ? ` · ${node.thinkingLevel}` : ''}</span>
      {#if usage}<span class="metadata-label">Turns</span><span>{usage.turns}</span>{/if}
      {#if node.cwd && node.cwd !== parentCwd}<span class="metadata-label">Working directory</span><span title={node.cwd}>{node.cwd}</span>{/if}
      {#if attached && !attached.closed}<span class="metadata-label">View</span><span>open</span>{/if}
    </div>
    {#if usage}
      <div class="agent-inspector-usage" aria-label="Subagent usage">
        <CostBreakdownDetails totalCostUsd={usage.cost} breakdown={usageBreakdownForNode(usage)} tokenBreakdown={usageTokensForNode(usage)} collapsible />
      </div>
    {/if}
  </details>
  <div class="utilities">
    <button type="button" onclick={onCopy}>
      {#if copied}<Check />Copied{:else}<Copy />Copy session ID{/if}
    </button>
    {#if current}
      <button type="button" aria-label="Close child view" disabled={busy} onclick={() => void sessionRegistry.closeSubagentView(rootSessionId, node.path)}><X />Close view</button>
    {/if}
    {#if !failed(node)}
      <button type="button" class="danger" aria-label={`Remove ${path}`} disabled={busy} onclick={() => onConfirm('teardown')}><Trash2 />Remove</button>
    {/if}
  </div>
</div>

<style>
  .inspector {
    min-width: 0;
    padding: 0 5px 6px;
    overflow-wrap: anywhere;
    font-size: 12px;
    line-height: 1.5;
  }
  .control {
    background: color-mix(in srgb, var(--foreground) 5%, transparent);
    padding: 10px;
    border-radius: 9px;
    margin: 6px 0;
  }
  .holding {
    color: var(--status-reconnecting);
    background: color-mix(in srgb, var(--status-reconnecting) 10%, var(--background));
  }
  .result {
    color: var(--foreground);
    margin-bottom: 6px;
    white-space: pre-wrap;
  }
  .waits,
  .actions,
  .utilities,
  button,
  summary {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .actions,
  .utilities,
  .waits {
    flex-wrap: wrap;
  }
  .actions {
    margin-top: 10px;
    gap: 8px;
  }
  button,
  summary {
    cursor: pointer;
    font-weight: 500;
    border-radius: 6px;
    padding: 3px 4px;
    min-height: 30px;
    min-width: 0;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .inspector :global(svg) {
    width: 13px;
    height: 13px;
    flex: none;
  }
  .actions button {
    border: 1px solid var(--border);
    background: var(--background);
    padding: 3px 7px;
    min-height: 26px;
  }
  .actions .release {
    background: var(--primary);
    color: var(--primary-foreground);
  }
  .danger {
    color: var(--error-foreground);
  }
  button:not(:disabled):hover,
  summary:hover {
    box-shadow: inset 0 0 0 100px color-mix(in srgb, var(--foreground) 8%, transparent);
  }
  summary {
    list-style: none;
    min-height: 34px;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  details[open] summary :global(svg) {
    transform: rotate(180deg);
  }
  .metadata-label,
  .utilities {
    color: var(--muted-foreground);
  }
  .agent-inspector-command,
  .agent-inspector-usage,
  .facts {
    margin: 8px 0;
  }
  code {
    display: block;
    padding: 6px;
    background: var(--background);
    border-radius: 6px;
    white-space: pre-wrap;
  }
  .facts {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 6px 10px;
  }
  .facts span:not(.metadata-label) {
    text-align: right;
  }
  .utilities {
    margin-top: 3px;
    padding-top: 5px;
    border-top: 1px solid var(--border);
    justify-content: space-between;
    gap: 0;
    font-size: 11.5px;
  }
  @media (width < 768px) {
    .inspector {
      font-size: 13px;
    }
    .actions button {
      position: relative;
      min-height: 30px;
      font-size: 12px;
    }
    .actions button::before,
    .actions button::after {
      content: '';
      position: absolute;
      inset-inline: 0;
      height: 8px;
    }
    .actions button::before {
      bottom: 100%;
    }
    .actions button::after {
      top: 100%;
    }
    .utilities button,
    summary {
      min-height: 44px;
    }
  }
</style>
