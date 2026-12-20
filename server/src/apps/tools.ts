import { Type } from 'typebox';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { qualifyId } from '../federation/identity.js';
import type { AppInfo } from './types.js';
import type { AppService } from './service.js';

export const AppInfoOutputSchema = Type.Object({
  slug: Type.String(),
  title: Type.String(),
  description: Type.Optional(Type.String()),
  icon: Type.Optional(Type.String()),
  target: Type.String(),
  url: Type.String(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
  createdBySessionId: Type.Optional(Type.String()),
  workspacePath: Type.Optional(Type.String()),
});

export const AppsSyncStateOutputSchema = Type.Object({
  status: Type.Union([Type.Literal('synced'), Type.Literal('error')]),
  lastSyncedAt: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});

export interface RegisterAppToolInput {
  slug: string;
  title: string;
  target: string;
  description?: string;
  icon?: string;
  overwrite?: boolean;
}

export const RegisterAppOutputSchema = Type.Object({
  app: AppInfoOutputSchema,
  sync: AppsSyncStateOutputSchema,
});

export const ListAppsOutputSchema = Type.Object({
  apps: Type.Array(AppInfoOutputSchema),
  sync: AppsSyncStateOutputSchema,
});

export interface RemoveAppToolInput {
  slug: string;
}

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
  return app.createdBySessionId && context.serverId ? { ...app, createdBySessionId: qualifyId(context.serverId, app.createdBySessionId) } : app;
}

export interface AppToolContext {
  serverId?: string;
  service: AppService;
  sessionId: string;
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
      createdBySessionId: context.sessionId,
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
