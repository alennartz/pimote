import type { Dirent } from 'node:fs';
import type { WorkspaceFs } from './index.js';

export type FsDirectoryEntries = Record<string, FsNode>;

export type FsNode = { kind: 'dir'; children: FsDirectoryEntries } | { kind: 'file'; content: string } | { kind: 'symlink'; target: string };

export const dir = (children: FsDirectoryEntries = {}): FsNode => ({ kind: 'dir', children });
export const file = (content = ''): FsNode => ({ kind: 'file', content });
export const link = (target: string): FsNode => ({ kind: 'symlink', target });
export const repo = (): FsNode => dir({ '.git': dir() });
export const marker = (name: string, description?: string): FsNode =>
  file(['---', 'kind: persona', `name: ${name}`, ...(description ? [`description: ${description}`] : []), '---', 'prompt body'].join('\n'));

export function memFs(tree: FsDirectoryEntries): WorkspaceFs & { calls: { readdir: Array<string>; readFile: Array<string> } } {
  const nodes = new Map<string, FsNode>();
  const add = (path: string, node: FsNode): void => {
    nodes.set(path, node);
    if (node.kind === 'dir') {
      for (const [name, child] of Object.entries(node.children)) {
        add(path === '/' ? `/${name}` : `${path}/${name}`, child);
      }
    }
  };
  for (const [path, node] of Object.entries(tree)) {
    add(path, node);
  }

  const resolve = (p: string, followFinal: boolean): string => {
    const segs = p.split('/').filter(Boolean);
    const out: Array<string> = [];
    let hops = 0;
    while (segs.length > 0) {
      const seg = segs.shift();
      if (seg === undefined) {
        break;
      }
      out.push(seg);
      const cur = `/${out.join('/')}`;
      const node = nodes.get(cur);
      const isFinal = segs.length === 0;
      if (node?.kind === 'symlink' && (followFinal || !isFinal)) {
        if (++hops > 50) {
          throw new Error(`ELOOP: ${p}`);
        }
        const targetSegs = node.target.split('/').filter(Boolean);
        if (node.target.startsWith('/')) {
          out.length = 0;
        } else {
          out.pop();
        }
        segs.unshift(...targetSegs);
      }
    }
    return `/${out.join('/')}`;
  };

  const asDirent = (parentPath: string, name: string, node: FsNode): Dirent => ({
    name,
    parentPath,
    isFile: () => node.kind === 'file',
    isDirectory: () => node.kind === 'dir',
    isSymbolicLink: () => node.kind === 'symlink',
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  });

  const calls = { readdir: new Array<string>(), readFile: new Array<string>() };
  return {
    calls,
    readdir: async (p) => {
      calls.readdir.push(p);
      const node = nodes.get(resolve(p, true));
      if (!node || node.kind !== 'dir') {
        throw new Error(`ENOTDIR: ${p}`);
      }
      return Object.entries(node.children).map(([name, child]) => asDirent(p, name, child));
    },
    lstat: async (p) => {
      const node = nodes.get(resolve(p, false));
      if (!node) {
        throw new Error(`ENOENT: ${p}`);
      }
      return { isDirectory: () => node.kind === 'dir', isSymbolicLink: () => node.kind === 'symlink' };
    },
    realpath: async (p) => {
      const resolved = resolve(p, true);
      if (!nodes.has(resolved)) {
        throw new Error(`ENOENT: ${p}`);
      }
      return resolved;
    },
    readFile: async (p) => {
      calls.readFile.push(p);
      const node = nodes.get(resolve(p, true));
      if (!node || node.kind !== 'file') {
        throw new Error(`ENOENT: ${p}`);
      }
      return node.content;
    },
  };
}
