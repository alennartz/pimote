import { ANSI_COLOR_NAMES, EDITOR_SURFACE_ROLES, SYNTAX_SCOPES, UI_COLOR_TOKENS, editorPropertyName } from '@pimote/shared';
import type { ResolvedTheme } from '@pimote/shared';
import { DEFAULT_USER_NAME, resolveUserName } from '../../../shared/dist/user-identity.js';
import type { ThemeApplicationTarget } from './theme-application.js';
import { applyResolvedTheme } from './theme-application.js';

/** Options for the same-origin static-report theme bridge. */
export interface ThemeBridgeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ThemeBridgeOptions {
  user: string;
  storage: ThemeBridgeStorage;
  target: ThemeApplicationTarget;
  /** Event source used for cross-tab storage updates. */
  eventSource?: Window;
}

const UI_KEYS = UI_COLOR_TOKENS;
const SURFACE_KEYS = EDITOR_SURFACE_ROLES;
const SYNTAX_KEYS = SYNTAX_SCOPES;
const TERMINAL_KEYS = ANSI_COLOR_NAMES;

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ThemeCandidate {
  id?: unknown;
  name?: unknown;
  source?: unknown;
  colorScheme?: unknown;
  ui?: unknown;
  editor?: unknown;
}

interface ThemeEditorCandidate {
  surface?: unknown;
  syntax?: unknown;
  terminal?: unknown;
}

function isThemeCandidate(value: unknown): value is ThemeCandidate {
  return isObject(value);
}

function isThemeEditorCandidate(value: unknown): value is ThemeEditorCandidate {
  return isObject(value);
}

type ThemeSlotKey = (typeof UI_KEYS)[number] | (typeof SURFACE_KEYS)[number] | (typeof SYNTAX_KEYS)[number] | (typeof TERMINAL_KEYS)[number];
type ThemeSlotCandidate = { readonly [K in ThemeSlotKey]?: string };

function isThemeSlotCandidate(value: unknown): value is ThemeSlotCandidate {
  return isObject(value);
}

function hasNonEmptyStringProperty(value: ThemeSlotCandidate, key: ThemeSlotKey): boolean {
  if (!Object.hasOwn(value, key)) {
    return false;
  }
  const entry = value[key];
  return typeof entry === 'string' && entry.length > 0;
}

function completeMap<T extends object>(value: unknown, keys: ReadonlyArray<ThemeSlotKey>): value is T {
  return isThemeSlotCandidate(value) && keys.every((key) => hasNonEmptyStringProperty(value, key));
}

function normalizeCachedTheme(value: unknown): ResolvedTheme | null {
  if (!isThemeCandidate(value)) {
    return null;
  }
  const candidate = value;
  if (typeof candidate.id !== 'string' || !candidate.id || typeof candidate.name !== 'string' || !candidate.name) {
    return null;
  }
  if (candidate.source !== 'builtin' && candidate.source !== 'extension' && candidate.source !== 'user') {
    return null;
  }
  if (candidate.colorScheme !== 'light' && candidate.colorScheme !== 'dark') {
    return null;
  }
  if (!isThemeEditorCandidate(candidate.editor)) {
    return null;
  }
  const editor = candidate.editor;
  if (!completeMap<ResolvedTheme['ui']>(candidate.ui, UI_KEYS)) {
    return null;
  }
  if (
    !completeMap<ResolvedTheme['editor']['surface']>(editor.surface, SURFACE_KEYS) ||
    !completeMap<ResolvedTheme['editor']['syntax']>(editor.syntax, SYNTAX_KEYS) ||
    !completeMap<ResolvedTheme['editor']['terminal']>(editor.terminal, TERMINAL_KEYS)
  ) {
    return null;
  }
  return {
    id: candidate.id,
    name: candidate.name,
    source: candidate.source,
    colorScheme: candidate.colorScheme,
    ui: candidate.ui,
    editor: {
      surface: editor.surface,
      syntax: editor.syntax,
      terminal: editor.terminal,
    },
  };
}

/** Check a server-shaped theme without changing its wire representation. */
export function isResolvedTheme(value: unknown): value is ResolvedTheme {
  return normalizeCachedTheme(value) !== null;
}

let cachedProperties: ReadonlyArray<string> | null = null;

function getCacheProperties(): ReadonlyArray<string> {
  if (!cachedProperties) {
    cachedProperties = [
      ...UI_KEYS.map((key) => `--pimote-ui-${key}`),
      ...SURFACE_KEYS.map((key) => `--pimote-editor-${key}`),
      ...SYNTAX_KEYS.map((scope) => editorPropertyName(scope)),
      ...TERMINAL_KEYS.map((key) => `--pimote-terminal-${key}`),
    ];
  }
  return cachedProperties;
}

