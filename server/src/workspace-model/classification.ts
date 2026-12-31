import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import type { AgentInfo, WorkspaceFs } from './index.js';

export type WorkspaceClassification = { nature: 'agent'; agent: AgentInfo } | { nature: 'code'; agent?: never };

/** Only a regular SOUL.md identifies an Agent, even in a Git checkout. */
export async function classifyListing(
  fs: WorkspaceFs,
  workspacePath: string,
  listing: Array<Dirent>,
  onUnreadableConfig?: (configPath: string, error: unknown) => void,
): Promise<WorkspaceClassification | null> {
  if (!listing.some((entry) => entry.name === 'SOUL.md' && entry.isFile())) {
    return listing.some((entry) => entry.name === '.git') ? { nature: 'code' } : null;
  }

  const agent: AgentInfo = {};
  if (listing.some((entry) => entry.name === '.pimote' && entry.isDirectory())) {
    const settings = join(workspacePath, '.pimote');
    const config = join(settings, 'agent.json');
    try {
      if ((await fs.readdir(settings)).some((entry) => entry.name === 'agent.json' && entry.isFile())) {
        const info: unknown = JSON.parse(await fs.readFile(config));
        if (info && typeof info === 'object') {
          if ('name' in info && typeof info.name === 'string') {
            agent.name = info.name;
          }
          if ('description' in info && typeof info.description === 'string') {
            agent.description = info.description;
          }
        }
      }
    } catch (error) {
      onUnreadableConfig?.(config, error);
    }
  }
  return { nature: 'agent', agent };
}
