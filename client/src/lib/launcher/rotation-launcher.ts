export type LauncherMode = 'global' | 'pick' | 'primary' | 'task';
export type RotationLaunch = { view: LauncherMode } | { view: 'create'; primary: string; stack?: string };

const listeners = new Set<(target: RotationLaunch) => void>();

export function openRotationLauncher(): void {
  launchWorkspace({ view: 'pick' });
}

export function launchWorkspace(target: RotationLaunch): void {
  for (const open of listeners) {
    open(target);
  }
}

export function onRotationLauncherRequest(open: (target: RotationLaunch) => void): () => void {
  listeners.add(open);
  return () => listeners.delete(open);
}
