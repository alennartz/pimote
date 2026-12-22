import type { SubagentNodeSnapshot as Node } from '@pimote/shared';

export interface AgentBranch {
  node: Node;
  children: Array<AgentBranch>;
}

export function isWorking(node: Node): boolean {
  return node.state === 'running' || node.state === 'waiting';
}

export function failed(node: Node): boolean {
  return node.state === 'errored' || node.state === 'dead';
}

export function resultHeld(node: Node): boolean {
  return node.held && node.heldSettlement !== undefined;
}

export function groupByStatus(nodes: ReadonlyArray<Node>) {
  const groups = [
    { label: 'Held results & errors', nodes: [] as Array<Node> },
    { label: 'Active', nodes: [] as Array<Node> },
    { label: 'Inactive', nodes: [] as Array<Node> },
  ];
  for (const node of nodes) {
    const group = resultHeld(node) || failed(node) ? groups[0] : isWorking(node) ? groups[1] : groups[2];
    group.nodes.push(node);
  }
  return groups.filter((group) => group.nodes.length);
}

export function agentTree(nodes: ReadonlyArray<Node>): Array<AgentBranch> {
  const branches = new Map<string, AgentBranch>();
  for (const node of nodes) {
    branches.set(node.path.join('/'), { node, children: [] });
  }
  const roots: Array<AgentBranch> = [];
  for (const branch of branches.values()) {
    const parent = branches.get(branch.node.path.slice(0, -1).join('/'));
    (parent?.children ?? roots).push(branch);
  }
  return roots;
}

export function foldedSummary(children: ReadonlyArray<AgentBranch>): string {
  const pending = [...children];
  let count = 0;
  let held = 0;
  let errors = 0;
  for (const { node, children: nested } of pending) {
    count++;
    if (resultHeld(node)) {
      held++;
    }
    if (failed(node)) {
      errors++;
    }
    pending.push(...nested);
  }
  return [`${count} ${count === 1 ? 'subagent' : 'subagents'}`, held && `${held} held`, errors && `${errors} ${errors === 1 ? 'error' : 'errors'}`].filter(Boolean).join(' · ');
}

export function rowSummary(node: Node): string {
  if (failed(node) && node.lastError) {
    return node.lastError;
  }
  if (node.state === 'waiting' && node.waitingFor.length) {
    return `Waiting on ${node.waitingFor.map((path) => path.at(-1) ?? 'root').join(', ')}`;
  }
  const task = node.task?.trim() || node.activity;
  return [node.held && !node.heldSettlement && 'Holding results', task].filter(Boolean).join(' · ');
}
