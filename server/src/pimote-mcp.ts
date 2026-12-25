import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { ExternalMcpServer } from '@pimote/sdk/pimote';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { PimoteEvent, TaskWorkspace } from '../../shared/dist/index.js';
import type { AppService } from './apps/service.js';
import type { DeliveryScope, DeliveryServices } from './pimote-delivery-session.js';
import { openDeliverySession } from './pimote-delivery-session.js';
import { registerMcpTool } from './pimote-mcp-tools.js';
import { askManagerTool } from './manager/ask-manager.js';
import type { GoalAssessment } from './rotation-facts.js';
import { sessionMessageTool } from './session-message.js';
import { DEFAULT_DONE_CRITERIA, goalVersion, parseSessionDoneParams, sessionDoneToolDefinition, validateLandedCheckouts } from './task-runtime.js';
import { jsonToolResult } from './tool-result.js';
import { registerAppTools } from './pimote-mcp-apps.js';
import { registerDeliveryTools } from './pimote-mcp-delivery.js';
import { PIMOTE_DOC_FILES } from './pimote-docs/index.js';
import { getVersion } from './version.js';

const packageRoot = new URL('../../', import.meta.url);

function createTools(version: string): McpServer {
  const server = new McpServer({ name: 'pimote', version });
  server.registerTool(
    'pimote_docs',
    {
      description: 'List Pimote guides or pass a path to read one. For diagrams, charts and interactive answers in chat, read docs/shipped/markdown.md.',
      inputSchema: z.strictObject({ path: z.string().optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path }) => {
      if (path === undefined) {
        const index = PIMOTE_DOC_FILES.map((file) => `${file.path}: ${file.purpose}`).join('\n');
        return { content: [{ type: 'text', text: index }] };
      }
      const guide = PIMOTE_DOC_FILES.find((file) => file.path === path);
      if (!guide) {
        return { isError: true, content: [{ type: 'text', text: 'Unknown guide. Call pimote_docs without a path to list shipped guides.' }] };
      }
      const text = await readFile(new URL(guide.path, packageRoot), 'utf8');
      return { content: [{ type: 'text', text }] };
    },
  );
  return server;
}

export interface PimoteMcpBinding {
  server: ExternalMcpServer;
  snapshot?(): Array<PimoteEvent>;
  dispose?(): Promise<void>;
}

interface PimoteMcpOptions {
  serverId?: string;
  managerRoot?: string;
  delivery?: DeliveryServices;
  sendMessage?: (scope: DeliveryScope, target: string, message: string) => Promise<{ sessionId: string; outcome: string }>;
  askManager?: (scope: DeliveryScope, message: string) => Promise<{ sessionId: string; url: string }>;
  declareDone?: (scope: DeliveryScope, landed: Readonly<Record<string, string>>, assessment?: GoalAssessment) => void;
  getTask?: (cwd: string) => TaskWorkspace | undefined;
  doneCriteria?: () => string | undefined;
  getAppService?: () => AppService | undefined;
}

export async function createPimoteMcpEndpoint(listener: Pick<Server, 'address'>, options: PimoteMcpOptions = {}) {
  const version = await getVersion();
  const grants = new Map<string, { scope: DeliveryScope; delivery?: Awaited<ReturnType<typeof openDeliverySession>> }>();
  return {
    async register(scope: DeliveryScope): Promise<PimoteMcpBinding> {
      const { signal } = scope;
      signal.throwIfAborted();
      const address = listener.address();
      if (!address || typeof address === 'string') {
        throw new Error('Pimote needs a listening TCP port for MCP.');
      }
      const bearer = `Bearer ${randomBytes(32).toString('base64url')}`;
      const delivery = options.delivery && (await openDeliverySession(options.delivery, scope));
      grants.set(bearer, { scope, delivery });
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
      const tools = createTools(version);
      const { sendMessage, askManager } = options;
      if (sendMessage) {
        registerMcpTool(tools, sessionMessageTool, async ({ sessionId, message }, { signal }) => {
          signal.throwIfAborted();
          grant.scope.signal.throwIfAborted();
          if (!grant.scope.acceptsToolCalls()) {
            throw new Error('Session does not accept tool calls');
          }
          const result = await sendMessage(grant.scope, sessionId.trim(), message);
          return { content: jsonToolResult(result).content, structuredContent: result };
        });
      }
      if (askManager && (!options.managerRoot || grant.scope.cwd !== options.managerRoot)) {
        registerMcpTool(tools, askManagerTool, async ({ message }, { signal }) => {
          signal.throwIfAborted();
          grant.scope.signal.throwIfAborted();
          if (!grant.scope.acceptsToolCalls()) {
            throw new Error('Session does not accept tool calls');
          }
          const result = await askManager(grant.scope, message);
          return { content: jsonToolResult(result).content, structuredContent: result };
        });
      }
      if (options.declareDone) {
        const task = options.getTask?.(grant.scope.cwd);
        const assessedGoalVersion = goalVersion(task);
        const criteria = options.doneCriteria?.()?.trim() || DEFAULT_DONE_CRITERIA;
        const doneDef = sessionDoneToolDefinition(assessedGoalVersion, { criteria, taskGoal: task?.goal });
        registerMcpTool(tools, doneDef, async (params, { signal }) => {
          signal.throwIfAborted();
          grant.scope.signal.throwIfAborted();
          if (!grant.scope.acceptsToolCalls()) {
            throw new Error('Session does not accept tool calls');
          }
          try {
            const { landed, assessment } = parseSessionDoneParams(params, assessedGoalVersion);
            validateLandedCheckouts(task, landed);
            options.declareDone?.(grant.scope, landed, assessment);
            const result = { declared: true };
            return { content: jsonToolResult(result).content, structuredContent: result };
          } catch (error) {
            return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
          }
        });
      }
      if (grant.delivery) {
        registerDeliveryTools(tools, grant.delivery.actions);
      }
      if (options.getAppService) {
        const { sessionId, cwd, signal, acceptsToolCalls } = grant.scope;
        registerAppTools(tools, { serverId: options.serverId, getService: options.getAppService, sessionId, workspacePath: cwd, signal, acceptsToolCalls });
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
