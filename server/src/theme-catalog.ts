import { stat } from 'node:fs/promises';
import Color from 'colorjs.io';
import type { ResolvedTheme, ThemeCatalogSnapshot, ThemeColorValue, ThemeDefinition, ThemeDiagnostic, ThemeSourceKind } from '../../shared/dist/index.js';
import {
  ANSI_COLOR_NAMES,
  EDITOR_SURFACE_ROLES,
  LEGACY_SYNTAX_ROLE_SCOPES,
  SYNTAX_SCOPES,
  UI_COLOR_TOKENS,
  qualifyTokenStatements,
  resolveTokenValues,
} from '../../shared/dist/index.js';
import { builtinThemeDefinitions } from './builtin-themes.js';
import { BUILTIN_THEME_IDS, normalizeBuiltinThemeId } from './theme-ids.js';

/** File stat metadata used to cache parsed extension theme files. */
export interface ThemeFileStat {
  mtimeMs: number;
  size: number;
}

/** Read boundary used by the catalog for extension and user JSON files. */
export interface ThemeCatalogReader {
  read(path: string): Promise<string>;
  /** Optional stat hook for caching parsed extension files by `(path, mtimeMs, size)`. */
  stat?(path: string): Promise<ThemeFileStat | undefined>;
  /** Subscribe to changes at the user catalog path. */
  watch?(path: string, onChange: () => void): () => void;
}

/** Inputs owned by the host that builds one server theme catalog. */
export interface ThemeCatalogOptions {
  /** Built-ins in their fixed source order. */
  builtinThemes: ReadonlyArray<ThemeDefinition>;
  /** Extension registrations in deterministic host discovery order. */
  extensionFiles: ReadonlyArray<string>;
  /** Host-level user catalog path. */
  userFile: string;
  /** Native default theme ID. */
  defaultThemeId: string;
  /** File reader seam; watching is supplied by the host lifecycle. */
  reader: ThemeCatalogReader;
}

export type ThemeCatalogListener = (snapshot: ThemeCatalogSnapshot) => void;

type SourceEntry = { definition: ThemeDefinition; source: ThemeSourceKind; path: string };
type Candidate = SourceEntry & { index: number };
type ThemeJsonValue = null | boolean | number | string | Array<ThemeJsonValue> | ThemeJsonObject;

interface ThemeJsonObject {
  [key: string]: ThemeJsonValue;
}

interface ThemeValueMap {
  [token: string]: string;
}

interface ThemeDefinitionValidation {
  definition?: ThemeDefinition;
  message?: string;
}

interface ParsedRoleMap<K extends string> {
  values?: Partial<Record<K, ThemeColorValue>>;
  message?: string;
}

interface RoleMapEntry {
  key: string;
  value: ThemeJsonValue;
}

interface ParsedThemeFile {
  definitions: Array<ThemeDefinition>;
  diagnostics: Array<ThemeDiagnostic>;
  valid: boolean;
}

interface CachedExtensionFile {
  mtimeMs: number;
  size: number;
  parsed: ParsedThemeFile;
}

interface PreResolvedBuiltin {
  theme: ResolvedTheme;
  palette: Readonly<Record<string, string>>;
  statements: ResolvedThemeStatements;
}

interface PreResolvedBuiltins {
  orderedIds: ReadonlyArray<string>;
  byId: ReadonlyMap<string, PreResolvedBuiltin>;
  diagnostics: ReadonlyArray<ThemeDiagnostic>;
}

const UI_TOKENS = UI_COLOR_TOKENS;
const SURFACE_ROLES = EDITOR_SURFACE_ROLES;
const TERMINAL_ROLES = ANSI_COLOR_NAMES;
const BUILTIN_IDS: ReadonlySet<string> = new Set(BUILTIN_THEME_IDS);
/** A theme cannot inherit through more levels than this. */
const MAX_INHERITANCE_DEPTH = 64;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_COLOR_CACHE_SIZE = 4096;

