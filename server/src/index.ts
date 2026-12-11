import { basename, dirname, join, resolve } from 'node:path';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { watch } from 'node:fs';
import { homedir } from 'node:os';
import { DefaultPackageManager, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { loadConfig, ensureVapidKeys, expandHomePath, managerRootPlacementError } from './config.js';
import { ConfigRuntime } from './config-runtime.js';
import { GlobalSettingsCatalog } from './global-settings.js';
import { createPimoteExtensionHost } from './pimote-extensions/index.js';
import { closeSessionForObservers, WsHandler } from './ws-handler.js';
import type { WsServerDependencies } from './ws-handler.js';
import { archiveSessionRecord } from './session-archive.js';
import { UserProfiles } from './user-profiles.js';
import { createServer } from './server.js';
import { PimoteSessionManager, resolveSessionExtensionPaths } from './session-manager.js';
import { SessionRecords, resolveSessionAcrossFolders } from './session-records.js';
import { SessionChangeRecorder } from './session-change-history/recorder.js';
import { SessionSummaryIndex } from './session-summaries.js';
import { FolderListing } from './folder-listing.js';
import { scanFolderModel } from './folder-model/index.js';
import type { FolderOccurrence, FolderScanWarning, SparseTree } from './folder-model/index.js';
import { RepoIndex } from './repo-index.js';
import { FolderRegistry } from './folder-registry.js';
import type { FolderModelPort } from './folder-registry.js';
import { HubWorktrees, defaultWorktreeGitRunner } from './hub-worktrees.js';
import { HubActivity } from './hub-activity.js';
import { listExternalPiWorkingDirectories } from './takeover.js';
import { createCodeFolder } from './folder-create.js';
import { seedManagerRoot } from './manager/index.js';
import type { ManagerToolContext, SessionArchiveOutcome, SessionResumeOutcome } from './manager/index.js';
import { createManagerExtension, createManagerThemePort } from './manager/index.js';
import { createPimoteDocsExtension } from './pimote-docs/index.js';
import { PushNotificationService } from './push-notification.js';
import { FilePushSubscriptionStore, WebPushSender, migratePushSubscriptionStore } from './push-infrastructure.js';
import {
  LEGACY_PIMOTE_PUSH_SUBSCRIPTIONS_PATH,
  PIMOTE_CONFIG_PATH,
  PIMOTE_APPS_PATH,
  PIMOTE_EXTENSIONS_DIR,
  PIMOTE_FILE_DOWNLOAD_DIR,
  PIMOTE_REGISTRY_STORE_DIR,
  PIMOTE_PUSH_SUBSCRIPTIONS_PATH,
  PIMOTE_SESSION_METADATA_PATH,
  PIMOTE_STATIC_HOST_DIR,
  PIMOTE_USER_PROFILES_PATH,
  PIMOTE_THEMES_PATH,
  PIMOTE_STATE_DIR,
} from './paths.js';
import { FileSessionMetadataStore } from './session-metadata.js';
import { buildVoiceOrchestrator, isVoiceConfigured } from './voice-orchestrator-boot.js';
import type { VoiceOrchestrator } from './voice-orchestrator.js';
import { InMemoryStaticHostRegistry, FileStaticHostStore, gcStaticHostStore, createStaticHostExtension } from './static-host/index.js';
import { AppService, CaddyAdminClient, FileAppGatewayStore, FileAppStore, createAppsExtension } from './apps/index.js';
import { bootstrapFileDownloads } from './file-download/bootstrap.js';
import { getVersion } from './version.js';
import { createUpdateChecker, fetchLatestVersionFromNpm } from './update-check.js';
import type { UpdateChecker } from './update-check.js';
import { ThemeCatalog } from './theme-catalog.js';
import { DEFAULT_THEME_ID } from './theme-ids.js';
import { ThemePreferences } from './theme-preferences.js';
import { readThemeFile, ThemeDemoBuilder } from './theme-demo-builder.js';
import { builtinThemeDefinitions } from './builtin-themes.js';

interface CurrentRef<T> {
  current: T;
}

export interface StartOptions {
  portOverride?: number;
  loopback?: boolean;
}

export async function main(options: StartOptions = {}) {
  let config = await loadConfig();
  config = await ensureVapidKeys(config);
  // Manager-root boot contract (plan: manager-lifecycle; review finding 1):
  // create the manager persona folder when absent, canonicalize it, guard its
  // placement, then seed. The guard rejects a manager root that is or contains
  // the home directory — the seeded persona AGENTS.md would load there as
  // ancestor context for every pi session below it. A manager root inside a
  // scan root is legal: the repo index keeps its entry out of listings.
  await mkdir(config.managerRoot, { recursive: true });
  config = { ...config, managerRoot: await realpath(config.managerRoot) };
  const placementError = managerRootPlacementError(config.managerRoot, await canonicalizeForPlacement(homedir()));
  if (placementError) {
    throw new Error(placementError);
  }
  await seedManagerRoot(config.managerRoot);

  // Allow explicit CLI override first, then PORT env var, then config
  const port = options.portOverride ?? (process.env.PORT ? Number.parseInt(process.env.PORT, 10) : config.port);

  // Native Pimote configuration is the single live source for dynamic policy.
  // Startup-only fields (port, managerRoot) remain captured from boot.
  const voiceOrchestratorRef: CurrentRef<ReturnType<typeof buildVoiceOrchestrator>> = { current: null };
  const initialAppService = new AppService({
    config: config.apps,
    pimotePort: port,
    store: new FileAppStore(PIMOTE_APPS_PATH),
    gatewayStore: new FileAppGatewayStore(join(PIMOTE_STATE_DIR, 'app-gateways.json')),
    createReconciler: (appsConfig) => CaddyAdminClient.fromConfig(appsConfig),
  });
  const initialApps = await initialAppService.initialize();
  const appServiceRef: CurrentRef<AppService | undefined> = { current: initialAppService };
  if (initialApps.sync.status === 'error') {
    console.warn(`[apps] Boot reconciliation failed (${initialApps.apps.length} app(s) loaded): ${initialApps.sync.error}`);
  } else if (config.apps) {
    console.log(`[apps] Gateway active (${initialApps.apps.length} app(s) reconciled to ${config.apps.caddyAdminUrl})`);
  }
  const configRuntime = new ConfigRuntime({
    configPath: PIMOTE_CONFIG_PATH,
    config,
    appsAvailable: () => appServiceRef.current !== undefined && appServiceRef.current.isEnabled(),
  });
  const agentDir = getAgentDir();
  const packageSettings = SettingsManager.create(process.cwd(), agentDir);
  const packageManager = new DefaultPackageManager({ cwd: process.cwd(), agentDir, settingsManager: packageSettings });
  const pimoteExtensionHost = createPimoteExtensionHost({
    extensionDirectory: PIMOTE_EXTENSIONS_DIR,
    packageManager,
    additionalExtensionPaths: (cwd) => resolveSessionExtensionPaths(cwd, configRuntime.snapshot()),
  });

  const sessionSummaries = new SessionSummaryIndex();
  const sessionRecords = new SessionRecords(sessionSummaries);

  // Folder management: the repo index over the configured roots plus any
  // user-registered sources, the folder-tree port sharing its cached
  // discovery walk (one TTL stale-while-revalidate walk feeds tree and repo
  // consumers; manager tree consumers accept trees up to one TTL old), the
  // persistent curation layer above them, and the core creator backing the
  // dashboard's create-folder flow.
  // Exclude the manager root from discovered listings and folder trees.
  const repoIndex = new RepoIndex(config.roots, { excludeEntryPaths: [config.managerRoot] });
  const initialPimoteRegistry = await pimoteExtensionHost.start();
  for (const diagnostic of initialPimoteRegistry.diagnostics) {
    console.warn(`[pimote-extensions] ${diagnostic.path}: ${diagnostic.message}`);
  }
  if (initialPimoteRegistry.sources.length > 0) {
    await repoIndex.replaceUserSources(initialPimoteRegistry.sources);
  }

  const themeCatalog = new ThemeCatalog({
    builtinThemes: builtinThemeDefinitions(),
    extensionFiles: initialPimoteRegistry.themeFiles ?? [],
    userFile: PIMOTE_THEMES_PATH,
    defaultThemeId: config.defaultTheme ?? DEFAULT_THEME_ID,
    reader: {
      read: (path) => readFile(path, 'utf8'),
      watch: (path, listener) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const watcher = watch(dirname(path), { persistent: false }, (_event, filename) => {
          const changedName = filename === null || filename === undefined ? basename(path) : filename.toString();
          if (changedName !== basename(path)) {
            return;
          }
          clearTimeout(timer);
          timer = setTimeout(listener, 25);
        });
        return () => {
          clearTimeout(timer);
          watcher.close();
        };
      },
    },
  });
  await themeCatalog.load();
  const themeDemoBuilder = new ThemeDemoBuilder({
    outputRoot: join(PIMOTE_STATE_DIR, 'theme-demos'),
    builtinThemes: builtinThemeDefinitions(),
    extensionFiles: () => pimoteExtensionHost.getRegistry().themeFiles ?? [],
    reader: { read: readThemeFile },
  });
  const folderTree: FolderModelPort = {
    tree: () => repoIndex.tree(),
  };

  // Initialize push notification service
  await migratePushSubscriptionStore(LEGACY_PIMOTE_PUSH_SUBSCRIPTIONS_PATH, PIMOTE_PUSH_SUBSCRIPTIONS_PATH);
  const pushStore = new FilePushSubscriptionStore(PIMOTE_PUSH_SUBSCRIPTIONS_PATH);
  const vapidPublicKey = config.vapidPublicKey;
  const vapidPrivateKey = config.vapidPrivateKey;
  if (!vapidPublicKey || !vapidPrivateKey) {
    throw new Error('VAPID keys are unavailable after key initialization');
  }
  const pushSender = new WebPushSender(vapidPublicKey, vapidPrivateKey, config.vapidEmail || 'pimote@localhost');

  const sessionMetadataStore = new FileSessionMetadataStore(PIMOTE_SESSION_METADATA_PATH);
  await sessionMetadataStore.initialize();

  // Static-host bootstrap: GC orphan persistence files, then construct the
  // registry/store/factory singletons shared by the session manager and the
  // HTTP route handler. The registry is process-lifetime; sessions register
  // and unregister against it as they load and shut down.
  const validSessionIds = await enumerateValidSessionIds(config.roots, config.managerRoot, sessionRecords);
  if (validSessionIds) {
    await gcStaticHostStore({ storeDir: PIMOTE_STATIC_HOST_DIR, validSessionIds });
  }

  // Per-user open-session profiles: load the store, then prune entries naming
  // sessions the boot sweep could not validate (same sweep as the static-host
  // store; a failed sweep keeps every entry).
  const userProfiles = new UserProfiles(PIMOTE_USER_PROFILES_PATH);
  await userProfiles.load();
  if (validSessionIds) {
    await userProfiles.gc(validSessionIds);
  }
  await userProfiles.dropAllViews();
  const pushNotificationService = new PushNotificationService(pushSender, pushStore, (user, sessionId) => userProfiles.hasOpenSession(user, sessionId));
  await pushNotificationService.initialize();
  const managerThemePreferences = new ThemePreferences({ catalog: themeCatalog, profiles: userProfiles });
  const staticHostRegistry = new InMemoryStaticHostRegistry();
  const staticHostStore = new FileStaticHostStore(PIMOTE_STATIC_HOST_DIR);
  const staticHostFactory = createStaticHostExtension({ registry: staticHostRegistry, store: staticHostStore });
  const appsFactory = appServiceRef.current?.isEnabled() ? createAppsExtension({ service: appServiceRef.current }) : undefined;
  const fileDownloads = await bootstrapFileDownloads({ storeDir: PIMOTE_FILE_DOWNLOAD_DIR, validSessionIds });
  const managerContextBinding = new ManagerContextBinding();
  const managerExtensionFactory: ExtensionFactory = (pi) => createManagerExtension(managerContextBinding.get())(pi);
  const folderRegistryRef: CurrentRef<FolderRegistry | null> = { current: null };
  const sessionManagerRef: CurrentRef<PimoteSessionManager | null> = { current: null };
  const changeHistoryRecorder = new SessionChangeRecorder({
    stateDir: PIMOTE_STATE_DIR,
    sessionRecords,
    folders: {
      readHistoryFolder: (cwd, checkoutPath) => {
        if (!folderRegistryRef.current) {
          throw new Error('Folder registry is not ready');
        }
        return folderRegistryRef.current.readHistoryFolder(cwd, checkoutPath);
      },
    },
    isActive: (id) => sessionManagerRef.current?.getSession(id) !== undefined,
  });
  // Voice is constructed after the session manager. Keep the predicate live so
  // replacement sessions read their current slot session ID.
  const sessionManager = await PimoteSessionManager.create(config, pushNotificationService, {
    configSupplier: () => configRuntime.snapshot(),
    staticHostFactory,
    fileDownloadFactory: fileDownloads.extensionFactory,
    appsFactory,
    appsFactorySupplier: () => {
      const service = appServiceRef.current;
      return service && service.isEnabled() ? createAppsExtension({ service }) : undefined;
    },
    managerExtensionFactory,
    changeHistoryRecorder,
    pimoteDocsFactory: createPimoteDocsExtension(),
    isVoiceModeActive: (slot) => voiceOrchestratorRef.current?.orchestrator.isCallActive(slot.sessionState.id) ?? false,
  });

  sessionManagerRef.current = sessionManager;

  // The folder registry is constructed after the session manager so the hub
  // disband guard can close idle hub sessions through the manager's canonical
  // close lifecycle without the registry ever holding the session manager
  // itself (plan: hub-member-representation Step 2).
  const folderRegistry = new FolderRegistry(
    repoIndex,
    PIMOTE_REGISTRY_STORE_DIR,
    folderTree,
    new HubWorktrees(defaultWorktreeGitRunner),
    new HubActivity({
      closeIdleSessionsAt: (paths) => sessionManager.closeIdleSessionsAt(paths),
      externalPiWorkingDirectories: listExternalPiWorkingDirectories,
    }),
  );
  folderRegistryRef.current = folderRegistry;
  if (validSessionIds) {
    await changeHistoryRecorder.cleanupOrphans();
  }

  // The folder listing service: ordering, search, and windowing over the
  // registry's rows, fed by the shared per-file session-summary cache and the
  // live in-memory sessions. Rows carry identity facts immediately; git
  // status is enriched for the served rows only (window/delta scoped).
  const folderListing = new FolderListing({
    listRows: () => folderRegistry.listLazy(),
    launcherOnlyRows: [
      {
        path: config.managerRoot,
        name: basename(config.managerRoot),
        nature: 'persona',
        persona: { name: 'Manager' },
        shortcutCount: 0,
        favorite: false,
        archived: false,
        tags: [],
        missing: false,
        activeSessionCount: 0,
        externalProcessCount: 0,
      },
    ],
    enrichRows: (rows) => folderRegistry.enrichRows(rows),
    sessionSummaries,
    archivedLookup: (paths) => sessionMetadataStore.getArchivedLookup(paths),
    listLiveSessions: () => sessionManager.getAllSessions(),
  });

  // Manager tools use startup-built ports through ordinary persisted sessions.
  // Manager-initiated archive-state events fan out to every connected client
  // exactly like the ws-handler archive_session flow; the client registry is
  // created inside createServer, so these ports close over this ref, swapped
  // in right after createServer returns.
  const managerClientRegistryRef: CurrentRef<Map<string, WsHandler>> = { current: new Map() };
  /** Manager mutations share the session manager's lifecycle lock with the
   *  WebSocket archive/open paths. */
  const runManagerSessionOperation = <T>(sessionId: string, operation: () => Promise<T>): Promise<T> => sessionManager.withSessionOperation(sessionId, operation);

  const managerContext: ManagerToolContext = {
    sessions: {
      getAllSessions: () =>
        sessionManager.getAllSessions().map((slot) => ({
          sessionId: slot.sessionState.id,
          folderPath: slot.folderPath,
          status: slot.sessionState.status,
          needsAttention: slot.sessionState.needsAttention,
        })),
      // On-disk records for one folder: SessionRecords listing enriched
      // with the archived flag from the session metadata store, so search
      // results carry the same archived state the WS list_sessions path serves.
      listDiskSessions: async (folderPath, signal) => {
        const records = await sessionRecords.listSessionRecords(folderPath, { signal });
        const archivedLookup = sessionMetadataStore.getArchivedLookup(records.map((record) => record.path));
        return records.map((record) => ({
          id: record.id,
          name: record.name,
          firstMessage: record.firstMessage,
          created: record.created.toISOString(),
          modified: record.modified.toISOString(),
          messageCount: record.messageCount,
          archived: archivedLookup.get(record.path) === true,
        }));
      },
      // The same open path the open_session WS command uses; a firstMessage is
      // prompted immediately and its agent run continues in the background.
      openSession: async (folderPath, firstMessage) => {
        await repoIndex.runOpenHooks(folderPath);
        const sessionId = await sessionManager.openSession(folderPath);
        const slot = sessionManager.getSession(sessionId);
        // Publish availability before dispatching the optional prompt. Every
        // connected client can attach while the first run is still starting.
        await WsHandler.broadcastSessionOpened(sessionId, slot?.folderPath ?? folderPath, sessionManager, folderRegistry, managerClientRegistryRef.current);
        const message = firstMessage?.trim();
        if (message) {
          sessionManager
            .getSession(sessionId)
            ?.session.prompt(message)
            .catch((error: unknown) => console.error('[pimote] manager firstMessage prompt failed:', error));
        }
        return sessionId;
      },
      archiveSessions: async (sessionIds: Array<string>): Promise<Array<SessionArchiveOutcome>> => {
        const knownFolderPaths = (await folderRegistry.listLazy()).map((folder) => folder.path);
        return Promise.all(
          sessionIds.map((sessionId) =>
            runManagerSessionOperation(sessionId, async (): Promise<SessionArchiveOutcome> => {
              const slot = sessionManager.getSession(sessionId);
              // Folderless lookup is the shared `resolveSessionAcrossFolders`
              // rule: known folders plus the manager root, deduplicated.
              const resolved = slot?.session.sessionFile
                ? { folderPath: slot.folderPath, sessionFilePath: slot.session.sessionFile }
                : await resolveSessionAcrossFolders(sessionRecords, knownFolderPaths, config.managerRoot, sessionId);
              if (!resolved) {
                return { sessionId, outcome: 'not_found' };
              }

              const transcriptPath = await archiveSessionRecord(
                resolved.sessionFilePath,
                sessionMetadataStore,
                slot && { slot, close: () => closeSessionForObservers(sessionManager, managerClientRegistryRef.current, sessionId, slot, 'archived') },
              );
              for (const affectedUser of await userProfiles.unlinkAll(sessionId)) {
                WsHandler.broadcastUserSessionsChanged(userProfiles, managerClientRegistryRef.current, affectedUser);
              }
              // Session activity: targeted metadata invalidation for the folder —
              // covers archive runs without a live slot — and no folder delta.
              folderListing.invalidateSessionMetadata([resolved.folderPath]);
              for (const [, handler] of managerClientRegistryRef.current) {
                handler.sendToClient({ type: 'session_archived', sessionId, folderPath: resolved.folderPath, archived: true });
              }
              if (transcriptPath) {
                pimoteExtensionHost.notifySessionArchived(transcriptPath);
              }
              return { sessionId, outcome: slot ? 'open_slot_evicted' : 'archived' };
            }),
          ),
        );
      },
      /** Explicit manager action for reopening an existing record. The
       *  original file is opened while its archive flag is still set, so a
       *  concurrent ordinary open cannot attach to it halfway through the
       *  transition. The flag is cleared only after the original runtime is
       *  live; a failure therefore leaves the record archived and closed. */
      resumeSession: async (sessionId: string): Promise<SessionResumeOutcome> =>
        runManagerSessionOperation(sessionId, async (): Promise<SessionResumeOutcome> => {
          const knownFolderPaths = (await folderRegistry.listLazy()).map((folder) => folder.path);
          const existing = sessionManager.getSession(sessionId);
          if (existing && !existing.session.sessionFile) {
            await WsHandler.broadcastSessionOpened(sessionId, existing.folderPath, sessionManager, folderRegistry, managerClientRegistryRef.current);
            return { sessionId, folderPath: existing.folderPath, outcome: 'already_open' };
          }
          const resolved = existing?.session.sessionFile
            ? { folderPath: existing.folderPath, sessionFilePath: existing.session.sessionFile }
            : await resolveSessionAcrossFolders(sessionRecords, knownFolderPaths, config.managerRoot, sessionId);
          if (!resolved) {
            return { sessionId, outcome: 'not_found' };
          }

          const archived = sessionMetadataStore.isArchived(resolved.sessionFilePath);
          if (existing && !archived) {
            await WsHandler.broadcastSessionOpened(sessionId, existing.folderPath, sessionManager, folderRegistry, managerClientRegistryRef.current);
            return { sessionId, folderPath: existing.folderPath, outcome: 'already_open' };
          }

          let openedId = sessionId;
          let slot = existing;
          if (!slot) {
            await repoIndex.runOpenHooks(resolved.folderPath);
            try {
              openedId = await sessionManager.openSession(resolved.folderPath, resolved.sessionFilePath);
            } catch (error) {
              const failedSlot = sessionManager.getSession(sessionId);
              if (failedSlot) {
                try {
                  await closeSessionForObservers(sessionManager, managerClientRegistryRef.current, sessionId, failedSlot, archived ? 'archived' : undefined);
                } catch (cleanupError) {
                  throw new AggregateError([error, cleanupError], 'Session resume opening and cleanup failed', { cause: cleanupError });
                }
              }
              throw error;
            }
            if (openedId !== sessionId) {
              const error = new Error(`session resume changed the session id from ${sessionId} to ${openedId}`);
              try {
                await sessionManager.closeSession(openedId);
              } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'Session resume validation and cleanup failed', { cause: cleanupError });
              }
              throw error;
            }
            slot = sessionManager.getSession(openedId);
            if (!slot) {
              throw new Error(`session resume did not produce a live slot for ${sessionId}`);
            }
          }

          const folderPath = slot?.folderPath ?? resolved.folderPath;
          if (archived) {
            try {
              await sessionMetadataStore.setArchived(resolved.sessionFilePath, false);
            } catch (error) {
              // A rejected metadata transaction preserves the original archived entry.
              // Close the runtime without replacing its archivedAt timestamp.
              if (slot) {
                try {
                  await closeSessionForObservers(sessionManager, managerClientRegistryRef.current, openedId, slot, 'archived');
                } catch (cleanupError) {
                  throw new AggregateError([error, cleanupError], 'Session resume metadata and cleanup failed', { cause: cleanupError });
                }
              }
              throw error;
            }
            folderListing.invalidateSessionMetadata([...new Set([resolved.folderPath, folderPath])]);
            for (const [, handler] of managerClientRegistryRef.current) {
              handler.sendToClient({ type: 'session_archived', sessionId, folderPath, archived: false });
            }
          }
          if (slot) {
            await WsHandler.broadcastSessionOpened(openedId, folderPath, sessionManager, folderRegistry, managerClientRegistryRef.current);
            WsHandler.broadcastSidebarUpdate(openedId, folderPath, sessionManager, managerClientRegistryRef.current);
          }
          return { sessionId, folderPath, outcome: 'resumed' };
        }),
    },
    folders: folderRegistry,
    repos: repoIndex,
    // Code-folder creation stays in Pimote core. The manager and WebSocket
    // surfaces share this operation and its best-effort AGENTS.md seed.
    creators: {
      create: (input) => createCodeFolder(input.root, input.name, input.body),
    },
    themes: createManagerThemePort({
      profiles: userProfiles,
      preferences: managerThemePreferences,
      broadcastUserThemeChanged: (user) => WsHandler.broadcastUserSessionsChanged(userProfiles, managerClientRegistryRef.current, user),
      prepareDemo: (themeFile, signal) => themeDemoBuilder.prepare(themeFile, signal),
    }),
    // Folder-change fan-out for manager folder creations (`pimote_create_persona`):
    // the same delta channel the ws-handler `create_folder` flow uses. The tool
    // pairs it with `repos.invalidateListing()` so the delta carries the new row.
    notifyFoldersChanged: (changedPaths) => {
      WsHandler.broadcastFoldersChanged(folderListing, changedPaths, [], managerClientRegistryRef.current);
    },
    get config() {
      return configRuntime.snapshot();
    },
  };
  managerContextBinding.bind(managerContext);

  // Build the voice orchestrator before createServer so each WsHandler can be
  // handed a reference. The orchestrator needs a client-registry lookup, but
  // the real registry is created inside createServer below — so we hand it a
  // small forwarding shim whose backing map is swapped in after createServer
  // returns (see review finding 6: previously a Proxy-over-Map).
  const clientRegistryRef: CurrentRef<Map<string, WsHandler>> = { current: new Map() };
  const voiceBoot = buildVoiceOrchestrator({
    config,
    configSupplier: () => configRuntime.snapshot(),
    sessionManager,
    clientRegistry: {
      get: (clientId) => clientRegistryRef.current.get(clientId),
    },
  });
  voiceOrchestratorRef.current = voiceBoot;

  if (!voiceBoot) {
    console.log('[voice] dormant: voice config absent (set voice.speechmuxSignalUrl and voice.speechmuxLlmWsUrl to enable)');
  }

  let updateChecker: UpdateChecker | undefined;
  if (config.updateCheck !== false) {
    const currentVersion = await getVersion();
    updateChecker = createUpdateChecker({ currentVersion, fetchLatestVersion: fetchLatestVersionFromNpm });
    void updateChecker.getStatus().then((status) => {
      if (status) {
        console.log(`[pimote] Update available: ${status.currentVersion} → ${status.latestVersion}`);
      } else {
        console.log('[pimote] Update check: no newer release found');
      }
    });
  }

  const reloadPimoteExtensions = async (): Promise<void> => {
    try {
      await packageSettings.reload();
    } catch (error) {
      console.warn(`[pimote-extensions] package settings reload failed: ${String(error)}`);
    }
    const registry = await pimoteExtensionHost.reload();
    for (const diagnostic of registry.diagnostics) {
      console.warn(`[pimote-extensions] ${diagnostic.path}: ${diagnostic.message}`);
    }
    await repoIndex.replaceUserSources(registry.sources);
    await themeCatalog.replaceExtensionFiles(registry.themeFiles ?? []);
  };
  const globalSettingsBase: WsServerDependencies = {
    manifest: () =>
      new GlobalSettingsCatalog({
        home: homedir(),
        agentDir,
        configPath: PIMOTE_CONFIG_PATH,
        settingsFiles: configRuntime.snapshot().settingsFiles,
        extensionFiles: pimoteExtensionHost.getRegistry().settingsFiles,
      }).snapshot(),
    configRuntime,
    capabilities: () => configRuntime.capabilities(),
    themeCatalog,
  };
  if (appServiceRef.current) {
    globalSettingsBase.appService = appServiceRef.current;
  }
  const globalSettings: WsServerDependencies = {
    ...globalSettingsBase,
    getAppService: () => appServiceRef.current,
    getVoiceOrchestrator: () => voiceOrchestratorRef.current?.orchestrator,
    getUpdateChecker: () => (configRuntime.snapshot().updateCheck === false ? undefined : updateChecker),
    changeHistoryRecorder,
    notifySessionArchived: (path) => pimoteExtensionHost.notifySessionArchived(path),
    reloadPimoteExtensions,
  };

  const server = await createServer(
    config,
    sessionManager,
    sessionRecords,
    pushNotificationService,
    sessionMetadataStore,
    voiceBoot?.orchestrator,
    staticHostRegistry,
    fileDownloads.manager,
    updateChecker,
    repoIndex,
    folderRegistry,
    folderListing,
    globalSettings,
    userProfiles,
  );
  clientRegistryRef.current = server.clientRegistry;
  managerClientRegistryRef.current = server.clientRegistry;

  const wireVoiceOrchestrator = (orchestrator: VoiceOrchestrator): void => {
    // Suppress push notifications for sessions currently in a voice call.
    // The user is on the line — we don't need to ping their phone for idle
    // signals or extension UI prompts. Pushes resume automatically once the
    // call ends and `isCallActive` flips back to false.
    pushNotificationService.setSuppressionPredicate((sessionId) => orchestrator.isCallActive(sessionId));

    // Tear down orchestrator bookkeeping when a session is being closed.
    sessionManager.onBeforeSessionClose = async (sessionId) => {
      if (!orchestrator.isCallActive(sessionId)) {
        return;
      }
      const holder = orchestrator.callHolder.get(sessionId);
      await orchestrator.endCall({ sessionId, reason: 'server_ended' });
      if (holder) {
        server.clientRegistry.get(holder)?.sendCallEndedEvent(sessionId, 'server_ended');
      }
    };
  };

  if (voiceBoot) {
    wireVoiceOrchestrator(voiceBoot.orchestrator);
  }

  configRuntime.onChange(async ({ previous, current }) => {
    const appsChanged = JSON.stringify(current.apps) !== JSON.stringify(previous.apps);
    const appsDisabled = Boolean(previous.apps) && !current.apps;
    const appsEnabled = !previous.apps && Boolean(current.apps);
    const broadcastAppsCapability = (enabled: boolean): void => {
      const capabilities = configRuntime.capabilities();
      if (capabilities.apps !== enabled) {
        return;
      }
      const event = { ...capabilities, voice: isVoiceConfigured(previous) };
      for (const handler of server.clientRegistry.values()) {
        handler.sendToClient(event);
      }
    };
    const reconfiguringApps =
      appsChanged && current.apps
        ? appServiceRef.current
            ?.reconfigure(current.apps)
            .then(() => {
              if (appsEnabled) {
                broadcastAppsCapability(true);
              }
              return { ok: true as const };
            })
            .catch((error: unknown) => ({ ok: false as const, error }))
        : undefined;
    const disablingApps = appsDisabled
      ? appServiceRef.current?.disable().then(
          (disabled) => {
            if (disabled.sync.status === 'error') {
              console.warn(`[apps] Apps disabled, but Caddy route closure could not be confirmed. Existing Apps can still be reachable: ${disabled.sync.error}`);
            }
          },
          (error: unknown) => {
            console.warn(`[apps] Failed to disable Apps. Existing Apps can still be reachable: ${error instanceof Error ? error.message : String(error)}`);
          },
        )
      : undefined;
    if (appsDisabled) {
      broadcastAppsCapability(false);
    }

    if (current.defaultTheme !== previous.defaultTheme) {
      await themeCatalog.setDefaultTheme(current.defaultTheme ?? DEFAULT_THEME_ID);
    }

    if (JSON.stringify(current.roots) !== JSON.stringify(previous.roots)) {
      await repoIndex.replaceRoots(current.roots);
    }

    if (
      (current.vapidPublicKey !== previous.vapidPublicKey || current.vapidPrivateKey !== previous.vapidPrivateKey || current.vapidEmail !== previous.vapidEmail) &&
      current.vapidPublicKey &&
      current.vapidPrivateKey
    ) {
      try {
        pushSender.updateVapidDetails(current.vapidPublicKey, current.vapidPrivateKey, current.vapidEmail || 'pimote@localhost');
      } catch (error) {
        console.warn('[config] Failed to apply updated VAPID details:', error instanceof Error ? error.message : String(error));
      }
    }

    if (isVoiceConfigured(current) && !voiceOrchestratorRef.current) {
      const nextVoiceBoot = buildVoiceOrchestrator({
        config: current,
        configSupplier: () => configRuntime.snapshot(),
        sessionManager,
        clientRegistry: {
          get: (clientId) => clientRegistryRef.current.get(clientId),
        },
      });
      if (nextVoiceBoot) {
        voiceOrchestratorRef.current = nextVoiceBoot;
        wireVoiceOrchestrator(nextVoiceBoot.orchestrator);
      }
    }

    if (appsChanged) {
      if (current.apps) {
        const result = await reconfiguringApps;
        if (result && !result.ok) {
          throw result.error;
        }
      } else {
        await disablingApps;
      }
    }

    if (previous.updateCheck === false && current.updateCheck !== false) {
      if (!updateChecker) {
        const currentVersion = await getVersion();
        updateChecker = createUpdateChecker({ currentVersion, fetchLatestVersion: fetchLatestVersionFromNpm });
      }
      void updateChecker.getStatus().then((status) => {
        if (!status) {
          return;
        }
        const event = { type: 'update_available' as const, ...status };
        for (const handler of server.clientRegistry.values()) {
          handler.sendToClient(event);
        }
      });
    }

    if (isVoiceConfigured(current) !== isVoiceConfigured(previous)) {
      const capabilities = configRuntime.capabilities();
      for (const handler of server.clientRegistry.values()) {
        handler.sendToClient(capabilities);
      }
    }

    console.log('[pimote] Hot-reloaded config');
  });

  await configRuntime.startWatching();

  // Start idle session reaping while no observers or voice call holders remain.
  sessionManager.startIdleCheck(
    () => configRuntime.snapshot().idleTimeout,
    (sessionId) => voiceOrchestratorRef.current?.orchestrator.isCallActive(sessionId) ?? false,
  );

  const host = options.loopback ? '127.0.0.1' : undefined;
  const listeningPort = await server.start(port, host);
  const authority = `${host ?? 'localhost'}:${listeningPort}`;
  console.log(`[pimote] Server listening on http://${authority}`);
  console.log(`[pimote] WebSocket endpoint: ws://${authority}/ws`);
  console.log(`[pimote] Configured roots:`);
  for (const root of config.roots) {
    console.log(`  - ${root}`);
  }

  // Graceful shutdown
  const shutdown = () => {
    void (async () => {
      console.log('\n[pimote] Shutting down...');
      configRuntime.close();
      appServiceRef.current?.stop();
      await voiceOrchestratorRef.current?.shutdown();
      await pimoteExtensionHost.shutdown();
      await themeCatalog.close();
      await sessionManager.dispose();
      await server.close();
      process.exit(0);
    })().catch((error: unknown) => {
      console.error('[pimote] Shutdown failed:', error);
      process.exitCode = 1;
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/** Canonicalize one path for the manager-root placement guard. An unresolvable
 *  path falls back to its tilde-expanded form, so the comparison stays
 *  best-effort. */
async function canonicalizeForPlacement(path: string): Promise<string> {
  const absolute = expandHomePath(path, homedir());
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

/** Init-only indirection breaks the session-manager/context construction cycle.
 * Bound once before createServer exposes any session commands. */
class ManagerContextBinding {
  private context: ManagerToolContext | undefined;

  bind(context: ManagerToolContext): void {
    if (this.context) {
      throw new Error('Manager context is already bound');
    }
    this.context = context;
  }

  get(): ManagerToolContext {
    if (!this.context) {
      throw new Error('Manager context is not bound');
    }
    return this.context;
  }
}

function isDirectRun(): boolean {
  return process.argv[1] !== null && process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename;
}

/**
 * The static-host/download boot allow-list: every session recorded in any
 * folder the folder model discovers — canonical entry paths and occurrence
 * reach paths alike, deduplicated across the whole occurrence tree, shortcut
 * descendants included.
 *
 * Returns null when the enumeration cannot be proven complete — a root-access
 * scan warning, an exhausted scan work budget, or a strict session-record
 * failure. Critical: never substitute an empty allow-list on failure; GC
 * against one would delete every persisted bundle on a transient I/O hiccup at
 * boot. The sweep is skipped instead and the next clean boot reclaims orphans.
 */
async function enumerateValidSessionIds(roots: Array<string>, managerRoot: string, sessionRecords: SessionRecords): Promise<Set<string> | null> {
  try {
    const warnings: Array<FolderScanWarning> = [];
    const tree = await scanFolderModel({
      roots,
      onWarning: (warning) => {
        warnings.push(warning);
        console.warn(`[pimote] folder scan warning at ${warning.path}:`, warning.error);
      },
    });
    if (warnings.some((warning) => warning.operation === 'budget' || isRootAccessWarning(roots, warning))) {
      console.warn('[pimote] static-host GC: scan incomplete (root access or work budget), skipping sweep this boot');
      return null;
    }
    const validSessionIds = new Set<string>();
    for (const folderPath of new Set([...sessionEnumerationPaths(tree), managerRoot])) {
      // Strict enumeration: one unlistable folder voids completeness too.
      const records = await sessionRecords.listSessionRecords(folderPath, { failOnError: true });
      for (const record of records) {
        validSessionIds.add(record.id);
      }
    }
    return validSessionIds;
  } catch (error) {
    console.warn('[pimote] static-host GC: failed to enumerate sessions, skipping sweep this boot', error);
    return null;
  }
}

/**
 * Root-access warning: a root-level operation (readdir/lstat/realpath) failed
 * at a configured root — missing, non-directory, or unreadable root — so whole
 * subtrees went unenumerated and the sweep is suppressed. Everything else is
 * local: warnings below a root (unreadable markers, dangling symlinks,
 * unreadable subdirectories) and AGENTS.md content warnings (readFile) only
 * drop local discoveries and leave the sweep permitted. The scan work budget
 * (operation `'budget'`) is handled separately by the caller: an exhausted
 * budget means the tree itself is incomplete.
 */
function isRootAccessWarning(roots: ReadonlyArray<string>, warning: FolderScanWarning): boolean {
  return warning.operation !== 'readFile' && roots.includes(warning.path);
}

/**
 * Every folder path whose session directory may hold persisted sessions:
 * canonical entry paths plus every occurrence reach path, deduplicated in
 * first-discovery order across the whole occurrence tree, shortcut descendants
 * included. Reach paths belong here because pi's session-directory encoding is
 * lexical: a session opened through a symlink alias (or recorded under a
 * pre-canonical path before the folder-model rename) lives in that alias's
 * session directory, not the canonical one — enumerating only canonical paths
 * lets the sweep delete those sessions' hosting/download registrations on
 * every boot.
 */
function sessionEnumerationPaths(tree: SparseTree): Array<string> {
  const seen = new Set<string>();
  const paths: Array<string> = [];
  const add = (path: string): void => {
    if (!seen.has(path)) {
      seen.add(path);
      paths.push(path);
    }
  };
  const visit = (occurrence: FolderOccurrence): void => {
    add(occurrence.entry.path);
    add(occurrence.path);
    occurrence.children.forEach(visit);
  };
  tree.occurrences.forEach(visit);
  return paths;
}

if (isDirectRun()) {
  try {
    await main();
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
