package com.pimote.android.session

import com.pimote.android.net.WsClient
import com.pimote.android.net.WsState
import com.pimote.android.protocol.WorkspaceInfo
import com.pimote.android.protocol.WorkspacesChangedEvent
import com.pimote.android.protocol.ListWorkspacesCommand
import com.pimote.android.protocol.ListWorkspacesResponseData
import com.pimote.android.protocol.ListSessionsCommand
import com.pimote.android.protocol.ListSessionsResponseData
import com.pimote.android.protocol.PimoteEvent
import com.pimote.android.protocol.ServerCapabilitiesEvent
import com.pimote.android.protocol.SessionArchivedEvent
import com.pimote.android.protocol.SessionClosedEvent
import com.pimote.android.protocol.SessionDeletedEvent
import com.pimote.android.protocol.SessionHarnessDescriptor
import com.pimote.android.protocol.SessionOpenedEvent
import com.pimote.android.protocol.SessionRenamedEvent
import com.pimote.android.protocol.SessionReplacedEvent
import com.pimote.android.protocol.SessionStateChangedEvent
import com.pimote.android.protocol.UserSessionRef
import com.pimote.android.protocol.UserSessionsChangedEvent
import com.pimote.android.util.L
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.time.Instant
import java.util.UUID

data class WorkspaceMeta(
    val workspacePath: String,
    val workspaceName: String,
    val agentName: String? = null,
    val favorite: Boolean = false,
    val lastActivityMs: Long? = null,
    val activeSessionCount: Int = 0,
    val isAgent: Boolean = agentName != null,
) {
    val displayName: String get() = agentName ?: workspaceName
}

data class SessionMeta(
    val sessionId: String,
    val workspacePath: String,
    val workspaceName: String,
    val name: String?,
    val archived: Boolean,
    val modified: String = "",
    val created: String = "",
    val messageCount: Int = 0,
    val firstMessage: String? = null,
    val cwd: String? = null,
    val liveStatus: String? = null,
    val harnessId: String? = null,
    val harnessLabel: String? = null,
    val features: List<String>? = null,
    internal val hasLiveFeatures: Boolean = false,
    val loading: Boolean = false,
    val detailsUnavailable: Boolean = false,
)

data class CallDirectory(
    val workspaces: List<WorkspaceMeta> = emptyList(),
    val openSessions: List<SessionMeta> = emptyList(),
    val selectedSessionId: String? = null,
    val managerRoot: String? = null,
    val voiceSupported: Boolean? = null,
    val profileLoaded: Boolean = false,
    val workspacesLoaded: Boolean = false,
    val workspaceLoadFailed: Boolean = false,
    internal val workspacesEpoch: Long? = null,
    val harnesses: List<SessionHarnessDescriptor>? = null,
) {
    internal val defaultHarness: SessionHarnessDescriptor? get() = harnesses?.firstOrNull { it.default == true }
    internal val canStartNewCall: Boolean get() = supportsVoice(defaultHarness?.features)
    internal val newCallWorkspaces: List<WorkspaceMeta> get() = if (canStartNewCall) {
        workspaces.filterNot { it.isAgent || it.workspacePath == managerRoot || it.workspacePath.startsWith("team:") }
    } else emptyList()

    internal val callableSessions: List<SessionMeta> get() {
        // Legacy servers omit features. Never apply their voice fallback to an Agent or Team.
        val agents = workspaces.filter { it.isAgent }.mapTo(mutableSetOf()) { it.workspacePath }
        return openSessions.filter {
            val id = it.sessionId.substringAfter('~')
            it.workspacePath != managerRoot && it.workspacePath !in agents && !it.workspacePath.startsWith("team:") &&
                !id.startsWith("agent-") && !id.startsWith("team-") && supportsVoice(it.features)
        }
    }

    private fun supportsVoice(features: List<String>?): Boolean =
        voiceSupported != false && (features?.contains("voice") ?: harnesses.orEmpty().none { it.features != null })

    fun workspaceLabel(path: String): String = when (path) {
        managerRoot -> "Manager"
        else -> workspaces.firstOrNull { it.workspacePath == path }?.displayName ?: path.workspaceBasename()
    }
}

interface SessionRepository {
    val directory: StateFlow<CallDirectory>

    /** Subscribe before opening the WebSocket so the initial profile is not lost. */
    fun start()