function roleLookup<K extends string>(roles: ReadonlyArray<K>): ReadonlyMap<string, K> {
  return new Map(roles.map((role) => [role, role]));
}

const UI_TOKEN_MAP = roleLookup(UI_TOKENS);
const SURFACE_ROLE_MAP = roleLookup(SURFACE_ROLES);
const SYNTAX_SCOPE_MAP = roleLookup(SYNTAX_SCOPES);
const TERMINAL_ROLE_MAP = roleLookup(TERMINAL_ROLES);

const validLiteralCache = new Map<string, boolean>();
let cachedShippedBuiltins: PreResolvedBuiltins | undefined;

/** The complete set of shipped theme definitions. */
export { builtinThemeDefinitions };

function emptySnapshot(defaultThemeId: string): ThemeCatalogSnapshot {
  return { revision: 0, defaultThemeId, themes: [], diagnostics: [] };
}

/** The default theme's background from one snapshot; undefined when the catalog has no match. */
export function defaultThemeBackground(snapshot: ThemeCatalogSnapshot | undefined): string | undefined {
  const theme = snapshot?.themes.find((entry) => entry.id === snapshot.defaultThemeId);
  return theme?.ui.background;
}

function isThemeJsonObject(value: ThemeJsonValue | undefined): value is ThemeJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Shallow guard at the JSON.parse boundary: JSON.parse can only produce ThemeJsonValue trees. */
function isParsedThemeJsonObject(value: unknown): value is ThemeJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isThemeJsonArray(value: ThemeJsonValue | undefined): value is Array<ThemeJsonValue> {
  return Array.isArray(value);
}

function themeProperty(value: ThemeJsonObject, key: string): ThemeJsonValue | undefined {
  return value[key];
}

function themeEntries(value: ThemeJsonObject): Array<RoleMapEntry> {
  return Object.entries(value).map(([key, entryValue]) => ({ key, value: entryValue }));
}

function cloneDefinition(definition: ThemeDefinition): ThemeDefinition {
  const clone: ThemeDefinition = {
    ...definition,
    ui: { ...definition.ui },
    editor: {
      surface: { ...definition.editor.surface },
      syntax: { ...definition.editor.syntax },
      terminal: { ...definition.editor.terminal },
    },
  };
  if (definition.extends) {
    clone.extends = definition.extends;
  }
  if (definition.palette) {
    clone.palette = { ...definition.palette };
  }
  return clone;
}

function validLiteral(value: string): boolean {
  const cached = validLiteralCache.get(value);
  if (cached !== undefined) {
    return cached;
  }
  let valid: boolean;
  try {
    valid = Color.try(value) !== null;
  } catch {
    valid = false;
  }
  if (validLiteralCache.size >= MAX_COLOR_CACHE_SIZE) {
    const oldest = validLiteralCache.keys().next().value;
    if (oldest !== undefined) {
      validLiteralCache.delete(oldest);
    }
  }
  validLiteralCache.set(value, valid);
  return valid;
}

function validateColorValue(value: ThemeJsonValue): value is ThemeColorValue {
  if (typeof value === 'string') {
    return validLiteral(value);
  }
  if (!isThemeJsonObject(value)) {
    return false;
  }
  const palette = themeProperty(value, 'palette');
  return typeof palette === 'string' && palette.trim().length > 0 && Object.keys(value).every((key) => key === 'palette');
}

/** Accept the flat role names that predate the TextMate roots. */
function normalizeSyntaxScopes(value: ThemeJsonObject): Array<RoleMapEntry> {
  const result: Array<RoleMapEntry> = [];
  const indexByScope = new Map<string, number>();
  for (const [key, color] of Object.entries(value)) {
    const scope = Object.hasOwn(LEGACY_SYNTAX_ROLE_SCOPES, key) ? LEGACY_SYNTAX_ROLE_SCOPES[key] : key;
    const existingIndex = indexByScope.get(scope);
    if (scope !== key && existingIndex !== undefined) {
      continue;
    }
    const entry: RoleMapEntry = { key: scope, value: color };
    if (existingIndex === undefined) {
      indexByScope.set(scope, result.length);
      result.push(entry);
    } else {
      result[existingIndex] = entry;
    }
  }
  return result;
}

