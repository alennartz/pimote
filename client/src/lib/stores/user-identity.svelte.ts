// UserIdentityStore — the name this device sends as its connection identity.
//
// The displayed profile name updates when Settings saves the device identity.

import { DEFAULT_USER_NAME, resolveUserName } from '@pimote/shared';
import { getUser, setUser } from './persistence.js';

export class UserIdentityStore {
  /** Null until this device stores a name of its own. */
  name = $state<string | null>(getUser());

  get connectionName(): string {
    return resolveUserName(this.name);
  }

  /** The name used for legacy user rows, or null when unnamed. */
  get label(): string | null {
    const name = this.connectionName;
    if (name === DEFAULT_USER_NAME) {
      return null;
    }
    return name;
  }

  /** Store a name for this device and the next connection. */
  setName(value: string): void {
    setUser(value);
    this.name = getUser();
  }
}

export const userIdentity = new UserIdentityStore();