    /** Discard the old server and user profile before changing connection settings. */
    fun stop()
    suspend fun refresh()

    /** Suppress a profile ref that `call_bind` reported gone. */
    fun removeSession(sessionId: String)

    /** The server omits the `open_session` actor from the profile broadcast. */
    fun recordLocalSessionOpened(sessionId: String, workspace: WorkspaceInfo?, workspacePath: String)
}

class SessionRepositoryImpl(
    private val wsClient: WsClient,
    private val scope: CoroutineScope,
    private val nowProvider: () -> String = { Instant.now().toString() },
) : SessionRepository {
    private class SyncRun(val scope: CoroutineScope) {
        val workspaceRefresh = Mutex()
        val goneSessionIds = mutableSetOf<String>()
        val pendingSessionFacts = linkedMapOf<String, LiveSessionFacts>()
        val hydratedRefs = mutableSetOf<UserSessionRef>()
    }

    private val lock = Any()
    private var running: SyncRun? = null
    private val _directory = MutableStateFlow(CallDirectory())
    override val directory: StateFlow<CallDirectory> = _directory.asStateFlow()

    override fun start() {
        val run = synchronized(lock) {
            if (running != null) return
            val child = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext[Job]))
            SyncRun(child).also { running = it }
        }
        run.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            wsClient.events.collect { event ->
                val refreshNeeded = synchronized(lock) {
                    if (running !== run) return@collect
                    val before = _directory.value
                    val workspaceGap = event is WorkspacesChangedEvent && before.workspacesLoaded &&
                        before.workspacesEpoch?.let { event.epoch > it + 1 } == true
                    if (event is UserSessionsChangedEvent && run.goneSessionIds.isNotEmpty()) {
                        run.goneSessionIds.retainAll(event.sessions.map { it.sessionId }.toSet())
                    }
                    if (event is SessionArchivedEvent && !event.archived) {
                        run.goneSessionIds.remove(event.sessionId)
                    }
                    val reduced = reduceDirectory(before, event, run.goneSessionIds, workspaceGap)
                    _directory.value = applyLiveSessionFacts(reduced, event, run.pendingSessionFacts)
                    workspaceGap
                }
                if (refreshNeeded) run.scope.launch { refreshWorkspacesInBackground(run) }
            }
        }
        run.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            wsClient.state.collectLatest { state ->
                if (state != WsState.Connected) {
                    synchronized(lock) {
                        if (running === run) {
                            run.hydratedRefs.clear()
                            run.pendingSessionFacts.clear()
                            _directory.value = _directory.value.copy(
                                profileLoaded = false,
                                openSessions = _directory.value.openSessions.map { it.copy(loading = true, features = null, hasLiveFeatures = false) },
                                workspacesLoaded = false,
                                workspaceLoadFailed = false,
                                voiceSupported = null,
                                workspacesEpoch = null,
                            )
                        }
                    }
                    return@collectLatest
                }
                coroutineScope {
                    launch { refreshWorkspacesInBackground(run) }
                    directory.map { snapshot ->
                        if (snapshot.profileLoaded) snapshot.openSessions.map(SessionMeta::ref).toSet() else emptySet()
                    }.distinctUntilChanged().collectLatest { refs ->
                        hydrateSessions(run, refs)
                    }
                }
            }
        }
    }

    override fun stop() {
        val previous = synchronized(lock) {
            val run = running
            running = null
            _directory.value = CallDirectory()
            run
        }
        previous?.scope?.cancel()
    }

    override fun removeSession(sessionId: String) {
        synchronized(lock) {
            val run = running ?: return
            run.goneSessionIds.add(sessionId)
            run.pendingSessionFacts.remove(sessionId)
            _directory.value = _directory.value.withoutSession(sessionId)
        }
    }

    override fun recordLocalSessionOpened(sessionId: String, workspace: WorkspaceInfo?, workspacePath: String) {
        synchronized(lock) {
            val run = running ?: return
            val before = _directory.value
            if (before.openSessions.any { it.sessionId == sessionId }) return
            val stamp = nowProvider()
            val label = workspace?.agent?.name?.takeIf(String::isNotBlank) ?: workspace?.name
                ?: before.workspaceLabel(workspacePath)
            val harness = before.defaultHarness
            val row = SessionMeta(
                sessionId = sessionId,
                workspacePath = workspacePath,
                workspaceName = label,
                name = null,
                archived = false,
                created = stamp,
                modified = stamp,
                harnessId = harness?.id,
                harnessLabel = harness?.label,
                features = harness?.features,
            )
            val observed = run.pendingSessionFacts.remove(sessionId)?.applyTo(row) ?: row
            _directory.value = before.copy(openSessions = before.openSessions + observed)
        }
    }

    override suspend fun refresh() {
        val run = synchronized(lock) { running } ?: error("Not connected")
        refreshWorkspaces(run)
        val refs = directory.value.openSessions.map(SessionMeta::ref).toSet()
        hydrateSessions(run, refs, force = true)
    }

    private suspend fun refreshWorkspacesInBackground(run: SyncRun) {
        try {
            refreshWorkspaces(run)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            update(run) { it.copy(workspaceLoadFailed = true) }
            L.w("Session", "Could not refresh workspaces", e)
        }
    }

    private suspend fun refreshWorkspaces(run: SyncRun) = run.workspaceRefresh.withLock {
        repeat(3) {
            val listing = fetchWorkspaceListing() ?: return@repeat
            val applied = synchronized(lock) {
                if (running !== run || wsClient.state.value != WsState.Connected) return@withLock
                val before = _directory.value
                if (before.workspacesEpoch?.let { it > listing.epoch } == true) {
                    false
                } else {
                    _directory.value = before.copy(
                        workspaces = listing.workspaces,
                        managerRoot = listing.managerRoot,
                        workspacesLoaded = true,
                        workspaceLoadFailed = false,
                        workspacesEpoch = listing.epoch,
                    ).relabelSessions()
                    true
                }
            }
            if (applied) return@withLock
        }
        error("Workspace listing changed during refresh")
    }

    private data class WorkspaceListing(val workspaces: List<WorkspaceMeta>, val managerRoot: String?, val epoch: Long)

    private suspend fun fetchWorkspaceListing(): WorkspaceListing? {
        val workspaces = mutableListOf<WorkspaceInfo>()
        var firstPage: ListWorkspacesResponseData? = null
        while (true) {
            val response = wsClient.request(
                ListWorkspacesCommand(
                    id = UUID.randomUUID().toString(),
                    offset = workspaces.size,
                    limit = 200,
                    orderToken = firstPage?.orderToken,
                    repin = firstPage == null,
                ),
                ListWorkspacesResponseData.serializer(),
            )
            val page = response.data ?: error(response.error ?: "Invalid workspace listing")
            val first = firstPage ?: page.also { firstPage = it }
            if (page.epoch != first.epoch || page.orderToken != first.orderToken) return null
            workspaces += page.workspaces
            if (!page.more) {
                return WorkspaceListing(
                    workspaces.filterNot { it.archived }.map(WorkspaceInfo::toWorkspace),
                    page.managerRoot,
                    page.epoch,
                )
            }
            check(page.workspaces.isNotEmpty()) { "Empty workspace page with more results" }
        }
    }

    private suspend fun hydrateSessions(
        run: SyncRun,
        refs: Set<UserSessionRef>,
        force: Boolean = false,
    ) = coroutineScope {
        val toHydrate = synchronized(lock) {
            if (running !== run) return@coroutineScope
            if (force) {
                run.hydratedRefs.clear()
            } else {
                run.hydratedRefs.retainAll(refs)
            }
            refs.filterNot { it in run.hydratedRefs }
        }
        for ((path, atPath) in toHydrate.groupBy { it.workspacePath }) {
            launch { hydrateWorkspaceSessions(run, path, atPath.map { it.sessionId }.toSet()) }
        }
    }

    private suspend fun hydrateWorkspaceSessions(run: SyncRun, path: String, ids: Set<String>) {
        val baseline = directory.value.openSessions
            .filter { it.workspacePath == path && it.sessionId in ids }
            .associateBy { it.sessionId }
        if (baseline.isEmpty()) return
        try {
            val response = wsClient.request(
                ListSessionsCommand(id = UUID.randomUUID().toString(), workspacePath = path, includeArchived = false),
                ListSessionsResponseData.serializer(),
            )
            val sessions = response.data?.sessions ?: error(response.error ?: "Invalid session listing")
            val byId = sessions.associateBy { it.id }
            update(run) { current ->
                for (row in current.openSessions) {
                    if (row.workspacePath == path && row.sessionId in baseline) {
                        run.hydratedRefs.add(UserSessionRef(row.sessionId, path))
                    }
                }
                current.copy(openSessions = current.openSessions.map { row ->
                    val prior = baseline[row.sessionId]
                    val info = byId[row.sessionId]
                    if (row.workspacePath != path || prior == null) row
                    else if (info == null || info.archived == true) row.copy(loading = false, detailsUnavailable = true)
                    else row.copy(
                        loading = false,
                        detailsUnavailable = false,
                        name = if (row.name == prior.name) info.name?.takeIf(String::isNotBlank) else row.name,
                        modified = info.modified,
                        created = info.created,
                        messageCount = if (row.messageCount == prior.messageCount) info.messageCount else row.messageCount,
                        firstMessage = if (row.firstMessage == prior.firstMessage) info.firstMessage else row.firstMessage,
                        cwd = info.cwd,
                        liveStatus = if (row.liveStatus == prior.liveStatus) info.liveStatus else row.liveStatus,
                        harnessId = if (row.hasLiveFeatures) row.harnessId ?: info.harnessId else info.harnessId ?: row.harnessId,
                        harnessLabel = if (row.hasLiveFeatures) row.harnessLabel ?: info.harnessLabel else info.harnessLabel ?: row.harnessLabel,
                        features = if (row.hasLiveFeatures) row.features else info.features ?: row.features,
                    )
                })
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            update(run) { current ->
                current.copy(openSessions = current.openSessions.map {
                    if (it.sessionId in baseline && it.workspacePath == path) {
                        it.copy(loading = false, detailsUnavailable = true)
                    } else it
                })
            }
            L.w("Session", "Could not load open session names", e)
        }
    }

    private fun update(run: SyncRun, change: (CallDirectory) -> CallDirectory) {
        synchronized(lock) {
            if (running === run) _directory.value = change(_directory.value)
        }
    }
}

