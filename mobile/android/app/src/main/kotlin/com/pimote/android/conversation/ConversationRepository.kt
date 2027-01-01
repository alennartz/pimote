package com.pimote.android.conversation

import com.pimote.android.net.WsClient
import com.pimote.android.net.WsState
import com.pimote.android.protocol.WorkspaceInfo
import com.pimote.android.protocol.WorkspacesChangedEvent
import com.pimote.android.protocol.ListWorkspacesCommand
import com.pimote.android.protocol.ListWorkspacesResponseData
import com.pimote.android.protocol.ListConversationsCommand
import com.pimote.android.protocol.ListConversationsResponseData
import com.pimote.android.protocol.PimoteEvent
import com.pimote.android.protocol.ServerCapabilitiesEvent
import com.pimote.android.protocol.ConversationArchivedEvent
import com.pimote.android.protocol.ConversationClosedEvent
import com.pimote.android.protocol.ConversationDeletedEvent
import com.pimote.android.protocol.ConversationHarnessDescriptor
import com.pimote.android.protocol.ConversationOpenedEvent
import com.pimote.android.protocol.ConversationRenamedEvent
import com.pimote.android.protocol.ConversationReplacedEvent
import com.pimote.android.protocol.ConversationStateChangedEvent
import com.pimote.android.protocol.UserConversationRef
import com.pimote.android.protocol.UserConversationsChangedEvent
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
    val activeConversationCount: Int = 0,
    val isAgent: Boolean = agentName != null,
) {
    val displayName: String get() = agentName ?: workspaceName
}

