import type { PimoteTreeNode } from '@pimote/shared';

/** One row in the branch explorer's projected map. */
export type BranchMapRow =
  | {
      kind: 'message';
      id: string;
      role: string;
      text: string;
      label?: string;
      isActive: boolean;
      isBranchPoint: boolean;
      depth: number;
    }
  | {
      kind: 'segment';
      id: string;
      firstId: string;
      lastId: string;
      hiddenCount: number;
      depth: number;
    };

interface ProjectedNode {
  source: PimoteTreeNode;
  children: Array<ProjectedNode>;
  parent: ProjectedNode | null;
}

interface Projection {
  roots: Array<ProjectedNode>;
  byId: Map<string, ProjectedNode>;
  parentByRawId: Map<string, string | null>;
}

function isConversationMessage(node: PimoteTreeNode): boolean {
  return node.type === 'message' && (node.role === 'user' || node.role === 'assistant');
}

function hasConversationText(node: PimoteTreeNode): boolean {
  return typeof node.conversationText === 'string' && node.conversationText.trim().length > 0;
}

/**
 * Remove non-conversation entries while attaching each message to its next
 * meaningful ancestor. Textless turns stay only when they have at least two
 * projected children, so they still mark a real branch point. The iterative
 * walk preserves wire order and handles very deep session trees without
 * consuming the call stack.
 */
function projectTree(tree: Array<PimoteTreeNode>): Projection {
  const roots: Array<ProjectedNode> = [];
  const byId = new Map<string, ProjectedNode>();
  const parentByRawId = new Map<string, string | null>();
  const order: Array<ProjectedNode> = [];
  const pending: Array<{ node: PimoteTreeNode; parent: ProjectedNode | null; rawParentId: string | null }> = [];

  for (let index = tree.length - 1; index >= 0; index -= 1) {
    pending.push({ node: tree[index], parent: null, rawParentId: null });
  }

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || parentByRawId.has(current.node.id)) {
      continue;
    }
    parentByRawId.set(current.node.id, current.rawParentId);

    let parent = current.parent;
    if (isConversationMessage(current.node)) {
      const projected: ProjectedNode = { source: current.node, children: [], parent };
      byId.set(current.node.id, projected);
      order.push(projected);
      if (parent) {
        parent.children.push(projected);
      } else {
        roots.push(projected);
      }
      parent = projected;
    }

    for (let index = current.node.children.length - 1; index >= 0; index -= 1) {
      pending.push({ node: current.node.children[index], parent, rawParentId: current.node.id });
    }
  }

  // Rebuild each projected subtree from the leaves upward. A dropped node
  // contributes its visible children directly to its parent, which preserves
  // wire order and makes branch-point counts reflect projected children.
  const visibleChildren = new Map<ProjectedNode, Array<ProjectedNode>>();
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const node = order[index];
    const children: Array<ProjectedNode> = [];
    for (const child of node.children) {
      children.push(...(visibleChildren.get(child) ?? [child]));
    }

    if (!hasConversationText(node.source) && children.length < 2) {
      byId.delete(node.source.id);
      visibleChildren.set(node, children);
      continue;
    }

    node.children = children;
    for (const child of children) {
      child.parent = node;
    }
    visibleChildren.set(node, [node]);
  }

  const projectedRoots: Array<ProjectedNode> = [];
  for (const root of roots) {
    projectedRoots.push(...(visibleChildren.get(root) ?? [root]));
  }
  for (const root of projectedRoots) {
    root.parent = null;
  }

  return { roots: projectedRoots, byId, parentByRawId };
}

function segmentId(first: ProjectedNode, last: ProjectedNode): string {
  return `segment:${first.source.id}:${last.source.id}`;
}

function messageRow(node: ProjectedNode, depth: number, activeIds: ReadonlySet<string>): BranchMapRow {
  const source = node.source;
  const text =
    typeof source.conversationText === 'string' && source.conversationText.trim().length > 0
      ? source.conversationText
      : source.role === 'assistant'
        ? 'assistant turn — tool calls only'
        : 'user turn — image only';
  const row = {
    kind: 'message',
    id: source.id,
    role: source.role ?? '',
    text,
  } as Extract<BranchMapRow, { kind: 'message' }>;
  if (source.label !== undefined) {
    row.label = source.label;
  }
  row.isActive = activeIds.has(source.id);
  row.isBranchPoint = node.children.length >= 2;
  row.depth = depth;
  return row;
}