private fun reduceDirectory(
    before: CallDirectory,
    event: PimoteEvent,
    goneSessionIds: Set<String>,
    workspaceGap: Boolean,
): CallDirectory = when (event) {
    is UserSessionsChangedEvent -> {
        val refs = event.sessions.filterNot { it.sessionId in goneSessionIds }.associateBy { it.sessionId }
        val existing = before.openSessions.associateBy { it.sessionId }
        val ordered = (event.order + refs.keys).distinct().mapNotNull(refs::get)
        before.copy(
            openSessions = ordered.map { ref ->
                existing[ref.sessionId]?.takeIf { it.workspacePath == ref.workspacePath }
                    ?: SessionMeta(ref.sessionId, ref.workspacePath, before.workspaceLabel(ref.workspacePath), null, false, loading = true)
            },
            selectedSessionId = event.selectedSessionId?.takeIf(refs::containsKey),
            profileLoaded = true,
        )
    }
    is ServerCapabilitiesEvent -> before.copy(voiceSupported = event.voice, harnesses = event.harnesses)
    is SessionRenamedEvent -> before.mapSession(event.sessionId) { it.copy(name = event.name.ifBlank { null }) }
    is SessionDeletedEvent -> before.withoutSession(event.sessionId)
    is SessionArchivedEvent -> if (event.archived) before.withoutSession(event.sessionId) else before
    is SessionClosedEvent -> if (event.reason == null) before.withoutSession(event.sessionId) else before
    is SessionReplacedEvent -> {
        val replaced = before.mapSession(event.oldSessionId) {
            it.copy(sessionId = event.newSessionId, workspacePath = event.workspace.path, workspaceName = event.workspace.displayName())
        }
        if (before.selectedSessionId == event.oldSessionId) replaced.copy(selectedSessionId = event.newSessionId) else replaced
    }
    is SessionStateChangedEvent -> {
        val sessionName = event.sessionName
        val activeCount = event.workspaceActiveSessionCount
        val updated = before.mapSession(event.sessionId) { row ->
            row.copy(
                name = if (sessionName == null) row.name else sessionName.ifBlank { null },
                messageCount = event.messageCount ?: row.messageCount,
                firstMessage = event.firstMessage ?: row.firstMessage,
                liveStatus = event.liveStatus,
            )
        }
        if (activeCount == null) updated else updated.copy(workspaces = updated.workspaces.map {
            if (it.workspacePath == event.workspacePath) it.copy(activeSessionCount = activeCount) else it
        })
    }
    is WorkspacesChangedEvent -> when {
        before.workspacesEpoch != null && event.epoch <= before.workspacesEpoch -> before
        !before.workspacesLoaded || workspaceGap -> before.copy(workspacesLoaded = false, workspacesEpoch = event.epoch)
        else -> {
            val workspaces = before.workspaces.associateBy { it.workspacePath }.toMutableMap()
            for (path in event.removedPaths) workspaces.remove(path)
            for (row in event.changed) {
                if (row.archived) workspaces.remove(row.path) else workspaces[row.path] = row.toWorkspace()
            }
            before.copy(workspaces = workspaces.values.toList(), workspacesEpoch = event.epoch).relabelSessions()
        }
    }
    else -> before
}

