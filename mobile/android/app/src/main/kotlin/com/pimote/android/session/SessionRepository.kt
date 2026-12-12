package com.pimote.android.session

import com.pimote.android.net.WsClient
import com.pimote.android.net.WsState
import com.pimote.android.protocol.FolderInfo
import com.pimote.android.protocol.FoldersChangedEvent
import com.pimote.android.protocol.ListFoldersCommand
import com.pimote.android.protocol.ListFoldersResponseData
import com.pimote.android.protocol.ListSessionsCommand
import com.pimote.android.protocol.ListSessionsResponseData
import com.pimote.android.protocol.PimoteEvent
import com.pimote.android.protocol.ServerCapabilitiesEvent
import com.pimote.android.protocol.SessionArchivedEvent
import com.pimote.android.protocol.SessionClosedEvent
import com.pimote.android.protocol.SessionDeletedEvent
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

data class ProjectMeta(
    val folderPath: String,
    val folderName: String,
    val personaName: String? = null,
    val favorite: Boolean = false,
    val lastActivityMs: Long? = null,
    val activeSessionCount: Int = 0,
) {
    val displayName: String get() = personaName ?: folderName
}

data class SessionMeta(
    val sessionId: String,
    val folderPath: String,
    val folderName: String,
    val name: String?,
    val archived: Boolean,
    val modified: String = "",
    val created: String = "",
    val messageCount: Int = 0,
    val firstMessage: String? = null,
    val cwd: String? = null,
    val liveStatus: String? = null,
    val loading: Boolean = false,
)

