import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceFs, PersonaInfo } from './index.js';
import { parsePersonaFrontMatter } from './marker.js';

/** Marker/git classification of one workspace. `null` means the workspace is skipped. */
export type WorkspaceClassification = { nature: 'persona'; persona: PersonaInfo } | { nature: 'code' } | null;

/**
 * Classify one workspace from its directory listing: an AGENTS.md front-matter
 * marker wins over a .git entry; neither yields null (skipped).
 *
 * Shared by discovery and the classifyWorkspace fallback. An unreadable marker
 * behaves as absent; `onUnreadableMarker` lets the scanner surface that as a
 * warning while the fallback stays silent.
 */
export async function classifyListing(
  fs: WorkspaceFs,
  workspacePath: string,
  listing: Array<Dirent>,
  onUnreadableMarker?: (markerPath: string, error: unknown) => void,
): Promise<WorkspaceClassification> {
  const hasEntry = (name: string): boolean => listing.some((dirent) => dirent.name === name);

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
