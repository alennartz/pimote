import type { ListFoldersResponseData } from '@pimote/shared';

export function listFoldersData(
  folders: ListFoldersResponseData['folders'],
  { roots = [], orderToken = 'tok' }: Partial<Pick<ListFoldersResponseData, 'roots' | 'orderToken'>> = {},
): ListFoldersResponseData {
  return { folders, roots, orderToken, epoch: 0, managerRoot: '/manager', total: folders.length, more: false };
}
