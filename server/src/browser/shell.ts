import { createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentSessionServices, CreateAgentSessionFromServicesOptions } from '@earendil-works/pi-coding-agent';
import { browserCapability, browserEnv, browserNamespace } from './runtime.js';

/** Keep the SDK shell and session environment. An extension-provided shell may
 * execute on another machine, so never replace it with local Bash. */
export async function browserShell(services: AgentSessionServices): Promise<CreateAgentSessionFromServicesOptions['customTools']> {
  const { cwd, settingsManager, resourceLoader } = services;
  if (resourceLoader.getExtensions().extensions.some((entry) => entry.tools.has('bash')) || (await browserCapability()).status !== 'available') {
    return undefined;
  }
  const bash = createBashToolDefinition(cwd, {
    shellPath: settingsManager.getShellPath(),
    commandPrefix: settingsManager.getShellCommandPrefix(),
    spawnHook: (context) => {
      const id = context.env.PI_SESSION_ID;
      return id ? { ...context, env: browserEnv(browserNamespace(id), context.env) } : context;
    },
  });
  return [
    {
      ...bash,
      renderCall: undefined,
      renderResult: undefined,
      promptGuidelines: [
        ...(bash.promptGuidelines ?? []),
        'When using agent-browser through bash, the user can watch and interact concurrently in Pimote and send annotated feedback.',
        'After addressing browser feedback, verify the change in the shared browser using agent-browser through bash; prefer hot reload and refresh the relevant tab only when safe to preserve user state.',
      ],
    },
  ];
}
