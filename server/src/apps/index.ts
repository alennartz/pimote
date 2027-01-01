import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { AppService } from './service.js';
import {
  appTools,
  executeListAppsTool,
  executeRegisterAppTool,
  executeRemoveAppTool,
  ListAppsOutputSchema,
  prepareRegisterAppArguments,
  RegisterAppOutputSchema,
  RemoveAppOutputSchema,
} from './tools.js';
import type { AppToolContext, RegisterAppToolInput, RemoveAppToolInput } from './tools.js';

export { AppService, type AppServiceOptions, type AppsChangeListener } from './service.js';
export { FileAppGatewayStore, FileAppStore, type AppGatewayStore, type AppStore } from './store.js';
export { CaddyAdminClient, buildCaddyServerConfig, type AppRouteReconciler, type CaddyAdminClientOptions, type CaddyHttpServerConfig } from './caddy-client.js';
export {
  buildBlockedLocalPorts,
  DEFAULT_CADDY_LISTEN,
  DEFAULT_CADDY_SERVER_NAME,
  effectivePort,
  isLoopbackHost,
  MAX_APP_DESCRIPTION_LENGTH,
  MAX_APP_ICON_LENGTH,
  MAX_APP_SLUG_LENGTH,
  MAX_APP_TITLE_LENGTH,
  parseAppsConfig,
  parseListenPort,
  renderAppHostname,
  renderPublicUrl,
  targetToCaddyDial,
  validateAppDescription,
  validateAppIcon,
  validateAppSlug,
  validateAppTarget,
  validateAppTitle,
  validateCaddyAdminUrl,
  validatePublicUrlTemplate,
} from './validation.js';
export type {
  AppInfo,
  AppRouteEntry,
  AppsConfig,
  AppsSnapshot,
  AppsSyncState,
  AppStoreFile,
  CaddyGatewayConfig,
  PersistedAppRecord,
  RegisterAppInput,
  UpdateAppInput,
} from './types.js';

export interface CreateAppsExtensionOptions {
  serverId?: string;
  service: AppService;
}

/** Build the pi extension factory that exposes durable App tools when the Apps gateway is configured. */
export function createAppsExtension(options: CreateAppsExtensionOptions): ExtensionFactory {
  const { service } = options;

  function toolContext(ctx: ExtensionContext): AppToolContext {
    return {
      service,
      serverId: options.serverId,
      conversationId: ctx.sessionManager.getSessionId(),
      workspacePath: ctx.cwd,
    };
  }

  return (pi: ExtensionAPI) => {
    pi.registerTool({
      ...appTools.register,
      exposure: 'direct',
      executionMode: 'sequential',
      prepareArguments: prepareRegisterAppArguments,
      outputSchema: RegisterAppOutputSchema,
      execute: async (_callId, input: RegisterAppToolInput, signal, _onUpdate, ctx) => {
        return executeRegisterAppTool(input, toolContext(ctx), signal);
      },
    });

    pi.registerTool({
      ...appTools.list,
      exposure: 'direct',
      outputSchema: ListAppsOutputSchema,
      execute: async (_callId, _input, signal, _onUpdate, ctx) => {
        return executeListAppsTool(toolContext(ctx), signal);
      },
    });

    pi.registerTool({
      ...appTools.remove,
      exposure: 'direct',
      executionMode: 'sequential',
      outputSchema: RemoveAppOutputSchema,
      execute: async (_callId, input: RemoveAppToolInput, signal, _onUpdate, ctx) => {
        return executeRemoveAppTool(input, toolContext(ctx), signal);
      },
    });
  };
}
