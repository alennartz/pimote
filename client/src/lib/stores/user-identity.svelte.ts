// UserIdentityStore — the name this device sends as its connection identity.
//
// The displayed profile name updates when Settings saves the device identity.

import { getUser, setUser } from './persistence.js';

/** Server-side fallback profile name, not a name the user chose. */
const DEFAULT_USER_NAME = 'default';

export class UserIdentityStore {
  /** Null until this device stores a name of its own. */
  name = $state<string | null>(getUser());

  get connectionName(): string {
    return this.name?.trim().slice(0, 64) || DEFAULT_USER_NAME;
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