function parseRoleEntries<K extends string>(entries: ReadonlyArray<RoleMapEntry>, roles: ReadonlyArray<K>, roleMap: ReadonlyMap<string, K>, label: string): ParsedRoleMap<K> {
  const validated = new Map<K, ThemeColorValue>();
  for (const { key, value } of entries) {
    const role = roleMap.get(key);
    if (role === undefined) {
      return { message: `${label} contains unknown role ${key}` };
    }
    if (!validateColorValue(value)) {
      return { message: `${label}.${key} must be a CSS Color 4 literal or palette reference` };
    }
    validated.set(role, value);
  }
  const values: Partial<Record<K, ThemeColorValue>> = {};
  for (const role of roles) {
    const color = validated.get(role);
    if (color !== undefined) {
      values[role] = color;
    }
  }
  return { values };
}

function parseRoleMap<K extends string>(value: ThemeJsonValue | undefined, roles: ReadonlyArray<K>, roleMap: ReadonlyMap<string, K>, label: string): ParsedRoleMap<K> {
  if (!isThemeJsonObject(value)) {
    return { message: `${label} must be an object` };
  }
  return parseRoleEntries(themeEntries(value), roles, roleMap, label);
}

function validateDefinition(value: ThemeJsonValue): ThemeDefinitionValidation {
  if (!isThemeJsonObject(value)) {
    return { message: 'theme entry must be an object' };
  }
  const id = themeProperty(value, 'id');
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return { message: 'theme id must match publisher/theme-name' };
  }
  const name = themeProperty(value, 'name');
  if (typeof name !== 'string' || !name.trim()) {
    return { message: 'theme name must be a non-empty string' };
  }
  const colorScheme = themeProperty(value, 'colorScheme');
  if (colorScheme !== 'light' && colorScheme !== 'dark') {
    return { message: 'colorScheme must be light or dark' };
  }
  const extendsId = themeProperty(value, 'extends');
  if (extendsId !== undefined && (typeof extendsId !== 'string' || !ID_PATTERN.test(extendsId))) {
    return { message: 'extends must be a theme id' };
  }
  let palette: Record<string, string> | undefined;
  const rawPalette = themeProperty(value, 'palette');
  if (rawPalette !== undefined) {
    if (!isThemeJsonObject(rawPalette)) {
      return { message: 'palette must be an object' };
    }
    palette = {};
    for (const { key: paletteName, value: color } of themeEntries(rawPalette)) {
      if (!paletteName.trim() || !validateLiteralOrColor(color)) {
        return { message: `palette.${paletteName} must be a CSS Color 4 literal` };
      }
      palette[paletteName] = color;
    }
  }
  const ui = parseRoleMap(themeProperty(value, 'ui'), UI_TOKENS, UI_TOKEN_MAP, 'ui');
  if (ui.message || !ui.values) {
    return { message: ui.message };
  }
  const editor = themeProperty(value, 'editor');
  if (!isThemeJsonObject(editor)) {
    return { message: 'editor must be an object' };
  }
  const surface = parseRoleMap(themeProperty(editor, 'surface'), SURFACE_ROLES, SURFACE_ROLE_MAP, 'editor.surface');
  if (surface.message || !surface.values) {
    return { message: surface.message };
  }
  const syntax = themeProperty(editor, 'syntax');
  if (!isThemeJsonObject(syntax)) {
    return { message: 'editor.syntax must be an object' };
  }
  const syntaxValues = parseRoleEntries(normalizeSyntaxScopes(syntax), SYNTAX_SCOPES, SYNTAX_SCOPE_MAP, 'editor.syntax');
  if (syntaxValues.message || !syntaxValues.values) {
    return { message: syntaxValues.message };
  }
  const terminal = parseRoleMap(themeProperty(editor, 'terminal'), TERMINAL_ROLES, TERMINAL_ROLE_MAP, 'editor.terminal');
  if (terminal.message || !terminal.values) {
    return { message: terminal.message };
  }
  const definition: Pick<ThemeDefinition, 'id' | 'name' | 'colorScheme' | 'extends' | 'palette'> = {
    id,
    name,
    colorScheme,
  };
  if (typeof extendsId === 'string') {
    definition.extends = normalizeBuiltinThemeId(extendsId);
  }
  if (palette) {
    definition.palette = palette;
  }
  return {
    definition: {
      ...definition,
      ui: ui.values,
      editor: {
        surface: surface.values,
        syntax: syntaxValues.values,
        terminal: terminal.values,
      },
    },
  };
}

