import { hostConfig, hostUser } from './lib/host/bootstrap.js';
import { bootstrapCachedTheme } from './lib/theme-bootstrap.js';

if (typeof window !== 'undefined' && typeof document !== 'undefined' && hostConfig !== 'incompatible') {
  try {
    const storage = window.localStorage;
    if (hostUser && storage.getItem('pimote:user') !== hostUser) {
      storage.removeItem('pimote:activeSessions');
      storage.setItem('pimote:user', hostUser);
    }
    const user = hostUser || storage.getItem('pimote:user')?.trim() || 'default';
    bootstrapCachedTheme(user, storage, {
      root: document.documentElement,
      themeColorMeta: document.querySelector<HTMLMetaElement>('meta[name="theme-color"]'),
    });
  } catch {
    // Browser storage is optional. The CSS fallback remains active.
  }
}
