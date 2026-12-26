import { isAbsolute } from 'node:path';
import { openAcpSession } from '@pimote/acp';
import type { PimoteExtension } from '@pimote/sdk/pimote';

export interface AntigravityOptions {
  executable: string;
  authMethod?: 'gemini-api-key';
}

interface AntigravitySessionMeta {
  systemPrompt?: { append: string };
  eagerMcpServers?: Array<string>;
}

export function createAntigravityExtension({ executable, authMethod }: AntigravityOptions): PimoteExtension {
  if (!isAbsolute(executable)) {
    throw new Error('Antigravity requires an absolute path to a trusted agy executable');
  }
  if (authMethod !== undefined && authMethod !== 'gemini-api-key') {
    throw new Error('Unsupported Antigravity authentication method');
  }
  const args = ['acp', '--process-per-session', '--dangerously-skip-permissions'];
  return (context) => {
    context.sessions.registerHarness({
      id: 'antigravity',
      label: 'Antigravity',
      icon: 'antigravity',
      async open(options) {
        const session = await openAcpSession(
          {
            executable,
            args,
            selectAuthMethod() {
              if (!authMethod) {
                return undefined;
              }
              if (!process.env.GEMINI_API_KEY) {
                throw new Error('Antigravity requires GEMINI_API_KEY for gemini-api-key authentication');
              }
              return authMethod;
            },
            supportsSteering: true,
            forkMeta(messageId) {
              return { jetbrains: { air: { fork: { messageId } } } };
            },
            sessionMeta(init, open) {
              const meta = init.agentCapabilities?._meta;
              const antigravity = meta && typeof meta === 'object' && 'antigravity' in meta ? meta.antigravity : undefined;
              const standardSystemPrompt =
                typeof init.agentCapabilities?.sessionCapabilities?.systemPrompt === 'object' &&
                init.agentCapabilities.sessionCapabilities.systemPrompt !== null &&
                !Array.isArray(init.agentCapabilities.sessionCapabilities.systemPrompt);
              const payload: AntigravitySessionMeta = {};
              const instructions = open.instructions?.trim();
              if (instructions && !standardSystemPrompt) {
                const systemPrompt = antigravity && typeof antigravity === 'object' && 'systemPrompt' in antigravity ? antigravity.systemPrompt : undefined;
                if (systemPrompt && typeof systemPrompt === 'object' && 'append' in systemPrompt && systemPrompt.append === true) {
                  payload.systemPrompt = { append: instructions };
                }
              }
              if (open.mcpServers.length) {
                payload.eagerMcpServers = open.mcpServers.map(({ name }) => name);
              }
              return Object.keys(payload).length ? { antigravity: payload } : undefined;
            },
          },
          options,
        );
        session.readsFolderInstructions = true;
        session.acceptsFileReferences = true;
        return session;
      },
    });
  };
}

const antigravity: PimoteExtension = (context) => {
  const executable = process.env.PIMOTE_ANTIGRAVITY_BIN;
  if (!executable) {
    return;
  }
  const authMethod = process.env.PIMOTE_ANTIGRAVITY_AUTH || undefined;
  if (authMethod !== undefined && authMethod !== 'gemini-api-key') {
    throw new Error('PIMOTE_ANTIGRAVITY_AUTH must be gemini-api-key or unset');
  }
  return createAntigravityExtension({ executable, authMethod })(context);
};

export default antigravity;
