import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { HarnessModelCatalog } from './harness-model-catalog.js';
import { PIMOTE_STATE_DIR } from './paths.js';
import { serverId } from './federation/config.js';
import { unqualify } from './federation/identity.js';
import { Federation } from './federation/server.js';
import type { WebSocket } from 'ws';
import type { PimoteConfig } from './config.js';
import type { EventSocket, PimoteConversationManager } from './conversation-manager.js';
import type { ConversationRecords } from './conversation-records.js';
import type { PushNotificationService } from './push-notification.js';
import type { FileConversationMetadataStore } from './conversation-metadata.js';
import { WsHandler, takeOverClientSlot } from './ws-handler.js';
import type { ClientRegistry, WsServerDependencies } from './ws-handler.js';
import { securityKeys } from './browser/security-key/index.js';
import { browserSockets } from './browser/sockets.js';
import { startWebSocketHeartbeat } from './ws-heartbeat.js';
import type { RepoIndex } from './repo-index.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import type { WorkspaceListingService } from './workspace-listing.js';
import type { VoiceOrchestrator } from './voice-orchestrator.js';
import { serveStaticHostRoute } from './static-host/index.js';
import type { StaticHostRegistry } from './static-host/index.js';
import { applyAppNameToHtml, applyAppNameToManifest, applyDefaultThemeColorsToManifest, resolveAppName } from './branding.js';
import { serveFileDownloadRoute } from './file-download/index.js';
import { notifyDownloadOffer } from './file-download/notification.js';
import { summarizeWorkspaceActivity } from './workspace-live-activity.js';
import type { DownloadManager } from './file-download/index.js';
import type { UserProfiles } from './user-profiles.js';
import type { ThemeCatalog } from './theme-catalog.js';
import { defaultThemeBackground } from './theme-catalog.js';
import crypto from 'node:crypto';
import type {
  UpdateAvailableEvent,
  VersionMismatchEvent,
  ServerCapabilitiesEvent,
  ThemeCatalogChangedEvent,
  AppsChangedEvent,
  ChangeHistoryChangedEvent,
} from '../../shared/dist/index.js';
import type { AppService } from './apps/index.js';
import { createAppIconProxy } from './apps/icon-proxy.js';
import type { UpdateChecker } from './update-check.js';
import { resolveUserName } from '../../shared/dist/index.js';
import { handleImageHttpRoute } from './image-http.js';
import { handleAttachmentHttpRoute } from './server-attachments.js';
import { svgScriptPolicy } from './svg-script-policy.js';
import { ThemePreferences } from './theme-preferences.js';
import { ExternalConversations } from './external-conversations.js';
import { describeHarnesses, NATIVE_HARNESS_ID } from './conversation-features.js';
import { buildExternalHostContext } from './conversation-host-context.js';
import { resolveFallbackRecapModel } from './conversation-recap.js';
import { createPimoteMcpEndpoint } from './pimote-mcp.js';
import { createExternalConversationManagement } from './external-conversation-management.js';
import { prepareExternalWorkspace } from './external-workspace.js';
import { ConversationOrchestrator } from './conversation-orchestrator.js';
import { ConversationStore } from './conversation-store.js';
import { generateCompactionCheckpoint } from './conversation-distill.js';
import { resolveConversationAcrossWorkspaces } from './conversation-records.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

function appsChangedEvent(snapshot: ReturnType<AppService['snapshot']>, enabled: boolean): AppsChangedEvent {
  return { type: 'apps_changed', apps: enabled ? snapshot.apps : [], sync: snapshot.sync };
}

/** Directory holding the built client bundle. Resolved per call so tests can point it elsewhere. */
function clientDir(): string {
  return process.env.CLIENT_DIR || join(__dirname, '..', '..', 'client', 'build');
}

/** Read the SvelteKit build version from _app/version.json. Returns null if unavailable. */
async function loadClientVersion(): Promise<string | null> {
  try {
    const raw = await readFile(join(clientDir(), '_app', 'version.json'), 'utf8');
    const data: unknown = JSON.parse(raw);
    if (data === null || typeof data !== 'object' || !('version' in data)) {
      return null;
    }
    return typeof data.version === 'string' ? data.version : null;
  } catch {
    return null;
  }
}

const CONTROL_DOCUMENT_CSP = "frame-ancestors 'none'";
const NO_STORE_CACHE_HEADERS = {
  'Cache-Control': 'no-cache, no-store, must-revalidate',
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
} as const;
const COMPRESS_MIN_BYTES = 512;
const MAX_IMMUTABLE_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_IMMUTABLE_ENTRY_BYTES = 8 * 1024 * 1024;
const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

type ContentEncoding = 'br' | 'gzip' | null;

interface ImmutableAssetEntry {
  mime: string;
  etag: string;
  raw: Buffer;
  gzip?: Buffer;
  br?: Buffer;
  bytes: number;
}

const immutableAssetCache = new Map<string, ImmutableAssetEntry>();
let immutableAssetCacheBytes = 0;

function isCompressibleMime(mime: string): boolean {
  const base = mime.split(';', 1)[0].trim().toLowerCase();
  return base.startsWith('text/') || base === 'application/javascript' || base === 'application/json' || base === 'image/svg+xml' || base === 'application/manifest+json';
}

