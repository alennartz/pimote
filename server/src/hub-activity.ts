import { resolve, sep } from 'node:path';
import type { HubActivityPort } from './manager/types.js';

export interface HubActivitySources {
  closeIdlePiConversationsAt: HubActivityPort['closeIdleConversationsAt'];
  closeIdleExternalConversationsAt: HubActivityPort['closeIdleConversationsAt'];
  externalPiWorkingDirectories(): Promise<ReadonlyArray<string>>;
}

/** Whether `child` is `ancestor` itself or lives strictly below it. */
function isWithin(child: string, ancestor: string): boolean {
  return child === ancestor || child.startsWith(ancestor.endsWith(sep) ? ancestor : ancestor + sep);
}

export class HubActivity implements HubActivityPort {
  constructor(private readonly sources: HubActivitySources) {}

  async closeIdleConversationsAt(paths: ReadonlyArray<string>, except?: ReadonlySet<string>): Promise<ReadonlyArray<string>> {
    const sources = await Promise.all([
      this.sources.closeIdlePiConversationsAt(paths, except),
      this.sources.closeIdleExternalConversationsAt(paths, except),
      this.sources.externalPiWorkingDirectories(),
    ]);
    const workingDirectories = sources.flat().map((directory) => resolve(directory));
    const busy: Array<string> = [];
    for (const requested of paths) {
      const base = resolve(requested);
      if (workingDirectories.some((directory) => isWithin(directory, base))) {
        busy.push(requested);
      }
    }
    return busy;
  }
}