function activeMessageIds(projection: Projection, currentLeafId: string | null): Set<string> {
  const active = new Set<string>();
  if (currentLeafId === null || !projection.parentByRawId.has(currentLeafId)) {
    return active;
  }

  let rawId: string | null = currentLeafId;
  while (rawId !== null) {
    if (projection.byId.has(rawId)) {
      active.add(rawId);
    }
    rawId = projection.parentByRawId.get(rawId) ?? null;
  }
  return active;
}

/** Project a session tree into the branch explorer's visible rows. */
export function buildBranchMap(tree: Array<PimoteTreeNode>, currentLeafId: string | null, expandedSegmentIds: ReadonlySet<string>): Array<BranchMapRow> {
  const projection = projectTree(tree);
  const activeIds = activeMessageIds(projection, currentLeafId);
  const rows: Array<BranchMapRow> = [];
  const pending: Array<{ start: ProjectedNode; depth: number }> = [];

  for (let index = projection.roots.length - 1; index >= 0; index -= 1) {
    pending.push({ start: projection.roots[index], depth: 0 });
  }

  while (pending.length > 0) {
    const frame = pending.pop();
    if (!frame) {
      continue;
    }
    const path: Array<ProjectedNode> = [frame.start];
    let endpoint = frame.start;
    while (endpoint.children.length === 1) {
      endpoint = endpoint.children[0];
      path.push(endpoint);
    }

    const first = path[0];
    const last = path[path.length - 1];
    rows.push(messageRow(first, frame.depth, activeIds));

    if (path.length > 2) {
      const id = segmentId(first, last);
      if (expandedSegmentIds.has(id)) {
        for (let index = 1; index < path.length - 1; index += 1) {
          rows.push(messageRow(path[index], frame.depth, activeIds));
        }
      } else {
        rows.push({
          kind: 'segment',
          id,
          firstId: first.source.id,
          lastId: last.source.id,
          hiddenCount: path.length - 2,
          depth: frame.depth,
        });
      }
    }

    if (last !== first) {
      rows.push(messageRow(last, frame.depth, activeIds));
    }

    // A path ends only at a leaf or a meaningful branch point. Push children
    // in reverse so the wire order remains preorder when they are visited.
    for (let index = last.children.length - 1; index >= 0; index -= 1) {
      pending.push({ start: last.children[index], depth: frame.depth + 1 });
    }
  }

  return rows;
}

/** Return collapsed segments that must be expanded to expose any target. */
export function segmentsToExposeMany(tree: Array<PimoteTreeNode>, targetIds: ReadonlySet<string>): Set<string> {
  if (targetIds.size === 0) {
    return new Set();
  }
  const projection = projectTree(tree);
  const exposed = new Set<string>();
  const pending = projection.roots.slice().reverse();
  while (pending.length > 0) {
    const start = pending.pop();
    if (!start) {
      continue;
    }
    const path: Array<ProjectedNode> = [start];
    let endpoint = start;
    while (endpoint.children.length === 1) {
      endpoint = endpoint.children[0];
      path.push(endpoint);
    }

    if (path.length > 2 && path.slice(1, -1).some((node) => targetIds.has(node.source.id))) {
      exposed.add(segmentId(path[0], endpoint));
    }

    for (let index = endpoint.children.length - 1; index >= 0; index -= 1) {
      pending.push(endpoint.children[index]);
    }
  }

  return exposed;
}

/** Return the collapsed segments that must be expanded to expose a target. */
export function segmentsToExpose(tree: Array<PimoteTreeNode>, targetId: string): Set<string> {
  return segmentsToExposeMany(tree, new Set([targetId]));
}

/** Derive alternate continuation counts for every projected message in one pass. */
export function abandonedBranchCounts(tree: Array<PimoteTreeNode>): ReadonlyMap<string, number> {
  const projection = projectTree(tree);
  const counts = new Map<string, number>();
  for (const [id, node] of projection.byId) {
    counts.set(id, Math.max(0, node.children.length - 1));
  }
  return counts;
}

/** Count alternate continuations at a message, or zero for a non-branch point. */
export function abandonedBranchCountAt(tree: Array<PimoteTreeNode>, entryId: string): number {
  return abandonedBranchCounts(tree).get(entryId) ?? 0;
}