function negotiateEncoding(req: http.IncomingMessage): ContentEncoding {
  const header = req.headers['accept-encoding'];
  if (typeof header !== 'string' || !header) {
    return null;
  }
  let brQ = -1;
  let gzipQ = -1;
  for (const part of header.split(',')) {
    const [rawToken, ...params] = part.trim().split(';');
    const token = rawToken.trim().toLowerCase();
    if (token !== 'br' && token !== 'gzip') {
      continue;
    }
    let q = 1;
    for (const param of params) {
      const [key, val] = param.trim().split('=');
      if (key?.trim().toLowerCase() === 'q' && val !== undefined) {
        const parsed = Number.parseFloat(val);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === 'br' && q > brQ) {
      brQ = q;
    } else if (token === 'gzip' && q > gzipQ) {
      gzipQ = q;
    }
  }
  if (brQ > 0 && brQ >= gzipQ) {
    return 'br';
  }
  if (gzipQ > 0) {
    return 'gzip';
  }
  return null;
}

function normalizeEtag(tag: string): string {
  return tag.trim().replace(/^W\//, '');
}

function etagMatches(ifNoneMatch: string | Array<string> | undefined, etag: string): boolean {
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  if (!header) {
    return false;
  }
  const trimmed = header.trim();
  if (trimmed === '*') {
    return true;
  }
  const target = normalizeEtag(etag);
  return trimmed.split(',').some((candidate) => normalizeEtag(candidate) === target);
}

function bufferEtag(body: Buffer): string {
  return `"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
}

async function compressBuffer(raw: Buffer, encoding: 'br' | 'gzip'): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliAsync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
  }
  return gzipAsync(raw);
}

function evictImmutableCacheOverflow(): void {
  while (immutableAssetCacheBytes > MAX_IMMUTABLE_CACHE_BYTES && immutableAssetCache.size > 0) {
    const oldestKey = immutableAssetCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    const oldest = immutableAssetCache.get(oldestKey);
    immutableAssetCache.delete(oldestKey);
    if (oldest) {
      immutableAssetCacheBytes -= oldest.bytes;
    }
  }
}

function touchImmutableEntry(key: string, entry: ImmutableAssetEntry): void {
  immutableAssetCache.delete(key);
  immutableAssetCache.set(key, entry);
}

async function sendBufferedResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  raw: Buffer,
  mime: string,
  etag: string,
  baseHeaders: StaticResponseHeaders,
  cachedEntry?: ImmutableAssetEntry,
): Promise<void> {
  const compressible = isCompressibleMime(mime);
  const headers: StaticResponseHeaders = {
    ...baseHeaders,
    'Content-Type': mime,
    ETag: etag,
  };
  if (compressible) {
    headers.Vary = 'Accept-Encoding';
  }

  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  let body = raw;
  const encoding = compressible && raw.length >= COMPRESS_MIN_BYTES ? negotiateEncoding(req) : null;
  if (encoding) {
    let compressed = cachedEntry ? cachedEntry[encoding] : undefined;
    if (!compressed) {
      compressed = await compressBuffer(raw, encoding);
      if (cachedEntry && compressed.length <= MAX_IMMUTABLE_ENTRY_BYTES) {
        cachedEntry[encoding] = compressed;
        cachedEntry.bytes += compressed.length;
        immutableAssetCacheBytes += compressed.length;
        evictImmutableCacheOverflow();
      }
    }
    body = compressed;
    headers['Content-Encoding'] = encoding;
  }

  headers['Content-Length'] = String(body.length);
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
}

interface MimeTypeMap {
  [extension: string]: string;
}

interface StaticResponseHeaders {
  [headerName: string]: string;
}

const MIME_TYPES: MimeTypeMap = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Try to serve a static file from the client dir. Returns true if served.
 * Branded surfaces (PWA manifest, HTML shell) are rewritten to `appName`.
 * The manifest's launch colors follow the default theme background when supplied.
 */
async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, appName: string, defaultThemeBackground?: string): Promise<boolean> {
  const requestUrl = req.url;
  if (requestUrl === undefined) {
    return false;
  }
  const urlPath = requestUrl === '/' ? '/index.html' : requestUrl.split('?')[0];
  const dir = clientDir();
  const filePath = join(dir, urlPath);

  // Prevent directory traversal — ensure path is within the client dir
  if (!filePath.startsWith(dir + '/') && filePath !== dir) {
    return false;
  }

  const isImmutable = urlPath.startsWith('/_app/immutable/');
  if (isImmutable) {
    const cached = immutableAssetCache.get(filePath);
    if (cached) {
      touchImmutableEntry(filePath, cached);
      const svgPolicy = svgScriptPolicy(cached.mime);
      await sendBufferedResponse(
        req,
        res,
        cached.raw,
        cached.mime,
        cached.etag,
        {
          'Content-Security-Policy': svgPolicy ? `${CONTROL_DOCUMENT_CSP}; ${svgPolicy}` : CONTROL_DOCUMENT_CSP,
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
        cached,
      );
      return true;
    }
  }

  try {
    const stats = await stat(filePath);
    if (stats.isFile()) {
      const ext = extname(filePath);
      const mime = MIME_TYPES[ext] || 'application/octet-stream';
      const rawFile = await readFile(filePath);
      const svgPolicy = svgScriptPolicy(mime);
      const headers: StaticResponseHeaders = {
        'Content-Security-Policy': svgPolicy ? `${CONTROL_DOCUMENT_CSP}; ${svgPolicy}` : CONTROL_DOCUMENT_CSP,
      };

      let body = rawFile;
      let dynamicBody = false;
      if (urlPath === '/pwa/manifest.json') {
        const branded = applyAppNameToManifest(rawFile.toString('utf8'), appName);
        body = Buffer.from(defaultThemeBackground !== undefined ? applyDefaultThemeColorsToManifest(branded, defaultThemeBackground) : branded, 'utf8');
        dynamicBody = true;
      } else if (ext === '.html') {
        body = Buffer.from(applyAppNameToHtml(rawFile.toString('utf8'), appName), 'utf8');
        dynamicBody = true;
      }

      // HTML, SW, and manifest must not be cached by CDN/proxies.
      // Immutable hashed assets (_app/immutable/) are safe to cache.
      let cachedEntry: ImmutableAssetEntry | undefined;
      if (urlPath === '/sw.js' || urlPath === '/pwa/manifest.json' || ext === '.html') {
        Object.assign(headers, NO_STORE_CACHE_HEADERS);
      } else if (isImmutable) {
        headers['Cache-Control'] = 'public, max-age=31536000, immutable';
      }

      const etag = dynamicBody || isImmutable ? bufferEtag(body) : `W/"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`;
      if (isImmutable && !dynamicBody && body.length <= MAX_IMMUTABLE_ENTRY_BYTES) {
        cachedEntry = { mime, etag, raw: body, bytes: body.length };
        immutableAssetCache.set(filePath, cachedEntry);
        immutableAssetCacheBytes += cachedEntry.bytes;
        evictImmutableCacheOverflow();
      }

      await sendBufferedResponse(req, res, body, mime, etag, headers, cachedEntry);
      return true;
    }
  } catch {
    // File not found — fall through
  }
  return false;
}

