import { openNewSession } from './session-registry.svelte.js';
import { serverCapabilities } from './server-capabilities.svelte.js';

export const newSessionDialog = $state({ workspacePath: '' });

export async function startSessionInWorkspace(workspacePath: string) {
  if (serverCapabilities.harnesses.length > 1) {
    newSessionDialog.workspacePath = workspacePath;
    return;
  }
  return openNewSession(workspacePath);
}