data class CallDirectory(
    val projects: List<ProjectMeta> = emptyList(),
    val openSessions: List<SessionMeta> = emptyList(),
    val selectedSessionId: String? = null,
    val managerRoot: String? = null,
    val voiceSupported: Boolean? = null,
    val profileLoaded: Boolean = false,
    val foldersLoaded: Boolean = false,
    val folderLoadFailed: Boolean = false,
    internal val foldersEpoch: Long? = null,
) {
    fun folderLabel(path: String): String = when (path) {
        managerRoot -> "Manager"
        else -> projects.firstOrNull { it.folderPath == path }?.displayName ?: path.folderBasename()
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
    fun recordLocalSessionOpened(sessionId: String, folder: FolderInfo?, folderPath: String)
}

class SessionRepositoryImpl(
    private val wsClient: WsClient,
    private val scope: CoroutineScope,
    private val nowProvider: () -> String = { Instant.now().toString() },
) : SessionRepository {
    private class SyncRun(val scope: CoroutineScope) {
        val folderRefresh = Mutex()
        val goneSessionIds = mutableSetOf<String>()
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
                    val folderGap = event is FoldersChangedEvent && before.foldersLoaded &&
                        before.foldersEpoch?.let { event.epoch > it + 1 } == true
                    if (event is UserSessionsChangedEvent && run.goneSessionIds.isNotEmpty()) {
                        run.goneSessionIds.retainAll(event.sessions.map { it.sessionId }.toSet())
                    }
                    if (event is SessionArchivedEvent && !event.archived) {
                        run.goneSessionIds.remove(event.sessionId)
                    }
                    _directory.value = reduceDirectory(before, event, run.goneSessionIds, folderGap)
                    folderGap
                }
                if (refreshNeeded) run.scope.launch { refreshFoldersInBackground(run) }
            }
        }
        run.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            wsClient.state.collectLatest { state ->
                if (state != WsState.Connected) {
                    synchronized(lock) {
                        if (running === run) {
                            run.hydratedRefs.clear()
                            _directory.value = _directory.value.copy(
                                profileLoaded = false,
                                openSessions = _directory.value.openSessions.map { it.copy(loading = true) },
                                foldersLoaded = false,
                                folderLoadFailed = false,
                                voiceSupported = null,
                                foldersEpoch = null,
                            )
                        }
                    }
                    return@collectLatest
                }
                coroutineScope {
                    launch { refreshFoldersInBackground(run) }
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
            _directory.value = _directory.value.withoutSession(sessionId)
        }
    }

    override fun recordLocalSessionOpened(sessionId: String, folder: FolderInfo?, folderPath: String) {
        synchronized(lock) {
            if (running == null) return
            val before = _directory.value
            if (before.openSessions.any { it.sessionId == sessionId }) return
            val stamp = nowProvider()
            val label = folder?.persona?.name?.takeIf(String::isNotBlank) ?: folder?.name
                ?: before.folderLabel(folderPath)
            _directory.value = before.copy(openSessions = before.openSessions + SessionMeta(
                sessionId = sessionId,
                folderPath = folderPath,
                folderName = label,
                name = null,
                archived = false,
                created = stamp,
                modified = stamp,
            ))
        }
    }

    override suspend fun refresh() {
        val run = synchronized(lock) { running } ?: error("Not connected")
        refreshFolders(run)
        val refs = directory.value.openSessions.map(SessionMeta::ref).toSet()
        hydrateSessions(run, refs, force = true)
    }

    private suspend fun refreshFoldersInBackground(run: SyncRun) {
        try {
            refreshFolders(run)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            update(run) { it.copy(folderLoadFailed = true) }
            L.w("Session", "Could not refresh folders", e)
        }
    }

    private suspend fun refreshFolders(run: SyncRun) = run.folderRefresh.withLock {
        repeat(3) {
            val listing = fetchFolderListing() ?: return@repeat
            val applied = synchronized(lock) {
                if (running !== run || wsClient.state.value != WsState.Connected) return@withLock
                val before = _directory.value
                if (before.foldersEpoch?.let { it > listing.epoch } == true) {
                    false
                } else {
                    _directory.value = before.copy(
                        projects = listing.folders,
                        managerRoot = listing.managerRoot,
                        foldersLoaded = true,
                        folderLoadFailed = false,
                        foldersEpoch = listing.epoch,
                    ).relabelSessions()
                    true
                }
            }
            if (applied) return@withLock
        }
        error("Folder listing changed during refresh")
    }

    private data class FolderListing(val folders: List<ProjectMeta>, val managerRoot: String?, val epoch: Long)

    private suspend fun fetchFolderListing(): FolderListing? {
        val folders = mutableListOf<FolderInfo>()
        var firstPage: ListFoldersResponseData? = null
        while (true) {
            val response = wsClient.request(
                ListFoldersCommand(
                    id = UUID.randomUUID().toString(),
                    offset = folders.size,
                    limit = 200,
                    orderToken = firstPage?.orderToken,
                    repin = firstPage == null,
                ),
                ListFoldersResponseData.serializer(),
            )
            val page = response.data ?: error(response.error ?: "Invalid folder listing")
            val first = firstPage ?: page.also { firstPage = it }
            if (page.epoch != first.epoch || page.orderToken != first.orderToken) return null
            folders += page.folders
            if (!page.more) {
                return FolderListing(
                    folders.filterNot { it.archived }.map(FolderInfo::toProject),
                    page.managerRoot,
                    page.epoch,
                )
            }
            check(page.folders.isNotEmpty()) { "Empty folder page with more results" }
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
        for ((path, atPath) in toHydrate.groupBy { it.folderPath }) {
            launch { hydrateFolderSessions(run, path, atPath.map { it.sessionId }.toSet()) }
        }
    }

    private suspend fun hydrateFolderSessions(run: SyncRun, path: String, ids: Set<String>) {
        val baseline = directory.value.openSessions
            .filter { it.folderPath == path && it.sessionId in ids }
            .associateBy { it.sessionId }
        if (baseline.isEmpty()) return
        try {
            val response = wsClient.request(
                ListSessionsCommand(id = UUID.randomUUID().toString(), folderPath = path, includeArchived = false),
                ListSessionsResponseData.serializer(),
            )
            val sessions = response.data?.sessions ?: error(response.error ?: "Invalid session listing")
            val byId = sessions.associateBy { it.id }
            update(run) { current ->
                for (row in current.openSessions) {
                    if (row.folderPath == path && row.sessionId in baseline) {
                        run.hydratedRefs.add(UserSessionRef(row.sessionId, path))
                    }
                }
                current.copy(openSessions = current.openSessions.map { row ->
                    val prior = baseline[row.sessionId]
                    val info = byId[row.sessionId]
                    if (row.folderPath != path || prior == null) row
                    else if (info == null || info.archived == true) row.copy(loading = false)
                    else row.copy(
                        loading = false,
                        name = if (row.name == prior.name) info.name?.takeIf(String::isNotBlank) else row.name,
                        modified = info.modified,
                        created = info.created,
                        messageCount = if (row.messageCount == prior.messageCount) info.messageCount else row.messageCount,
                        firstMessage = if (row.firstMessage == prior.firstMessage) info.firstMessage else row.firstMessage,
                        cwd = info.cwd,
                        liveStatus = if (row.liveStatus == prior.liveStatus) info.liveStatus else row.liveStatus,
                    )
                })
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            update(run) { current ->
                current.copy(openSessions = current.openSessions.map {
                    if (it.sessionId in baseline && it.folderPath == path) it.copy(loading = false) else it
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
    folderGap: Boolean,
): CallDirectory = when (event) {
    is UserSessionsChangedEvent -> {
        val refs = event.sessions.filterNot { it.sessionId in goneSessionIds }.associateBy { it.sessionId }
        val existing = before.openSessions.associateBy { it.sessionId }
        val ordered = (event.order + refs.keys).distinct().mapNotNull(refs::get)
        before.copy(
            openSessions = ordered.map { ref ->
                existing[ref.sessionId]?.takeIf { it.folderPath == ref.folderPath }
                    ?: SessionMeta(ref.sessionId, ref.folderPath, before.folderLabel(ref.folderPath), null, false, loading = true)
            },
            selectedSessionId = event.selectedSessionId?.takeIf(refs::containsKey),
            profileLoaded = true,
        )
    }
    is ServerCapabilitiesEvent -> before.copy(voiceSupported = event.voice)
    is SessionRenamedEvent -> before.mapSession(event.sessionId) { it.copy(name = event.name.ifBlank { null }) }
    is SessionDeletedEvent -> before.withoutSession(event.sessionId)
    is SessionArchivedEvent -> if (event.archived) before.withoutSession(event.sessionId) else before
    is SessionClosedEvent -> if (event.reason == null) before.withoutSession(event.sessionId) else before
    is SessionReplacedEvent -> {
        val replaced = before.mapSession(event.oldSessionId) {
            it.copy(sessionId = event.newSessionId, folderPath = event.folder.path, folderName = event.folder.displayName())
        }
        if (before.selectedSessionId == event.oldSessionId) replaced.copy(selectedSessionId = event.newSessionId) else replaced
    }
    is SessionStateChangedEvent -> {
        val updated = before.mapSession(event.sessionId) { row ->
            row.copy(
                name = if (event.sessionName == null) row.name else event.sessionName.ifBlank { null },
                messageCount = event.messageCount ?: row.messageCount,
                firstMessage = event.firstMessage ?: row.firstMessage,
                liveStatus = event.liveStatus,
            )
        }
        if (event.folderActiveSessionCount == null) updated else updated.copy(projects = updated.projects.map {
            if (it.folderPath == event.folderPath) it.copy(activeSessionCount = event.folderActiveSessionCount) else it
        })
    }
    is FoldersChangedEvent -> when {
        before.foldersEpoch != null && event.epoch <= before.foldersEpoch -> before
        !before.foldersLoaded || folderGap -> before.copy(foldersLoaded = false, foldersEpoch = event.epoch)
        else -> {
            val projects = before.projects.associateBy { it.folderPath }.toMutableMap()
            for (path in event.removedPaths) projects.remove(path)
            for (row in event.changed) {
                if (row.archived) projects.remove(row.path) else projects[row.path] = row.toProject()
            }
            before.copy(projects = projects.values.toList(), foldersEpoch = event.epoch).relabelSessions()
        }
    }
    else -> before
}

private fun FolderInfo.displayName(): String = persona?.name?.takeIf(String::isNotBlank) ?: name

private fun FolderInfo.toProject() = ProjectMeta(
    folderPath = path,
    folderName = name,
    personaName = persona?.name?.takeIf(String::isNotBlank),
    favorite = favorite,
    lastActivityMs = lastActivity,
    activeSessionCount = activeSessionCount,
)

private fun String.folderBasename(): String = trimEnd('/').substringAfterLast('/').ifBlank { this }

private fun SessionMeta.ref() = UserSessionRef(sessionId, folderPath)

private fun CallDirectory.withoutSession(id: String) = copy(
    openSessions = openSessions.filterNot { it.sessionId == id },
    selectedSessionId = selectedSessionId?.takeUnless { it == id },
)

private fun CallDirectory.mapSession(id: String, transform: (SessionMeta) -> SessionMeta) =
    copy(openSessions = openSessions.map { if (it.sessionId == id) transform(it) else it })

private fun CallDirectory.relabelSessions(): CallDirectory {
    val labels = projects.associate { it.folderPath to it.displayName }
    return copy(openSessions = openSessions.map { row ->
        val label = if (row.folderPath == managerRoot) "Manager" else labels[row.folderPath] ?: row.folderName
        row.copy(folderName = label)
    })
}
