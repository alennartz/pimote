import { dirname, resolve, sep } from 'node:path';
import type { AgentSourceEntry, HubSourceEntry, RepoSourceEntry, SourceEntry } from './index.js';

export interface SourceTree {
  id: string;
  roots: Array<SourceEntry>;
}

/** Source paths can be promises. Check their hierarchy without consulting disk. */
export function sourceTree(id: string, entries: Array<SourceEntry>, excluded: ReadonlySet<string>): SourceTree {
  function retain(nodes: Array<SourceEntry>, parent?: string): Array<SourceEntry> {
    const kept: Array<SourceEntry> = [];
    for (const node of nodes) {
      if ([...excluded].some((path) => node.path === path || node.path.startsWith(path + sep))) {
        continue;
      }
      const invalidPath = (node.kind === 'folder' || parent !== undefined) && (resolve(node.path) !== node.path || node.path.includes('\0'));
      const wrongParent = parent !== undefined && (node.path === parent || dirname(node.path) !== parent);
      if (invalidPath || wrongParent) {
        console.warn(`[repo-index] source "${id}" skipped invalid folder path: ${node.path}`);
        continue;
      }
      if (node.kind === 'folder') {
        const children = retain(node.children, node.path);
        if (children.length) {
          kept.push({ kind: 'folder', path: node.path, children });
        }
      } else {
        // Untyped extensions can return a bare repo without a kind.
        kept.push(node.kind === 'hub' || node.kind === 'agent' ? node : { ...node, kind: 'repo' });
      }
    }
    return kept;
  }
  return { id, roots: retain(entries) };
}

export function* sourceWorkspaces(nodes: Array<SourceEntry>): Generator<RepoSourceEntry | AgentSourceEntry | HubSourceEntry> {
  for (const node of nodes) {
    if (node.kind === 'folder') {
      yield* sourceWorkspaces(node.children);
    } else {
      yield node;
    }
  }
}
