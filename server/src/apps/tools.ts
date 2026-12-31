import { bool, obj, opt, str, union } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import { Type } from 'typebox';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { qualifyId } from '../federation/identity.js';
import {
  APP_LIST_TOOL_DESCRIPTION,
  APP_LIST_TOOL_SNIPPET,
  APP_REGISTER_TOOL_DESCRIPTION,
  APP_REGISTER_TOOL_GUIDELINES,
  APP_REGISTER_TOOL_SNIPPET,
  APP_REMOVE_TOOL_DESCRIPTION,
  APP_REMOVE_TOOL_SNIPPET,
} from './prompt.js';
import type { AppInfo } from './types.js';
import type { AppService } from './service.js';
import { APP_SLUG_RE, MAX_APP_DESCRIPTION_LENGTH, MAX_APP_ICON_LENGTH, MAX_APP_SLUG_LENGTH, MAX_APP_TITLE_LENGTH } from './validation.js';

function appSlug(description: string) {
  return str({ minLength: 1, maxLength: MAX_APP_SLUG_LENGTH, pattern: APP_SLUG_RE.source, description });
}

function optionalAppText(maxLength: number, description: string) {
  return opt(union([str({ maxLength }), str({ pattern: /^\s*$/.source })], { description }));
}

export const appTools = {
  register: {
    name: 'pimote_app_register',
    label: 'Register durable app',
    description: APP_REGISTER_TOOL_DESCRIPTION,
    promptSnippet: APP_REGISTER_TOOL_SNIPPET,
    promptGuidelines: APP_REGISTER_TOOL_GUIDELINES,
    annotations: { openWorldHint: true },
    parameters: obj({
      slug: appSlug('Unique DNS-label slug of lowercase letters, digits, and single separating hyphens.'),
      title: str({ minLength: 1, maxLength: MAX_APP_TITLE_LENGTH, description: 'Display title shown in Pimote Apps.' }),
      target: str({ minLength: 1, description: 'Upstream HTTP or HTTPS origin reachable from the Pimote host, without credentials, path, query, or hash.' }),
      description: optionalAppText(MAX_APP_DESCRIPTION_LENGTH, 'Short summary shown on the App card.'),
      icon: optionalAppText(MAX_APP_ICON_LENGTH, 'Icon image URL (HTTP or HTTPS, or a data:image URI) served same-origin for the App tile.'),
      overwrite: opt(bool({ description: 'Replace an existing App with the same slug when true, default false.' })),
    }),
  },
  list: {
    name: 'pimote_app_list',
    label: 'List durable apps',
    description: APP_LIST_TOOL_DESCRIPTION,
    promptSnippet: APP_LIST_TOOL_SNIPPET,
    promptGuidelines: [],
    annotations: { readOnlyHint: true },
    parameters: obj({}),
  },
  remove: {
    name: 'pimote_app_remove',
    label: 'Remove durable app',
    description: APP_REMOVE_TOOL_DESCRIPTION,
    promptSnippet: APP_REMOVE_TOOL_SNIPPET,
    promptGuidelines: [],
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    parameters: obj({ slug: appSlug('Slug of the registered App to remove.') }),
  },
};

export const AppInfoOutputSchema = Type.Object({
  slug: Type.String(),
  title: Type.String(),
  description: Type.Optional(Type.String()),
  icon: Type.Optional(Type.String()),
  target: Type.String(),
  url: Type.String(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
  createdByConversationId: Type.Optional(Type.String()),
  workspacePath: Type.Optional(Type.String()),
});

export const AppsSyncStateOutputSchema = Type.Object({
  status: Type.Union([Type.Literal('synced'), Type.Literal('error')]),
  lastSyncedAt: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});

export type RegisterAppToolInput = Static<typeof appTools.register.parameters>;

export const RegisterAppOutputSchema = Type.Object({
  app: AppInfoOutputSchema,
  sync: AppsSyncStateOutputSchema,
});

export const ListAppsOutputSchema = Type.Object({
  apps: Type.Array(AppInfoOutputSchema),
  sync: AppsSyncStateOutputSchema,
});

export type RemoveAppToolInput = Static<typeof appTools.remove.parameters>;

export const RemoveAppOutputSchema = Type.Object({
  removed: Type.Boolean(),
  sync: AppsSyncStateOutputSchema,
});

interface RegisterAppArgumentsCandidate {
  description?: unknown;
  icon?: unknown;
}

function isObject(value: unknown): value is RegisterAppArgumentsCandidate {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Drop blank optional string fields so schema validation treats them as omitted. */
function stripBlankOptionalFields(record: RegisterAppArgumentsCandidate): RegisterAppArgumentsCandidate {
  let rest = record;
  if ('description' in rest && typeof rest.description === 'string' && rest.description.trim() === '') {
    const { description: _omitted, ...remaining } = rest;
    rest = remaining;
  }
  if ('icon' in rest && typeof rest.icon === 'string' && rest.icon.trim() === '') {
    const { icon: _omitted, ...remaining } = rest;
    rest = remaining;
  }
  return rest;
}

/** Normalize blank optional strings before Pi coerces and validates arguments. */
// oxlint-disable-next-line quality/no-unknown-returns -- Pi coerces and validates the arguments after this hook.
export function prepareRegisterAppArguments(args: unknown): unknown {
  return isObject(args) ? stripBlankOptionalFields(args) : args;
}

function publicApp(app: AppInfo, context: AppToolContext) {
  return app.createdByConversationId && context.serverId ? { ...app, createdByConversationId: qualifyId(context.serverId, app.createdByConversationId) } : app;
}

export interface AppToolContext {
  serverId?: string;
  service: AppService;
  conversationId: string;
  workspacePath?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function executeRegisterAppTool(input: RegisterAppToolInput, context: AppToolContext, signal?: AbortSignal): Promise<JsonToolResult> {
  signal?.throwIfAborted();
  try {
    const result = await context.service.register({
      slug: input.slug,
      title: input.title,
      target: input.target,
      description: input.description,
      icon: input.icon,
      overwrite: input.overwrite ?? false,
      createdByConversationId: context.conversationId,
      workspacePath: context.workspacePath,
    });
    return jsonToolResult({ ...result, app: publicApp(result.app, context) });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    return errorToolResult(errorMessage(error));
  }
}

export function executeListAppsTool(context: AppToolContext, signal?: AbortSignal): JsonToolResult {
  signal?.throwIfAborted();
  const snapshot = context.service.snapshot();
  return jsonToolResult({ ...snapshot, apps: snapshot.apps.map((app) => publicApp(app, context)) });
}

export async function executeRemoveAppTool(input: RemoveAppToolInput, context: AppToolContext, signal?: AbortSignal): Promise<JsonToolResult> {
  signal?.throwIfAborted();
  try {
    const result = await context.service.remove(input.slug);
    return jsonToolResult(result);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    return errorToolResult(errorMessage(error));
  }
}
