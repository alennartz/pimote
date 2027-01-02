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
import { closeConversationForObservers, WsHandler } from './ws-handler.js';
import type { WsServerDependencies } from './ws-handler.js';
import { archiveConversationRecord, assertArchiveAllowed } from './conversation-archive.js';
import { UserProfiles } from './user-profiles.js';
import { serverId } from './federation/config.js';
import { ConversationDelivery } from './conversation-message.js';
import { deleteAgent } from './agents/delete.js';
import { AgentService } from './agents/runtime.js';
import { Conversations } from './conversations/router.js';
import { ConversationDirectoryStore } from './conversations/directory.js';
import { guestInspection, guestLeave } from './conversations/inspect.js';
import { agentConversationId, isAgentConversationId } from './agents/id.js';
import { openProviderHost } from './agents/models.js';
import { createAgentMessagingExtension, createQueueExtension } from './manager/durable.js';
import { QueueMonitor } from './manager/queue-monitor.js';
import { serveWorkQueue } from './federation/queue.js';
import { loadFederation } from './federation/topology.js';
import { createServer } from './server.js';
import type { PimoteServer } from './server.js';
import { NATIVE_HARNESS_ID } from './conversation-features.js';
import { HarnessModelCatalog } from './harness-model-catalog.js';
import { ConversationStore } from './conversation-store.js';
import { PimoteConversationManager } from './conversation-manager.js';
import type { OpenConversationOptions } from './conversation-manager.js';
import { ConversationRecords, resolveConversationAcrossWorkspaces } from './conversation-records.js';
import { ConversationChangeRecorder } from './conversation-change-history/recorder.js';
import { ConversationSummaryIndex } from './conversation-summaries.js';
import { WorkspaceListing } from './workspace-listing.js';
import { scanWorkspaceModel, walkWorkspaces } from './workspace-model/index.js';
import type { WorkspaceScanWarning, SparseTree } from './workspace-model/index.js';
import { RepoIndex } from './repo-index.js';
import { WorkspaceRegistry } from './workspace-registry.js';
import type { WorkspaceModelPort } from './workspace-registry.js';
import { HubWorktrees, defaultWorktreeGitRunner } from './hub-worktrees.js';
import { HubActivity } from './hub-activity.js';
import { listWorkspaceConversations } from './conversation-catalog.js';
import { taskConversation } from './task-index.js';
import { readFullTaskTranscript } from './conversation-history.js';
import { TaskWorkspaces } from './task-workspaces.js';
import { Rotation } from './rotation.js';
import { Backlog } from './work-queue/backlog.js';
import { RotationSubscriptions } from './rotation-subscriptions.js';
import { RotationFacts } from './rotation-facts.js';
import { RotationCleanup } from './rotation-cleanup.js';
import { taskHistoryWorkspace } from './task-conversations.js';
import { listExternalPiWorkingDirectories } from './takeover.js';
import { createCodeWorkspace } from './workspace-create.js';
import { seedManagerRoot } from './manager/index.js';
import type { ManagerToolContext, ConversationArchiveOutcome, ConversationResumeOutcome } from './manager/index.js';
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
  PIMOTE_CONVERSATION_METADATA_PATH,
  PIMOTE_STATIC_HOST_DIR,
  PIMOTE_USER_PROFILES_PATH,
  PIMOTE_THEMES_PATH,
  PIMOTE_STATE_DIR,
} from './paths.js';
import { FileConversationMetadataStore } from './conversation-metadata.js';
import { buildVoiceOrchestrator, isVoiceConfigured } from './voice-orchestrator-boot.js';
import type { VoiceOrchestrator } from './voice-orchestrator.js';
import { InMemoryStaticHostRegistry, FileStaticHostStore, gcStaticHostStore, createStaticHostExtension } from './static-host/index.js';
import { ExternalConversationStorage, listExternalConversationIds } from './external-conversation-storage.js';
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
  const clientRegistryRef: CurrentRef<Map<string, WsHandler>> = { current: new Map() };
  const backlog = await Backlog.open(join(PIMOTE_STATE_DIR, 'backlog.json'), () => {
    WsHandler.broadcastEvent(clientRegistryRef.current, { type: 'rotation_changed' });
  });
  const pimoteExtensionHost = createPimoteExtensionHost({
    workItems: backlog,
    extensionDirectory: PIMOTE_EXTENSIONS_DIR,
    packageManager,
  });

  const conversationsDirectory = join(PIMOTE_STATE_DIR, 'conversations');
  const conversationStore = new ConversationStore(conversationsDirectory);
  const conversationSummaries = new ConversationSummaryIndex(undefined, (path) => taskWorkspaces.getByPath(path) !== undefined, conversationStore);
  const conversationRecords = new ConversationRecords(conversationSummaries);

  // Workspace management: the repo index over the configured roots plus any
  // user-registered sources, the workspace-tree port sharing its cached
  // discovery walk (one TTL stale-while-revalidate walk feeds tree and repo
  // consumers; manager tree consumers accept trees up to one TTL old), the
  // persistent curation layer above them, and the core creator backing the
  // dashboard's create-workspace flow.
  // Exclude the manager root from discovered listings and workspace trees.
  const taskDirectory = join(PIMOTE_STATE_DIR, 'tasks');
  await mkdir(taskDirectory, { recursive: true, mode: 0o700 });
  // Keep private transcripts from previous installations out of workspace discovery.
  const retiredVoiceRoot = join(await realpath(PIMOTE_STATE_DIR), 'voice-interpreter');
  const repoIndex = new RepoIndex(config.roots, { excludeEntryPaths: [config.managerRoot, retiredVoiceRoot, await realpath(taskDirectory)] });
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

  const conversationMetadataStore = new FileConversationMetadataStore(PIMOTE_CONVERSATION_METADATA_PATH);
  await conversationMetadataStore.initialize();

  const rotationRef: CurrentRef<Rotation | null> = { current: null };
  const managerExternal: CurrentRef<PimoteServer['externalConversationManagement']> = { current: undefined };
  const catalog = {
    records: conversationRecords,
    metadata: conversationMetadataStore,
    external: (path: string) => managerExternal.current?.listDiskConversations(path) ?? [],
  };
  const liveConversations = () => [
    ...[...conversationManager.getAllConversations(), ...conversationManager.agentActivity.listLiveConversations()].map((slot) => ({
      conversationId: slot.slotState.id,
      workspacePath: slot.workspacePath,
      name: 'session' in slot ? slot.session?.sessionName : basename(slot.workspacePath),
      status: slot.slotState.status,
      needsAttention: slot.slotState.needsAttention,
    })),
    ...(managerExternal.current?.getAllConversations() ?? []),
  ];
  const activity = new HubActivity({
    closeIdlePiConversationsAt: (paths, except) => conversationManager.closeIdleConversationsAt(paths, except),
    closeIdleExternalConversationsAt: (paths, except) => {
      if (!managerExternal.current) {
        throw new Error('External conversation activity is not ready.');
      }
      return managerExternal.current.closeIdleConversationsAt(paths, except);
    },
    externalPiWorkingDirectories: listExternalPiWorkingDirectories,
  });
  const taskWorkspaces: TaskWorkspaces = await TaskWorkspaces.load(taskDirectory, {
    discover: () => workspaceRegistry.listLazy(),
    closeIdle: (paths, except) => activity.closeIdleConversationsAt(paths, except),
    sharing: (path, hubs) => {
      const shares = (cwd: string) => cwd === path || hubs.has(cwd) || taskWorkspaces.getByPath(cwd)?.checkouts.some((c) => c.source === path && c.mode === 'shared');
      return liveConversations()
        .filter((slot) => shares(slot.workspacePath))
        .map((slot) => slot.name || slot.conversationId);
    },
    conversations: async (path) => {
      const rows = await listWorkspaceConversations(path, { ...catalog, live: () => conversationManager.getAllConversations() });
      return rows.map((row) => taskConversation({ ...row, modified: new Date(row.modified) }, row.archived));
    },
    transcript: (path, id) => readFullTaskTranscript({ external: managerExternal.current, records: conversationRecords }, path, id),
    archiveStateChanged: (path) => {
      void reconcileTaskReaders(path).catch((error: unknown) => console.error('[tasks] Could not refresh open task conversations', error));
    },
    changed: (primary) => {
      void rotationRef.current?.tasksChanged().catch((error: unknown) => console.error('[rotation] Could not save task returns', error));
      WsHandler.broadcastWorkspacesChanged(workspaceListing, [primary], [], clientRegistryRef.current);
    },
  });

  // Static-host bootstrap: GC orphan persistence files, then construct the
  // registry/store/factory singletons shared by the conversation manager and the
  // HTTP route handler. The registry is process-lifetime; conversations register
  // and unregister against it as they load and shut down.
  const externalConversationsDirectory = join(PIMOTE_STATE_DIR, 'external-conversations');
  const inventory = await enumerateConversations(
    config.roots,
    config.managerRoot,
    conversationRecords,
    taskWorkspaces,
    conversationMetadataStore,
    externalConversationsDirectory,
    conversationStore,
    initialPimoteRegistry.sources.length ? repoIndex : undefined,
  );
  const validConversationIds = inventory?.validConversationIds ?? null;
  if (validConversationIds) {
    await gcStaticHostStore({ storeDir: PIMOTE_STATIC_HOST_DIR, validConversationIds });
  }

  const userProfiles = new UserProfiles(PIMOTE_USER_PROFILES_PATH, (paths) => {
    workspaceListing.invalidateConversationMetadata(paths);
    const primaries = new Set(paths.map((path) => taskWorkspaces.getByPath(path)?.primary ?? path));
    WsHandler.broadcastWorkspacesChanged(workspaceListing, [...primaries], [], clientRegistryRef.current);
  });
  await userProfiles.load();
  const directory: ConversationDirectoryStore = new ConversationDirectoryStore({
    stateDir: PIMOTE_STATE_DIR,
    managerRoot: config.managerRoot,
    workspaces: () => workspaceRegistry.listLazy(),
    users: () => WsHandler.listUsers(userProfiles, clientRegistryRef.current).map(({ username }) => username),
    primary: (path) => taskWorkspaces.getByPath(path)?.primary ?? path,
    agents: () => conversationManager,
  });
  if (inventory) {
    const external = new ExternalConversationStorage(externalConversationsDirectory);
    const openIds = new Set(userProfiles.summaries().flatMap(({ name }) => userProfiles.get(name).map(({ conversationId }) => conversationId)));
    for (const id of userProfiles.dependencyIds()) {
      openIds.add(id);
    }
    for (const id of backlog.dependencyIds()) {
      openIds.add(id);
    }
    for (const id of inventory.externalIds) {
      if (!openIds.has(id) && !directory.members(id).length) {
        continue;
      }
      const record = await external.read(id);
      if (record && (record.archived || taskWorkspaces.isArchived(record.workspacePath))) {
        inventory.archivedConversationIds.add(id);
      }
    }
    for (const id of inventory.archivedConversationIds) {
      for (const agentId of directory.members(id)) {
        directory.removeGuest(id, agentId);
      }
    }
    for (const team of directory.teams()) {
      inventory.validConversationIds.add(team.id);
    }
    await userProfiles.gc(inventory.validConversationIds, inventory.archivedConversationIds);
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
  const fileDownloads = await bootstrapFileDownloads({ storeDir: PIMOTE_FILE_DOWNLOAD_DIR, validConversationIds });
  const managerContextBinding = new ManagerContextBinding();
  const managerExtensionFactory: ExtensionFactory = (pi) => createManagerExtension(managerContextBinding.get())(pi);
  const workspaceRegistryRef: CurrentRef<WorkspaceRegistry | null> = { current: null };
  const conversationManagerRef: CurrentRef<PimoteConversationManager | null> = { current: null };
  const changeHistoryRecorder = new ConversationChangeRecorder({
    stateDir: PIMOTE_STATE_DIR,
    conversationRecords,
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
    isActive: (id) => conversationManagerRef.current?.getConversation(id) !== undefined,
  });
  const rotationFacts = new RotationFacts(join(PIMOTE_STATE_DIR, 'rotation.json'), (id, path) => {
    rotationRef.current?.changed(id, path && taskWorkspaces.getByPath(path) ? path : undefined);
  });
  await rotationFacts.load();
  for (const team of directory.teams()) {
    rotationFacts.recordTeam(team.id, false);
  }
  if (validConversationIds) {
    await rotationFacts.gc(validConversationIds);
  }
  async function findSavedConversation(id: string, signal?: AbortSignal) {
    const paths = [...(await workspaceRegistry.listLazy(signal)).map((workspace) => workspace.path), ...taskWorkspaces.paths()];
    return resolveConversationAcrossWorkspaces(conversationRecords, paths, config.managerRoot, id);
  }
  const delivery: ConversationDelivery = new ConversationDelivery(
    localId,
    () => conversationManager,
    {
      find: findSavedConversation,
      isArchived: (path) => conversationMetadataStore.isArchived(path),
      prepareWorkspace: async (path) => {
        if (!taskWorkspaces.getByPath(path)) {
          await repoIndex.runOpenHooks(path);
        }
      },
    },
    (message) => managerContextBinding.get().conversations.openConversation(config.managerRoot, message),
    (root, conversationId) => subscriptions.sent(root, conversationId),
    () => managerExternal.current,
  );
  const conversationManager = await PimoteConversationManager.create(config, pushNotificationService, {
    delivery,
    topology,
    configSupplier: () => configRuntime.snapshot(),
    agentFolders: async () => (await workspaceRegistry.listLazy()).filter((row) => row.nature === 'agent').map((row) => row.path),
    agents: (manager) =>
      new AgentService({
        config: () => configRuntime.snapshot(),
        models: manager.getModelRuntime(),
        openProviders: () => manager.serializeModelRuntimeStartup(() => openProviderHost(manager.getModelRuntime())),
        directory,
        guestExtensions: (folder) => [
          guestLeave(folder, () => conversations),
          guestInspection(
            folder,
            () => manager,
            () => directory,
            () => conversations,
          ),
        ],
        voiceAuthor: async (username) => {
          const member = (await directory.list(username)).humans.find(({ id }) => id === username);
          if (!member) {
            throw new Error('Unknown caller');
          }
          return member;
        },
        directExtensions: (folder) => (folder === config.managerRoot ? [createQueueExtension(queueMonitor)] : []),
        managerExtensions: (folder, conversationId) => [
          createAgentMessagingExtension({
            folder,
            conversationId,
            manager: managerContextBinding.get(),
            monitor: folder === config.managerRoot ? queueMonitor : undefined,
            awareness: () => conversations.agentAwareness(conversationId),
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
    isVoiceModeActive: (slot) => voiceOrchestratorRef.current?.orchestrator.hasMedia(slot.slotState.id) ?? false,
  });

  conversationManagerRef.current = conversationManager;

  const harnessModelCatalog = new HarnessModelCatalog({
    stateDirectory: PIMOTE_STATE_DIR,
    modelRuntime: conversationManager.getModelRuntime(),
  });
  await harnessModelCatalog.load();

  // The workspace registry is constructed after the conversation manager so the hub
  // disband guard can close idle hub conversations through the manager's canonical
  // close lifecycle without the registry ever holding the conversation manager
  // itself.
  const workspaceRegistry = new WorkspaceRegistry(repoIndex, PIMOTE_REGISTRY_STORE_DIR, workspaceTree, new HubWorktrees(defaultWorktreeGitRunner), activity);
  workspaceRegistryRef.current = workspaceRegistry;
  if (validConversationIds) {
    await changeHistoryRecorder.cleanupOrphans();
  }

  // The workspace listing service: ordering, search, and windowing over the
  // registry's rows, fed by the shared per-file conversation-summary cache and the
  // live in-memory conversations. Rows carry identity facts immediately; git
  // status is enriched for the served rows only (window/delta scoped).
  const conversationFacts = {
    get: (id: string) => rotationFacts.get(id) ?? managerExternal.current?.rotationFact(id),
    landed: (id: string) => rotationFacts.landed(id),
  };
  const activeTasks = () => taskWorkspaces.listTasks().flatMap(({ id, name, path, primary, state }) => (state !== 'archived' ? [{ id, name, path, primary }] : []));
  const releaseBacklog = (ids: ReadonlySet<string>) => backlog.releaseArchived(ids, new Set(activeTasks().map((task) => task.id)));
  const archivedDependencies = new Set(inventory?.archivedConversationIds);
  if (validConversationIds) {
    for (const id of backlog.dependencyIds()) {
      if (!validConversationIds.has(id) && !userProfiles.hasFollowUp(id)) {
        archivedDependencies.add(id);
      }
    }
  }
  await releaseBacklog(archivedDependencies);
  userProfiles.onArchive = (ids) => {
    void releaseBacklog(ids).catch((error: unknown) => console.error('[backlog] Could not release dependencies', error));
  };
  const workspaceListing = new WorkspaceListing({
    listTasks: () => taskWorkspaces.listTasks(),
    openConversations: () => userProfiles.openConversations(),
    conversationPhase: (id) => conversationFacts.get(id)?.phase,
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
        activeConversationCount: 0,
        externalProcessCount: 0,
      },
    ],
    enrichRows: (rows) => workspaceRegistry.enrichRows(rows),
    conversationSummaries,
    archivedLookup: (paths) => conversationMetadataStore.getArchivedLookup(paths),
    archiveMetadata: (path) => conversationMetadataStore.get(path),
    contributed: (user, id) => userProfiles.contributed(user, id),
    startedTask: (user, id) => taskWorkspaces.startedTask(user, id),
    listLiveConversations: liveConversations,
    listExternalConversations: () => managerExternal.current?.summaries() ?? [],
  });

  // Manager tools use startup-built ports through ordinary persisted conversations.
  // Manager-initiated archive-state events fan out to every connected client
  // exactly like the ws-handler archive_conversation flow; the client registry is
  // created inside createServer, so these ports close over this ref, swapped
  // in right after createServer returns.
  conversationManager.onAgentActivity = (id, folder) => {
    const chat = conversationManager.getAgent(id);
    if (chat) {
      conversations.observeAgent(chat);
    }
    workspaceListing.invalidateConversationMetadata([folder]);
    WsHandler.broadcastSidebarUpdate(id, folder, conversationManager, clientRegistryRef.current);
  };
  const archived = async (conversationId: string, workspacePath: string, transcriptPath?: string) => {
    await conversations.archiveGuests(conversationId);
    for (const user of await userProfiles.unlinkAll(conversationId, 'archive')) {
      WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistryRef.current, user);
      WsHandler.sendToUser(clientRegistryRef.current, user, { type: 'rotation_changed' });
    }
    workspaceListing.invalidateConversationMetadata([workspacePath]);
    for (const handler of clientRegistryRef.current.values()) {
      handler.sendToClient({ type: 'conversation_archived', conversationId, workspacePath, archived: true });
    }
    if (transcriptPath) {
      pimoteExtensionHost.notifyConversationArchived(transcriptPath);
    }
    if (taskWorkspaces.getByPath(workspacePath)) {
      rotationRef.current?.changed(conversationId, workspacePath);
    }
  };
  const rotation = new Rotation({
    backlog,
    teamName: (id) => directory.team(id)?.name,
    profiles: userProfiles,
    async scheduleFollowUp(user, source, workspacePath, message) {
      if (await conversationManager.agentFolder(workspacePath)) {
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
        const { conversationId } = followUp;
        try {
          await userProfiles.linkFollowUp(user, { conversationId, workspacePath }, source, message);
        } catch (error) {
          await followUp.close();
          throw error;
        }
        WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistryRef.current, user);
        return conversationId;
      } finally {
        release();
      }
    },
    facts: conversationFacts,
    tasks: activeTasks,
    requiresAbort: (id) => {
      const slot = conversationManager.getConversation(id);
      return slot ? conversationManager.requiresAbort(slot) : conversationManager.getAgent(id)?.isStreaming === true || !!managerExternal.current?.requiresAbort(id);
    },
    participants: (ids) => WsHandler.rotationParticipants(clientRegistryRef.current, ids),
    hasPeer: (user): boolean => WsHandler.hasPeer(clientRegistryRef.current, user) || subscriptions.hasPeer(user),
    emit: (user, event) => {
      WsHandler.sendToUser(clientRegistryRef.current, user, event);
      subscriptions.onRotation(user, event);
    },
    cleanup: new RotationCleanup({
      tasks: taskWorkspaces,
      manager: conversationManager,
      records: conversationRecords,
      metadata: conversationMetadataStore,
      facts: conversationFacts,
      get external() {
        return managerExternal.current;
      },
      closed: (id, slot) => WsHandler.finishRetirement(clientRegistryRef.current, id, slot, true),
      recover: async (id, slot) => WsHandler.finishRetirement(clientRegistryRef.current, id, slot, false),
      archived,
    }),
  });
  const conversations: Conversations = new Conversations(directory, {
    recordTeam: (id, active) => rotationFacts.recordTeam(id, active),
    manager: conversationManager,
    rotation,
    holders: (id) => userProfiles.holders(new Set([id])),
    linked: (user) => WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistryRef.current, user),
    changed: () => WsHandler.broadcastEvent(clientRegistryRef.current, { type: 'conversations_changed' }),
    error: (users, message) => {
      for (const user of users) {
        WsHandler.sendToUser(clientRegistryRef.current, user, { type: 'rotation_error', message });
      }
    },
  });
  conversationManager.guestBusy = (id) => conversations.busy(id);
  conversationManager.onBeforePrompt = (slot) => conversations.prepareCoding(slot);
  conversationManager.onCodingReply = (slot, message, id) => conversations.reply(slot.slotState.id, message, id);
  delivery.conversations = conversations;
  const subscriptions = new RotationSubscriptions(localId, userProfiles, rotation, rotationFacts, conversationManager, conversationRecords, () => managerExternal.current);
  userProfiles.onOpenConversationsChange = (username) => subscriptions.refresh(username);
  rotationRef.current = rotation;
  conversationManager.onArchiveAfterReply = (by, id, path) => rotation.archiveAfterReply(by, id, path);
  /** Manager mutations share the conversation manager's lifecycle lock with the
   *  WebSocket archive/open paths. */
  const runManagerConversationOperation = <T>(conversationId: string, operation: () => Promise<T>): Promise<T> =>
    conversationManager.withConversationOperation(conversationId, operation);

  const resolveManagerRecord = async (conversationId: string, signal?: AbortSignal) => {
    const slot = conversationManager.getConversation(conversationId);
    if (slot?.session.sessionFile) {
      return { workspacePath: slot.workspacePath, sessionFilePath: slot.session.sessionFile };
    }
    const record = await findSavedConversation(conversationId, signal);
    if (!record) {
      throw new Error('Conversation record not found.');
    }
    return record;
  };
  const completionPath = async (conversationId: string, signal?: AbortSignal) => {
    const external = managerExternal.current?.getSummary(conversationId);
    if (external?.cwd && !external.archived) {
      return external.cwd;
    }
    const record = external ? undefined : await resolveManagerRecord(conversationId, signal);
    if (!record || conversationMetadataStore.isArchived(record.sessionFilePath)) {
      throw new Error('The conversation is already archived.');
    }
    return record.workspacePath;
  };
  // Manual task retirement leaves individual conversation flags intact. Only
  // change profile links whose effective archive state has actually changed.
  async function reconcileTaskReaders(path: string) {
    const ids = new Set(
      userProfiles.summaries().flatMap(({ name }) =>
        userProfiles
          .get(name)
          .filter((ref) => ref.workspacePath === path)
          .map((ref) => ref.conversationId),
      ),
    );
    if (taskWorkspaces.isArchived(path)) {
      // A closed conversation can still be the last dependency of a parked item.
      const archived = new Set(ids);
      for (const row of await listWorkspaceConversations(path, catalog)) {
        archived.add(row.id);
      }
      await userProfiles.archiveTaskConversations(archived);
    }
    for (const id of ids) {
      await conversationManager.withConversationOperation(id, async () => {
        const external = managerExternal.current?.getSummary(id);
        const file = external ? undefined : await conversationRecords.resolveConversationPath(path, id);
        if (external?.archived || (file && conversationMetadataStore.isArchived(file))) {
          return;
        }
        if (taskWorkspaces.isArchived(path)) {
          for (const { name } of userProfiles.summaries()) {
            if (userProfiles.get(name).some((ref) => ref.conversationId === id && !ref.archived) && (await userProfiles.unlink(name, id))) {
              WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistryRef.current, name);
            }
          }
        } else {
          await notifyUnarchived(id, path);
        }
      });
    }
  }
  const notifyUnarchived = async (conversationId: string, workspacePath: string, originalPath = workspacePath) => {
    for (const user of await userProfiles.resumeArchived(conversationId)) {
      WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistryRef.current, user);
    }
    workspaceListing.invalidateConversationMetadata([...new Set([originalPath, workspacePath])]);
    if (taskWorkspaces.getByPath(workspacePath)) {
      rotation.changed(conversationId, workspacePath);
    }
    for (const handler of clientRegistryRef.current.values()) {
      handler.sendToClient({ type: 'conversation_archived', conversationId, workspacePath, archived: false });
    }
  };
  async function announceConversation(conversationId: string, workspacePath: string, username?: string, reason?: 'start') {
    if (username === undefined) {
      await WsHandler.broadcastConversationOpened(conversationId, workspacePath, conversationManager, workspaceRegistry, clientRegistryRef.current, undefined, taskWorkspaces);
    } else if (await userProfiles.link(username, { conversationId, workspacePath }, reason)) {
      WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistryRef.current, username);
    }
  }
  function defaultTarget(workspacePath: string, harnessId?: string) {
    return harnessModelCatalog.defaultModel(
      pimoteExtensionHost.harnesses,
      configRuntime.snapshot().defaultModel,
      harnessId ?? (workspacePath === config.managerRoot ? NATIVE_HARNESS_ID : undefined),
    );
  }

  async function startConversation(workspacePath: string, firstMessage?: string, harnessId?: string, username?: string) {
    const release = taskWorkspaces.beginOpen(workspacePath);
    try {
      const pinned = workspacePath === config.managerRoot || !!(await conversationManager.agentFolder(workspacePath));
      if (pinned && harnessId && harnessId !== NATIVE_HARNESS_ID) {
        throw new Error('Agent workspaces have one pinned conversation');
      }
      const target = pinned ? undefined : defaultTarget(workspacePath, harnessId);
      if (target && target.harnessId !== NATIVE_HARNESS_ID) {
        const external = managerExternal.current;
        if (!external || workspacePath === config.managerRoot) {
          throw new Error('External harnesses are not available for this workspace');
        }
        return await external.openConversation(workspacePath, firstMessage, target.harnessId, username, target);
      }
      if (!taskWorkspaces.getByPath(workspacePath)) {
        await repoIndex.runOpenHooks(workspacePath);
      }
      const conversationId = pinned ? await conversationManager.openConversation(workspacePath) : await conversationManager.openConversation(workspacePath, undefined, target);
      const slot = conversationManager.getConversation(conversationId);
      const agent = conversationManager.getAgent(conversationId);
      await announceConversation(conversationId, agent?.folder ?? slot?.workspacePath ?? workspacePath, username, pinned ? undefined : 'start');
      const message = firstMessage?.trim();
      if (message && agent) {
        await agent.submit(message);
      } else if (message) {
        const target = conversationManager.getConversation(conversationId);
        if (!target) {
          throw new Error('Conversation closed before the first message could be sent.');
        }
        target.session.prompt(message).catch((error: unknown) => console.error('[pimote] manager firstMessage prompt failed:', error));
      }
      return conversationId;
    } finally {
      release();
    }
  }
  const resumeConversation = async (conversationId: string, username?: string): Promise<ConversationResumeOutcome> => {
    const external = managerExternal.current;
    if (external?.has(conversationId)) {
      return external.resumeConversation(conversationId, username);
    }
    return runManagerConversationOperation(conversationId, async (): Promise<ConversationResumeOutcome> => {
      if (isAgentConversationId(conversationId)) {
        const folder = await conversationManager.resolveAgentFolder(conversationId);
        const alreadyOpen = conversationManager.getAgent(conversationId);
        const agent = alreadyOpen ?? (folder && (await conversationManager.openAgent(folder)));
        if (!agent || agent.id !== conversationId) {
          return { conversationId, outcome: 'not_found' };
        }
        await announceConversation(conversationId, agent.folder, username);
        return { conversationId, workspacePath: agent.folder, outcome: alreadyOpen ? 'already_open' : 'resumed' };
      }
      const existing = conversationManager.getConversation(conversationId);
      if (existing && taskWorkspaces.isBusy(existing.workspacePath)) {
        throw new Error('Task workspace is busy');
      }
      if (existing && !existing.session.sessionFile) {
        await announceConversation(conversationId, existing.workspacePath, username);
        return { conversationId, workspacePath: existing.workspacePath, outcome: 'already_open' };
      }
      const resolved = existing?.session.sessionFile
        ? { workspacePath: existing.workspacePath, sessionFilePath: existing.session.sessionFile }
        : await findSavedConversation(conversationId);
      if (!resolved) {
        return { conversationId, outcome: 'not_found' };
      }

      if (taskWorkspaces.isArchived(resolved.workspacePath)) {
        throw new Error('Restore the task before resuming this conversation.');
      }
      const archived = conversationMetadataStore.isArchived(resolved.sessionFilePath);
      if (existing && !archived) {
        await announceConversation(conversationId, existing.workspacePath, username);
        return { conversationId, workspacePath: existing.workspacePath, outcome: 'already_open' };
      }

      let openedId = conversationId;
      let slot = existing;
      if (!slot) {
        if (!taskWorkspaces.getByPath(resolved.workspacePath)) {
          await repoIndex.runOpenHooks(resolved.workspacePath);
        }
        try {
          openedId = await conversationManager.openConversation(resolved.workspacePath, resolved.sessionFilePath);
        } catch (error) {
          const failedSlot = conversationManager.getConversation(conversationId);
          if (failedSlot) {
            try {
              await closeConversationForObservers(conversationManager, clientRegistryRef.current, conversationId, failedSlot, archived ? 'archived' : undefined);
            } catch (cleanupError) {
              throw new AggregateError([error, cleanupError], 'Conversation resume opening and cleanup failed', { cause: cleanupError });
            }
          }
          throw error;
        }
        if (openedId !== conversationId) {
          const error = new Error(`conversation resume changed the conversation id from ${conversationId} to ${openedId}`);
          try {
            await conversationManager.closeConversation(openedId);
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Conversation resume validation and cleanup failed', { cause: cleanupError });
          }
          throw error;
        }
        slot = conversationManager.getConversation(openedId);
        if (!slot) {
          throw new Error(`conversation resume did not produce a live slot for ${conversationId}`);
        }
      }

      const workspacePath = slot?.workspacePath ?? resolved.workspacePath;
      if (archived) {
        try {
          await conversationMetadataStore.setArchived(resolved.sessionFilePath, false);
        } catch (error) {
          // A rejected metadata transaction preserves the original archived entry.
          // Close the runtime without replacing its archivedAt timestamp.
          if (slot) {
            try {
              await closeConversationForObservers(conversationManager, clientRegistryRef.current, openedId, slot, 'archived');
            } catch (cleanupError) {
              throw new AggregateError([error, cleanupError], 'Conversation resume metadata and cleanup failed', { cause: cleanupError });
            }
          }
          throw error;
        }
        await notifyUnarchived(conversationId, workspacePath, resolved.workspacePath);
      }
      if (slot) {
        await announceConversation(openedId, workspacePath, username);
        WsHandler.broadcastSidebarUpdate(openedId, workspacePath, conversationManager, clientRegistryRef.current, managerExternal.current?.workspaceActivity(workspacePath));
      }
      return { conversationId, workspacePath, outcome: 'resumed' };
    });
  };
  const closeForUser = (user: string, id: string) => WsHandler.closeForUser(conversationManager, clientRegistryRef.current, userProfiles, user, id);
  const managerContext: ManagerToolContext = {
    agents: {
      list: (user) => conversations.list(user),
      saveTeam: (user, input) => conversations.saveTeam(user, input, closeForUser),
      runtime: configRuntime,
      resolveAgentFolder: (id) => conversationManager.resolveAgentFolder(id),
      saveAgentIcon: (id, svg) => directory.saveAgentIcon(id, svg),
      changed: (folder) => {
        repoIndex.invalidateListing();
        WsHandler.broadcastWorkspacesChanged(workspaceListing, [folder], [], clientRegistryRef.current);
        conversations.changed();
      },
      deleteAgent: (id, path, signal) =>
        runManagerConversationOperation(id, () =>
          deleteAgent(
            {
              runtime: configRuntime,
              directory,
              manager: conversationManager,
              activity,
              workspaces: workspaceRegistry,
              isOpen: () => userProfiles.holders(new Set([id])).length > 0,
              removed: () => {
                repoIndex.invalidateListing();
                rotationFacts.clear(id);
                WsHandler.broadcastWorkspacesChanged(workspaceListing, [], [path], clientRegistryRef.current);
                conversations.changed();
              },
            },
            id,
            path,
            signal,
          ),
        ),
    },
    serverId: localId,
    taskWorkspaces,
    taskIndex: (request) => workspaceListing.taskIndex(request),
    queue: {
      subscriptions,
      listUsers: () => WsHandler.listUsers(userProfiles, clientRegistryRef.current),
      close: closeForUser,
      rotation,
    },
    completion: {
      inspect: async (conversationId, signal) => rotation.inspectCompletion(await completionPath(conversationId, signal), conversationId),
      accept: async ({ conversationId, scope, reviewToken }, signal) =>
        rotation.acceptCompletion(await completionPath(conversationId, signal), conversationId, scope, reviewToken, signal),
      unarchive: async (conversationId, signal) => {
        signal?.throwIfAborted();
        const external = managerExternal.current;
        if (external?.has(conversationId)) {
          return external.unarchiveConversation(conversationId);
        }
        return runManagerConversationOperation(conversationId, async () => {
          const { workspacePath, sessionFilePath } = await resolveManagerRecord(conversationId, signal);
          signal?.throwIfAborted();
          const release = taskWorkspaces.beginOpen(workspacePath);
          try {
            const changed = conversationMetadataStore.isArchived(sessionFilePath);
            if (changed) {
              await conversationMetadataStore.setArchived(sessionFilePath, false);
              await notifyUnarchived(conversationId, workspacePath);
            }
            return { conversationId, workspacePath, changed };
          } finally {
            release();
          }
        });
      },
    },
    conversations: {
      listHarnesses: () => harnessModelCatalog.describeHarnesses(pimoteExtensionHost.harnesses, configRuntime.snapshot().defaultModel?.harnessId),
      getAllConversations: liveConversations,
      listDiskConversations: async (workspacePath, signal) => {
        const folder = await conversationManager.agentFolder(workspacePath);
        if (folder) {
          const info = conversationManager.agentActivity.info(folder, basename(folder));
          return [{ ...info, name: info.name ?? '', firstMessage: '', archived: false }];
        }
        return listWorkspaceConversations(workspacePath, catalog, signal);
      },
      // The same open path the open_conversation WS command uses; a firstMessage is
      // prompted immediately and its agent run continues in the background.
      openConversation: startConversation,
      archiveConversations: async (conversationIds: Array<string>): Promise<Array<ConversationArchiveOutcome>> => {
        const knownWorkspacePaths = [...(await workspaceRegistry.listLazy()).map((workspace) => workspace.path), ...taskWorkspaces.paths()];
        const archive = async (conversationId: string): Promise<ConversationArchiveOutcome> => {
          if (isAgentConversationId(conversationId)) {
            throw new Error('Pinned Agent conversations cannot be archived');
          }
          const external = managerExternal.current;
          if (external?.has(conversationId)) {
            return external.archiveConversation(conversationId);
          }
          return runManagerConversationOperation(conversationId, async (): Promise<ConversationArchiveOutcome> => {
            const slot = conversationManager.getConversation(conversationId);
            // Workspaceless lookup is the shared `resolveConversationAcrossWorkspaces`
            // rule: known workspaces plus the manager root, deduplicated.
            const resolved = slot?.session.sessionFile
              ? { workspacePath: slot.workspacePath, sessionFilePath: slot.session.sessionFile }
              : await resolveConversationAcrossWorkspaces(conversationRecords, knownWorkspacePaths, config.managerRoot, conversationId);
            if (!resolved) {
              return { conversationId, outcome: 'not_found' };
            }

            assertArchiveAllowed(rotation, conversationId, !!slot && conversationManager.canArchive?.(slot) === false);
            const transcriptPath = await archiveConversationRecord(
              resolved.sessionFilePath,
              conversationMetadataStore,
              slot && { slot, close: () => closeConversationForObservers(conversationManager, clientRegistryRef.current, conversationId, slot, 'archived') },
            );
            await archived(conversationId, resolved.workspacePath, transcriptPath);
            return { conversationId, outcome: slot ? 'open_slot_evicted' : 'archived' };
          });
        };
        return Promise.all(
          conversationIds.map((conversationId) =>
            archive(conversationId).catch((error: unknown): ConversationArchiveOutcome => {
              if (conversationIds.length === 1) {
                throw error;
              }
              return { conversationId, outcome: 'error', error: error instanceof Error ? error.message : String(error) };
            }),
          ),
        );
      },
      /** Explicit manager action for reopening an existing record. The
       *  original file is opened while its archive flag is still set, so a
       *  concurrent ordinary open cannot attach to it halfway through the
       *  transition. The flag is cleared only after the original runtime is
       *  live; a failure therefore leaves the record archived and closed. */
      resumeConversation,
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
      broadcastUserThemeChanged: (user) => WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistryRef.current, user),
      prepareDemo: (themeFile, signal) => themeDemoBuilder.prepare(themeFile, signal),
    }),
    // The workspace creation tool invalidates the listing before sending this delta.
    notifyWorkspacesChanged: (changedPaths) => {
      WsHandler.broadcastWorkspacesChanged(workspaceListing, changedPaths, [], clientRegistryRef.current);
      conversations.changed();
    },
    get config() {
      return configRuntime.snapshot();
    },
  };
  managerContextBinding.bind(managerContext);

  const queueTools = (username: string): ManagerToolContext => ({
    ...managerContext,
    conversations: {
      ...managerContext.conversations,
      openConversation: (path, message, harnessId) => startConversation(path, message, harnessId, username),
      resumeConversation: (id) => resumeConversation(id, username),
    },
  });
  const managerId = agentConversationId(config.managerRoot);
  const queueMonitor: QueueMonitor = new QueueMonitor({
    conversationId: managerId,
    subscriptions,
    getChat: () => conversationManager.getAgent(managerId),
    tools: queueTools,
  });
  const monitorQueue = (username: string, signal: AbortSignal) => queueMonitor.start(username, signal);

  // WsHandler needs the orchestrator before createServer supplies the live registry.
  const voiceBoot = buildVoiceOrchestrator({
    monitorQueue,
    config,
    configSupplier: () => configRuntime.snapshot(),
    conversationManager,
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
    externalConversationsDirectory,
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
      }).snapshot(conversationManager.getModelRuntime(), describeCurrentHarnesses()),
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
    workQueue: { serve: serveWorkQueue(subscriptions, queueTools, delivery), connect: (link) => subscriptions.connect(link) },
    rotation,
    rotationFacts,
    onArchiveAfterReply: (by, id, path) => rotation.archiveAfterReply(by, id, path),
    onConversationDeleted: (id) => rotationFacts.clear(id),
    refreshRotation: (id, path) => rotation.changed(id, taskWorkspaces.getByPath(path) ? path : undefined),
    taskWorkspaces,
    getAppService: () => appServiceRef.current,
    getVoiceOrchestrator: () => voiceOrchestratorRef.current?.orchestrator,
    getUpdateChecker: () => (configRuntime.snapshot().updateCheck === false ? undefined : updateChecker),
    changeHistoryRecorder,
    notifyConversationArchived: (path) => pimoteExtensionHost.notifyConversationArchived(path),
    reloadPimoteExtensions,
  };

  const server = await createServer(
    config,
    conversationManager,
    conversationRecords,
    pushNotificationService,
    conversationMetadataStore,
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
  managerExternal.current = server.externalConversationManagement;
  void harnessModelCatalog.probeHarnesses(getExternalHarnesses(), broadcastServerCapabilities);

  const wireVoiceOrchestrator = (orchestrator: VoiceOrchestrator): void => {
    // A reserved call alone must not silence notifications before the caller connects.
    pushNotificationService.setSuppressionPredicate((conversationId) => orchestrator.hasMedia(conversationId));

    // Tear down orchestrator bookkeeping when a conversation is being closed.
    conversationManager.onBeforeConversationClose = async (conversationId) => {
      if (!orchestrator.isCallActive(conversationId)) {
        return;
      }
      const holder = orchestrator.callHolder.get(conversationId);
      const bindId = orchestrator.bindId(conversationId);
      await orchestrator.endCall({ conversationId, reason: 'server_ended' });
      if (holder) {
        server.clientRegistry.get(holder)?.sendCallEndedEvent(conversationId, 'server_ended', bindId);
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
        monitorQueue,
        config: current,
        configSupplier: () => configRuntime.snapshot(),
        conversationManager,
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

  async function createPiFollowUp(workspacePath: string, target: OpenConversationOptions) {
    if (!taskWorkspaces.getByPath(workspacePath)) {
      await repoIndex.runOpenHooks(workspacePath);
    }
    const conversationId = await conversationManager.openConversation(workspacePath, undefined, target);
    return { conversationId, close: () => conversationManager.closeConversation(conversationId) };
  }

  async function followUpConversation(workspacePath: string, conversationId: string) {
    const live = conversationManager.getConversation(conversationId);
    if (live) {
      return live.session;
    }
    const file = await conversationRecords.resolveConversationPath(workspacePath, conversationId);
    if (file && conversationMetadataStore.isArchived(file)) {
      throw new Error('Follow-up is archived');
    }
    await conversationManager.openConversation(workspacePath, file, file ? conversationId : { ...defaultTarget(workspacePath, NATIVE_HARNESS_ID), draftId: conversationId });
    const slot = conversationManager.getConversation(conversationId);
    if (!slot) {
      throw new Error('Follow-up conversation unavailable');
    }
    return slot.session;
  }

  userProfiles.onFollowUp = (user, { workspacePath, conversationId }, message) => {
    const external = managerExternal.current;
    const dispatch = external?.has(conversationId)
      ? external.promptFollowUp(conversationId, message)
      : followUpConversation(workspacePath, conversationId).then((session) => session.prompt(message));
    void dispatch.catch((error: unknown) => {
      console.error('[rotation] Follow-up failed', error);
      WsHandler.sendToUser(clientRegistryRef.current, user, { type: 'rotation_error', message: 'Could not start follow-up: ' + message.slice(0, 80) });
    });
  };
  // Recreate fileless drafts before clients try to restore their open conversations.
  for (const { name } of userProfiles.summaries()) {
    for (const { conversationId, followUp } of userProfiles.schedule(name)) {
      if (!followUp || managerExternal.current?.has(conversationId)) {
        continue;
      }
      const ref = userProfiles.get(name).find((item) => item.conversationId === conversationId);
      if (ref) {
        await followUpConversation(ref.workspacePath, conversationId).catch((error: unknown) => console.warn('[rotation] Could not restore follow-up', error));
      }
    }
  }

  conversations.recover(async (id) => {
    if (isAgentConversationId(id)) {
      const folder = await conversationManager.resolveAgentFolder(id);
      return !!folder && (await conversationManager.openAgent(folder))?.id === id;
    }
    const saved = await findSavedConversation(id);
    if (!saved || taskWorkspaces.isArchived(saved.workspacePath) || conversationMetadataStore.isArchived(saved.sessionFilePath)) {
      return false;
    }
    return (await conversationManager.openConversation(saved.workspacePath, saved.sessionFilePath)) === id;
  });

  // Start idle conversation reaping while no observers or voice call holders remain.
  conversationManager.startIdleCheck(
    () => configRuntime.snapshot().idleTimeout,
    (conversationId) => voiceOrchestratorRef.current?.orchestrator.isCallActive(conversationId) ?? false,
    (conversationId) => (conversationId === managerId && !!queueMonitor.owner) || userProfiles.hasFollowUp(conversationId) || conversations.busy(conversationId),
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
      await server.closeExternalConversations?.();
      await pimoteExtensionHost.shutdown();
      await backlog.dispose();
      await themeCatalog.close();
      conversations.stop();
      rotation.dispose();
      await conversationManager.dispose();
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

/** Init-only indirection breaks the conversation-manager/context construction cycle.
 * Bound once before createServer exposes any conversation commands. */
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
 * The static-host/download boot allow-list: every conversation recorded in any
 * workspace the workspace model discovers — canonical entry paths and occurrence
 * reach paths alike, deduplicated across the whole occurrence tree, shortcut
 * descendants included.
 *
 * Returns null when the enumeration cannot be proven complete — a root-access
 * scan warning, an exhausted scan work budget, or a strict conversation-record
 * failure. Critical: never substitute an empty allow-list on failure; GC
 * against one would delete every persisted bundle on a transient I/O hiccup at
 * boot. The sweep is skipped instead and the next clean boot reclaims orphans.
 */
async function enumerateConversations(
  roots: Array<string>,
  managerRoot: string,
  conversationRecords: ConversationRecords,
  tasks: TaskWorkspaces,
  metadata: FileConversationMetadataStore,
  externalConversationsDirectory: string,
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
    const externalIds = await listExternalConversationIds(externalConversationsDirectory);
    const validConversationIds = new Set([agentConversationId(managerRoot), ...externalIds, ...(await conversationStore.listIds())]);
    for (const entry of (await sources?.listSourceAgents({ requireComplete: true })) ?? []) {
      validConversationIds.add(agentConversationId(await realpath(entry.path)));
    }
    for (const { entry } of walkWorkspaces(tree)) {
      if (entry.nature === 'agent') {
        validConversationIds.add(agentConversationId(entry.path));
      }
    }
    const archivedConversationIds = new Set<string>();
    for (const workspacePath of new Set([...conversationEnumerationPaths(tree), managerRoot, ...tasks.paths()])) {
      // Strict enumeration: one unlistable workspace voids completeness too.
      const records = await conversationRecords.listConversationRecords(workspacePath, { failOnError: true });
      for (const record of records) {
        validConversationIds.add(record.id);
        if (tasks.isArchived(workspacePath) || metadata.isArchived(record.path)) {
          archivedConversationIds.add(record.id);
        }
      }
    }
    return { validConversationIds, archivedConversationIds, externalIds };
  } catch (error) {
    console.warn('[pimote] static-host GC: failed to enumerate conversations, skipping sweep this boot', error);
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
 * Every workspace path whose session directory may hold persisted conversations:
 * canonical entry paths plus every occurrence reach path, deduplicated in
 * first-discovery order across the whole occurrence tree, shortcut descendants
 * included. Reach paths belong here because pi's conversation-directory encoding is
 * lexical: a conversation opened through a symlink alias (or recorded under a
 * pre-canonical path before the workspace-model rename) lives in that alias's
 * session directory, not the canonical one — enumerating only canonical paths
 * lets the sweep delete those conversations' hosting/download registrations on
 * every boot.
 */
function conversationEnumerationPaths(tree: SparseTree): Array<string> {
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
