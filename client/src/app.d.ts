import type { MobileConversationHistory } from './lib/mobile-conversation-navigation.js';

// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    interface PageState {
      mobileConversationHistory?: MobileConversationHistory;
      phoneWorkspaces?: boolean;
      mobileSettings?: 'list' | 'detail';
      agentSettings?: boolean;
      changeHistoryReturn?: boolean;
    }
    // interface Platform {}
  }
}

export {};
