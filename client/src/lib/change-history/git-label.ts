import type { GitScope } from '@pimote/shared';

export function gitLabel(branch: string | null | undefined, scope: GitScope | null | undefined): string | null {
  if (branch) {
    return branch;
  }
  if (scope === 'detached') {
    return 'Detached HEAD';
  }
  if (scope === 'hub') {
    return 'Git branch info';
  }
  return null;
}
