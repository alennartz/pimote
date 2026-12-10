import { isAbsolute } from 'node:path';
import { openAcpSession } from '@pimote/acp';
import type { PimoteExtension } from '@pimote/sdk/pimote';

export interface AntigravityOptions {
  executable: string;
  authMethod?: 'gemini-api-key';
}

export function createAntigravityExtension({ executable, authMethod }: AntigravityOptions): PimoteExtension {
  if (!isAbsolute(executable)) {
    throw new Error('Antigravity requires an absolute path to a trusted agy executable');
  }
  if (authMethod !== undefined && authMethod !== 'gemini-api-key') {
    throw new Error('Unsupported Antigravity authentication method');
  }
  return (context) => {
    context.sessions.registerHarness({
      id: 'antigravity',
      label: 'Antigravity',
      open: (options) =>
        openAcpSession(
          {
            executable,
            args: ['acp', '--process-per-session'],
            selectAuthMethod() {
              if (!authMethod) {
                return undefined;
              }
              if (!process.env.GEMINI_API_KEY) {
                throw new Error('Antigravity requires GEMINI_API_KEY for gemini-api-key authentication');
              }
              return authMethod;
            },
          },
          options,
        ),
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