private data class LiveSessionFacts(
    val features: List<String>?,
    val harnessId: String?,
    val harnessLabel: String?,
) {
    fun merge(newer: LiveSessionFacts) = LiveSessionFacts(
        newer.features ?: features,
        newer.harnessId ?: harnessId,
        newer.harnessLabel ?: harnessLabel,
    )

    fun applyTo(row: SessionMeta) = row.copy(
        features = features ?: row.features,
        harnessId = harnessId ?: row.harnessId,
        harnessLabel = harnessLabel ?: row.harnessLabel,
        hasLiveFeatures = features != null || row.hasLiveFeatures,
    )
}

private fun applyLiveSessionFacts(
    directory: CallDirectory,
    event: PimoteEvent,
    pending: MutableMap<String, LiveSessionFacts>,
): CallDirectory {
    val (id, facts) = when (event) {
        is SessionOpenedEvent -> event.sessionId to LiveSessionFacts(event.features, event.harnessId, event.harnessLabel)
        is SessionStateChangedEvent -> event.sessionId to LiveSessionFacts(event.features, event.harnessId, event.harnessLabel)
        is UserSessionsChangedEvent -> return directory.copy(openSessions = directory.openSessions.map { row ->
            pending.remove(row.sessionId)?.applyTo(row) ?: row
        })
        is SessionDeletedEvent -> {
            pending.remove(event.sessionId)
            return directory
        }
        is SessionArchivedEvent -> {
            if (event.archived) pending.remove(event.sessionId)
            return directory
        }
        is SessionClosedEvent -> {
            pending.remove(event.sessionId)
            return directory
        }
        else -> return directory
    }
    if (facts.features == null && facts.harnessId == null && facts.harnessLabel == null) return directory
    if (directory.openSessions.any { it.sessionId == id }) return directory.mapSession(id, facts::applyTo)
    // An open or status event can precede the profile that introduces the session.
    // Other profiles receive these events too, so keep only a bounded set.
    pending[id] = pending[id]?.merge(facts) ?: facts
    if (pending.size > 128) pending.remove(pending.keys.first())
    return directory
}