function validateLiteralOrColor(value: ThemeJsonValue): value is string {
  return typeof value === 'string' && validLiteral(value);
}

/** Parse and validate one theme file. */
export function parseThemeFile(raw: string, path: string): ParsedThemeFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { definitions: [], diagnostics: [{ path, message: 'invalid JSON' }], valid: false };
  }
  if (!isParsedThemeJsonObject(parsed) || themeProperty(parsed, 'version') !== 1) {
    return { definitions: [], diagnostics: [{ path, message: 'theme file must contain version 1 and a themes array' }], valid: false };
  }
  const themes = themeProperty(parsed, 'themes');
  if (!isThemeJsonArray(themes)) {
    return { definitions: [], diagnostics: [{ path, message: 'theme file must contain version 1 and a themes array' }], valid: false };
  }
  const definitions: Array<ThemeDefinition> = [];
  const diagnostics: Array<ThemeDiagnostic> = [];
  themes.forEach((entry, index) => {
    const result = validateDefinition(entry);
    if (result.definition) {
      definitions.push(result.definition);
    } else {
      diagnostics.push({ path, message: `${result.message ?? 'invalid theme entry'} (themes[${index}])` });
    }
  });
  return { definitions, diagnostics, valid: true };
}

function resolveValue(value: ThemeColorValue | undefined, palette: Readonly<Record<string, string>>, role: string): string {
  if (typeof value === 'string') {
    return value;
  }
  if (!value) {
    throw new Error(`missing color value for ${role}`);
  }
  if (!Object.hasOwn(palette, value.palette) || typeof palette[value.palette] !== 'string') {
    throw new Error(`missing palette swatch ${value.palette} for ${role}`);
  }
  return palette[value.palette];
}

/** Values a theme states, with palette references replaced by their literals. */
export interface StatedMaps {
  ui: Record<string, string>;
  'editor.surface': Record<string, string>;
  'editor.syntax': Record<string, string>;
  'editor.terminal': Record<string, string>;
}

/** What one resolved theme stated itself, and what it inherited beside it. */
export interface ResolvedThemeStatements {
  /** Own statements merged over the base theme's statements. */
  merged: StatedMaps;
  /** Only the statements this theme makes itself. */
  own: StatedMaps;
}

/** One resolved theme with the statements that produced it. */
export interface ResolvedThemeSources {
  themes: Array<ResolvedTheme>;
  statements: Map<string, ResolvedThemeStatements>;
  diagnostics: Array<ThemeDiagnostic>;
}

function mergeStated(
  parent: Readonly<Record<string, string>> | undefined,
  own: Readonly<Record<string, ThemeColorValue>>,
  palette: Readonly<ThemeValueMap>,
  label: string,
): ThemeValueMap {
  const merged: ThemeValueMap = { ...(parent ?? {}) };
  for (const [key, value] of Object.entries(own)) {
    merged[key] = resolveValue(value, palette, `${label}.${key}`);
  }
  return merged;
}

