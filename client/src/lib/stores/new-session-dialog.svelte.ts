import { openNewSession } from './session-registry.svelte.js';
import { serverCapabilities } from './server-capabilities.svelte.js';

export const newSessionDialog = $state({ folderPath: '' });

export async function startSessionInFolder(folderPath: string) {
  if (serverCapabilities.harnesses.length) {
    newSessionDialog.folderPath = folderPath;
    return;
  }
  return openNewSession(folderPath);
}
