import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { arr, compile, int, nullable, obj, oneOf, str } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import type { UserSummary } from '../../../shared/dist/index.js';
import { toolObject } from '../tool-parameters.js';
import { jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { spillRows } from './spill.js';
import type { ManagerThemeAssignment, ManagerThemeDemoBundle, ManagerToolContext } from './types.js';

const SetThemeParameters = toolObject({
  user: nullable(str({ minLength: 1 }), { description: 'Known Pimote username; null selects “default” only if no other user exists.' }),
  themeId: nullable(str({ minLength: 1 }), { description: 'Available theme ID, or null to clear the override and follow the server default.' }),
});

const ThemeSource = oneOf(['builtin', 'extension', 'user']);
const SetThemeOutput = obj({
  user: nullable(str()),
  selectedThemeId: nullable(str()),
  activeThemeId: nullable(str()),
  themeName: nullable(str()),
  colorScheme: nullable(oneOf(['light', 'dark'])),
  source: nullable(ThemeSource),
  error: nullable(str()),
  users: arr(obj({ name: str(), sessionCount: int({ minimum: 0 }) })),
});

const DemoOutput = obj({
  slug: nullable(str()),
  url: nullable(str()),
  themeIds: arr(str()),
  diagnostics: arr(obj({ path: str(), message: str(), themeId: nullable(str()), source: nullable(ThemeSource) })),
  error: nullable(str()),
});

const themeArguments = compile(SetThemeParameters);

function prepareThemeArguments(args: unknown): Static<typeof SetThemeParameters> {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? { user: null, ...args } : args;
  // Coercing an empty ID to null would clear the user's saved preference.
  if (!themeArguments.check(input)) {
    throw new Error('Expected a nonempty themeId or null and a nonempty username or null.');
  }
  return input;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Theme operation aborted', 'AbortError');
  }
}

function failureMessage(error: unknown, signal?: AbortSignal): string {
  checkAbort(signal);
  if (error instanceof Error && error.name === 'AbortError') {
    throw error;
  }
  return error instanceof Error ? error.message : String(error);
}

async function themeResult(payload: Static<typeof SetThemeOutput> | Static<typeof DemoOutput>): Promise<JsonToolResult> {
  const tool = 'users' in payload ? 'pimote_set_theme' : 'pimote_theme_demo';
  const { spill, warning } = await spillRows(tool, [payload]);
  const modelView = spill || warning ? { success: payload.error === null, spill, warning } : payload;
  const result = jsonToolResult(payload, { modelView, details: spill });
  return payload.error === null ? result : { ...result, isError: true };
}

function userError(error: string, users: Array<UserSummary>): Promise<JsonToolResult> {
  return themeResult({ user: null, selectedThemeId: null, activeThemeId: null, themeName: null, colorScheme: null, source: null, error, users });
}

function demoResult(error: string | null, bundle?: ManagerThemeDemoBundle, registration?: { slug: string; url: string }): Promise<JsonToolResult> {
  return themeResult({
    slug: registration?.slug ?? null,
    url: registration?.url ?? null,
    themeIds: bundle?.themeIds ?? [],
    diagnostics: (bundle?.diagnostics ?? []).map(({ path, message, themeId, source }) => ({ path, message, themeId: themeId ?? null, source: source ?? null })),
    error,
  });
}

export function registerManagerThemeTools(pi: ExtensionAPI, context: ManagerToolContext): void {
  pi.registerTool({
    name: 'pimote_set_theme',
    label: 'Set user theme',
    exposure: 'deferred',
    executionMode: 'sequential',
    promptSnippet: "Change an existing user's saved Pimote appearance.",
    description:
      'Saves the theme preference and notifies the user’s connected clients. Returns user, selectedThemeId, activeThemeId, themeName, colorScheme and source, or error and known users on failure. Oversized results show a spill file or warning.',
    parameters: SetThemeParameters,
    prepareArguments: prepareThemeArguments,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    outputSchema: SetThemeOutput,
    execute: async (_callId, params, signal) => {
      checkAbort(signal);
      let users: Array<UserSummary>;
      try {
        users = context.themes.listKnownUsers();
      } catch (error) {
        return userError(`Failed to list known users: ${failureMessage(error, signal)}`, []);
      }
      checkAbort(signal);
      const user = params.user?.trim() ?? (users.length === 1 && users[0].name === 'default' ? 'default' : null);
      if (user === null) {
        return userError(users.length === 0 ? 'No known users are available. Specify a known user.' : 'Specify a known user because the target is ambiguous.', users);
      }
      if (!user || !users.some((candidate) => candidate.name === user)) {
        return userError(`Unknown user ${JSON.stringify(user)}. Specify a known user.`, users);
      }
      let assignment: ManagerThemeAssignment;
      try {
        assignment = await context.themes.setKnownUserTheme(user, params.themeId);
      } catch (error) {
        return userError(`Failed to set theme for ${user}: ${failureMessage(error, signal)}`, users);
      }
      return themeResult({ ...assignment, error: null, users: [] });
    },
  });

  pi.registerTool({
    name: 'pimote_theme_demo',
    label: 'Preview theme file',
    exposure: 'model-only',
    executionMode: 'sequential',
    promptSnippet: 'Preview draft Pimote themes without changing user preferences.',
    description:
      'Publishes a static preview of every valid theme and opens its panel without editing the source file. Returns slug, url, themeIds and diagnostics, retaining available IDs and diagnostics alongside error on failure. Oversized results show a spill file or warning.',
    parameters: toolObject({
      path: str({ minLength: 1, description: 'Absolute or ~-prefixed path to a version 1 theme file.' }),
    }),
    reachesTools: () => ['pimote_static_host'],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    outputSchema: DemoOutput,
    execute: async (_callId, params, signal, _onUpdate, ctx) => {
      checkAbort(signal);
      let bundle: ManagerThemeDemoBundle;
      try {
        bundle = await context.themes.prepareDemo(params.path, signal);
      } catch (error) {
        return demoResult(`Failed to prepare theme demo: ${failureMessage(error, signal)}`);
      }
      checkAbort(signal);
      if (bundle.themeIds.length === 0) {
        return demoResult('Theme file contains no valid themes.', bundle);
      }
      if (!ctx?.executeTool) {
        return demoResult('Static host is unavailable in this manager session.', bundle);
      }
      let hosted: Awaited<ReturnType<typeof ctx.executeTool>>;
      try {
        hosted = await ctx.executeTool('pimote_static_host', { slug: 'theme-demo', folder: bundle.folderPath, title: bundle.title, tag: 'theme', color: 'accent' }, { signal });
      } catch (error) {
        return demoResult(`Failed to host theme demo: ${failureMessage(error, signal)}`, bundle);
      }
      const data = hosted.result.structuredContent;
      const registration = data && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
      if (hosted.isError || hosted.result.isError) {
        checkAbort(signal);
        const reason =
          registration && 'error' in registration && typeof registration.error === 'string' ? registration.error : hosted.result.content.find((item) => item.type === 'text')?.text;
        return demoResult(`Failed to host theme demo: ${reason ?? 'static host rejected the bundle'}`, bundle);
      }
      if (!registration || !('slug' in registration) || typeof registration.slug !== 'string' || !('url' in registration) || typeof registration.url !== 'string') {
        return demoResult('Static host returned an invalid registration.', bundle);
      }
      return demoResult(null, bundle, { slug: registration.slug, url: registration.url });
    },
  });

  pi.on('session_start', () => {
    const active = pi.getActiveTools();
    if (!active.includes('tool_search')) {
      pi.setActiveTools([...active, 'tool_search']);
    }
  });
}
