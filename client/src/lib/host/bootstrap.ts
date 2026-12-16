// Also bundled into the blocking theme script. No Svelte stores may be read here.
interface AndroidPort {
  postMessage(message: string): void;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
}

declare global {
  interface Window {
    __pimoteHost?: unknown;
    PimoteAndroid?: AndroidPort;
  }
}

export interface HostConfig {
  user: string;
  port: AndroidPort;
  capabilities: ReadonlySet<string>;
}

/** Absence means browser. A partial injection or version mismatch must not
 * silently fall back to another profile, browser voice or Web Push. */
function readHost(): HostConfig | 'incompatible' | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const { __pimoteHost: value, PimoteAndroid: port } = window;
  if (value === undefined && port === undefined) {
    return null;
  }
  if (
    window.top !== window ||
    typeof port?.postMessage !== 'function' ||
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('user' in value) ||
    typeof value.user !== 'string' ||
    !value.user.trim() ||
    !('capabilities' in value) ||
    !Array.isArray(value.capabilities) ||
    !value.capabilities.every((item): item is string => typeof item === 'string')
  ) {
    return 'incompatible';
  }
  return { user: value.user.trim().slice(0, 64), port, capabilities: new Set(value.capabilities) };
}

export const hostConfig = readHost();
export const hostUser = hostConfig && hostConfig !== 'incompatible' ? hostConfig.user : null;
