import { userIdentity } from '#lib/stores/user-identity.svelte.js';

export function openUsersLabel(users: Array<string> = []): string {
  const me = userIdentity.connectionName;
  return [...(users.includes(me) ? ['You'] : []), ...users.filter((user) => user !== me)].join(', ');
}
