import type { ListWorkspacesResponseData } from '@pimote/shared';

export function listWorkspacesData(
  workspaces: ListWorkspacesResponseData['workspaces'],
  { roots = [], orderToken = 'tok' }: Partial<Pick<ListWorkspacesResponseData, 'roots' | 'orderToken'>> = {},
): ListWorkspacesResponseData {
  return { workspaces, roots, orderToken, epoch: 0, managerRoot: '/manager', total: workspaces.length, more: false };
}
