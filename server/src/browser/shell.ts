import { createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentSessionServices, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { browserCapability, browserEnv, browserNamespace, browserSessionName } from './runtime.js';

/** Keep the SDK shell and session environment. An extension-provided shell may
 * execute on another machine, so never replace it with local Bash. */
export async function browserShell(services: AgentSessionServices, rootId: string, path: ReadonlyArray<string>): Promise<ToolDefinition | undefined> {
  const { cwd, settingsManager, resourceLoader } = services;
  if (resourceLoader.getExtensions().extensions.some((entry) => entry.tools.has('bash')) || (await browserCapability()).status !== 'available') {
    return undefined;
  }
  const name = browserSessionName(path);
  const namespace = browserNamespace(rootId);
  const bash = createBashToolDefinition(cwd, {
    shellPath: settingsManager.getShellPath(),
    commandPrefix: settingsManager.getShellCommandPrefix(),
    spawnHook: (context) => ({ ...context, env: { ...browserEnv(namespace, context.env), AGENT_BROWSER_SESSION: name } }),
  });
  return {
    ...bash,
    renderCall: undefined,
    renderResult: undefined,
    promptGuidelines: [
      ...(bash.promptGuidelines ?? []),
      `Pimote already sets AGENT_BROWSER_SESSION=${name} for you. Use agent-browser without --session instead of generating a worktree session. Use --session only to deliberately share a teammate's browser or launch an additional browser. Keep AGENT_BROWSER_NAMESPACE unchanged.`,
      'When using agent-browser through bash, the user can watch and interact concurrently in Pimote and send annotated feedback.',
      'After addressing browser feedback, verify the change in the shared browser using agent-browser through bash; prefer hot reload and refresh the relevant tab only when safe to preserve user state.',
    ],
  };
}
