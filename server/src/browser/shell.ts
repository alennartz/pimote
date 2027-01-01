import { createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentSessionServices, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { browserCapability, browserEnv, browserNamespace, browserSessionName } from './runtime.js';

export const AGENT_BROWSER_SECTION = `Pimote sets the AGENT_BROWSER_SESSION environment variable to a distinct browser name for each agent. This is the default for --session. Run agent-browser without --session rather than generating a worktree session name.
The root and its subagents share a browser namespace. Use agent-browser session list to see open browsers. To share a browser deliberately, pass its name with --session.
The user can watch and interact with your browser and send annotated feedback. After addressing feedback, verify the change in the same browser. Prefer hot reload and refresh only when safe to preserve user state.`;

/** Keep the SDK shell and conversation environment. An extension-provided shell may
 * execute on another machine, so never replace it with local Bash. */
export async function browserShell(
  services: AgentSessionServices,
  rootId: string,
  path: ReadonlyArray<string>,
  sections: Record<string, string> = {},
): Promise<ToolDefinition | undefined> {
  const { cwd, settingsManager, resourceLoader } = services;
  if (resourceLoader.getExtensions().extensions.some((entry) => entry.tools.has('bash')) || (await browserCapability()).status !== 'available') {
    return undefined;
  }
  sections['agent-browser'] = AGENT_BROWSER_SECTION;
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
  };
}