function hasStringValues<K extends string>(record: Partial<Record<K, string>>, keys: ReadonlyArray<K>): record is Record<K, string> {
  return keys.every((key) => typeof record[key] === 'string');
}

function unqualified<T extends string>(values: Readonly<Record<string, string>>, namespace: string, names: ReadonlyArray<T>): Record<T, string> {
  const result: Partial<Record<T, string>> = {};
  for (const name of names) {
    result[name] = values[`${namespace}.${name}`] ?? '';
  }
  if (!hasStringValues(result, names)) {
    throw new Error(`Missing resolved theme tokens for ${namespace}`);
  }
  return result;
}

function freezeResolvedTheme(theme: ResolvedTheme): ResolvedTheme {
  Object.freeze(theme.ui);
  Object.freeze(theme.editor.surface);
  Object.freeze(theme.editor.syntax);
  Object.freeze(theme.editor.terminal);
  Object.freeze(theme.editor);
  return Object.freeze(theme);
}

interface InternalResolvedSources extends ResolvedThemeSources {
  palettes: Map<string, Readonly<Record<string, string>>>;
}

function resolveEntriesInternal(entries: ReadonlyArray<SourceEntry>, builtins?: PreResolvedBuiltins): InternalResolvedSources {
  const diagnostics: Array<ThemeDiagnostic> = builtins ? [...builtins.diagnostics] : [];
  const candidates = new Map<string, Array<Candidate>>();
  entries.forEach((entry, index) => {
    const list = candidates.get(entry.definition.id) ?? [];
    list.push({ ...entry, index });
    candidates.set(entry.definition.id, list);
  });
  const resolved = new Map<string, ResolvedTheme>();
  const resolvedCandidateIndexes = new Map<string, number>();
  const resolvedPalettes = new Map<string, Readonly<Record<string, string>>>();
  const resolvedStatements = new Map<string, ResolvedThemeStatements>();
  if (builtins) {
    for (const [id, entry] of builtins.byId) {
      resolved.set(id, entry.theme);
      resolvedPalettes.set(id, entry.palette);
      resolvedStatements.set(id, entry.statements);
    }
  }
  const resolving: Array<string> = [];
  const failedCandidates = new Set<number>();
  const failedIds = new Set<string>();

  const resolveId = (id: string): ResolvedTheme | undefined => {
    const existing = resolved.get(id);
    if (existing) {
      return existing;
    }
    if (failedIds.has(id)) {
      return undefined;
    }
    const options = candidates.get(id) ?? [];
    if (options.length === 0) {
      return undefined;
    }
    if (resolving.includes(id)) {
      throw new Error(`inheritance cycle: ${[...resolving, id].join(' -> ')}`);
    }
    if (resolving.length >= MAX_INHERITANCE_DEPTH) {
      throw new Error(`inheritance chain exceeds ${MAX_INHERITANCE_DEPTH} levels`);
    }
    resolving.push(id);
    try {
      for (const candidate of options) {
        if (failedCandidates.has(candidate.index)) {
          continue;
        }
        try {
          const definition = candidate.definition;
          const parent = definition.extends ? resolveId(definition.extends) : undefined;
          if (definition.extends && !parent) {
            throw new Error(`missing inheritance base ${definition.extends}`);
          }
          const ownPalette = definition.palette ?? {};
          const inheritedPalette = parent ? (resolvedPalettes.get(parent.id) ?? {}) : {};
          const palette = { ...inheritedPalette, ...ownPalette };
          const inherited = parent ? resolvedStatements.get(parent.id)?.merged : undefined;
          const own: StatedMaps = {
            ui: mergeStated(undefined, definition.ui, palette, 'ui'),
            'editor.surface': mergeStated(undefined, definition.editor.surface, palette, 'editor.surface'),
            'editor.syntax': mergeStated(undefined, definition.editor.syntax, palette, 'editor.syntax'),
            'editor.terminal': mergeStated(undefined, definition.editor.terminal, palette, 'editor.terminal'),
          };
          const statements: ResolvedThemeStatements = {
            merged: {
              ui: { ...(inherited?.ui ?? {}), ...own.ui },
              'editor.surface': { ...(inherited?.['editor.surface'] ?? {}), ...own['editor.surface'] },
              'editor.syntax': { ...(inherited?.['editor.syntax'] ?? {}), ...own['editor.syntax'] },
              'editor.terminal': { ...(inherited?.['editor.terminal'] ?? {}), ...own['editor.terminal'] },
            },
            own,
          };
          const values = resolveTokenValues(qualifyTokenStatements(statements.merged));
          const theme: ResolvedTheme = {
            id: definition.id,
            name: definition.name,
            source: candidate.source,
            colorScheme: definition.colorScheme,
            ui: unqualified(values, 'ui', UI_TOKENS),
            editor: {
              surface: unqualified(values, 'editor.surface', SURFACE_ROLES),
              syntax: unqualified(values, 'editor.syntax', SYNTAX_SCOPES),
              terminal: unqualified(values, 'editor.terminal', TERMINAL_ROLES),
            },
          };
          resolved.set(id, theme);
          resolvedCandidateIndexes.set(id, candidate.index);
          resolvedPalettes.set(id, palette);
          resolvedStatements.set(id, statements);
          return theme;
        } catch (error) {
          failedCandidates.add(candidate.index);
          diagnostics.push({ path: candidate.path, message: error instanceof Error ? error.message : String(error), themeId: candidate.definition.id, source: candidate.source });
        }
      }
      failedIds.add(id);
      return undefined;
    } finally {
      resolving.pop();
    }
  };

  for (const [id, options] of candidates) {
    if (BUILTIN_IDS.has(id) && options.some((candidate) => candidate.source !== 'builtin')) {
      for (const candidate of options.filter((entry) => entry.source !== 'builtin')) {
        diagnostics.push({ path: candidate.path, message: 'reserved built-in theme id', themeId: id, source: candidate.source });
      }
    }
    if (builtins?.byId.has(id)) {
      if (!BUILTIN_IDS.has(id)) {
        for (const duplicate of options) {
          diagnostics.push({ path: duplicate.path, message: 'duplicate theme id; first valid definition wins', themeId: id, source: duplicate.source });
        }
      }
      continue;
    }
    resolveId(id);
    const chosenIndex = resolvedCandidateIndexes.get(id);
    if (options.length > 1 && chosenIndex !== undefined) {
      for (const duplicate of options.filter((candidate) => candidate.index > chosenIndex)) {
        if (!BUILTIN_IDS.has(id) || duplicate.source === 'builtin') {
          diagnostics.push({ path: duplicate.path, message: 'duplicate theme id; first valid definition wins', themeId: id, source: duplicate.source });
        }
      }
    }
  }
  const seenThemeIds = new Set<string>();
  const themes: Array<ResolvedTheme> = [];
  if (builtins) {
    for (const id of builtins.orderedIds) {
      const theme = builtins.byId.get(id)?.theme;
      if (theme && !seenThemeIds.has(id)) {
        seenThemeIds.add(id);
        themes.push(theme);
      }
    }
  }
  for (const entry of entries) {
    const theme = resolved.get(entry.definition.id);
    if (!theme || seenThemeIds.has(theme.id)) {
      continue;
    }
    seenThemeIds.add(theme.id);
    themes.push(theme);
  }
  return { themes, statements: resolvedStatements, palettes: resolvedPalettes, diagnostics };
}

