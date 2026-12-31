import { basename, dirname, join, resolve } from 'node:path';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { watch } from 'node:fs';
import { homedir } from 'node:os';
import { DefaultPackageManager, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { loadConfig, ensureVapidKeys, expandHomePath, managerRootPlacementError } from './config.js';
import { resolveAppName } from './branding.js';
import { browserShell } from './browser/shell.js';
import { ConfigRuntime } from './config-runtime.js';
import { GlobalSettingsCatalog } from './global-settings.js';
import { createPimoteExtensionHost } from './pimote-extensions/index.js';
import { closeSessionForObservers, WsHandler } from './ws-handler.js';
import type { WsServerDependencies } from './ws-handler.js';
import { archiveSessionRecord, assertArchiveAllowed } from './session-archive.js';
import { UserProfiles } from './user-profiles.js';
import { serverId } from './federation/config.js';
import { SessionDelivery } from './session-message.js';
import { AgentService } from './agents/runtime.js';
import { Conversations } from './conversations/router.js';
import { ConversationDirectoryStore } from './conversations/directory.js';
import { guestInspection } from './conversations/inspect.js';
import { agentSessionId, isAgentSessionId } from './agents/id.js';
import { openProviderHost } from './agents/models.js';
import { createAgentMessagingExtension } from './manager/durable.js';
import { serveWorkQueue } from './federation/queue.js';
import { loadFederation } from './federation/topology.js';
import { createServer } from './server.js';
import type { PimoteServer } from './server.js';
import { NATIVE_HARNESS_ID } from './session-features.js';
import { HarnessModelCatalog } from './harness-model-catalog.js';
import { ConversationStore } from './conversation-store.js';
import { PimoteSessionManager } from './session-manager.js';
import type { OpenSessionOptions } from './session-manager.js';
import { SessionRecords, resolveSessionAcrossWorkspaces } from './session-records.js';
import { SessionChangeRecorder } from './session-change-history/recorder.js';
import { SessionSummaryIndex } from './session-summaries.js';
import { WorkspaceListing } from './workspace-listing.js';
import { scanWorkspaceModel, walkWorkspaces } from './workspace-model/index.js';
import type { WorkspaceScanWarning, SparseTree } from './workspace-model/index.js';
import { RepoIndex } from './repo-index.js';
import { WorkspaceRegistry } from './workspace-registry.js';
import type { WorkspaceModelPort } from './workspace-registry.js';
import { HubWorktrees, defaultWorktreeGitRunner } from './hub-worktrees.js';
import { HubActivity } from './hub-activity.js';
import { listWorkspaceConversations } from './session-catalog.js';
import { taskSession } from './task-index.js';
import { readFullTaskTranscript } from './conversation-history.js';
import { TaskWorkspaces } from './task-workspaces.js';
import { Rotation } from './rotation.js';
import { RotationSubscriptions } from './rotation-subscriptions.js';
import { RotationFacts } from './rotation-facts.js';
import { RotationCleanup } from './rotation-cleanup.js';
import { taskHistoryWorkspace } from './task-sessions.js';
import { listExternalPiWorkingDirectories } from './takeover.js';
import { createCodeWorkspace } from './workspace-create.js';
import { seedManagerRoot } from './manager/index.js';
import type { ManagerToolContext, SessionArchiveOutcome, SessionResumeOutcome } from './manager/index.js';
import { createAskManagerExtension } from './manager/ask-manager.js';
import { createManagerChildExtension, createManagerExtension, createManagerThemePort } from './manager/index.js';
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
import { VoiceInterpreters } from './voice/interpreter.js';
import { buildVoiceOrchestrator, isVoiceConfigured } from './voice-orchestrator-boot.js';
import type { VoiceOrchestrator } from './voice-orchestrator.js';
import { InMemoryStaticHostRegistry, FileStaticHostStore, gcStaticHostStore, createStaticHostExtension } from './static-host/index.js';
import { ExternalSessionStorage, listExternalSessionIds } from './external-session-storage.js';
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
  await ensureVapidKeys(config);
  // A Manager inside a scan root is legal: the index keeps it out of listings.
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
  });

  const conversationsDirectory = join(PIMOTE_STATE_DIR, 'conversations');
  const conversationStore = new ConversationStore(conversationsDirectory);
  const sessionSummaries = new SessionSummaryIndex(undefined, (path) => taskWorkspaces.getByPath(path) !== undefined, conversationStore);
  const sessionRecords = new SessionRecords(sessionSummaries);

  // Workspace management: the repo index over the configured roots plus any
  // user-registered sources, the workspace-tree port sharing its cached
  // discovery walk (one TTL stale-while-revalidate walk feeds tree and repo
  // consumers; manager tree consumers accept trees up to one TTL old), the
  // persistent curation layer above them, and the core creator backing the
  // dashboard's create-workspace flow.
  // Exclude the manager root from discovered listings and workspace trees.
  const taskDirectory = join(PIMOTE_STATE_DIR, 'tasks');
  await mkdir(taskDirectory, { recursive: true, mode: 0o700 });
  const interpreterRoot = join(await realpath(PIMOTE_STATE_DIR), 'voice-interpreter');
  const repoIndex = new RepoIndex(config.roots, { excludeEntryPaths: [config.managerRoot, interpreterRoot, await realpath(taskDirectory)] });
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
  const workspaceTree: WorkspaceModelPort = {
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

  const rotationRef: CurrentRef<Rotation | null> = { current: null };
  const managerExternal: CurrentRef<PimoteServer['externalSessionManagement']> = { current: undefined };
  const catalog = {
    records: sessionRecords,
    metadata: sessionMetadataStore,
    external: (path: string) => managerExternal.current?.listDiskSessions(path) ?? [],
  };
  const liveSessions = () => [
    ...[...sessionManager.getAllSessions(), ...sessionManager.agentActivity.listLiveSessions()].map((slot) => ({
      sessionId: slot.sessionState.id,
      workspacePath: slot.workspacePath,
      name: 'session' in slot ? slot.session?.sessionName : basename(slot.workspacePath),
      status: slot.sessionState.status,
      needsAttention: slot.sessionState.needsAttention,
    })),
    ...(managerExternal.current?.getAllSessions() ?? []),
  ];
  const activity = new HubActivity({
    closeIdlePiSessionsAt: (paths, except) => sessionManager.closeIdleSessionsAt(paths, except),
    closeIdleExternalSessionsAt: (paths, except) => {
      if (!managerExternal.current) {
        throw new Error('External session activity is not ready.');
      }
      return managerExternal.current.closeIdleSessionsAt(paths, except);
    },
    externalPiWorkingDirectories: listExternalPiWorkingDirectories,
  });
  const taskWorkspaces: TaskWorkspaces = await TaskWorkspaces.load(taskDirectory, {
    discover: () => workspaceRegistry.listLazy(),
    closeIdle: (paths, except) => activity.closeIdleSessionsAt(paths, except),
    sharing: (path, hubs) => {
      const shares = (cwd: string) => cwd === path || hubs.has(cwd) || taskWorkspaces.getByPath(cwd)?.checkouts.some((c) => c.source === path && c.mode === 'shared');
      return liveSessions()
        .filter((slot) => shares(slot.workspacePath))
        .map((slot) => slot.name || slot.sessionId);
    },
    sessions: async (path) => {
      const rows = await listWorkspaceConversations(path, { ...catalog, live: () => sessionManager.getAllSessions() });
      return rows.map((row) => taskSession({ ...row, modified: new Date(row.modified) }, row.archived));
    },
    transcript: (path, id) => readFullTaskTranscript({ external: managerExternal.current, records: sessionRecords }, path, id),
    changed: (primary) => {
      void rotationRef.current?.tasksChanged().catch((error: unknown) => console.error('[rotation] Could not save task returns', error));
      WsHandler.broadcastWorkspacesChanged(workspaceListing, [primary], [], clientRegistryRef.current);
    },
  });

  // Static-host bootstrap: GC orphan persistence files, then construct the
  // registry/store/factory singletons shared by the session manager and the
  // HTTP route handler. The registry is process-lifetime; sessions register
  // and unregister against it as they load and shut down.
  const externalSessionsDirectory = join(PIMOTE_STATE_DIR, 'external-sessions');
  const inventory = await enumerateSessions(
    config.roots,
    config.managerRoot,
    sessionRecords,
    taskWorkspaces.paths(),
    sessionMetadataStore,
    externalSessionsDirectory,
    conversationStore,
    initialPimoteRegistry.sources.length ? repoIndex : undefined,
  );
  const validSessionIds = inventory?.validSessionIds ?? null;
  if (validSessionIds) {
    await gcStaticHostStore({ storeDir: PIMOTE_STATIC_HOST_DIR, validSessionIds });
  }

  // Archived records still own their artifacts but cannot be open in a user's queue.
  const userProfiles = new UserProfiles(PIMOTE_USER_PROFILES_PATH, (paths) => {
    workspaceListing.invalidateSessionMetadata(paths);
    const primaries = new Set(paths.map((path) => taskWorkspaces.getByPath(path)?.primary ?? path));
    WsHandler.broadcastWorkspacesChanged(workspaceListing, [...primaries], [], clientRegistryRef.current);
  });
  await userProfiles.load();
  const directory = new ConversationDirectoryStore({
    stateDir: PIMOTE_STATE_DIR,
    managerRoot: config.managerRoot,
    workspaces: () => workspaceRegistry.listLazy(),
    users: () => WsHandler.listUsers(userProfiles, clientRegistryRef.current).map(({ username }) => username),
    primary: (path) => taskWorkspaces.getByPath(path)?.primary ?? path,
  });
  if (inventory) {
    const external = new ExternalSessionStorage(externalSessionsDirectory);
    const openIds = new Set(userProfiles.summaries().flatMap(({ name }) => userProfiles.get(name).map(({ sessionId }) => sessionId)));
    for (const id of inventory.externalIds) {
      if (openIds.has(id) && (await external.read(id))?.archived) {
        inventory.archivedSessionIds.add(id);
      }
    }
    for (const team of directory.teams()) {
      inventory.validSessionIds.add(team.id);
    }
    await userProfiles.gc(inventory.validSessionIds, inventory.archivedSessionIds);
  }
  await userProfiles.dropAllViews();
  const topology = loadFederation();
  topology?.setAppName(resolveAppName(config));
  const localId = topology?.id ?? serverId(PIMOTE_STATE_DIR);
  const pushNotificationService = new PushNotificationService(pushSender, pushStore, userProfiles, localId);
  await pushNotificationService.initialize();
  const managerThemePreferences = new ThemePreferences({ catalog: themeCatalog, profiles: userProfiles });
  const staticHostRegistry = new InMemoryStaticHostRegistry();
  const staticHostStore = new FileStaticHostStore(PIMOTE_STATIC_HOST_DIR);
  const staticHostFactory = createStaticHostExtension({ registry: staticHostRegistry, store: staticHostStore });
  const appsFactory = appServiceRef.current?.isEnabled() ? createAppsExtension({ serverId: localId, service: appServiceRef.current }) : undefined;
  const fileDownloads = await bootstrapFileDownloads({ storeDir: PIMOTE_FILE_DOWNLOAD_DIR, validSessionIds });
  const managerContextBinding = new ManagerContextBinding();
  const managerExtensionFactory: ExtensionFactory = (pi) => createManagerExtension(managerContextBinding.get())(pi);
  const workspaceRegistryRef: CurrentRef<WorkspaceRegistry | null> = { current: null };
  const sessionManagerRef: CurrentRef<PimoteSessionManager | null> = { current: null };
  const changeHistoryRecorder = new SessionChangeRecorder({
    stateDir: PIMOTE_STATE_DIR,
    sessionRecords,
    workspaces: {
      readHistoryWorkspace: (cwd, checkoutPath) => {
        const task = taskWorkspaces.getByPath(checkoutPath ?? cwd);
        if (task) {
          return Promise.resolve(taskHistoryWorkspace(task));
        }
        if (!workspaceRegistryRef.current) {
          throw new Error('Workspace registry is not ready');
        }
        return workspaceRegistryRef.current.readHistoryWorkspace(cwd, checkoutPath);
      },
    },
    isActive: (id) => sessionManagerRef.current?.getSession(id) !== undefined,
  });
  const rotationFacts = new RotationFacts(join(PIMOTE_STATE_DIR, 'rotation.json'), (id, path) => {
    rotationRef.current?.changed(id, path && taskWorkspaces.getByPath(path) ? path : undefined);
  });
  await rotationFacts.load();
  if (validSessionIds) {
    await rotationFacts.gc(validSessionIds);
  }
  async function findSavedSession(id: string, signal?: AbortSignal) {
    const paths = [...(await workspaceRegistry.listLazy(signal)).map((workspace) => workspace.path), ...taskWorkspaces.paths()];
    return resolveSessionAcrossWorkspaces(sessionRecords, paths, config.managerRoot, id);
  }
  const delivery: SessionDelivery = new SessionDelivery(
    localId,
    () => sessionManager,
    {
      find: findSavedSession,
      isArchived: (path) => sessionMetadataStore.isArchived(path),
      prepareWorkspace: async (path) => {
        if (!taskWorkspaces.getByPath(path)) {
          await repoIndex.runOpenHooks(path);
        }
      },
    },
    (message) => managerContextBinding.get().sessions.openSession(config.managerRoot, message),
    (root, sessionId) => subscriptions.sent(root, sessionId),
    () => managerExternal.current,
  );
  const sessionManager = await PimoteSessionManager.create(config, pushNotificationService, {
    delivery,
    topology,
    configSupplier: () => configRuntime.snapshot(),
    agentFolders: async () => (await workspaceRegistry.listLazy()).filter((row) => row.nature === 'agent').map((row) => row.path),
    agents: (manager) =>
      new AgentService({
        config: () => configRuntime.snapshot(),
        models: manager.getModelRuntime(),
        openProviders: () => manager.serializeModelRuntimeStartup(() => openProviderHost(manager.getModelRuntime())),
        guestExtensions: (folder) => [
          guestInspection(
            folder,
            () => manager,
            () => directory,
            () => conversations,
          ),
        ],
        managerExtensions: (folder, sessionId) => [
          createAgentMessagingExtension({
            folder,
            sessionId,
            manager: managerContextBinding.get(),
            awareness: () => conversations.agentAwareness(sessionId),
            delivery,
            topology,
            staticHost: { registry: staticHostRegistry, store: staticHostStore },
          }),
        ],
      }),
    staticHostFactory,
    browserShell,
    fileDownloadFactory: fileDownloads.extensionFactory,
    appsFactory,
    appsFactorySupplier: () => {
      const service = appServiceRef.current;
      return service && service.isEnabled() ? createAppsExtension({ serverId: localId, service }) : undefined;
    },
    managerExtensionFactory,
    managerChildExtensionFactory: (pi) => createManagerChildExtension(managerContextBinding.get())(pi),
    askManagerFactory: createAskManagerExtension(delivery),
    taskWorkspaces,
    rotationFacts,
    rotationDispatch: (id, users) => {
      void rotationRef.current?.dispatch(id, users).catch((error: unknown) => console.warn('[rotation] dispatch failed', error));
    },
    changeHistoryRecorder,
    pimoteDocsFactory: createPimoteDocsExtension(),
    isVoiceModeActive: (slot) => voiceOrchestratorRef.current?.orchestrator.isCallActive(slot.sessionState.id) ?? false,
  });

  sessionManagerRef.current = sessionManager;

  const harnessModelCatalog = new HarnessModelCatalog({
    stateDirectory: PIMOTE_STATE_DIR,
    modelRuntime: sessionManager.getModelRuntime(),
  });
  await harnessModelCatalog.load();

  // The workspace registry is constructed after the session manager so the hub
  // disband guard can close idle hub sessions through the manager's canonical
  // close lifecycle without the registry ever holding the session manager
  // itself.
  const workspaceRegistry = new WorkspaceRegistry(repoIndex, PIMOTE_REGISTRY_STORE_DIR, workspaceTree, new HubWorktrees(defaultWorktreeGitRunner), activity);
  workspaceRegistryRef.current = workspaceRegistry;
  if (validSessionIds) {
    await changeHistoryRecorder.cleanupOrphans();
  }

  // The workspace listing service: ordering, search, and windowing over the
  // registry's rows, fed by the shared per-file session-summary cache and the
  // live in-memory sessions. Rows carry identity facts immediately; git
  // status is enriched for the served rows only (window/delta scoped).
  const sessionFacts = {
    get: (id: string) => rotationFacts.get(id) ?? managerExternal.current?.rotationFact(id),
    landed: (id: string) => rotationFacts.landed(id),
  };
  const activeTasks = () => taskWorkspaces.listTasks().flatMap(({ id, name, path, primary, state }) => (state !== 'archived' ? [{ id, name, path, primary }] : []));
  const workspaceListing = new WorkspaceListing({
    listTasks: () => taskWorkspaces.listTasks(),
    openSessions: () => userProfiles.openSessions(),
    sessionPhase: (id) => sessionFacts.get(id)?.phase,
    agentModified: (id) => rotationFacts.get(id)?.since,
    listRows: async () => taskWorkspaces.decorate(await workspaceRegistry.listLazy()),
    launcherOnlyRows: [
      {
        path: config.managerRoot,
        name: basename(config.managerRoot),
        nature: 'agent',
        agent: { name: 'Manager' },
        shortcutCount: 0,
        favorite: false,
        archived: false,
        tags: [],
        missing: false,
        activeSessionCount: 0,
        externalProcessCount: 0,
      },
    ],
    enrichRows: (rows) => workspaceRegistry.enrichRows(rows),
    requestStatusRefresh: (rows) => workspaceRegistry.requestStatusRefresh(rows),
    sessionSummaries,
    archivedLookup: (paths) => sessionMetadataStore.getArchivedLookup(paths),
    listLiveSessions: liveSessions,
    listExternalSessions: () => managerExternal.current?.summaries() ?? [],
  });

  // Manager tools use startup-built ports through ordinary persisted sessions.
  // Manager-initiated archive-state events fan out to every connected client
  // exactly like the ws-handler archive_session flow; the client registry is
  // created inside createServer, so these ports close over this ref, swapped
  // in right after createServer returns.
  const clientRegistryRef: CurrentRef<Map<string, WsHandler>> = { current: new Map() };
  sessionManager.onAgentActivity = (id, folder) => {
    const chat = sessionManager.getAgent(id);
    if (chat) {
      conversations.observeAgent(chat);
    }
    workspaceListing.invalidateSessionMetadata([folder]);
    WsHandler.broadcastSidebarUpdate(id, folder, sessionManager, clientRegistryRef.current);
  };
  const archived = async (sessionId: string, workspacePath: string, transcriptPath?: string) => {
    for (const user of await userProfiles.unlinkAll(sessionId, 'archive')) {
      WsHandler.broadcastUserSessionsChanged(userProfiles, clientRegistryRef.current, user);
      WsHandler.sendToUser(clientRegistryRef.current, user, { type: 'rotation_changed' });
    }
    workspaceListing.invalidateSessionMetadata([workspacePath]);
    for (const handler of clientRegistryRef.current.values()) {
      handler.sendToClient({ type: 'session_archived', sessionId, workspacePath, archived: true });
    }
    if (transcriptPath) {
      pimoteExtensionHost.notifySessionArchived(transcriptPath);
    }
    if (taskWorkspaces.getByPath(workspacePath)) {
      rotationRef.current?.changed(sessionId, workspacePath);
    }
  };
  const rotation = new Rotation({
    teamName: (id) => directory.team(id)?.name,
    profiles: userProfiles,
    async scheduleFollowUp(user, source, workspacePath, message) {
      if (await sessionManager.agentFolder(workspacePath)) {
        throw new Error('Agent workspaces have one pinned conversation');
      }
      const release = taskWorkspaces.beginOpen(workspacePath);
      try {
        const external = managerExternal.current;
        const target = defaultTarget(workspacePath);
        if (!external && target.harnessId !== NATIVE_HARNESS_ID) {
          throw new Error('External harnesses are not available');
        }
        const followUp =
          external && target.harnessId !== NATIVE_HARNESS_ID
            ? await external.createFollowUp(workspacePath, target.harnessId, target)
            : await createPiFollowUp(workspacePath, target);
        const { sessionId } = followUp;
        try {
          await userProfiles.linkFollowUp(user, { sessionId, workspacePath }, source, message);
        } catch (error) {
          await followUp.close();
          throw error;
        }
        WsHandler.broadcastUserSessionsChanged(userProfiles, clientRegistryRef.current, user);
        return sessionId;
      } finally {
        release();
      }
    },
    facts: sessionFacts,
    tasks: activeTasks,
    requiresAbort: (id) => {
      const slot = sessionManager.getSession(id);
      return slot ? sessionManager.requiresAbort(slot) : sessionManager.getAgent(id)?.isStreaming === true || !!managerExternal.current?.requiresAbort(id);
    },
    participants: (ids) => WsHandler.rotationParticipants(clientRegistryRef.current, ids),
    hasPeer: (user): boolean => WsHandler.hasPeer(clientRegistryRef.current, user) || subscriptions.hasPeer(user),
    emit: (user, event) => {
      WsHandler.sendToUser(clientRegistryRef.current, user, event);
      subscriptions.onRotation(user, event);
    },
    cleanup: new RotationCleanup({
      tasks: taskWorkspaces,
      manager: sessionManager,
      records: sessionRecords,
      metadata: sessionMetadataStore,
      facts: sessionFacts,
      get external() {
        return managerExternal.current;
      },
      closed: (id, slot) => WsHandler.finishRetirement(clientRegistryRef.current, id, slot, true),
      recover: async (id, slot) => WsHandler.finishRetirement(clientRegistryRef.current, id, slot, false),
      archived,
    }),
  });
  const conversations: Conversations = new Conversations(directory, {
    manager: sessionManager,
    rotation,
    holders: (id) => userProfiles.holders(new Set([id])),
    linked: (user) => WsHandler.broadcastUserSessionsChanged(userProfiles, clientRegistryRef.current, user),
    changed: () => WsHandler.broadcastEvent(clientRegistryRef.current, { type: 'conversations_changed' }),
    error: (users, message) => {
      for (const user of users) {
        WsHandler.sendToUser(clientRegistryRef.current, user, { type: 'rotation_error', message });
      }
    },
  });
  sessionManager.guestBusy = (id) => conversations.busy(id);
  sessionManager.onBeforePrompt = (slot) => conversations.prepareCoding(slot);
  sessionManager.onCodingReply = (slot, message, id) => conversations.reply(slot.sessionState.id, message, id);
  delivery.conversations = conversations;
  const subscriptions = new RotationSubscriptions(localId, userProfiles, rotation, rotationFacts, sessionManager, sessionRecords, () => managerExternal.current);
  userProfiles.onOpenSessionsChange = () => subscriptions.refresh();
  rotationRef.current = rotation;
  sessionManager.onArchiveAfterReply = (by, id, path) => rotation.archiveAfterReply(by, id, path);
  /** Manager mutations share the session manager's lifecycle lock with the
   *  WebSocket archive/open paths. */
  const runManagerSessionOperation = <T>(sessionId: string, operation: () => Promise<T>): Promise<T> => sessionManager.withSessionOperation(sessionId, operation);

  const resolveManagerRecord = async (sessionId: string, signal?: AbortSignal) => {
    const slot = sessionManager.getSession(sessionId);
    if (slot?.session.sessionFile) {
      return { workspacePath: slot.workspacePath, sessionFilePath: slot.session.sessionFile };
    }
    const record = await findSavedSession(sessionId, signal);
    if (!record) {
      throw new Error('Session record not found.');
    }
    return record;
  };
  const completionPath = async (sessionId: string, signal?: AbortSignal) => {
    const external = managerExternal.current?.getSummary(sessionId);
    if (external?.cwd && !external.archived) {
      return external.cwd;
    }
    const record = external ? undefined : await resolveManagerRecord(sessionId, signal);
    if (!record || sessionMetadataStore.isArchived(record.sessionFilePath)) {
      throw new Error('The session is already archived.');
    }
    return record.workspacePath;
  };
  const notifyUnarchived = (sessionId: string, workspacePath: string, originalPath = workspacePath) => {
    workspaceListing.invalidateSessionMetadata([...new Set([originalPath, workspacePath])]);
    if (taskWorkspaces.getByPath(workspacePath)) {
      rotation.changed(sessionId, workspacePath);
    }
    for (const handler of clientRegistryRef.current.values()) {
      handler.sendToClient({ type: 'session_archived', sessionId, workspacePath, archived: false });
    }
  };
  async function announceSession(sessionId: string, workspacePath: string, username?: string) {
    if (username === undefined) {
      await WsHandler.broadcastSessionOpened(sessionId, workspacePath, sessionManager, workspaceRegistry, clientRegistryRef.current, undefined, taskWorkspaces);
    } else if (await userProfiles.link(username, { sessionId, workspacePath })) {
      WsHandler.broadcastUserSessionsChanged(userProfiles, clientRegistryRef.current, username);
    }
  }
  function defaultTarget(workspacePath: string, harnessId?: string) {
    return harnessModelCatalog.defaultModel(
      pimoteExtensionHost.harnesses,
      configRuntime.snapshot().defaultModel,
      harnessId ?? (workspacePath === config.managerRoot ? NATIVE_HARNESS_ID : undefined),
    );
  }

  async function startSession(workspacePath: string, firstMessage?: string, harnessId?: string, username?: string) {
    const release = taskWorkspaces.beginOpen(workspacePath);
    try {
      const pinned = workspacePath === config.managerRoot || !!(await sessionManager.agentFolder(workspacePath));
      if (pinned && harnessId && harnessId !== NATIVE_HARNESS_ID) {
        throw new Error('Agent workspaces have one pinned conversation');
      }
      const target = pinned ? undefined : defaultTarget(workspacePath, harnessId);
      if (target && target.harnessId !== NATIVE_HARNESS_ID) {
        const external = managerExternal.current;
        if (!external || workspacePath === config.managerRoot) {
          throw new Error('External harnesses are not available for this workspace');
        }
        return await external.openSession(workspacePath, firstMessage, target.harnessId, username, target);
      }
      if (!taskWorkspaces.getByPath(workspacePath)) {
        await repoIndex.runOpenHooks(workspacePath);
      }
      const sessionId = pinned ? await sessionManager.openSession(workspacePath) : await sessionManager.openSession(workspacePath, undefined, target);
      const slot = sessionManager.getSession(sessionId);
      const agent = sessionManager.getAgent(sessionId);
      await announceSession(sessionId, agent?.folder ?? slot?.workspacePath ?? workspacePath, username);
      const message = firstMessage?.trim();
      if (message && agent) {
        await agent.submit(message);
      } else if (message) {
        const target = sessionManager.getSession(sessionId);
        if (!target) {
          throw new Error('Session closed before the first message could be sent.');
        }
        target.session.prompt(message).catch((error: unknown) => console.error('[pimote] manager firstMessage prompt failed:', error));
      }
      return sessionId;
    } finally {
      release();
    }
  }
  const resumeSession = async (sessionId: string, username?: string): Promise<SessionResumeOutcome> => {
    const external = managerExternal.current;
    if (external?.has(sessionId)) {
      return external.resumeSession(sessionId, username);
    }
    return runManagerSessionOperation(sessionId, async (): Promise<SessionResumeOutcome> => {
      if (isAgentSessionId(sessionId)) {
        const folder = await sessionManager.resolveAgentFolder(sessionId);
        const alreadyOpen = sessionManager.getAgent(sessionId);
        const agent = alreadyOpen ?? (folder && (await sessionManager.openAgent(folder)));
        if (!agent || agent.id !== sessionId) {
          return { sessionId, outcome: 'not_found' };
        }
        await announceSession(sessionId, agent.folder, username);
        return { sessionId, workspacePath: agent.folder, outcome: alreadyOpen ? 'already_open' : 'resumed' };
      }
      const existing = sessionManager.getSession(sessionId);
      if (existing && taskWorkspaces.isBusy(existing.workspacePath)) {
        throw new Error('Task workspace is busy');
      }
      if (existing && !existing.session.sessionFile) {
        await announceSession(sessionId, existing.workspacePath, username);
        return { sessionId, workspacePath: existing.workspacePath, outcome: 'already_open' };
      }
      const resolved = existing?.session.sessionFile ? { workspacePath: existing.workspacePath, sessionFilePath: existing.session.sessionFile } : await findSavedSession(sessionId);
      if (!resolved) {
        return { sessionId, outcome: 'not_found' };
      }

      const archived = sessionMetadataStore.isArchived(resolved.sessionFilePath);
      if (existing && !archived) {
        await announceSession(sessionId, existing.workspacePath, username);
        return { sessionId, workspacePath: existing.workspacePath, outcome: 'already_open' };
      }

      let openedId = sessionId;
      let slot = existing;
      if (!slot) {
        if (!taskWorkspaces.getByPath(resolved.workspacePath)) {
          await repoIndex.runOpenHooks(resolved.workspacePath);
        }
        try {
          openedId = await sessionManager.openSession(resolved.workspacePath, resolved.sessionFilePath);
        } catch (error) {
          const failedSlot = sessionManager.getSession(sessionId);
          if (failedSlot) {
            try {
              await closeSessionForObservers(sessionManager, clientRegistryRef.current, sessionId, failedSlot, archived ? 'archived' : undefined);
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

      const workspacePath = slot?.workspacePath ?? resolved.workspacePath;
      if (archived) {
        try {
          await sessionMetadataStore.setArchived(resolved.sessionFilePath, false);
        } catch (error) {
          // A rejected metadata transaction preserves the original archived entry.
          // Close the runtime without replacing its archivedAt timestamp.
          if (slot) {
            try {
              await closeSessionForObservers(sessionManager, clientRegistryRef.current, openedId, slot, 'archived');
            } catch (cleanupError) {
              throw new AggregateError([error, cleanupError], 'Session resume metadata and cleanup failed', { cause: cleanupError });
            }
          }
          throw error;
        }
        notifyUnarchived(sessionId, workspacePath, resolved.workspacePath);
      }
      if (slot) {
        await announceSession(openedId, workspacePath, username);
        WsHandler.broadcastSidebarUpdate(openedId, workspacePath, sessionManager, clientRegistryRef.current, managerExternal.current?.workspaceActivity(workspacePath));
      }
      return { sessionId, workspacePath, outcome: 'resumed' };
    });
  };
  const managerContext: ManagerToolContext = {
    serverId: localId,
    taskWorkspaces,
    taskIndex: (request) => workspaceListing.taskIndex(request),
    queue: {
      subscriptions,
      listUsers: () => WsHandler.listUsers(userProfiles, clientRegistryRef.current),
      close: (user, id) => WsHandler.closeForUser(sessionManager, clientRegistryRef.current, userProfiles, user, id),
      rotation,
    },
    completion: {
      inspect: async (sessionId, signal) => rotation.inspectCompletion(await completionPath(sessionId, signal), sessionId),
      accept: async ({ sessionId, scope, reviewToken }, signal) => rotation.acceptCompletion(await completionPath(sessionId, signal), sessionId, scope, reviewToken, signal),
      unarchive: async (sessionId, signal) => {
        signal?.throwIfAborted();
        const external = managerExternal.current;
        if (external?.has(sessionId)) {
          return external.unarchiveSession(sessionId);
        }
        return runManagerSessionOperation(sessionId, async () => {
          const { workspacePath, sessionFilePath } = await resolveManagerRecord(sessionId, signal);
          signal?.throwIfAborted();
          const release = taskWorkspaces.beginOpen(workspacePath);
          try {
            const changed = sessionMetadataStore.isArchived(sessionFilePath);
            if (changed) {
              await sessionMetadataStore.setArchived(sessionFilePath, false);
              notifyUnarchived(sessionId, workspacePath);
            }
            return { sessionId, workspacePath, changed };
          } finally {
            release();
          }
        });
      },
    },
    sessions: {
      listHarnesses: () => harnessModelCatalog.describeHarnesses(pimoteExtensionHost.harnesses, configRuntime.snapshot().defaultModel?.harnessId),
      getAllSessions: liveSessions,
      listDiskSessions: async (workspacePath, signal) => {
        const folder = await sessionManager.agentFolder(workspacePath);
        if (folder) {
          const info = sessionManager.agentActivity.info(folder, basename(folder));
          return [{ ...info, name: info.name ?? '', firstMessage: '', archived: false }];
        }
        return listWorkspaceConversations(workspacePath, catalog, signal);
      },
      // The same open path the open_session WS command uses; a firstMessage is
      // prompted immediately and its agent run continues in the background.
      openSession: startSession,
      archiveSessions: async (sessionIds: Array<string>): Promise<Array<SessionArchiveOutcome>> => {
        const knownWorkspacePaths = [...(await workspaceRegistry.listLazy()).map((workspace) => workspace.path), ...taskWorkspaces.paths()];
        const archive = async (sessionId: string): Promise<SessionArchiveOutcome> => {
          if (isAgentSessionId(sessionId)) {
            throw new Error('Pinned Agent conversations cannot be archived');
          }
          const external = managerExternal.current;
          if (external?.has(sessionId)) {
            return external.archiveSession(sessionId);
          }
          return runManagerSessionOperation(sessionId, async (): Promise<SessionArchiveOutcome> => {
            const slot = sessionManager.getSession(sessionId);
            // Workspaceless lookup is the shared `resolveSessionAcrossWorkspaces`
            // rule: known workspaces plus the manager root, deduplicated.
            const resolved = slot?.session.sessionFile
              ? { workspacePath: slot.workspacePath, sessionFilePath: slot.session.sessionFile }
              : await resolveSessionAcrossWorkspaces(sessionRecords, knownWorkspacePaths, config.managerRoot, sessionId);
            if (!resolved) {
              return { sessionId, outcome: 'not_found' };
            }

            assertArchiveAllowed(rotation, sessionId, !!slot && sessionManager.canArchive?.(slot) === false);
            const transcriptPath = await archiveSessionRecord(
              resolved.sessionFilePath,
              sessionMetadataStore,
              slot && { slot, close: () => closeSessionForObservers(sessionManager, clientRegistryRef.current, sessionId, slot, 'archived') },
            );
            await archived(sessionId, resolved.workspacePath, transcriptPath);
            return { sessionId, outcome: slot ? 'open_slot_evicted' : 'archived' };
          });
        };
        return Promise.all(
          sessionIds.map((sessionId) =>
            archive(sessionId).catch((error: unknown): SessionArchiveOutcome => {
              if (sessionIds.length === 1) {
                throw error;
              }
              return { sessionId, outcome: 'error', error: error instanceof Error ? error.message : String(error) };
            }),
          ),
        );
      },
      /** Explicit manager action for reopening an existing record. The
       *  original file is opened while its archive flag is still set, so a
       *  concurrent ordinary open cannot attach to it halfway through the
       *  transition. The flag is cleared only after the original runtime is
       *  live; a failure therefore leaves the record archived and closed. */
      resumeSession,
    },
    workspaces: workspaceRegistry,
    repos: repoIndex,
    // Code-workspace creation stays in Pimote core. The manager and WebSocket
    // surfaces share this operation and its best-effort AGENTS.md seed.
    creators: {
      create: (input) => createCodeWorkspace(input.root, input.name, input.body),
    },
    themes: createManagerThemePort({
      profiles: userProfiles,
      preferences: managerThemePreferences,
      broadcastUserThemeChanged: (user) => WsHandler.broadcastUserSessionsChanged(userProfiles, clientRegistryRef.current, user),
      prepareDemo: (themeFile, signal) => themeDemoBuilder.prepare(themeFile, signal),
    }),
    // The workspace creation tool invalidates the listing before sending this delta.
    notifyWorkspacesChanged: (changedPaths) => {
      WsHandler.broadcastWorkspacesChanged(workspaceListing, changedPaths, [], clientRegistryRef.current);
    },
    get config() {
      return configRuntime.snapshot();
    },
  };
  managerContextBinding.bind(managerContext);

  const interpreterTools = (username: string): ManagerToolContext => ({
    ...managerContext,
    sessions: {
      ...managerContext.sessions,
      openSession: (path, message, harnessId) => startSession(path, message, harnessId, username),
      resumeSession: (id) => resumeSession(id, username),
    },
  });
  const interpreters = new VoiceInterpreters({
    root: interpreterRoot,
    config: () => configRuntime.snapshot(),
    manager: sessionManager,
    subscriptions,
    delivery,
    hasOpenSession: (username, id) => userProfiles.hasOpenSession(username, id),
    tools: interpreterTools,
  });

  // WsHandler needs the orchestrator before createServer supplies the live registry.
  const voiceBoot = buildVoiceOrchestrator({
    interpreters,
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

  const getExternalHarnesses = () => pimoteExtensionHost.harnesses;
  const describeCurrentHarnesses = () => harnessModelCatalog.describeHarnesses(getExternalHarnesses(), configRuntime.snapshot().defaultModel?.harnessId);
  const serverCapabilities = () => ({
    ...configRuntime.capabilities(),
    harnesses: describeCurrentHarnesses(),
  });
  const broadcastServerCapabilities = (): void => {
    const capabilities = serverCapabilities();
    for (const handler of clientRegistryRef.current.values()) {
      handler.sendToClient(capabilities);
    }
  };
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
    broadcastServerCapabilities();
    void harnessModelCatalog.probeHarnesses(getExternalHarnesses(), broadcastServerCapabilities);
  };
  const globalSettingsBase: WsServerDependencies = {
    getExternalHarnesses,
    externalSessionsDirectory,
    externalReportStore: staticHostStore,
    harnessModelCatalog,
    conversationStore,
    onModelsCatalogChanged: broadcastServerCapabilities,
    manifest: () =>
      new GlobalSettingsCatalog({
        home: homedir(),
        agentDir,
        configPath: PIMOTE_CONFIG_PATH,
        settingsFiles: configRuntime.snapshot().settingsFiles,
        extensionFiles: pimoteExtensionHost.getRegistry().settingsFiles,
      }).snapshot(sessionManager.getModelRuntime(), describeCurrentHarnesses()),
    configRuntime,
    capabilities: serverCapabilities,
    themeCatalog,
  };
  if (appServiceRef.current) {
    globalSettingsBase.appService = appServiceRef.current;
  }
  const globalSettings: WsServerDependencies = {
    ...globalSettingsBase,
    conversations,
    topology,
    workQueue: { serve: serveWorkQueue(subscriptions, interpreterTools, delivery), connect: (link) => subscriptions.connect(link) },
    rotation,
    rotationFacts,
    onArchiveAfterReply: (by, id, path) => rotation.archiveAfterReply(by, id, path),
    onSessionDeleted: (id) => rotationFacts.clear(id),
    refreshRotation: (id, path) => rotation.changed(id, taskWorkspaces.getByPath(path) ? path : undefined),
    taskWorkspaces,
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
    workspaceRegistry,
    workspaceListing,
    globalSettings,
    userProfiles,
  );
  clientRegistryRef.current = server.clientRegistry;
  managerExternal.current = server.externalSessionManagement;
  void harnessModelCatalog.probeHarnesses(getExternalHarnesses(), broadcastServerCapabilities);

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
    topology?.setAppName(resolveAppName(current));
    const appsChanged = JSON.stringify(current.apps) !== JSON.stringify(previous.apps);
    const appsDisabled = Boolean(previous.apps) && !current.apps;
    const appsEnabled = !previous.apps && Boolean(current.apps);
    const broadcastAppsCapability = (enabled: boolean): void => {
      const capabilities = serverCapabilities();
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
        interpreters,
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

    if (isVoiceConfigured(current) !== isVoiceConfigured(previous) || JSON.stringify(current.defaultModel) !== JSON.stringify(previous.defaultModel)) {
      broadcastServerCapabilities();
    }

    console.log('[pimote] Hot-reloaded config');
  });

  await configRuntime.startWatching();

  async function createPiFollowUp(workspacePath: string, target: OpenSessionOptions) {
    if (!taskWorkspaces.getByPath(workspacePath)) {
      await repoIndex.runOpenHooks(workspacePath);
    }
    const sessionId = await sessionManager.openSession(workspacePath, undefined, target);
    return { sessionId, close: () => sessionManager.closeSession(sessionId) };
  }

  async function followUpSession(workspacePath: string, sessionId: string) {
    const live = sessionManager.getSession(sessionId);
    if (live) {
      return live.session;
    }
    const file = await sessionRecords.resolveSessionPath(workspacePath, sessionId);
    if (file && sessionMetadataStore.isArchived(file)) {
      throw new Error('Follow-up is archived');
    }
    await sessionManager.openSession(workspacePath, file, file ? sessionId : { ...defaultTarget(workspacePath, NATIVE_HARNESS_ID), draftId: sessionId });
    const slot = sessionManager.getSession(sessionId);
    if (!slot) {
      throw new Error('Follow-up session unavailable');
    }
    return slot.session;
  }

  userProfiles.onFollowUp = (user, { workspacePath, sessionId }, message) => {
    const external = managerExternal.current;
    const dispatch = external?.has(sessionId) ? external.promptFollowUp(sessionId, message) : followUpSession(workspacePath, sessionId).then((session) => session.prompt(message));
    void dispatch.catch((error: unknown) => {
      console.error('[rotation] Follow-up failed', error);
      WsHandler.sendToUser(clientRegistryRef.current, user, { type: 'rotation_error', message: 'Could not start follow-up: ' + message.slice(0, 80) });
    });
  };
  // Recreate fileless drafts before clients try to restore their open sessions.
  for (const { name } of userProfiles.summaries()) {
    for (const { sessionId, followUp } of userProfiles.schedule(name)) {
      if (!followUp || managerExternal.current?.has(sessionId)) {
        continue;
      }
      const ref = userProfiles.get(name).find((item) => item.sessionId === sessionId);
      if (ref) {
        await followUpSession(ref.workspacePath, sessionId).catch((error: unknown) => console.warn('[rotation] Could not restore follow-up', error));
      }
    }
  }

  conversations.recover(async (id) => {
    if (isAgentSessionId(id)) {
      const folder = await sessionManager.resolveAgentFolder(id);
      return !!folder && (await sessionManager.openAgent(folder))?.id === id;
    }
    const saved = await findSavedSession(id);
    if (!saved || sessionMetadataStore.isArchived(saved.sessionFilePath)) {
      return false;
    }
    return (await sessionManager.openSession(saved.workspacePath, saved.sessionFilePath)) === id;
  });

  // Start idle session reaping while no observers or voice call holders remain.
  sessionManager.startIdleCheck(
    () => configRuntime.snapshot().idleTimeout,
    (sessionId) => voiceOrchestratorRef.current?.orchestrator.isCallActive(sessionId) ?? false,
    (sessionId) => userProfiles.hasFollowUp(sessionId) || conversations.busy(sessionId),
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
      await server.closeExternalSessions?.();
      await pimoteExtensionHost.shutdown();
      await themeCatalog.close();
      conversations.stop();
      rotation.dispose();
      await sessionManager.dispose();
      await server.close();
      directory.close();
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
 * workspace the workspace model discovers — canonical entry paths and occurrence
 * reach paths alike, deduplicated across the whole occurrence tree, shortcut
 * descendants included.
 *
 * Returns null when the enumeration cannot be proven complete — a root-access
 * scan warning, an exhausted scan work budget, or a strict session-record
 * failure. Critical: never substitute an empty allow-list on failure; GC
 * against one would delete every persisted bundle on a transient I/O hiccup at
 * boot. The sweep is skipped instead and the next clean boot reclaims orphans.
 */
async function enumerateSessions(
  roots: Array<string>,
  managerRoot: string,
  sessionRecords: SessionRecords,
  taskPaths: Array<string>,
  metadata: FileSessionMetadataStore,
  externalSessionsDirectory: string,
  conversationStore: ConversationStore,
  sources?: RepoIndex,
) {
  try {
    const warnings: Array<WorkspaceScanWarning> = [];
    const tree = await scanWorkspaceModel({
      roots,
      onWarning: (warning) => {
        warnings.push(warning);
        console.warn(`[pimote] workspace scan warning at ${warning.path}:`, warning.error);
      },
    });
    if (warnings.some((warning) => warning.operation === 'budget' || isRootAccessWarning(roots, warning))) {
      console.warn('[pimote] static-host GC: scan incomplete (root access or work budget), skipping sweep this boot');
      return null;
    }
    const externalIds = await listExternalSessionIds(externalSessionsDirectory);
    const validSessionIds = new Set([agentSessionId(managerRoot), ...externalIds, ...(await conversationStore.listIds())]);
    for (const entry of (await sources?.listSourceAgents({ requireComplete: true })) ?? []) {
      validSessionIds.add(agentSessionId(await realpath(entry.path)));
    }
    for (const { entry } of walkWorkspaces(tree)) {
      if (entry.nature === 'agent') {
        validSessionIds.add(agentSessionId(entry.path));
      }
    }
    const archivedSessionIds = new Set<string>();
    for (const workspacePath of new Set([...sessionEnumerationPaths(tree), managerRoot, ...taskPaths])) {
      // Strict enumeration: one unlistable workspace voids completeness too.
      const records = await sessionRecords.listSessionRecords(workspacePath, { failOnError: true });
      for (const record of records) {
        validSessionIds.add(record.id);
        if (metadata.isArchived(record.path)) {
          archivedSessionIds.add(record.id);
        }
      }
    }
    return { validSessionIds, archivedSessionIds, externalIds };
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
 * unreadable subdirectories) and Agent settings warnings (readFile) only
 * drop local discoveries and leave the sweep permitted. The scan work budget
 * (operation `'budget'`) is handled separately by the caller: an exhausted
 * budget means the tree itself is incomplete.
 */
function isRootAccessWarning(roots: ReadonlyArray<string>, warning: WorkspaceScanWarning): boolean {
  return warning.operation !== 'readFile' && roots.includes(warning.path);
}

/**
 * Every workspace path whose session directory may hold persisted sessions:
 * canonical entry paths plus every occurrence reach path, deduplicated in
 * first-discovery order across the whole occurrence tree, shortcut descendants
 * included. Reach paths belong here because pi's session-directory encoding is
 * lexical: a session opened through a symlink alias (or recorded under a
 * pre-canonical path before the workspace-model rename) lives in that alias's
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
  for (const occurrence of walkWorkspaces(tree)) {
    add(occurrence.entry.path);
    add(occurrence.path);
  }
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
