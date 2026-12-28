import type { MobileSessionHistory } from './lib/mobile-session-navigation.js';

// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    interface PageState {
      mobileSessionHistory?: MobileSessionHistory;
      phoneWorkspaces?: boolean;
      mobileSettings?: 'list' | 'detail';
      changeHistoryReturn?: boolean;
    }
    // interface Platform {}
  }
}

export {};