function preResolveBuiltins(definitions: ReadonlyArray<ThemeDefinition>): PreResolvedBuiltins {
  const entries: Array<SourceEntry> = definitions.map((definition) => ({ definition, source: 'builtin', path: '<builtin>' }));
  const result = resolveEntriesInternal(entries);
  const byId = new Map<string, PreResolvedBuiltin>();
  const orderedIds: Array<string> = [];
  for (const theme of result.themes) {
    const statements = result.statements.get(theme.id);
    const palette = result.palettes.get(theme.id) ?? {};
    if (!statements) {
      continue;
    }
    orderedIds.push(theme.id);
    byId.set(theme.id, {
      theme: freezeResolvedTheme(theme),
      palette: Object.freeze({ ...palette }),
      statements,
    });
  }
  return {
    orderedIds: Object.freeze(orderedIds),
    byId,
    diagnostics: Object.freeze([...result.diagnostics]),
  };
}

function getShippedBuiltins(): PreResolvedBuiltins {
  if (!cachedShippedBuiltins) {
    cachedShippedBuiltins = preResolveBuiltins(builtinThemeDefinitions());
  }
  return cachedShippedBuiltins;
}

/** Resolve theme sources into themes, keeping the statements that produced each one. */
export function resolveThemeDefinitions(entries: ReadonlyArray<SourceEntry>): ResolvedThemeSources {
  const { themes, statements, diagnostics } = resolveEntriesInternal(entries);
  return { themes, statements, diagnostics };
}

