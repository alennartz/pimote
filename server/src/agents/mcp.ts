import { resolve } from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import {
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  limitMcpContent,
  McpClient,
  mcpNamespace,
  mcpServerSummary,
  normalizeMcpInputSchema,
  StdioTransport,
  StreamableHttpTransport,
  toMcpModelContent,
  validateMcpServerConfig,
} from '@earendil-works/pi-mcp';

function isArguments(value: unknown): value is NonNullable<Parameters<McpClient['callTool']>[1]> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function variables(values: Record<string, string> = {}) {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      value.replaceAll(/\$\{(\w+)\}/g, (_, name: string) => {
        const variable = process.env[name];
        if (variable === undefined) {
          throw new Error(`Missing MCP environment variable ${name}`);
        }
        return variable;
      }),
    ]),
  );
}

export function checkMcp(server: string, raw: unknown) {
  const entry = validateMcpServerConfig(server, raw);
  if (entry.kind === 'invalid') {
    throw new Error(`Invalid MCP server ${server}: ${entry.error}`);
  }
  if (entry.config.enabled !== false && entry.kind === 'http' && entry.config.oauth) {
    throw new Error(`Agent MCP server ${server} requires headers instead of OAuth`);
  }
  return entry;
}

export async function loadMcp(server: string, raw: unknown, base: string, resources: AsyncDisposableStack) {
  const entry = checkMcp(server, raw);
  const { enabled, timeout, protocol, description } = entry.config;
  if (enabled === false) {
    return;
  }
  const transport =
    entry.kind === 'stdio'
      ? new StdioTransport({
          command: entry.config.command,
          args: entry.config.args,
          cwd: resolve(base, entry.config.cwd ?? '.'),
          env: variables(entry.config.env),
        })
      : new StreamableHttpTransport({ url: entry.config.url, headers: variables(entry.config.headers) });
  const client = new McpClient({ name: 'pimote', version: '1', protocol, requestTimeoutMs: (timeout ?? 60) * 1000 });
  resources.defer(() => client.close());
  try {
    await client.connect(transport);
    const namespace = mcpNamespace(server);
    const names = new Set<string>();
    const tools = (await client.listTools()).map((tool) => {
      const name = createMcpToolName(server, tool.name, (candidate) => names.has(candidate));
      names.add(name);
      const parameters = normalizeMcpInputSchema(tool.inputSchema);
      return defineTool({
        name,
        description: tool.description ?? tool.name,
        parameters,
        callers: isMcpInputSchemaDeclarable(parameters) ? undefined : ['tools'],
        async execute(args, _api, context) {
          if (!isArguments(args)) {
            throw new Error('MCP tool arguments must be an object');
          }
          const result = await client.callTool(tool.name, args, { signal: context.abortSignal });
          const { content } = await limitMcpContent(await toMcpModelContent(server, result));
          return { output: content, isError: result.isError };
        },
      });
    });
    return defineExtension({
      name: namespace,
      namespace: { name: namespace, description: mcpServerSummary(description, client.instructions) || server },
      tools,
    });
  } catch (error) {
    throw new Error(`Cannot connect to Agent MCP server ${server}. Check the server configuration and credentials.`, { cause: error });
  }
}
