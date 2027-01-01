import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { ExternalMcpServer } from '@pimote/sdk/pimote';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { PimoteEvent, TaskWorkspace } from '../../shared/dist/index.js';
import type { AppService } from './apps/service.js';
import type { DeliveryScope, DeliveryServices } from './pimote-delivery-conversation.js';
import { createDeliveryConversations } from './pimote-delivery-conversation.js';
import { registerMcpTool } from './pimote-mcp-tools.js';
import { askManagerTool } from './manager/ask-manager.js';
import type { GoalAssessment } from './rotation-facts.js';
import type { ConversationHostContext } from './conversation-host-context.js';
import { conversationMessageTool } from './conversation-message.js';
import { parseConversationDoneParams, conversationDoneToolDefinition, validateLandedCheckouts } from './task-runtime.js';
import { jsonToolResult } from './tool-result.js';
import { registerAppTools } from './pimote-mcp-apps.js';
import { registerDeliveryTools } from './pimote-mcp-delivery.js';
import type { DeliveryActions } from './pimote-mcp-delivery.js';
import { getVersion } from './version.js';

export interface PimoteMcpBinding {
  server: ExternalMcpServer;
  snapshot?(): Array<PimoteEvent>;
  dispose?(): Promise<void>;
}

interface PimoteMcpOptions {
  serverId?: string;
  managerRoot?: string;
  delivery?: DeliveryServices;
  sendMessage?: (scope: DeliveryScope, target: string, message: string) => Promise<{ conversationId: string; outcome: string }>;
  askManager?: (scope: DeliveryScope, message: string) => Promise<{ conversationId: string; url: string }>;
  declareDone?: (scope: DeliveryScope, landed: Readonly<Record<string, string>>, assessment?: GoalAssessment) => void;
  getTask?: (cwd: string) => TaskWorkspace | undefined;
  getAppService?: () => AppService | undefined;
}

export async function createPimoteMcpEndpoint(listener: Pick<Server, 'address'>, options: PimoteMcpOptions = {}) {
  const version = await getVersion();
  const acquireDelivery = options.delivery && createDeliveryConversations(options.delivery);
  const grants = new Map<string, { scope: DeliveryScope; delivery?: DeliveryActions; completion?: ConversationHostContext['completion'] }>();
  return {
    async register(scope: DeliveryScope, context?: ConversationHostContext): Promise<PimoteMcpBinding> {
      const { signal } = scope;
      signal.throwIfAborted();
      const address = listener.address();
      if (!address || typeof address === 'string') {
        throw new Error('Pimote needs a listening TCP port for MCP.');
      }
      const bearer = `Bearer ${randomBytes(32).toString('base64url')}`;
      const delivery = await acquireDelivery?.(scope);
      grants.set(bearer, { scope, delivery: delivery?.actions, completion: context?.completion });
      signal.addEventListener('abort', () => grants.delete(bearer), { once: true });
      if (signal.aborted) {
        grants.delete(bearer);
        await delivery?.dispose();
        signal.throwIfAborted();
      }
      return {
        server: { name: 'pimote', url: `http://127.0.0.1:${address.port}/mcp`, headers: [{ name: 'Authorization', value: bearer }] },
        snapshot: delivery?.snapshot,
        dispose: delivery?.dispose,
      };
    },
    async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const peer = req.socket.remoteAddress;
      if ((peer !== '127.0.0.1' && peer !== '::ffff:127.0.0.1') || req.headers.host !== `127.0.0.1:${req.socket.localPort}` || req.headers.origin !== undefined) {
        res.writeHead(403).end();
        return;
      }
      const grant = grants.get(req.headers.authorization ?? '');
      if (!grant) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' }).end();
        return;
      }
      const tools = new McpServer({ name: 'pimote', version }, { capabilities: { tools: {} } });
      const { sendMessage, askManager } = options;
      if (sendMessage) {
        registerMcpTool(tools, conversationMessageTool, async ({ conversationId, message }, { signal }) => {
          signal.throwIfAborted();
          grant.scope.signal.throwIfAborted();
          if (!grant.scope.acceptsToolCalls()) {
            throw new Error('Conversation does not accept tool calls');
          }
          const result = await sendMessage(grant.scope, conversationId.trim(), message);
          return { content: jsonToolResult(result).content, structuredContent: result };
        });
      }
      if (askManager && (!options.managerRoot || grant.scope.cwd !== options.managerRoot)) {
        registerMcpTool(tools, askManagerTool, async ({ message }, { signal }) => {
          signal.throwIfAborted();
          grant.scope.signal.throwIfAborted();
          if (!grant.scope.acceptsToolCalls()) {
            throw new Error('Conversation does not accept tool calls');
          }
          const result = await askManager(grant.scope, message);
          return { content: jsonToolResult(result).content, structuredContent: result };
        });
      }
      if (options.declareDone) {
        // tools/list and tools/call are separate requests, but both must describe the goal the harness received.
        const { completion } = grant;
        const assessedGoalVersion = completion?.assessedGoalVersion;
        const doneDef = conversationDoneToolDefinition(assessedGoalVersion, completion);
        registerMcpTool(tools, doneDef, async (params, { signal }) => {
          signal.throwIfAborted();
          grant.scope.signal.throwIfAborted();
          if (!grant.scope.acceptsToolCalls()) {
            throw new Error('Conversation does not accept tool calls');
          }
          try {
            const { landed, assessment } = parseConversationDoneParams(params, assessedGoalVersion);
            if (params.landed?.length) {
              validateLandedCheckouts(options.getTask?.(grant.scope.cwd), landed);
            }
            options.declareDone?.(grant.scope, landed, assessment);
            const result = { declared: true };
            return { content: jsonToolResult(result).content, structuredContent: result };
          } catch (error) {
            return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
          }
        });
      }
      if (grant.delivery) {
        registerDeliveryTools(tools, grant.delivery);
      }
      if (options.getAppService) {
        const { conversationId, cwd, signal, acceptsToolCalls } = grant.scope;
        registerAppTools(tools, { serverId: options.serverId, getService: options.getAppService, conversationId, workspacePath: cwd, signal, acceptsToolCalls });
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      try {
        await tools.connect(transport);
        await transport.handleRequest(req, res);
      } finally {
        await tools.close();
      }
    },
  };
}