async function statExtensionFile(path: string, reader: ThemeCatalogReader): Promise<ThemeFileStat | undefined> {
  if (reader.stat) {
    try {
      return await reader.stat(path);
    } catch {
      return undefined;
    }
  }
  try {
    const info = await stat(path);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return undefined;
  }
}

/** Server boundary for built-in, extension, and user theme sources. */
export class ThemeCatalog {
  private extensionFiles: Array<string>;
  private current: ThemeCatalogSnapshot;
  private listeners = new Set<ThemeCatalogListener>();
  private stopWatching: (() => void) | undefined;
  private loaded = false;
  private userDefinitions: Array<ThemeDefinition> | null = null;
  private reloadChain: Promise<ThemeCatalogSnapshot> = Promise.resolve(emptySnapshot('pimote/light'));
  private cachedBuiltins: PreResolvedBuiltins | undefined;
  private extensionFileCache = new Map<string, CachedExtensionFile>();
  private lastSignature: string | undefined;

  constructor(private readonly options: ThemeCatalogOptions) {
    this.extensionFiles = [...options.extensionFiles];
    this.current = emptySnapshot(normalizeBuiltinThemeId(options.defaultThemeId));
  }

  async load(): Promise<ThemeCatalogSnapshot> {
    if (this.loaded) {
      return this.current;
    }
    this.loaded = true;
    if (this.options.reader.watch) {
      this.stopWatching = this.options.reader.watch(this.options.userFile, () => void this.reload());
    }
    return this.reload();
  }

  async reload(): Promise<ThemeCatalogSnapshot> {
    const operation = this.reloadChain.then(() => this.readAndPublish());
    this.reloadChain = operation.catch(() => this.current);
    return operation;
  }

  snapshot(): ThemeCatalogSnapshot {
    return this.current;
  }

