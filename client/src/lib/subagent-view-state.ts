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

export function cwdOverride(cwd: string | undefined, parentCwd: string | undefined): string | undefined {
  if (!cwd || cwd === parentCwd) {
    return undefined;
  }
  if (!parentCwd) {
    return cwd;
  }
  const separator = /^[a-z]:\\|^\\\\/i.test(parentCwd) ? '\\' : '/';
  const prefix = parentCwd.endsWith(separator) ? parentCwd : parentCwd + separator;
  return cwd.startsWith(prefix) ? cwd.slice(prefix.length) || undefined : cwd;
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
  let active = 0;
  let held = 0;
  let errors = 0;
  for (const { node, children: nested } of pending) {
    count++;
    if (isWorking(node)) {
      active++;
    }
    if (node.held) {
      held++;
    }
    if (failed(node)) {
      errors++;
    }
    pending.push(...nested);
  }
  return [`${count} ${count === 1 ? 'subagent' : 'subagents'}`, active && `${active} active`, held && `${held} held`, errors && `${errors} ${errors === 1 ? 'error' : 'errors'}`]
    .filter(Boolean)
    .join(' · ');
}