/** Serve index.html as SPA fallback. */
async function serveFallback(req: http.IncomingMessage, res: http.ServerResponse, appName: string): Promise<void> {
  try {
    const indexPath = join(clientDir(), 'index.html');
    const content = await readFile(indexPath, 'utf8');
    const body = Buffer.from(applyAppNameToHtml(content, appName), 'utf8');
    await sendBufferedResponse(req, res, body, 'text/html; charset=utf-8', bufferEtag(body), {
      'Content-Security-Policy': CONTROL_DOCUMENT_CSP,
      ...NO_STORE_CACHE_HEADERS,
    });
  } catch {
    const body = JSON.stringify({ error: 'not found' });
    res.writeHead(404, {
      'Content-Type': 'application/json',
      'Content-Security-Policy': CONTROL_DOCUMENT_CSP,
      'Content-Length': String(Buffer.byteLength(body)),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
}

interface OrchestratorRef {
  current: ConversationOrchestrator | undefined;
}

export interface PimoteServer {
  httpServer: http.Server;
  wss: WebSocketServer;
  clientRegistry: ClientRegistry;
  start(port: number, host?: '127.0.0.1'): Promise<number>;
  externalConversationManagement?: ReturnType<typeof createExternalConversationManagement>;
  closeExternalConversations?(): Promise<void>;
  close(): Promise<void>;
}

export async function createServer(
  config: PimoteConfig,
  conversationManager: PimoteConversationManager,
  conversationRecords: ConversationRecords,
  pushNotificationService: PushNotificationService,
  conversationMetadataStore: FileConversationMetadataStore,
  voiceOrchestrator: VoiceOrchestrator | undefined,
  staticHostRegistry: StaticHostRegistry,
  fileDownloads: DownloadManager,
  updateChecker?: UpdateChecker,
  repoIndex?: RepoIndex,
  workspaceRegistry?: WorkspaceRegistry,
  workspaceListing?: WorkspaceListingService,
  globalSettings?: WsServerDependencies,
  userProfiles?: UserProfiles,
  themeCatalog?: Pick<ThemeCatalog, 'snapshot' | 'onChange' | 'setDefaultTheme'>,
  appService?: AppService,
): Promise<PimoteServer> {
  const topology = globalSettings?.topology;
  const localId = topology?.id ?? serverId(PIMOTE_STATE_DIR);
  const clientRegistry: ClientRegistry = new Map();
  if (userProfiles) {
    userProfiles.onNotificationChange = (state) => WsHandler.sendToUser(clientRegistry, state.user, state);
    userProfiles.onNotificationRemoval = (state) => pushNotificationService.scheduleSync(state.user);
  }
  const effectiveThemeCatalog = themeCatalog ?? globalSettings?.themeCatalog;
  const effectiveAppService = appService ?? globalSettings?.appService;
  const currentAppService = (): AppService | undefined => globalSettings?.getAppService?.() ?? effectiveAppService;
  const resolveAppService = (): AppService | undefined => {
    const service = currentAppService();
    return service?.isEnabled() === false ? undefined : service;
  };
  const serveAppIconRoute =
    effectiveAppService || globalSettings?.getAppService
      ? createAppIconProxy({
          source: { get: (slug) => resolveAppService()?.get(slug) },
          getBlockedLocalPorts: () => {
            const service = resolveAppService();
            if (!service) {
              throw new Error('Apps gateway is not configured');
            }
            return service.getBlockedLocalPorts();
          },
        })
      : undefined;
  const readConfig = (): PimoteConfig => globalSettings?.configRuntime?.snapshot() ?? config;
  const readAppName = (): string => resolveAppName(readConfig());
  const clientVersion = await loadClientVersion();
  if (clientVersion) {
    console.log(`[pimote] Client build version: ${clientVersion}`);
  } else {
    console.warn(`[pimote] Could not read client build version from ${clientDir()}/_app/version.json`);
  }
  async function serveAsset(req: http.IncomingMessage, res: http.ServerResponse) {
    if ((await handleAttachmentHttpRoute(req, res, localId)) || (await handleImageHttpRoute(req, res))) {
      return true;
    }
    if (req.method === 'GET' && (req.url?.startsWith('/d/') || req.url?.startsWith('/api/downloads/'))) {
      return serveFileDownloadRoute(req, res, fileDownloads);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && req.url?.startsWith('/s/')) {
      return serveStaticHostRoute(req, res, staticHostRegistry);
    }
    return false;
  }
  const keys = securityKeys();
  const httpServer = http.createServer((req, res) => {
    if (keys && req.headers.host?.toLowerCase() === keys.host) {
      res.writeHead(421).end();
      return;
    }
    void (async () => {
      if (federation?.http(req, res)) {
        return;
      }
      if (req.url?.startsWith('/_federation/')) {
        res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
        return;
      }
      if (req.url === '/mcp') {
        if (mcp) {
          await mcp.handle(req, res);
        } else {
          res.writeHead(404).end();
        }
        return;
      }

      if (await serveAsset(req, res)) {
        return;
      }

      // App icons are proxied same-origin so the browser never loads cross-origin images.
      if (serveAppIconRoute && (await serveAppIconRoute(req, res))) {
        return;
      }

      // 1. Health check
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      // 2. VAPID public key for push notification subscription
      if (req.method === 'GET' && req.url === '/api/vapid-key') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ publicKey: readConfig().vapidPublicKey ?? '' }));
        return;
      }

      // 3c. Static file lookup
      if (req.method === 'GET' || req.method === 'HEAD') {
        const served = await serveStatic(req, res, readAppName(), defaultThemeBackground(effectiveThemeCatalog?.snapshot()));
        if (served) {
          return;
        }
      }

      // 4. SPA fallback — serve index.html for unmatched GET/HEAD routes
      if (req.method === 'GET' || req.method === 'HEAD') {
        await serveFallback(req, res, readAppName());
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    })().catch((error: unknown) => {
      console.error('[pimote] HTTP request failed:', error);
      if (res.headersSent) {
        res.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal server error' }));
    });
  });

  // Wire up conversation manager callbacks for sidebar broadcasts. Status and close
  // callbacks also invalidate the workspace listing's conversation-derived metadata for
  // the affected workspace — conversation activity, so no workspace delta.
  const publishNativeSidebar = (conversationId: string, workspacePath: string) =>
    WsHandler.broadcastSidebarUpdate(conversationId, workspacePath, conversationManager, clientRegistry, externalWorkspaceActivity(workspacePath));
  conversationManager.onStatusChange = (conversationId, workspacePath) => {
    workspaceListing?.invalidateConversationMetadata([workspacePath]);
    publishNativeSidebar(conversationId, workspacePath);
  };
  conversationManager.onConversationClosed = conversationManager.onStatusChange;
  conversationManager.onGitBranchChange = publishNativeSidebar;
  // A re-key collision evicts the existing slot before the runtime is disposed.
  conversationManager.onSlotEvicted = (conversationId) => {
    const slot = conversationManager.getSlot(conversationId);
    if (!slot) {
      return;
    }
    for (const clientId of slot.observers.keys()) {
      clientRegistry.get(clientId)?.sendConversationClosedEvent(conversationId, 'replaced');
    }
  };

  // A shared rekey moves every holder's profile link to the new id and tells
  // each affected user's connections. Observing connections are excluded —
  // they are about to receive conversation_replaced and apply the swap locally.
  // The hook fires even for observerless slots, so holders follow extension-
  // and voice-driven switches too.
  conversationManager.onSlotRekeyed = (oldId, newId, workspacePath, observerClientIds) => {
    if (!userProfiles) {
      return;
    }
    return WsHandler.relinkConversationAcrossRekey(userProfiles, clientRegistry, oldId, newId, workspacePath, observerClientIds);
  };

  // Workspace registry mutations (update / createHub / membership) report the
  // exact changed/removed paths (their targets plus derived dependents) and
  // broadcast through the same delta channel. The listing service builds the
  // delta; the emitter only sends it.
  workspaceRegistry?.onChange((change) => {
    WsHandler.broadcastWorkspacesChanged(workspaceListing, change.changedPaths, change.removedPaths, clientRegistry);
  });

  // A stale-serve background refresh of the repo index (listing/status TTL
  // expiry) rides the same channel with its concrete change targets, but only
  // when the recomputed view differs from what the stale serve returned.
  repoIndex?.setOnRefreshed((change) => {
    if (workspaceRegistry) {
      WsHandler.broadcastWorkspacesChanged(workspaceListing, change.changedPaths, change.removedPaths, clientRegistry);
    }
  });

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 1024,
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
    },
  });
  const browsers = browserSockets(clientRegistry, keys);
  const stopChangeHistorySubscription = globalSettings?.changeHistoryRecorder?.onChange((conversationId, historyId) => {
    const event: ChangeHistoryChangedEvent = { type: 'change_history_changed', conversationId, historyId };
    WsHandler.broadcastEvent(clientRegistry, event);
  });
  const themePreferences = effectiveThemeCatalog && userProfiles ? new ThemePreferences({ catalog: effectiveThemeCatalog, profiles: userProfiles }) : undefined;
  function registerClient(ws: EventSocket & { close(): void }, clientId: string, user: string, invites: boolean, role?: { shareManager: boolean } | Federation) {
    const handler = new WsHandler(
      config.managerRoot,
      conversationManager,
      conversationRecords,
      ws,
      pushNotificationService,
      conversationMetadataStore,
      clientId,
      clientRegistry,
      voiceOrchestrator,
      repoIndex,
      workspaceRegistry,
      workspaceListing,
      globalSettings?.reloadPimoteExtensions,
      globalSettings,
      userProfiles,
      user,
      themePreferences,
      effectiveAppService,
      invites,
      role,
      localId,
      externalConversations,
      conversationOrchestrator,
    );
    takeOverClientSlot(clientRegistry, clientId, handler);
    return handler;
  }

  const federation =
    topology &&
    new Federation(
      topology,
      clientRegistry,
      (socket, { clientId, user, invites, shareManager }) => {
        const handler = registerClient(socket, clientId, user, invites, { shareManager: shareManager === true });
        if (userProfiles) {
          handler.sendToClient(WsHandler.userConversationsEvent(userProfiles, user));
        }
        return handler;
      },
      conversationManager.delivery,
      globalSettings?.workQueue,
      userProfiles,
      () => globalSettings?.conversations?.changed(),
    );
  const stopThemeCatalogSubscription = effectiveThemeCatalog?.onChange((snapshot) => {
    const event: ThemeCatalogChangedEvent = { type: 'theme_catalog_changed', revision: snapshot.revision };
    WsHandler.broadcastEvent(clientRegistry, event);
  });
  const stopAppsSubscription = effectiveAppService?.onChange((snapshot) => {
    const event = appsChangedEvent(snapshot, effectiveAppService?.isEnabled() ?? false);
    WsHandler.broadcastEvent(clientRegistry, event);
  });

  // Liveness heartbeat — see ws-heartbeat.ts for why this exists. 20s sits
  // under the ~30s idle drops observed through some proxy paths.
  const heartbeat = startWebSocketHeartbeat(wss, 20_000);
  const reportStore = globalSettings?.externalReportStore;
  const mcp = globalSettings?.getExternalHarnesses
    ? await createPimoteMcpEndpoint(httpServer, {
        serverId: localId,
        managerRoot: config.managerRoot,
        getAppService: currentAppService,
        sendMessage:
          conversationManager.delivery &&
          ((scope, target, message) => {
            const sender = { conversationId: scope.conversationId, conversationName: externalConversations?.getSummary(scope.conversationId)?.name, workspacePath: scope.cwd };
            return conversationManager.delivery.sendFrom(sender, target, message);
          }),
        askManager:
          conversationManager.delivery &&
          (async (scope, message) => {
            const sender = { conversationId: scope.conversationId, conversationName: externalConversations?.getSummary(scope.conversationId)?.name, workspacePath: scope.cwd };
            const conversationId = await conversationManager.delivery.askFrom(sender, message);
            return { conversationId, url: `/conversations/${encodeURIComponent(conversationId)}` };
          }),
        declareDone:
          globalSettings.rotationFacts &&
          ((scope, landed, assessment) => {
            const slot = externalConversations?.getLive(scope.conversationId);
            if (!slot) {
              throw new Error('Only the running coding conversation can declare Done.');
            }
            slot.declareDone(landed, assessment);
          }),
        getTask: (cwd) => globalSettings.taskWorkspaces?.getByPath(cwd),
        delivery: reportStore && {
          downloads: fileDownloads,
          registry: staticHostRegistry,
          store: reportStore,
          notifyDownload: (scope, event) => {
            const name = externalConversations?.getLive(scope.conversationId)?.summary().name;
            void notifyDownloadOffer(event, scope.cwd, name, (payload) => pushNotificationService.notify(payload));
          },
        },
      })
    : undefined;
  async function prepareCodingWorkspace(workspacePath: string) {
    const tasks = globalSettings?.taskWorkspaces;
    await tasks?.verify(workspacePath);
    await prepareExternalWorkspace(workspacePath, workspaceRegistry, repoIndex, tasks, conversationManager);
  }
  const conversationOrchestratorRef: OrchestratorRef = { current: undefined };
  const externalConversations: ExternalConversations | undefined =
    globalSettings?.getExternalHarnesses && globalSettings.externalConversationsDirectory && mcp
      ? await ExternalConversations.load({
          directory: globalSettings.externalConversationsDirectory,
          conversations: globalSettings.conversations,
          prepareExternalWorkspace: prepareCodingWorkspace,
          harnesses: globalSettings.getExternalHarnesses,
          rotation: globalSettings.rotation,
          rotationFacts: globalSettings.rotationFacts,
          onArchiveAfterReply: globalSettings.onArchiveAfterReply,
          registerMcp: (scope, context) => mcp.register(scope, context),
          modelCatalog: globalSettings.harnessModelCatalog,
          onModelsCatalogChanged: globalSettings.onModelsCatalogChanged,
          distillCompaction: ({ messages, customInstructions, signal }) =>
            generateCompactionCheckpoint({
              messages,
              modelRuntime: conversationManager.getModelRuntime(),
              recapModel: readConfig().recapModel,
              customPrompt: customInstructions,
              signal,
            }),
          hasConversationTree: (conversationId) => conversationOrchestratorRef.current?.hasTreeSync(conversationId) ?? false,
          hostContext: (conversationId, cwd) =>
            buildExternalHostContext(conversationId, cwd, {
              getTask: (path) => globalSettings.taskWorkspaces?.getByPath(path),
              primaryFor: (path) => globalSettings.taskWorkspaces?.primaryFor?.(path) ?? globalSettings.taskWorkspaces?.getByPath(path)?.primary,
              doneEnabled: () => !!globalSettings.rotationFacts,
              doneCriteria: () => globalSettings.configRuntime?.snapshot().conversationDoneCriteria ?? config.conversationDoneCriteria,
            }),
          changeHistoryRecorder: globalSettings.changeHistoryRecorder,
          notify: (payload) => pushNotificationService.notify(payload),
          recapAvailable: () => {
            const modelRuntime = conversationManager.getModelRuntime?.();
            return !!(userProfiles && modelRuntime && resolveFallbackRecapModel(modelRuntime, globalSettings.configRuntime?.snapshot().recapModel));
          },
          recordParticipation: userProfiles ? (username, conversationId, entryId) => userProfiles.recordParticipation(username, conversationId, entryId) : undefined,
          onStatusChange: (slot, activityChanged) => {
            if (activityChanged) {
              globalSettings.refreshRotation?.(slot.id, slot.workspacePath);
            }
            const summary = slot.summary();
            const { gitBranch, gitScope } = slot.meta();
            const native = conversationManager.getAllConversations().filter((live) => live.workspacePath === slot.workspacePath);
            const activity = summarizeWorkspaceActivity([...native.map(({ slotState }) => slotState), ...externalWorkspaceActivity(slot.workspacePath)]);
            workspaceListing?.invalidateConversationMetadata([slot.workspacePath]);
            for (const handler of clientRegistry.values()) {
              handler.sendToClient({
                type: 'conversation_state_changed',
                conversationId: slot.id,
                workspacePath: slot.workspacePath,
                harnessId: slot.harnessId,
                harnessLabel: slot.harnessLabel,
                features: summary.features,
                liveStatus: summary.liveStatus ?? null,
                connectedClientId: null,
                ...activity,
                gitBranch: gitScope === undefined ? undefined : gitBranch,
                gitScope,
                conversationName: summary.name ?? '',
                firstMessage: summary.firstMessage,
                messageCount: summary.messageCount,
              });
            }
          },
        })
      : undefined;
  const externalWorkspaceActivity = (workspacePath: string) => externalConversations?.workspaceActivity(workspacePath) ?? [];
  const conversationStore = globalSettings?.conversationStore ?? new ConversationStore(join(PIMOTE_STATE_DIR, 'conversations'));
  const conversationOrchestrator = new ConversationOrchestrator({
    conversationManager,
    externalConversations,
    conversationStore,
    conversationRecords,
    beginOpen: (path) => globalSettings?.taskWorkspaces?.beginOpen(path),
    getExternalHarnesses: () => globalSettings?.getExternalHarnesses?.() ?? [],
    getConfig: readConfig,
    modelCatalog: globalSettings?.harnessModelCatalog ?? new HarnessModelCatalog({ stateDirectory: PIMOTE_STATE_DIR, modelRuntime: conversationManager.getModelRuntime?.() }),
    preparePiWorkspace: async (workspacePath) => {
      const tasks = globalSettings?.taskWorkspaces;
      if (!tasks?.getByPath(workspacePath)) {
        await tasks?.verify(workspacePath);
        await repoIndex?.runOpenHooks(workspacePath);
      }
      if (await conversationManager.agentFolder?.(workspacePath)) {
        throw new Error('Agent workspaces have one pinned conversation');
      }
    },
    prepareExternalWorkspace: prepareCodingWorkspace,
    findPiConversationRecord: async (conversationId, workspacePath) => {
      if (workspacePath) {
        const filePath = await conversationRecords.resolveConversationPath(workspacePath, conversationId);
        if (filePath) {
          return { workspacePath, sessionFilePath: filePath };
        }
      }
      const listed = workspaceRegistry ? (await workspaceRegistry.listLazy()).map((workspace) => workspace.path) : [];
      const taskPaths = globalSettings?.taskWorkspaces?.paths() ?? [];
      return resolveConversationAcrossWorkspaces(conversationRecords, [...listed, ...taskPaths], config.managerRoot, conversationId);
    },
    onHarnessSwitched: async (event) => {
      for (const handler of clientRegistry.values()) {
        if (handler.hasSubscribedConversation(event.conversationId)) {
          await handler.reattachAfterHarnessSwitch(event);
        }
      }
      workspaceListing?.invalidateConversationMetadata([event.workspacePath]);
      if (event.toHarnessId === NATIVE_HARNESS_ID) {
        publishNativeSidebar(event.conversationId, event.workspacePath);
      } else {
        const slot = externalConversations?.getLive(event.conversationId);
        if (slot) {
          const summary = slot.summary();
          const { gitBranch, gitScope } = slot.meta();
          const native = conversationManager.getAllConversations().filter((live) => live.workspacePath === slot.workspacePath);
          const activity = summarizeWorkspaceActivity([...native.map(({ slotState }) => slotState), ...externalWorkspaceActivity(slot.workspacePath)]);
          for (const handler of clientRegistry.values()) {
            handler.sendToClient({
              type: 'conversation_state_changed',
              conversationId: slot.id,
              workspacePath: slot.workspacePath,
              harnessId: slot.harnessId,
              harnessLabel: slot.harnessLabel,
              features: summary.features,
              liveStatus: summary.liveStatus ?? null,
              connectedClientId: null,
              ...activity,
              gitBranch: gitScope === undefined ? undefined : gitBranch,
              gitScope,
              conversationName: summary.name ?? '',
              firstMessage: summary.firstMessage,
              messageCount: summary.messageCount,
            });
          }
        }
      }
    },
    linkConversationForUser: async (username, conversationId, workspacePath) => {
      if (!userProfiles) {
        throw new Error('The work queue is unavailable.');
      }
      if (await userProfiles.link(username, { conversationId, workspacePath }, 'start')) {
        WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistry, username);
      }
    },
    broadcastConversationEvent: (conversationId, event) => {
      for (const handler of clientRegistry.values()) {
        if (handler.hasSubscribedConversation(conversationId)) {
          handler.sendToClient(event);
        }
      }
    },
  });
  conversationOrchestratorRef.current = conversationOrchestrator;
  await conversationOrchestrator.initialize();
  const externalConversationManagement =
    externalConversations &&
    createExternalConversationManagement(externalConversations, {
      beginOpen: (path) => globalSettings?.taskWorkspaces?.beginOpen(path),
      prepare: prepareCodingWorkspace,
      opened: async (slot, username, reason) => {
        if (username === undefined) {
          await WsHandler.announceManagedExternalConversation(slot, conversationManager, workspaceRegistry, clientRegistry, externalWorkspaceActivity(slot.workspacePath).length);
        } else if (userProfiles && (await userProfiles.link(username, { conversationId: slot.id, workspacePath: slot.workspacePath }, reason))) {
          WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistry, username);
        }
      },
      archived: async (conversationId, workspacePath, archived) => {
        if (archived) {
          await globalSettings?.conversations?.archiveGuests(conversationId);
          await WsHandler.unlinkExternalConversationForObservers(conversationId, clientRegistry, userProfiles, 'archived');
        } else if (userProfiles) {
          for (const user of await userProfiles.resumeArchived(conversationId)) {
            WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistry, user);
          }
        }
        globalSettings?.refreshRotation?.(conversationId, workspacePath);
        workspaceListing?.invalidateConversationMetadata([workspacePath]);
        for (const handler of clientRegistry.values()) {
          handler.sendToClient({ type: 'conversation_archived', conversationId, workspacePath, archived });
        }
      },
    });

  httpServer.on('upgrade', (req, socket, head) => {
    if (keys && req.headers.host?.toLowerCase() === keys.host) {
      socket.destroy();
      return;
    }
    // Only pathname/searchParams are read, so a fixed base is sufficient — and
    // avoids an uncaught `new URL` throw when a malformed Host header arrives.
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname === '/ws/browser') {
      const conversationId = url.searchParams.get('conversationId');
      if (conversationId) {
        url.searchParams.set('conversationId', unqualify(localId, conversationId));
      }
    }
    if (federation?.upgrade(req, socket, head, url)) {
      return;
    }
    if (url.pathname === '/ws/browser') {
      browsers.upgrade(req, socket, head, url.searchParams);
    } else if (url.pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    ws.on('error', (err) => {
      console.error('[pimote] WebSocket error:', err);
    });

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      ws.close();
      return;
    }
    const clientId = url.searchParams.get('clientId')?.trim() || crypto.randomUUID();
    const user = resolveUserName(url.searchParams.get('user'));
    type InboundFrameType = 'pong' | 'message' | 'ping';
    interface InboundFrameState {
      type: InboundFrameType | null;
      at: number | null;
    }
    const inboundState: InboundFrameState = { type: null, at: null };
    const recordInboundFrame = (type: InboundFrameType): void => {
      inboundState.type = type;
      inboundState.at = Date.now();
    };
    ws.on('pong', () => recordInboundFrame('pong'));
    ws.on('ping', () => recordInboundFrame('ping'));
    heartbeat.track(ws, (details) => {
      console.warn(
        `[pimote] WebSocket heartbeat termination (clientId=${clientId}, consecutiveMisses=${details.consecutiveMisses}, lastInboundType=${details.lastInboundType ?? 'none'}, lastInboundAgeMs=${details.lastInboundAgeMs ?? 'none'})`,
      );
    });
    console.log(`[pimote] WebSocket client connected (clientId=${clientId}, user=${user})`);

    // Version check — if the client's build version doesn't match the server's,
    // send a version_mismatch event and close. The client will reload.
    const incomingVersion = url.searchParams.get('version');
    if (clientVersion && incomingVersion && incomingVersion !== clientVersion) {
      console.log(`[pimote] Version mismatch: client=${incomingVersion}, server=${clientVersion} — requesting reload`);
      const event: VersionMismatchEvent = { type: 'version_mismatch', serverVersion: clientVersion };
      ws.send(JSON.stringify(event), () => ws.close());
      return;
    }

    const handler = registerClient(ws, clientId, user, url.searchParams.get('conversationInvites') === '1', federation);

    // Advertise capabilities once per connection so clients can hide
    // affordances for disabled features. Voice is enabled iff an
    // orchestrator was wired at boot (it is only built when speechmux is
    // configured — see voice-orchestrator-boot.ts).
    const capabilities: ServerCapabilitiesEvent = globalSettings?.capabilities?.() ?? {
      type: 'server_capabilities',
      voice: voiceOrchestrator !== undefined,
      apps: resolveAppService() !== undefined,
      harnesses: describeHarnesses(globalSettings?.getExternalHarnesses?.()),
      tagSnippets: [],
    };
    handler.sendToClient(capabilities);
    const service = currentAppService();
    if (service) {
      handler.sendToClient(appsChangedEvent(service.snapshot(), service.isEnabled()));
    }

    // Connect burst: the user's profile — open-conversation set, chip order, and
    // selected conversation — with the derived freshness flag. `fresh` gates the
    // client's one-time migration of its pre-existing local set; a reconnecting
    // client lands on `selectedConversationId` without replaying missed follows.
    if (userProfiles) {
      handler.sendToClient(WsHandler.userConversationsEvent(userProfiles, user));
      handler.sendToClient(userProfiles.notificationState(user));
    }

    ws.on('message', (data) => {
      recordInboundFrame('message');
      handler.handleMessage(data.toString()).catch((error: unknown) => {
        console.error('[pimote] Unhandled error in message handler:', error);
      });
    });

    ws.on('close', (code, reason) => {
      const lastInboundAgeMs = inboundState.at === null ? null : Math.max(0, Date.now() - inboundState.at);
      console.log(
        `[pimote] WebSocket client disconnected (clientId=${clientId}, code=${code}, reason=${JSON.stringify(reason.toString('utf8'))}, lastInboundType=${inboundState.type ?? 'none'}, lastInboundAgeMs=${lastInboundAgeMs ?? 'none'})`,
      );
      // Only clean up if this handler is still the current entry.
      // If a new handler replaced us (stale-connection reconnect), the new
      // handler owns the conversations — don't orphan them.
      if (clientRegistry.get(clientId) === handler) {
        clientRegistry.delete(clientId);
        handler.cleanup();
      }
    });

    const activeUpdateChecker = globalSettings?.getUpdateChecker ? globalSettings.getUpdateChecker() : updateChecker;
    if (activeUpdateChecker) {
      void activeUpdateChecker.getStatus().then((status) => {
        if (!status) {
          return;
        }
        const event: UpdateAvailableEvent = { type: 'update_available', ...status };
        handler.sendToClient(event);
      });
    }
  });

  const archiveTimer = userProfiles
    ? setInterval(() => {
        void WsHandler.expireArchiveViews(userProfiles, clientRegistry).catch((error: unknown) => console.error('[archive] Could not expire views', error));
      }, 15_000).unref()
    : undefined;
  const gitRefreshTimer =
    externalConversations && globalSettings?.changeHistoryRecorder
      ? setInterval(() => {
          void externalConversations.refreshObservedGit().catch((error: unknown) => console.warn('[ExternalConversations] Git refresh failed:', error));
        }, 3000).unref()
      : undefined;
  const closeExternalConversations = async (): Promise<void> => {
    clearInterval(archiveTimer);
    clearInterval(gitRefreshTimer);
    await externalConversations?.shutdown();
  };

  return {
    httpServer,
    wss,
    clientRegistry,
    externalConversationManagement,
    async start(port: number, host?: '127.0.0.1'): Promise<number> {
      await keys?.start();
      return new Promise((resolve, reject) => {
        const fail = (error: Error) => {
          keys?.close();
          reject(error);
        };
        httpServer.once('error', fail);
        httpServer.listen({ port, host }, () => {
          httpServer.off('error', fail);
          const address = httpServer.address();
          if (!address || typeof address === 'string') {
            reject(new Error('Expected a TCP listener'));
            return;
          }
          federation?.start(wss, heartbeat, serveAsset, (...args) => browsers.upgrade(...args));
          resolve(address.port);
        });
      });
    },
    closeExternalConversations,
    async close(): Promise<void> {
      await closeExternalConversations();
      return new Promise((resolve, reject) => {
        if (userProfiles) {
          userProfiles.onNotificationChange = undefined;
          userProfiles.onNotificationRemoval = undefined;
        }
        stopThemeCatalogSubscription?.();
        stopAppsSubscription?.();
        stopChangeHistorySubscription?.();
        federation?.close();
        browsers.close();
        keys?.close();
        heartbeat.stop();

        // Force-close all active WebSocket connections
        wss.clients.forEach((client) => {
          client.close();
        });

        // Close the WebSocket server with a timeout to prevent hanging
        const timeout = setTimeout(() => {
          console.warn('[pimote] WebSocket server close timeout — forcing shutdown');
          httpServer.close((err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        }, 5000);

        wss.close((err) => {
          clearTimeout(timeout);
          if (err) {
            reject(err);
          } else {
            httpServer.close((err) => {
              if (err) {
                reject(err);
              } else {
                resolve();
              }
            });
          }
        });
      });
    },
  };
}
