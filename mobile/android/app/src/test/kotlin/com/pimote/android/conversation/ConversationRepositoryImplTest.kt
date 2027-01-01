package com.pimote.android.conversation

import com.pimote.android.net.TypedResponse
import com.pimote.android.net.WsClient
import com.pimote.android.net.WsState
import com.pimote.android.protocol.WorkspaceInfo
import com.pimote.android.protocol.WorkspacesChangedEvent
import com.pimote.android.protocol.ListWorkspacesCommand
import com.pimote.android.protocol.ListWorkspacesResponseData
import com.pimote.android.protocol.ListConversationsCommand
import com.pimote.android.protocol.ListConversationsResponseData
import com.pimote.android.protocol.PimoteCommand
import com.pimote.android.protocol.PimoteEvent
import com.pimote.android.protocol.ServerCapabilitiesEvent
import com.pimote.android.protocol.ConversationArchivedEvent
import com.pimote.android.protocol.ConversationHarnessDescriptor
import com.pimote.android.protocol.ConversationInfo
import com.pimote.android.protocol.ConversationOpenedEvent
import com.pimote.android.protocol.ConversationRenamedEvent
import com.pimote.android.protocol.ConversationStateChangedEvent
import com.pimote.android.protocol.ConversationReplacedEvent
import com.pimote.android.protocol.UserConversationRef
import com.pimote.android.protocol.UserConversationsChangedEvent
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
class ConversationRepositoryImplTest {
    private val work = WorkspaceInfo("/work/repo", "repo")
    private val other = WorkspaceInfo("/work/other", "other")
    private val workConversation = UserConversationRef("work", work.path)
    private val manager = UserConversationRef("manager", "/srv/manager")

    private class FakeWs : WsClient {
        override val state = MutableStateFlow<WsState>(WsState.Disconnected)
        override val lastFailure = MutableStateFlow<String?>(null)
        override val events = MutableSharedFlow<PimoteEvent>()

        var listWorkspacePage: suspend (ListWorkspacesCommand) -> ListWorkspacesResponseData = {
            ListWorkspacesResponseData(emptyList(), epoch = 1)
        }
        var listConversations: suspend (String) -> List<ConversationInfo> = { emptyList() }

        @Suppress("UNCHECKED_CAST")
        override suspend fun <T> request(
            command: PimoteCommand,
            responseSerializer: KSerializer<T>,
            timeoutMillis: Long,
        ): TypedResponse<T> {
            val data = when (command) {
                is ListWorkspacesCommand -> listWorkspacePage(command)
                is ListConversationsCommand -> ListConversationsResponseData(listConversations(command.workspacePath))
                else -> error("Unexpected command $command")
            }
            return TypedResponse(command.id, true, data as T, null)
        }

        override suspend fun send(command: PimoteCommand) = error("Unexpected command $command")
        override fun connect(pimoteOrigin: String, user: String) { state.value = WsState.Connected }
        override fun disconnect() { state.value = WsState.Disconnected }
    }

