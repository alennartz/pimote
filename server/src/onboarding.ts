import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OnboardingStatusResponseData } from '../../shared/dist/index.js';
import { PIMOTE_STATE_DIR } from './paths.js';
import type { PimoteSessionManager } from './session-manager.js';

const pendingPath = join(PIMOTE_STATE_DIR, 'onboarding.pending');

export async function beginDesktopOnboarding(): Promise<void> {
  await mkdir(PIMOTE_STATE_DIR, { recursive: true });
  await writeFile(pendingPath, '');
}

export class DesktopOnboarding {
  constructor(private readonly sessions: Pick<PimoteSessionManager, 'getManagerModelStatus' | 'getModelRuntime'>) {}

  async status(): Promise<OnboardingStatusResponseData> {
    if (!existsSync(pendingPath)) {
      return { pending: false, managerReady: this.sessions.getModelRuntime().getAvailableSnapshot().length > 0 };
    }
    try {
      const availability = await this.sessions.getManagerModelStatus();
      return { pending: existsSync(pendingPath), ...availability };
    } catch {
      // Provider diagnostics may contain private configuration.
      return { pending: existsSync(pendingPath), managerReady: false };
    }
  }

  async dismiss(): Promise<void> {
    await rm(pendingPath, { force: true });
  }
}