interface CapturedFallback {
  styles: ReadonlyArray<readonly [string, string, string]>;
  dark: boolean;
  colorScheme: string;
  themeColor: string | null;
}

function captureFallback(target: ThemeApplicationTarget): CapturedFallback {
  const styles = getCacheProperties().map((property) => [property, target.root.style.getPropertyValue(property), target.root.style.getPropertyPriority(property)] as const);
  const meta = target.themeColorMeta ?? target.root.ownerDocument?.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  return {
    styles,
    dark: target.root.classList.contains('dark'),
    colorScheme: target.root.style.getPropertyValue('color-scheme'),
    themeColor: meta?.getAttribute('content') ?? null,
  };
}

function restoreFallback(target: ThemeApplicationTarget, fallback: CapturedFallback): void {
  for (const [property, value, priority] of fallback.styles) {
    if (value) {
      target.root.style.setProperty(property, value, priority);
    } else {
      target.root.style.removeProperty(property);
    }
  }
  target.root.classList.toggle('dark', fallback.dark);
  if (fallback.colorScheme) {
    target.root.style.setProperty('color-scheme', fallback.colorScheme);
  } else {
    target.root.style.removeProperty('color-scheme');
  }
  const meta = target.themeColorMeta ?? target.root.ownerDocument?.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    if (fallback.themeColor === null) {
      meta.removeAttribute('content');
    } else {
      meta.setAttribute('content', fallback.themeColor);
    }
  }
}

/** Read one valid, complete cached theme without allowing storage failures out. */
export function readCachedTheme(user: string, storage: ThemeBridgeStorage): ResolvedTheme | null {
  try {
    const raw = storage.getItem(themeCacheKey(user));
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return normalizeCachedTheme(parsed);
  } catch {
    return null;
  }
}

/** Public lifecycle for reports that opt into the shared PWA palette. */
export class ThemeBridge {
  private listening = false;
  private readonly fallback: CapturedFallback;
  private readonly onStorage = (event: StorageEvent): void => {
    if (event.key !== themeCacheKey(this.options.user)) {
      return;
    }
    this.apply(event.newValue ? parseTheme(event.newValue) : null);
  };

  constructor(private readonly options: ThemeBridgeOptions) {
    this.fallback = captureFallback(options.target);
  }

  /** Read and apply the user-scoped cached resolved theme, if present. */
  start(): ResolvedTheme | null {
    const theme = readCachedTheme(this.options.user, this.options.storage);
    this.apply(theme);
    if (!this.listening && this.options.eventSource) {
      this.options.eventSource.addEventListener('storage', this.onStorage);
      this.listening = true;
    }
    return theme;
  }

  /** Stop listening for cross-tab cache updates. */
  stop(): void {
    if (!this.listening || !this.options.eventSource) {
      return;
    }
    this.options.eventSource.removeEventListener('storage', this.onStorage);
    this.listening = false;
  }

  /** Apply one cache update received from another tab. */
  apply(theme: ResolvedTheme | null): void {
    if (theme) {
      applyResolvedTheme(theme, this.options.target);
    } else {
      restoreFallback(this.options.target, this.fallback);
    }
  }
}

function parseTheme(raw: string): ResolvedTheme | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return normalizeCachedTheme(parsed);
  } catch {
    return null;
  }
}

/** Start the browser entry point used by static reports. Returns a cleanup function. */
export function startReportThemeBridge(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }
  let storage: Storage;
  try {
    storage = window.localStorage;
  } catch {
    return () => {};
  }
  const root = document.documentElement;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  let user = readUser(storage);
  let bridge = new ThemeBridge({ user, storage, target: { root, themeColorMeta: meta }, eventSource: window });
  bridge.start();
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== 'pimote:user') {
      return;
    }
    const nextUser = resolveUserName(event.newValue);
    if (nextUser === user) {
      return;
    }
    bridge.stop();
    bridge.apply(null);
    user = nextUser;
    bridge = new ThemeBridge({ user, storage, target: { root, themeColorMeta: meta }, eventSource: window });
    bridge.start();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    bridge.stop();
    window.removeEventListener('storage', onStorage);
  };
}

export function readUser(storage: Pick<Storage, 'getItem'>): string {
  try {
    return resolveUserName(storage.getItem('pimote:user'));
  } catch {
    return DEFAULT_USER_NAME;
  }
}

/** Stable cache key shared by the PWA and static reports. */
export function themeCacheKey(user: string): string {
  return `pimote:theme:${encodeURIComponent(resolveUserName(user))}`;
}
