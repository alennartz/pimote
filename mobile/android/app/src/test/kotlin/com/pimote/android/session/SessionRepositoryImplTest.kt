package com.pimote.android.session

import com.pimote.android.net.TypedResponse
import com.pimote.android.net.WsClient
import com.pimote.android.net.WsState
import com.pimote.android.protocol.WorkspaceInfo
import com.pimote.android.protocol.WorkspacesChangedEvent
import com.pimote.android.protocol.ListWorkspacesCommand
import com.pimote.android.protocol.ListWorkspacesResponseData
import com.pimote.android.protocol.ListSessionsCommand
import com.pimote.android.protocol.ListSessionsResponseData
import com.pimote.android.protocol.PimoteCommand
import com.pimote.android.protocol.PimoteEvent
import com.pimote.android.protocol.ServerCapabilitiesEvent
import com.pimote.android.protocol.SessionArchivedEvent
import com.pimote.android.protocol.SessionHarnessDescriptor
import com.pimote.android.protocol.SessionInfo
import com.pimote.android.protocol.SessionOpenedEvent
import com.pimote.android.protocol.SessionRenamedEvent
import com.pimote.android.protocol.SessionStateChangedEvent
import com.pimote.android.protocol.SessionReplacedEvent
import com.pimote.android.protocol.UserSessionRef
import com.pimote.android.protocol.UserSessionsChangedEvent
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.KSerializer
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SessionRepositoryImplTest {
    private val work = WorkspaceInfo("/work/repo", "repo")
    private val other = WorkspaceInfo("/work/other", "other")
    private val workSession = UserSessionRef("work", work.path)
    private val manager = UserSessionRef("manager", "/srv/manager")

    private class FakeWs : WsClient {
        override val state = MutableStateFlow<WsState>(WsState.Disconnected)
        override val lastFailure = MutableStateFlow<String?>(null)
        override val events = MutableSharedFlow<PimoteEvent>()

        var listWorkspacePage: suspend (ListWorkspacesCommand) -> ListWorkspacesResponseData = {
            ListWorkspacesResponseData(emptyList(), epoch = 1)
        }
        var listSessions: suspend (String) -> List<SessionInfo> = { emptyList() }

        @Suppress("UNCHECKED_CAST")
        override suspend fun <T> request(
            command: PimoteCommand,
            responseSerializer: KSerializer<T>,
            timeoutMillis: Long,
        ): TypedResponse<T> {
            val data = when (command) {
                is ListWorkspacesCommand -> listWorkspacePage(command)
                is ListSessionsCommand -> ListSessionsResponseData(listSessions(command.workspacePath))
                else -> error("Unexpected command $command")
            }
            return TypedResponse(command.id, true, data as T, null)
        }

        override suspend fun send(command: PimoteCommand) = error("Unexpected command $command")
        override fun connect(pimoteOrigin: String, user: String) { state.value = WsState.Connected }
        override fun disconnect() { state.value = WsState.Disconnected }
    }

    private fun session(id: String, name: String) = SessionInfo(
        id = id,
        name = name,
        created = "2026-04-05T10:00:00Z",
        modified = "2026-04-05T11:00:00Z",
        messageCount = 3,
    )

    @Test
    fun `only profile members appear including the manager outside the workspace listing`() = runTest {
        val pathsRead = mutableSetOf<String>()
        val ws = FakeWs().apply {
            listWorkspacePage = { ListWorkspacesResponseData(listOf(work, other), managerRoot = manager.workspacePath, epoch = 1) }
            listSessions = { path ->
                pathsRead.add(path)
                when (path) {
                    work.path -> listOf(session("work", "Fix Android"), session("history", "Not open"))
                    manager.workspacePath -> listOf(session("manager", "Daily check"))
                    else -> emptyList()
                }
            }
        }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserSessionsChangedEvent(
            sessions = listOf(workSession, manager),
            order = listOf("manager", "work"),
            selectedSessionId = "work",
        ))
        runCurrent()

        val directory = repo.directory.value
        assertEquals(listOf("manager", "work"), directory.openSessions.map { it.sessionId })
        assertEquals(listOf("Daily check", "Fix Android"), directory.openSessions.map { it.name })
        assertEquals("Manager", directory.openSessions.first().workspaceName)
        assertEquals("work", directory.selectedSessionId)
        assertEquals(setOf(work.path, manager.workspacePath), pathsRead)
        assertEquals(setOf(work.path, other.path), directory.workspaces.map { it.workspacePath }.toSet())
    }

    @Test
    fun `Agent homes and Team boards stay in the profile but never become call destinations without feature metadata`() = runTest {
        val agent = WorkspaceInfo("/work/reviewer", "reviewer", nature = "agent")
        val board = UserSessionRef("team-12e6b7da-cf8e-4e5a-a6df-cc3cbe3b11ac", "team:12e6b7da-cf8e-4e5a-a6df-cc3cbe3b11ac")
        val profile = listOf(workSession, manager, UserSessionRef("reviewer", agent.path), board)
        val ws = FakeWs().apply {
            listWorkspacePage = { ListWorkspacesResponseData(listOf(work, agent), managerRoot = manager.workspacePath, epoch = 1) }
        }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(ServerCapabilitiesEvent(voice = true))
        ws.events.emit(UserSessionsChangedEvent(profile, selectedSessionId = board.sessionId))
        runCurrent()

        val book = repo.directory.value
        assertEquals(profile.map { it.sessionId }, book.openSessions.map { it.sessionId })
        assertEquals(listOf(work.path), book.driveWorkspaces().map { it.destination.workspacePath })
        assertEquals(listOf(workSession.sessionId), book.driveSessions().map { it.destination.sessionId })
    }

    @Test
    fun `a late metadata reply does not restore a session the user closed`() = runTest {
        val oldMetadata = CompletableDeferred<List<SessionInfo>>()
        val ws = FakeWs().apply { listSessions = { oldMetadata.await() } }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserSessionsChangedEvent(listOf(workSession), selectedSessionId = "work"))
        runCurrent()
        assertEquals("work", repo.directory.value.openSessions.single().sessionId)

        ws.events.emit(UserSessionsChangedEvent(emptyList()))
        runCurrent()
        oldMetadata.complete(listOf(session("work", "Old")))
        runCurrent()

        assertTrue(repo.directory.value.openSessions.isEmpty())
        assertNull(repo.directory.value.selectedSessionId)
    }

    @Test
    fun `a live rename wins over a metadata reply sent for the old name`() = runTest {
        val lookup = CompletableDeferred<List<SessionInfo>>()
        val ws = FakeWs().apply { listSessions = { lookup.await() } }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserSessionsChangedEvent(listOf(workSession)))
        runCurrent()

        ws.events.emit(SessionRenamedEvent("work", work.path, "New name"))
        runCurrent()
        lookup.complete(listOf(session("work", "Old name")))
        runCurrent()

        assertEquals("New name", repo.directory.value.openSessions.single().name)
    }

    @Test
    fun `only known voice sessions appear after hydrating without overriding live capabilities`() = runTest {
        val lookup = CompletableDeferred<List<SessionInfo>>()
        val voiceSession = UserSessionRef("voice", work.path)
        val ws = FakeWs().apply { listSessions = { lookup.await() } }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(ServerCapabilitiesEvent(voice = true, harnesses = listOf(
            SessionHarnessDescriptor("voice", "Voice", default = true, features = listOf("voice")),
        )))
        ws.events.emit(SessionOpenedEvent("work", work, harnessLabel = "Text harness", features = listOf("cancel")))
        ws.events.emit(UserSessionsChangedEvent(listOf(workSession, voiceSession), selectedSessionId = "work"))
        runCurrent()
        assertTrue(repo.directory.value.driveSessions().isEmpty())
        assertEquals(listOf("cancel"), repo.directory.value.openSessions.single { it.sessionId == "work" }.features)

        ws.events.emit(SessionStateChangedEvent("work", work.path, features = emptyList()))
        ws.events.emit(SessionStateChangedEvent("work", work.path, sessionName = "Live name"))
        lookup.complete(listOf(
            session("work", "Old name").copy(harnessId = "text-harness", features = listOf("voice")),
            session("voice", "Call here").copy(features = listOf("voice")),
        ))
        runCurrent()

        val directory = repo.directory.value
        assertEquals(listOf("pimote:session:voice"), directory.driveSessions().map { it.destination.dialUri })
        assertEquals("work", directory.selectedSessionId)
        val textSession = directory.openSessions.single { it.sessionId == "work" }
        assertEquals("Text harness", textSession.harnessLabel)
        assertEquals("Live name", textSession.name)
        assertEquals(emptyList<String>(), textSession.features)
    }

    @Test
    fun `a local session uses the advertised default harness features before hydration`() = runTest {
        val ws = FakeWs()
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(ServerCapabilitiesEvent(voice = true, harnesses = listOf(
            SessionHarnessDescriptor("other", "Other", features = listOf("cancel")),
            SessionHarnessDescriptor("advertised-default", "Default", default = true, features = listOf("voice")),
        )))
        runCurrent()
        repo.recordLocalSessionOpened("local", work, work.path)

        val row = repo.directory.value.driveSessions().single()
        assertEquals("pimote:session:local", row.destination.dialUri)
    }

    @Test
    fun `reconnect refreshes session names and accepts a new workspace epoch`() = runTest {
        val ws = FakeWs().apply {
            listWorkspacePage = { ListWorkspacesResponseData(listOf(work), epoch = 4) }
            listSessions = { listOf(session("work", "Before")) }
        }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserSessionsChangedEvent(listOf(workSession)))
        runCurrent()
        assertEquals("Before", repo.directory.value.openSessions.single().name)

        ws.state.value = WsState.Reconnecting(1, 100)
        runCurrent()
        assertFalse(repo.directory.value.profileLoaded)
        ws.listWorkspacePage = { ListWorkspacesResponseData(listOf(other), epoch = 0) }
        ws.listSessions = { listOf(session("work", "After")) }
        ws.connect("https://pimote.example")
        ws.events.emit(UserSessionsChangedEvent(listOf(workSession)))
        runCurrent()

        assertEquals(other.path, repo.directory.value.workspaces.single().workspacePath)
        assertEquals("After", repo.directory.value.openSessions.single().name)
    }

    @Test
    fun `new connection settings clear the previous profile and workspaces`() = runTest {
        val ws = FakeWs().apply { listWorkspacePage = { ListWorkspacesResponseData(listOf(work), epoch = 1) } }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example", user = "alice")
        ws.events.emit(UserSessionsChangedEvent(listOf(workSession), selectedSessionId = "work"))
        runCurrent()
        assertEquals("work", repo.directory.value.selectedSessionId)

        ws.disconnect()
        repo.stop()
        repo.start()
        ws.connect("https://other.example", user = "bob")
        assertFalse(repo.directory.value.profileLoaded)
        assertTrue(repo.directory.value.openSessions.isEmpty())
        assertTrue(repo.directory.value.workspaces.isEmpty())
        assertNull(repo.directory.value.selectedSessionId)
    }

    @Test
    fun `a locally opened session appears without an echo and a gone ref stays hidden`() = runTest {
        val ws = FakeWs()
        val repo = SessionRepositoryImpl(ws, backgroundScope, nowProvider = { "2026-04-05T12:00:00Z" })
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserSessionsChangedEvent(listOf(workSession), selectedSessionId = "work"))
        runCurrent()
        repo.recordLocalSessionOpened("local", other, other.path)
        assertEquals(listOf("work", "local"), repo.directory.value.openSessions.map { it.sessionId })

        repo.removeSession("work")
        ws.events.emit(UserSessionsChangedEvent(listOf(workSession, UserSessionRef("local", other.path)), selectedSessionId = "work"))
        runCurrent()
        assertEquals("local", repo.directory.value.openSessions.single().sessionId)
        assertNull(repo.directory.value.selectedSessionId)

        ws.events.emit(SessionArchivedEvent("local", other.path, archived = true))
        ws.events.emit(UserSessionsChangedEvent(emptyList()))
        runCurrent()
        assertTrue(repo.directory.value.openSessions.isEmpty())

        ws.events.emit(UserSessionsChangedEvent(listOf(workSession)))
        runCurrent()
        assertEquals("work", repo.directory.value.openSessions.single().sessionId)
    }

    @Test
    fun `workspace windows form one directory and a missed delta triggers a fresh listing`() = runTest {
        val ws = FakeWs().apply {
            listWorkspacePage = { command ->
                if (command.offset == 0) ListWorkspacesResponseData(listOf(work), orderToken = "pin", more = true, epoch = 3)
                else {
                    check(command.orderToken == "pin")
                    ListWorkspacesResponseData(listOf(other), orderToken = "pin", epoch = 3)
                }
            }
        }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        runCurrent()
        assertEquals(setOf(work.path, other.path), repo.directory.value.workspaces.map { it.workspacePath }.toSet())

        ws.events.emit(WorkspacesChangedEvent(changed = listOf(other.copy(archived = true)), removedPaths = emptyList(), epoch = 4))
        runCurrent()
        assertEquals(work.path, repo.directory.value.workspaces.single().workspacePath)

        val added = WorkspaceInfo("/work/added", "added")
        ws.listWorkspacePage = { ListWorkspacesResponseData(listOf(added), orderToken = "fresh", epoch = 6) }
        ws.events.emit(WorkspacesChangedEvent(changed = emptyList(), removedPaths = listOf(work.path), epoch = 6))
        runCurrent()
        assertEquals(added.path, repo.directory.value.workspaces.single().workspacePath)
    }

    @Test
    fun `hydration only fetches workspaces with newly unhydrated sessions and refresh re-hydrates all`() = runTest {
        val fetchedPaths = mutableListOf<String>()
        val otherSession = UserSessionRef("other-1", other.path)
        val ws = FakeWs().apply {
            listWorkspacePage = { ListWorkspacesResponseData(listOf(work, other), managerRoot = manager.workspacePath, epoch = 1) }
            listSessions = { path ->
                fetchedPaths.add(path)
                when (path) {
                    work.path -> listOf(session("work", "Work 1"), session("work-2", "Work 2"))
                    manager.workspacePath -> listOf(session("manager", "Daily check"))
                    other.path -> listOf(session("other-1", "Other 1"))
                    else -> emptyList()
                }
            }
        }
        val repo = SessionRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserSessionsChangedEvent(sessions = listOf(workSession, manager)))
        runCurrent()
        assertEquals(setOf(work.path, manager.workspacePath), fetchedPaths.toSet())
        assertEquals(2, fetchedPaths.size)

        // Adding a session in a new workspace hydrates ONLY that new workspace.
        fetchedPaths.clear()
        ws.events.emit(UserSessionsChangedEvent(sessions = listOf(workSession, manager, otherSession)))
        runCurrent()
        assertEquals(listOf(other.path), fetchedPaths)
        assertEquals("Other 1", repo.directory.value.openSessions.first { it.sessionId == "other-1" }.name)

        // Removing a session triggers no list_sessions RPCs.
        fetchedPaths.clear()
        ws.events.emit(UserSessionsChangedEvent(sessions = listOf(workSession, manager)))
        runCurrent()
        assertTrue(fetchedPaths.isEmpty(), "expected no fetches on removal, got $fetchedPaths")

        // Replacing a session only re-hydrates that session's workspace.
        fetchedPaths.clear()
        ws.events.emit(SessionReplacedEvent(oldSessionId = "work", newSessionId = "work-2", workspace = work))
        runCurrent()
        assertEquals(listOf(work.path), fetchedPaths)
        assertEquals("Work 2", repo.directory.value.openSessions.first { it.sessionId == "work-2" }.name)

        // Explicit refresh re-hydrates all currently open workspaces.
        fetchedPaths.clear()
        repo.refresh()
        assertEquals(setOf(work.path, manager.workspacePath), fetchedPaths.toSet())
        assertEquals(2, fetchedPaths.size)
    }
}
