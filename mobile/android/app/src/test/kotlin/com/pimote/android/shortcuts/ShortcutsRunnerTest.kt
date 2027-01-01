package com.pimote.android.shortcuts

import com.pimote.android.protocol.ConversationHarnessDescriptor
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.ConversationMeta
import com.pimote.android.conversation.ConversationRepository
import com.pimote.android.conversation.WorkspaceMeta
import com.pimote.android.settings.Settings
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ShortcutsRunnerTest {
    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun `a directory retained by a call cannot republish shortcuts after the phone switches profiles`() = runTest {
        val first = Settings.Config("https://work.example", id = "one")
        val second = first.copy(id = "two", user = "review", oauth = true)
        val signedIn = MutableStateFlow(mapOf(second.id to true))
        val selected = MutableStateFlow<Settings.Config?>(first)
        val settings = mockk<Settings> {
            every { loaded } returns MutableStateFlow(true)
            every { loadFailed } returns MutableStateFlow(false)
            every { current } returns selected
        }
        val launcher = object : ShortcutManagerFacade {
            var published = emptyList<DesiredShortcut>()
            override fun getMaxShortcutCountPerActivity() = 5
            override fun getDynamicShortcuts() = published
            override fun setDynamicShortcuts(shortcuts: List<DesiredShortcut>) { published = shortcuts }
        }
        val runner = ShortcutsRunner(launcher, settings, signedIn)
        val book = CallDirectory(
            profileLoaded = true, workspacesLoaded = true,
            workspaces = listOf(WorkspaceMeta("/repos/app", "app")),
        )
        val original = MutableStateFlow(book)
        val oldRepository = mockk<ConversationRepository> { every { directory } returns original }
        val newRepository = mockk<ConversationRepository> { every { directory } returns MutableStateFlow(book) }
        backgroundScope.launch { runner.pruneStale() }
        backgroundScope.launch { runner.follow(first, oldRepository) }
        advanceTimeBy(1_000)
        assertEquals(listOf(first.id, first.id), launcher.published.map { it.serverId })

        val textDefault = book.copy(
            voiceSupported = true,
            harnesses = listOf(ConversationHarnessDescriptor("text", "Text", default = true, features = emptyList())),
            openConversations = listOf(ConversationMeta("id", "/repos/app", "app", "Call", false, features = listOf("voice"))),
            selectedConversationId = "id",
        )
        original.value = textDefault
        advanceTimeBy(1_000)
        assertEquals(listOf(ShortcutsSync.FALLBACK_PARAMETER), launcher.published.map { it.capabilityParameter })
        original.value = textDefault.copy(openConversations = emptyList(), selectedConversationId = null)
        advanceTimeBy(1_000)
        assertTrue(launcher.published.isEmpty())
        original.value = book
        advanceTimeBy(1_000)
        assertEquals(listOf(first.id, first.id), launcher.published.map { it.serverId })

        selected.value = second
        original.value = book.copy(workspaces = listOf(WorkspaceMeta("/private", "private")))
        advanceTimeBy(1_000)
        assertTrue(launcher.published.isEmpty())

        backgroundScope.launch { runner.follow(second, newRepository) }
        advanceTimeBy(1_000)
        assertEquals(listOf(second.id, second.id), launcher.published.map { it.serverId })
        signedIn.value = mapOf(second.id to false)
        advanceTimeBy(1_000)
        assertTrue(launcher.published.isEmpty())
    }
}
