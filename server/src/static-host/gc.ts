/**
 * Boot-time garbage collection of the per-conversation static-host persistence dir.
 *
 * The common conversation JSON store owns the filesystem sweep; this feature keeps
 * the historical `gcStaticHostStore` name as its public adapter contract.
 */
export { gcConversationJsonStore as gcStaticHostStore } from '../conversation-json-store.js';
