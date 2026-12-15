import { expect, it, vi } from 'vitest';
import { nodeWorkspaceFs, scanWorkspaceModel } from './index.js';

vi.mock('node:path', () => import('node:path/win32'));

it('excludes Windows descendants without hiding siblings or other drives', async () => {
  const sibling = String.raw`C:\team-two`;
  const otherDrive = String.raw`D:\team\app`;
  const tree = await scanWorkspaceModel({
    roots: [String.raw`C:\team\app`, String.raw`C:\team\..cache`, sibling, otherDrive, String.raw`E:\app`],
    excludeEntryPaths: new Set([String.raw`C:\team`, 'E:\\']),
    fs: { ...nodeWorkspaceFs, realpath: async (path) => path, readdir: async () => [] },
  });
  expect(tree.roots.map((node) => node.path)).toEqual([sibling, otherDrive]);
});