data class ConversationMeta(
    val conversationId: String,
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

internal fun String.isCallWorkspace(): Boolean = !startsWith("/.pimote/") && !startsWith("team:")

private val teamConversation = Regex("team-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", RegexOption.IGNORE_CASE)

data class CallDirectory(
    val workspaces: List<WorkspaceMeta> = emptyList(),
    val openConversations: List<ConversationMeta> = emptyList(),
    val selectedConversationId: String? = null,
    val managerRoot: String? = null,
    val voiceSupported: Boolean? = null,
    val profileLoaded: Boolean = false,
    val workspacesLoaded: Boolean = false,
    val workspaceLoadFailed: Boolean = false,
    internal val workspacesEpoch: Long? = null,
    val harnesses: List<ConversationHarnessDescriptor>? = null,
    internal val localServerId: String? = null,
) {
    internal fun isCallConversation(id: String, path: String): Boolean = path.isCallWorkspace() &&
        (localServerId == null || '~' !in id || id.substringBefore('~') == localServerId) &&
        !teamConversation.matches(id.substringAfter('~'))

    internal val defaultHarness: ConversationHarnessDescriptor? get() = harnesses?.firstOrNull { it.default == true }
    internal val canStartNewCall: Boolean get() = supportsVoice(defaultHarness?.features)
    internal val newCallWorkspaces: List<WorkspaceMeta> get() = if (canStartNewCall) {
        workspaces.filter { !it.isAgent && it.workspacePath != managerRoot && it.workspacePath.isCallWorkspace() }
    } else emptyList()

    // An open Manager must pass the same feature and availability checks as any other chat.
    internal val managerToOpen: String? get() = managerRoot?.takeIf { root ->
        voiceSupported == true && profileLoaded && workspacesLoaded && !workspaceLoadFailed &&
            root.isCallWorkspace() && openConversations.none { it.workspacePath == root }
    }

    internal fun canOpenForCall(path: String): Boolean = workspacesLoaded && !workspaceLoadFailed &&
        (path == managerToOpen || newCallWorkspaces.any { it.workspacePath == path })

    internal val callableConversations: List<ConversationMeta> get() {
        // Legacy servers omit features. Never apply their voice fallback to an Agent.
        val agents = workspaces.filter { it.isAgent }.mapTo(mutableSetOf()) { it.workspacePath }
        return openConversations.filter {
            val agent = it.workspacePath == managerRoot || it.workspacePath in agents ||
                it.conversationId.substringAfter('~').startsWith("agent-")
            !it.archived && isCallConversation(it.conversationId, it.workspacePath) &&
                (!agent || it.features != null) && supportsVoice(it.features)
        }
    }

    private fun supportsVoice(features: List<String>?): Boolean =
        voiceSupported != false && (features?.contains("voice") ?: harnesses.orEmpty().none { it.features != null })

    fun workspaceLabel(path: String): String = when (path) {
        managerRoot -> "Manager"
        else -> workspaces.firstOrNull { it.workspacePath == path }?.displayName ?: path.workspaceBasename()
    }
}

interface ConversationRepository {
    val directory: StateFlow<CallDirectory>

    /** Subscribe before opening the WebSocket so the initial profile is not lost. */
    fun start()

    /** Discard the old server and user profile before changing connection settings. */
    fun stop()
    suspend fun refresh()

    /** Suppress a profile ref that `call_bind` reported gone. */
    fun removeConversation(conversationId: String)

    /** The server omits the `open_conversation` actor from the profile broadcast. */
    fun recordLocalConversationOpened(conversationId: String, workspace: WorkspaceInfo?, workspacePath: String)
}

class ConversationRepositoryImpl(
    private val wsClient: WsClient,
    private val scope: CoroutineScope,
    private val nowProvider: () -> String = { Instant.now().toString() },
) : ConversationRepository {
    private class SyncRun(val scope: CoroutineScope) {
        val workspaceRefresh = Mutex()
        val goneConversationIds = mutableSetOf<String>()
        val pendingConversationFacts = linkedMapOf<String, LiveConversationFacts>()
        val hydratedRefs = mutableSetOf<UserConversationRef>()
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
                    if (event is UserConversationsChangedEvent && run.goneConversationIds.isNotEmpty()) {
                        run.goneConversationIds.retainAll(event.conversations.map { it.conversationId }.toSet())
                    }
                    if (event is ConversationArchivedEvent && !event.archived) {
                        run.goneConversationIds.remove(event.conversationId)
                    }
                    val reduced = reduceDirectory(before, event, run.goneConversationIds, workspaceGap)
                    _directory.value = applyLiveConversationFacts(reduced, event, run.pendingConversationFacts)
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
                            run.pendingConversationFacts.clear()
                            _directory.value = _directory.value.copy(
                                profileLoaded = false,
                                openConversations = _directory.value.openConversations.map { it.copy(loading = true, features = null, hasLiveFeatures = false) },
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
                        if (snapshot.profileLoaded) snapshot.openConversations.map(ConversationMeta::ref).toSet() else emptySet()
                    }.distinctUntilChanged().collectLatest { refs ->
                        hydrateConversations(run, refs)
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

    override fun removeConversation(conversationId: String) {
        synchronized(lock) {
            val run = running ?: return
            run.goneConversationIds.add(conversationId)
            run.pendingConversationFacts.remove(conversationId)
            _directory.value = _directory.value.withoutConversation(conversationId)
        }
    }

    override fun recordLocalConversationOpened(conversationId: String, workspace: WorkspaceInfo?, workspacePath: String) {
        synchronized(lock) {
            val run = running ?: return
            val before = _directory.value
            if (!before.isCallConversation(conversationId, workspacePath) || before.openConversations.any { it.conversationId == conversationId }) return
            val stamp = nowProvider()
            val label = workspace?.agent?.name?.takeIf(String::isNotBlank) ?: workspace?.name
                ?: before.workspaceLabel(workspacePath)
            val harness = before.defaultHarness.takeUnless { workspacePath == before.managerRoot }
            val row = ConversationMeta(
                conversationId = conversationId,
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
            val observed = run.pendingConversationFacts.remove(conversationId)?.applyTo(row) ?: row
            _directory.value = before.copy(openConversations = before.openConversations + observed)
        }
    }

    override suspend fun refresh() {
        val run = synchronized(lock) { running } ?: error("Not connected")
        refreshWorkspaces(run)
        val refs = directory.value.openConversations.map(ConversationMeta::ref).toSet()
        hydrateConversations(run, refs, force = true)
    }

    private suspend fun refreshWorkspacesInBackground(run: SyncRun) {
        try {
            refreshWorkspaces(run)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            update(run) { it.copy(workspaceLoadFailed = true) }
            L.w("Conversation", "Could not refresh workspaces", e)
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
                    ).relabelConversations()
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
                    workspaces.filter { !it.archived && it.path.isCallWorkspace() }.map(WorkspaceInfo::toWorkspace),
                    page.managerRoot?.takeIf { it.isCallWorkspace() },
                    page.epoch,
                )
            }
            check(page.workspaces.isNotEmpty()) { "Empty workspace page with more results" }
        }
    }

    private suspend fun hydrateConversations(
        run: SyncRun,
        refs: Set<UserConversationRef>,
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
            launch { hydrateWorkspaceConversations(run, path, atPath.map { it.conversationId }.toSet()) }
        }
    }

    private suspend fun hydrateWorkspaceConversations(run: SyncRun, path: String, ids: Set<String>) {
        val baseline = directory.value.openConversations
            .filter { it.workspacePath == path && it.conversationId in ids }
            .associateBy { it.conversationId }
        if (baseline.isEmpty()) return
        try {
            val response = wsClient.request(
                ListConversationsCommand(id = UUID.randomUUID().toString(), workspacePath = path, includeArchived = false),
                ListConversationsResponseData.serializer(),
            )
            val conversations = response.data?.conversations ?: error(response.error ?: "Invalid conversation listing")
            val byId = conversations.associateBy { it.id }
            update(run) { current ->
                for (row in current.openConversations) {
                    if (row.workspacePath == path && row.conversationId in baseline) {
                        run.hydratedRefs.add(UserConversationRef(row.conversationId, path))
                    }
                }
                current.copy(openConversations = current.openConversations.map { row ->
                    val prior = baseline[row.conversationId]
                    val info = byId[row.conversationId]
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
                current.copy(openConversations = current.openConversations.map {
                    if (it.conversationId in baseline && it.workspacePath == path) {
                        it.copy(loading = false, detailsUnavailable = true)
                    } else it
                })
            }
            L.w("Conversation", "Could not load open conversation names", e)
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
    goneConversationIds: Set<String>,
    workspaceGap: Boolean,
): CallDirectory = when (event) {
    is UserConversationsChangedEvent -> {
        val refs = event.conversations.filter { it.conversationId !in goneConversationIds && before.isCallConversation(it.conversationId, it.workspacePath) }
            .associateBy { it.conversationId }
        val existing = before.openConversations.associateBy { it.conversationId }
        val ordered = (event.order + refs.keys).distinct().mapNotNull(refs::get)
        before.copy(
            openConversations = ordered.map { ref ->
                existing[ref.conversationId]?.takeIf { it.workspacePath == ref.workspacePath }
                    ?: ConversationMeta(ref.conversationId, ref.workspacePath, before.workspaceLabel(ref.workspacePath), null, false, loading = true)
            },
            selectedConversationId = event.selectedConversationId?.takeIf(refs::containsKey),
            profileLoaded = true,
        )
    }
    is ServerCapabilitiesEvent -> {
        val directory = before.copy(voiceSupported = event.voice, harnesses = event.harnesses, localServerId = event.serverId ?: before.localServerId)
        val local = directory.openConversations.filter { directory.isCallConversation(it.conversationId, it.workspacePath) }
        directory.copy(openConversations = local, selectedConversationId = directory.selectedConversationId?.takeIf { id -> local.any { it.conversationId == id } })
    }
    is ConversationRenamedEvent -> before.mapConversation(event.conversationId) { it.copy(name = event.name.ifBlank { null }) }
    is ConversationDeletedEvent -> before.withoutConversation(event.conversationId)
    is ConversationArchivedEvent -> if (event.archived) before.withoutConversation(event.conversationId) else before
    is ConversationClosedEvent -> if (event.reason == null) before.withoutConversation(event.conversationId) else before
    is ConversationReplacedEvent -> if (!before.isCallConversation(event.newConversationId, event.workspace.path)) {
        before.withoutConversation(event.oldConversationId)
    } else {
        val replaced = before.mapConversation(event.oldConversationId) {
            it.copy(conversationId = event.newConversationId, workspacePath = event.workspace.path, workspaceName = event.workspace.displayName())
        }
        if (before.selectedConversationId == event.oldConversationId) replaced.copy(selectedConversationId = event.newConversationId) else replaced
    }
    is ConversationStateChangedEvent -> {
        val conversationName = event.conversationName
        val activeCount = event.workspaceActiveConversationCount
        val updated = before.mapConversation(event.conversationId) { row ->
            row.copy(
                name = if (conversationName == null) row.name else conversationName.ifBlank { null },
                messageCount = event.messageCount ?: row.messageCount,
                firstMessage = event.firstMessage ?: row.firstMessage,
                liveStatus = event.liveStatus,
            )
        }
        if (activeCount == null) updated else updated.copy(workspaces = updated.workspaces.map {
            if (it.workspacePath == event.workspacePath) it.copy(activeConversationCount = activeCount) else it
        })
    }
    is WorkspacesChangedEvent -> when {
        before.workspacesEpoch != null && event.epoch <= before.workspacesEpoch -> before
        !before.workspacesLoaded || workspaceGap -> before.copy(workspacesLoaded = false, workspacesEpoch = event.epoch)
        else -> {
            val workspaces = before.workspaces.associateBy { it.workspacePath }.toMutableMap()
            for (path in event.removedPaths) workspaces.remove(path)
            for (row in event.changed) {
                if (row.archived || !row.path.isCallWorkspace()) workspaces.remove(row.path) else workspaces[row.path] = row.toWorkspace()
            }
            before.copy(workspaces = workspaces.values.toList(), workspacesEpoch = event.epoch).relabelConversations()
        }
    }
    else -> before
}

private data class LiveConversationFacts(
    val features: List<String>?,
    val harnessId: String?,
    val harnessLabel: String?,
) {
    fun merge(newer: LiveConversationFacts) = LiveConversationFacts(
        newer.features ?: features,
        newer.harnessId ?: harnessId,
        newer.harnessLabel ?: harnessLabel,
    )

    fun applyTo(row: ConversationMeta) = row.copy(
        features = features ?: row.features,
        harnessId = harnessId ?: row.harnessId,
        harnessLabel = harnessLabel ?: row.harnessLabel,
        hasLiveFeatures = features != null || row.hasLiveFeatures,
    )
}

private fun applyLiveConversationFacts(
    directory: CallDirectory,
    event: PimoteEvent,
    pending: MutableMap<String, LiveConversationFacts>,
): CallDirectory {
    val (id, facts) = when (event) {
        is ConversationOpenedEvent -> event.conversationId to LiveConversationFacts(event.features, event.harnessId, event.harnessLabel)
        is ConversationStateChangedEvent -> event.conversationId to LiveConversationFacts(event.features, event.harnessId, event.harnessLabel)
        is UserConversationsChangedEvent -> return directory.copy(openConversations = directory.openConversations.map { row ->
            pending.remove(row.conversationId)?.applyTo(row) ?: row
        })
        is ConversationDeletedEvent -> {
            pending.remove(event.conversationId)
            return directory
        }
        is ConversationArchivedEvent -> {
            if (event.archived) pending.remove(event.conversationId)
            return directory
        }
        is ConversationClosedEvent -> {
            pending.remove(event.conversationId)
            return directory
        }
        else -> return directory
    }
    if (facts.features == null && facts.harnessId == null && facts.harnessLabel == null) return directory
    if (directory.openConversations.any { it.conversationId == id }) return directory.mapConversation(id, facts::applyTo)
    // An open or status event can precede the profile that introduces the conversation.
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
    activeConversationCount = activeConversationCount,
)

private fun String.workspaceBasename(): String = trimEnd('/').substringAfterLast('/').ifBlank { this }

private fun ConversationMeta.ref() = UserConversationRef(conversationId, workspacePath)

private fun CallDirectory.withoutConversation(id: String) = copy(
    openConversations = openConversations.filterNot { it.conversationId == id },
    selectedConversationId = selectedConversationId?.takeUnless { it == id },
)

private fun CallDirectory.mapConversation(id: String, transform: (ConversationMeta) -> ConversationMeta) =
    copy(openConversations = openConversations.map { if (it.conversationId == id) transform(it) else it })

private fun CallDirectory.relabelConversations(): CallDirectory {
    val labels = workspaces.associate { it.workspacePath to it.displayName }
    return copy(openConversations = openConversations.map { row ->
        val label = if (row.workspacePath == managerRoot) "Manager" else labels[row.workspacePath] ?: row.workspaceName
        row.copy(workspaceName = label)
    })
}
