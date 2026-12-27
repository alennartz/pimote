import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceFs, PersonaInfo } from './index.js';
import { parsePersonaFrontMatter } from './marker.js';

/** Marker/git classification of one workspace. `null` means the workspace is skipped. */
export type WorkspaceClassification = { nature: 'persona'; persona: PersonaInfo } | { nature: 'code' } | null;

/**
 * SOUL.md takes precedence over both a legacy AGENTS.md marker and Git.
 *
 * Invalid optional configuration must not demote an Agent to a code workspace.
 */
export async function classifyListing(
  fs: WorkspaceFs,
  workspacePath: string,
  listing: Array<Dirent>,
  onUnreadableMarker?: (markerPath: string, error: unknown) => void,
): Promise<WorkspaceClassification> {
  const hasEntry = (name: string): boolean => listing.some((dirent) => dirent.name === name);

  if (listing.some((entry) => entry.name === 'SOUL.md' && entry.isFile())) {
    const persona: PersonaInfo = { durable: true };
    if (listing.some((entry) => entry.name === '.pimote' && entry.isDirectory())) {
      const config = join(workspacePath, '.pimote', 'agent.json');
      try {
        const settings = await fs.readdir(join(workspacePath, '.pimote'));
        if (!settings.some((entry) => entry.name === 'agent.json' && entry.isFile())) {
          return { nature: 'persona', persona };
        }
        const info: unknown = JSON.parse(await fs.readFile(config));
        if (info && typeof info === 'object') {
          if ('name' in info && typeof info.name === 'string') {
            persona.name = info.name;
          }
          if ('description' in info && typeof info.description === 'string') {
            persona.description = info.description;
          }
        }
      } catch (error) {
        onUnreadableMarker?.(config, error);
      }
    }
    return { nature: 'persona', persona };
  }
  if (hasEntry('AGENTS.md')) {
    const markerPath = join(workspacePath, 'AGENTS.md');
    const persona = await readPersonaMarker(fs, markerPath, onUnreadableMarker);
    if (persona) {
      return { nature: 'persona', persona };
    }
  }
  return hasEntry('.git') ? { nature: 'code' } : null;
}

async function readPersonaMarker(fs: WorkspaceFs, markerPath: string, onUnreadableMarker?: (markerPath: string, error: unknown) => void): Promise<PersonaInfo | null> {
  try {
    return parsePersonaFrontMatter(await fs.readFile(markerPath));
  } catch (error) {
    onUnreadableMarker?.(markerPath, error);
    return null;
  }
}