  onChange(listener: ThemeCatalogListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async setDefaultTheme(defaultThemeId: string): Promise<ThemeCatalogSnapshot> {
    defaultThemeId = normalizeBuiltinThemeId(defaultThemeId);
    if (defaultThemeId === this.current.defaultThemeId) {
      return this.current;
    }
    this.current = { ...this.current, defaultThemeId, revision: this.current.revision + 1 };
    this.publish();
    return this.current;
  }

  /** Replace extension registrations after a host reload. */
  async replaceExtensionFiles(extensionFiles: ReadonlyArray<string>): Promise<ThemeCatalogSnapshot> {
    this.extensionFiles = [...extensionFiles];
    const activePaths = new Set(this.extensionFiles);
    for (const cachedPath of this.extensionFileCache.keys()) {
      if (!activePaths.has(cachedPath)) {
        this.extensionFileCache.delete(cachedPath);
      }
    }
    return this.reload();
  }

  async close(): Promise<void> {
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.listeners.clear();
  }

  private getBuiltins(): PreResolvedBuiltins {
    if (this.cachedBuiltins) {
      return this.cachedBuiltins;
    }
    const definitions = this.options.builtinThemes;
    if (definitions.length === 0 || definitions === builtinThemeDefinitions()) {
      this.cachedBuiltins = getShippedBuiltins();
    } else {
      this.cachedBuiltins = preResolveBuiltins(definitions);
    }
    return this.cachedBuiltins;
  }

  private async readExtensionFile(path: string): Promise<ParsedThemeFile | { readError: string }> {
    const fileStat = await statExtensionFile(path, this.options.reader);
    if (fileStat) {
      const cached = this.extensionFileCache.get(path);
      if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        return cached.parsed;
      }
    }
    let raw: string;
    try {
      raw = await this.options.reader.read(path);
    } catch (error) {
      this.extensionFileCache.delete(path);
      return { readError: error instanceof Error ? error.message : String(error) };
    }
    const parsed = parseThemeFile(raw, path);
    if (fileStat) {
      this.extensionFileCache.set(path, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, parsed });
    }
    return parsed;
  }

  private async readAndPublish(): Promise<ThemeCatalogSnapshot> {
    const diagnostics: Array<ThemeDiagnostic> = [];
    const nonBuiltinEntries: Array<SourceEntry> = [];
    const builtins = this.getBuiltins();

    for (const path of this.extensionFiles) {
      const result = await this.readExtensionFile(path);
      if ('readError' in result) {
        diagnostics.push({ path, message: `failed to read theme file: ${result.readError}`, source: 'extension' });
        continue;
      }
      diagnostics.push(...result.diagnostics.map((diagnostic) => ({ ...diagnostic, source: 'extension' as const })));
      for (const definition of result.definitions) {
        nonBuiltinEntries.push({ definition, source: 'extension', path });
      }
    }
    let userDefinitions: Array<ThemeDefinition> = [];
    try {
      const parsed = parseThemeFile(await this.options.reader.read(this.options.userFile), this.options.userFile);
      if (parsed.valid) {
        userDefinitions = parsed.definitions;
        this.userDefinitions = userDefinitions.map(cloneDefinition);
      } else if (this.userDefinitions) {
        userDefinitions = this.userDefinitions.map(cloneDefinition);
      }
      diagnostics.push(...parsed.diagnostics.map((diagnostic) => ({ ...diagnostic, source: 'user' as const })));
    } catch (error) {
      diagnostics.push({ path: this.options.userFile, message: `failed to read theme file: ${error instanceof Error ? error.message : String(error)}`, source: 'user' });
      userDefinitions = this.userDefinitions?.map(cloneDefinition) ?? [];
    }
    for (const definition of userDefinitions) {
      nonBuiltinEntries.push({ definition, source: 'user', path: this.options.userFile });
    }

    let themes: Array<ResolvedTheme>;
    if (nonBuiltinEntries.length === 0) {
      diagnostics.push(...builtins.diagnostics);
      themes = builtins.orderedIds.map((id) => builtins.byId.get(id)?.theme).filter((theme): theme is ResolvedTheme => theme !== undefined);
    } else {
      const resolution = resolveEntriesInternal(nonBuiltinEntries, builtins);
      diagnostics.push(...resolution.diagnostics);
      themes = resolution.themes;
    }

    const nextSignature = JSON.stringify({ themes, diagnostics });
    if (nextSignature === this.lastSignature && this.current.revision > 0) {
      return this.current;
    }
    this.lastSignature = nextSignature;
    this.current = { revision: this.current.revision + 1, defaultThemeId: this.current.defaultThemeId, themes, diagnostics };
    this.publish();
    return this.current;
  }

  private publish(): void {
    const snapshot = this.current;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(snapshot);
      } catch (error) {
        console.warn('[theme-catalog] listener failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }
}
