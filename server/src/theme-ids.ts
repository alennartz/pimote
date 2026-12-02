export const DEFAULT_THEME_ID = 'pimote/dark';

export const LEGACY_BUILTIN_THEME_IDS = {
  'dracula/dracula': 'pimote/dracula',
  'tokyo-night/tokyo-night': 'pimote/tokyo-night',
  'nord/nord': 'pimote/nord',
  'gruvbox/dark': 'pimote/gruvbox-dark',
  'solarized/light': 'pimote/solarized-light',
  'catppuccin/mocha': 'pimote/catppuccin-mocha',
  'catppuccin/latte': 'pimote/catppuccin-latte',
} as const;

export const BUILTIN_THEME_IDS = ['pimote/light', 'pimote/dark', 'pimote/everforest-medium-dark', ...Object.values(LEGACY_BUILTIN_THEME_IDS)] as const;

export function normalizeBuiltinThemeId(id: string): string {
  return Object.entries(LEGACY_BUILTIN_THEME_IDS).find(([legacyId]) => legacyId === id)?.[1] ?? id;
}
