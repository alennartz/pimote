export const DEFAULT_USER_NAME = 'user';

export function resolveUserName(raw: string | null | undefined): string {
  return raw?.trim().slice(0, 64) || DEFAULT_USER_NAME;
}
