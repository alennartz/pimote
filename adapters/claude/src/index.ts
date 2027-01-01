import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { PimoteExtension } from '@pimote/sdk/pimote';
import { contains, deleteClaudeConversation, openClaudeWorker, renameClaudeConversation } from './connection.js';
import type { ClaudeConfig } from './options.js';

export interface ClaudeOptions extends ClaudeConfig {
  apiKeyFile?: string;
  home?: string;
}

async function readKey(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || (stat.mode & 0o077) !== 0 || (stat.uid !== process.getuid?.() && stat.uid !== 0)) {
      throw new Error('Claude Agent requires a private API key file without hard links, owned by the service user or root (mode 0600 or 0400).');
    }
    const key = (await file.readFile('utf8')).trim();
    if (!/^sk-ant-api[\w-]+$/.test(key)) {
      throw new Error('Claude Agent requires an Anthropic Console API key, not a login token.');
    }
    return key;
  } finally {
    await file.close();
  }
}

export function createClaudeExtension({ apiKeyFile, home, model, maxBudgetUsd }: ClaudeOptions = {}): PimoteExtension {
  const state = home ?? join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'pimote', 'claude');
  if ((apiKeyFile !== undefined && !isAbsolute(apiKeyFile)) || !isAbsolute(state)) {
    throw new Error('Claude Agent key and state paths must be absolute.');
  }
  if (model !== undefined && !/^[\w.[\]:-]{1,160}$/.test(model)) {
    throw new Error('Invalid Claude Agent model ID.');
  }
  if (maxBudgetUsd !== undefined && (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0)) {
    throw new Error('PIMOTE_CLAUDE_MAX_BUDGET_USD must be a positive number.');
  }
  return (context) => {
    if (!context.conversations?.registerHarness) {
      throw new Error('This Pimote build does not support external harnesses.');
    }
    context.conversations.registerHarness({
      id: 'claude',
      label: 'Claude Agent',
      icon: 'claude',
      supportsDefaultModel: true,
      async open(options) {
        options.signal.throwIfAborted();
        const cwd = await realpath(options.cwd);
        if (apiKeyFile !== undefined && contains(cwd, await realpath(apiKeyFile))) {
          throw new Error('Keep the Claude Agent API key outside the workspace.');
        }
        const apiKey = apiKeyFile === undefined ? undefined : await readKey(apiKeyFile);
        return openClaudeWorker({ ...options, cwd }, { home: state, apiKey, model, maxBudgetUsd });
      },
      async deleteConversation({ cwd: rawCwd, externalId }) {
        const cwd = await realpath(rawCwd);
        const apiKey = apiKeyFile === undefined ? undefined : await readKey(apiKeyFile);
        await deleteClaudeConversation({ cwd, externalId }, { home: state, apiKey });
      },
      async renameConversation({ cwd: rawCwd, externalId, title }) {
        const cwd = await realpath(rawCwd);
        const apiKey = apiKeyFile === undefined ? undefined : await readKey(apiKeyFile);
        await renameClaudeConversation({ cwd, externalId, title }, { home: state, apiKey });
      },
    });
  };
}

const extension: PimoteExtension = (context) => {
  const apiKeyFile = process.env.PIMOTE_CLAUDE_API_KEY_FILE;
  const budget = process.env.PIMOTE_CLAUDE_MAX_BUDGET_USD;
  return createClaudeExtension({
    apiKeyFile,
    model: process.env.PIMOTE_CLAUDE_MODEL || undefined,
    maxBudgetUsd: budget ? Number(budget) : undefined,
  })(context);
};

export default extension;
