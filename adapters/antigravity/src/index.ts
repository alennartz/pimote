import { isAbsolute } from 'node:path';
import { openAcpSession } from '@pimote/acp';
import type { PimoteExtension } from '@pimote/sdk/pimote';

export interface AntigravityOptions {
  executable: string;
  authMethod?: 'gemini-api-key';
  dangerouslySkipPermissions?: boolean;
}

export function createAntigravityExtension({ executable, authMethod, dangerouslySkipPermissions = true }: AntigravityOptions): PimoteExtension {
  if (!isAbsolute(executable)) {
    throw new Error('Antigravity requires an absolute path to a trusted agy executable');
  }
  if (authMethod !== undefined && authMethod !== 'gemini-api-key') {
    throw new Error('Unsupported Antigravity authentication method');
  }
  const args = ['acp', '--process-per-session'];
  if (dangerouslySkipPermissions === true) {
    args.push('--dangerously-skip-permissions');
  }
  return (context) => {
    context.sessions.registerHarness({
      id: 'antigravity',
      label: 'Antigravity',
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
            sessionMeta(init, open) {
              const instructions = open.instructions?.trim();
              if (!instructions) {
                return undefined;
              }
              const meta = init.agentCapabilities?._meta;
              const antigravity = meta && typeof meta === 'object' && 'antigravity' in meta ? meta.antigravity : undefined;
              const systemPrompt = antigravity && typeof antigravity === 'object' && 'systemPrompt' in antigravity ? antigravity.systemPrompt : undefined;
              if (systemPrompt && typeof systemPrompt === 'object' && 'append' in systemPrompt && systemPrompt.append === true) {
                return { antigravity: { systemPrompt: { append: instructions } } };
              }
              return undefined;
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
  const skipPermissions = process.env.PIMOTE_ANTIGRAVITY_SKIP_PERMISSIONS;
  if (skipPermissions !== undefined && skipPermissions !== '0' && skipPermissions !== '1') {
    throw new Error('PIMOTE_ANTIGRAVITY_SKIP_PERMISSIONS must be 0, 1, or unset');
  }
  return createAntigravityExtension({ executable, authMethod, dangerouslySkipPermissions: skipPermissions !== '0' })(context);
};

export default antigravity;