private fun WorkspaceInfo.displayName(): String = agent?.name?.takeIf(String::isNotBlank) ?: name

private fun WorkspaceInfo.toWorkspace() = WorkspaceMeta(
    workspacePath = path,
    workspaceName = name,
    agentName = agent?.name?.takeIf(String::isNotBlank),
    isAgent = nature == "agent" || agent != null,
    favorite = favorite,
    lastActivityMs = lastActivity,
    activeSessionCount = activeSessionCount,
)

private fun String.workspaceBasename(): String = trimEnd('/').substringAfterLast('/').ifBlank { this }

private fun SessionMeta.ref() = UserSessionRef(sessionId, workspacePath)

private fun CallDirectory.withoutSession(id: String) = copy(
    openSessions = openSessions.filterNot { it.sessionId == id },
    selectedSessionId = selectedSessionId?.takeUnless { it == id },
)

private fun CallDirectory.mapSession(id: String, transform: (SessionMeta) -> SessionMeta) =
    copy(openSessions = openSessions.map { if (it.sessionId == id) transform(it) else it })

private fun CallDirectory.relabelSessions(): CallDirectory {
    val labels = workspaces.associate { it.workspacePath to it.displayName }
    return copy(openSessions = openSessions.map { row ->
        val label = if (row.workspacePath == managerRoot) "Manager" else labels[row.workspacePath] ?: row.workspaceName
        row.copy(workspaceName = label)
    })
}