    private fun conversation(id: String, name: String) = ConversationInfo(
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
            listConversations = { path ->
                pathsRead.add(path)
                when (path) {
                    work.path -> listOf(conversation("work", "Fix Android"), conversation("history", "Not open"))
                    manager.workspacePath -> listOf(conversation("manager", "Daily check"))
                    else -> emptyList()
                }
            }
        }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserConversationsChangedEvent(
            conversations = listOf(workConversation, manager),
            order = listOf("manager", "work"),
            selectedConversationId = "work",
        ))
        runCurrent()

        val directory = repo.directory.value
        assertEquals(listOf("manager", "work"), directory.openConversations.map { it.conversationId })
        assertEquals(listOf("Daily check", "Fix Android"), directory.openConversations.map { it.name })
        assertEquals("Manager", directory.openConversations.first().workspaceName)
        assertEquals("work", directory.selectedConversationId)
        assertEquals(setOf(work.path, manager.workspacePath), pathsRead)
        assertEquals(setOf(work.path, other.path), directory.workspaces.map { it.workspacePath }.toSet())
    }

    @Test
    fun `legacy voice fallback excludes Agent chats and Team boards`() = runTest {
        val agent = WorkspaceInfo("/work/reviewer", "reviewer", nature = "agent")
        val board = UserConversationRef("team-12e6b7da-cf8e-4e5a-a6df-cc3cbe3b11ac", "team:12e6b7da-cf8e-4e5a-a6df-cc3cbe3b11ac")
        val profile = listOf(workConversation, manager, UserConversationRef("reviewer", agent.path), board)
        val ws = FakeWs().apply {
            listWorkspacePage = { ListWorkspacesResponseData(listOf(work, agent), managerRoot = manager.workspacePath, epoch = 1) }
        }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(ServerCapabilitiesEvent(voice = true))
        ws.events.emit(UserConversationsChangedEvent(profile, selectedConversationId = board.conversationId))
        runCurrent()

        val book = repo.directory.value
        assertEquals(listOf("work", "manager", "reviewer"), book.openConversations.map { it.conversationId })
        assertNull(book.selectedConversationId)
        assertEquals(listOf(work.path), book.driveWorkspaces().map { it.destination.workspacePath })
        assertEquals(listOf(workConversation.conversationId), book.driveConversations().map { it.destination.conversationId })
    }

    @Test
    fun `only local direct chats and workspaces reach Drive and Android Auto`() = runTest {
        val remote = WorkspaceInfo("/.pimote/22222222-2222-2222-2222-222222222222/repo", "Remote")
        val team = "team-11111111-1111-1111-1111-111111111111"
        val direct = UserConversationRef("local~agent-coach", work.path)
        val ws = FakeWs().apply {
            listWorkspacePage = { ListWorkspacesResponseData(listOf(work, remote), epoch = 1) }
            listConversations = { listOf(conversation(direct.conversationId, "Coach").copy(features = listOf("voice"))) }
        }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(ServerCapabilitiesEvent(voice = true, serverId = "local"))
        ws.events.emit(UserConversationsChangedEvent(listOf(
            direct, UserConversationRef("local~$team", "team:11111111-1111-1111-1111-111111111111"),
            UserConversationRef("other~s", work.path), UserConversationRef("remote", remote.path),
        ), selectedConversationId = "other~s"))
        runCurrent()
        ws.events.emit(WorkspacesChangedEvent(listOf(remote), emptyList(), epoch = 2))
        runCurrent()
        val directory = repo.directory.value
        assertEquals(listOf(direct.conversationId), directory.driveConversations().map { it.destination.conversationId })
        assertEquals(listOf(work.path), directory.driveWorkspaces().map { it.destination.workspacePath })
        assertEquals(listOf(direct.conversationId), directory.conversationsInCallOrder().map { it.conversationId })
        assertNull(directory.selectedConversationId)
    }

    @Test
    fun `a late metadata reply does not restore a conversation the user closed`() = runTest {
        val oldMetadata = CompletableDeferred<List<ConversationInfo>>()
        val ws = FakeWs().apply { listConversations = { oldMetadata.await() } }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation), selectedConversationId = "work"))
        runCurrent()
        assertEquals("work", repo.directory.value.openConversations.single().conversationId)

        ws.events.emit(UserConversationsChangedEvent(emptyList()))
        runCurrent()
        oldMetadata.complete(listOf(conversation("work", "Old")))
        runCurrent()

        assertTrue(repo.directory.value.openConversations.isEmpty())
        assertNull(repo.directory.value.selectedConversationId)
    }

    @Test
    fun `a live rename wins over a metadata reply sent for the old name`() = runTest {
        val lookup = CompletableDeferred<List<ConversationInfo>>()
        val ws = FakeWs().apply { listConversations = { lookup.await() } }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation)))
        runCurrent()

        ws.events.emit(ConversationRenamedEvent("work", work.path, "New name"))
        runCurrent()
        lookup.complete(listOf(conversation("work", "Old name")))
        runCurrent()

        assertEquals("New name", repo.directory.value.openConversations.single().name)
    }

    @Test
    fun `only known voice conversations appear after hydrating without overriding live capabilities`() = runTest {
        val lookup = CompletableDeferred<List<ConversationInfo>>()
        val voiceConversation = UserConversationRef("voice", work.path)
        val ws = FakeWs().apply { listConversations = { lookup.await() } }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(ServerCapabilitiesEvent(voice = true, harnesses = listOf(
            ConversationHarnessDescriptor("voice", "Voice", default = true, features = listOf("voice")),
        )))
        ws.events.emit(ConversationOpenedEvent("work", work, harnessLabel = "Text harness", features = listOf("cancel")))
        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation, voiceConversation), selectedConversationId = "work"))
        runCurrent()
        assertTrue(repo.directory.value.driveConversations().isEmpty())
        assertEquals(listOf("cancel"), repo.directory.value.openConversations.single { it.conversationId == "work" }.features)

        ws.events.emit(ConversationStateChangedEvent("work", work.path, features = emptyList()))
        ws.events.emit(ConversationStateChangedEvent("work", work.path, conversationName = "Live name"))
        lookup.complete(listOf(
            conversation("work", "Old name").copy(harnessId = "text-harness", features = listOf("voice")),
            conversation("voice", "Call here").copy(features = listOf("voice")),
        ))
        runCurrent()

        val directory = repo.directory.value
        assertEquals(listOf("pimote:conversation:voice"), directory.driveConversations().map { it.destination.dialUri })
        assertEquals("work", directory.selectedConversationId)
        val textConversation = directory.openConversations.single { it.conversationId == "work" }
        assertEquals("Text harness", textConversation.harnessLabel)
        assertEquals("Live name", textConversation.name)
        assertEquals(emptyList<String>(), textConversation.features)
    }

    @Test
    fun `a local conversation uses the advertised default harness features before hydration`() = runTest {
        val ws = FakeWs()
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(ServerCapabilitiesEvent(voice = true, harnesses = listOf(
            ConversationHarnessDescriptor("other", "Other", features = listOf("cancel")),
            ConversationHarnessDescriptor("advertised-default", "Default", default = true, features = listOf("voice")),
        )))
        runCurrent()
        repo.recordLocalConversationOpened("local", work, work.path)

        val row = repo.directory.value.driveConversations().single()
        assertEquals("pimote:conversation:local", row.destination.dialUri)
    }

    @Test
    fun `reconnect refreshes conversation names and accepts a new workspace epoch`() = runTest {
        val ws = FakeWs().apply {
            listWorkspacePage = { ListWorkspacesResponseData(listOf(work), epoch = 4) }
            listConversations = { listOf(conversation("work", "Before")) }
        }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation)))
        runCurrent()
        assertEquals("Before", repo.directory.value.openConversations.single().name)

        ws.state.value = WsState.Reconnecting(1, 100)
        runCurrent()
        assertFalse(repo.directory.value.profileLoaded)
        ws.listWorkspacePage = { ListWorkspacesResponseData(listOf(other), epoch = 0) }
        ws.listConversations = { listOf(conversation("work", "After")) }
        ws.connect("https://pimote.example")
        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation)))
        runCurrent()

        assertEquals(other.path, repo.directory.value.workspaces.single().workspacePath)
        assertEquals("After", repo.directory.value.openConversations.single().name)
    }

    @Test
    fun `new connection settings clear the previous profile and workspaces`() = runTest {
        val ws = FakeWs().apply { listWorkspacePage = { ListWorkspacesResponseData(listOf(work), epoch = 1) } }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example", user = "alice")
        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation), selectedConversationId = "work"))
        runCurrent()
        assertEquals("work", repo.directory.value.selectedConversationId)

        ws.disconnect()
        repo.stop()
        repo.start()
        ws.connect("https://other.example", user = "bob")
        assertFalse(repo.directory.value.profileLoaded)
        assertTrue(repo.directory.value.openConversations.isEmpty())
        assertTrue(repo.directory.value.workspaces.isEmpty())
        assertNull(repo.directory.value.selectedConversationId)
    }

    @Test
    fun `a locally opened conversation appears without an echo and a gone ref stays hidden`() = runTest {
        val ws = FakeWs()
        val repo = ConversationRepositoryImpl(ws, backgroundScope, nowProvider = { "2026-04-05T12:00:00Z" })
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation), selectedConversationId = "work"))
        runCurrent()
        repo.recordLocalConversationOpened("local", other, other.path)
        assertEquals(listOf("work", "local"), repo.directory.value.openConversations.map { it.conversationId })

        repo.removeConversation("work")
        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation, UserConversationRef("local", other.path)), selectedConversationId = "work"))
        runCurrent()
        assertEquals("local", repo.directory.value.openConversations.single().conversationId)
        assertNull(repo.directory.value.selectedConversationId)

        ws.events.emit(ConversationArchivedEvent("local", other.path, archived = true))
        ws.events.emit(UserConversationsChangedEvent(emptyList()))
        runCurrent()
        assertTrue(repo.directory.value.openConversations.isEmpty())

        ws.events.emit(UserConversationsChangedEvent(listOf(workConversation)))
        runCurrent()
        assertEquals("work", repo.directory.value.openConversations.single().conversationId)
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
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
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
    fun `hydration only fetches workspaces with newly unhydrated conversations and refresh re-hydrates all`() = runTest {
        val fetchedPaths = mutableListOf<String>()
        val otherConversation = UserConversationRef("other-1", other.path)
        val ws = FakeWs().apply {
            listWorkspacePage = { ListWorkspacesResponseData(listOf(work, other), managerRoot = manager.workspacePath, epoch = 1) }
            listConversations = { path ->
                fetchedPaths.add(path)
                when (path) {
                    work.path -> listOf(conversation("work", "Work 1"), conversation("work-2", "Work 2"))
                    manager.workspacePath -> listOf(conversation("manager", "Daily check"))
                    other.path -> listOf(conversation("other-1", "Other 1"))
                    else -> emptyList()
                }
            }
        }
        val repo = ConversationRepositoryImpl(ws, backgroundScope)
        repo.start()
        ws.connect("https://pimote.example")
        ws.events.emit(UserConversationsChangedEvent(conversations = listOf(workConversation, manager)))
        runCurrent()
        assertEquals(setOf(work.path, manager.workspacePath), fetchedPaths.toSet())
        assertEquals(2, fetchedPaths.size)

        // Adding a conversation in a new workspace hydrates ONLY that new workspace.
        fetchedPaths.clear()
        ws.events.emit(UserConversationsChangedEvent(conversations = listOf(workConversation, manager, otherConversation)))
        runCurrent()
        assertEquals(listOf(other.path), fetchedPaths)
        assertEquals("Other 1", repo.directory.value.openConversations.first { it.conversationId == "other-1" }.name)

        // Removing a conversation triggers no list_conversations RPCs.
        fetchedPaths.clear()
        ws.events.emit(UserConversationsChangedEvent(conversations = listOf(workConversation, manager)))
        runCurrent()
        assertTrue(fetchedPaths.isEmpty(), "expected no fetches on removal, got $fetchedPaths")

        // Replacing a conversation only re-hydrates that conversation's workspace.
        fetchedPaths.clear()
        ws.events.emit(ConversationReplacedEvent(oldConversationId = "work", newConversationId = "work-2", workspace = work))
        runCurrent()
        assertEquals(listOf(work.path), fetchedPaths)
        assertEquals("Work 2", repo.directory.value.openConversations.first { it.conversationId == "work-2" }.name)

        // Explicit refresh re-hydrates all currently open workspaces.
        fetchedPaths.clear()
        repo.refresh()
        assertEquals(setOf(work.path, manager.workspacePath), fetchedPaths.toSet())
        assertEquals(2, fetchedPaths.size)
    }
}
