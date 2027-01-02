package com.pimote.android.car

import com.pimote.android.protocol.RotationRow
import com.pimote.android.protocol.ConversationHarnessDescriptor
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.WorkspaceMeta
import com.pimote.android.conversation.ConversationMeta
import com.pimote.android.telephony.PhoneAccountRules
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class VoiceDirectoryTest {
    private val repos = listOf(
        WorkspaceMeta("/repos/notes", "notes", favorite = true),
        WorkspaceMeta("/repos/cloud", "cloud"),
        WorkspaceMeta("/work/cloud", "cloud"),
        WorkspaceMeta("/work/other", "other", agentName = "Reviewer"),
        WorkspaceMeta("/repos/song-bird", "song-bird"),
    )
    private val directory = CallDirectory(
        workspaces = repos,
        managerRoot = "/state/manager",
        openConversations = listOf(
            ConversationMeta("one", "/repos/notes", "notes", "Update login", false),
            ConversationMeta("two", "/repos/song-bird", "song-bird", "Car Audio", false, liveStatus = "working"),
            ConversationMeta("three", "/repos/notes", "notes", null, false, firstMessage = "<voice_call_started/>"),
        ),
        selectedConversationId = "two",
        profileLoaded = true, workspacesLoaded = true, voiceSupported = true,
    )

    private fun search(text: String) = VoiceDirectory(directory, "one", 0).choices(text, workspaces = false, limit = 1)
    private fun newCall(path: String) = "pimote:" + PhoneAccountRules.workspaceHandleId(path)

    @Test
    fun `home, current, and last call are distinct even with a one-row display`() {
        assertEquals("pimote:conversation:two", search("").rows.single().uri)
        assertNull(search("").direct)
        assertTrue(search("resume").direct!!.busy)
        assertEquals("pimote:conversation:one", search("Redial.").direct?.uri)
        assertEquals("pimote:conversation:two", search("Resume car audio").direct?.uri)
        assertEquals(newCall("/state/manager"), search("Call Manager").direct?.uri)
        assertEquals(PhoneAccountRules.WORK_QUEUE_URI, search("Call Work queue").direct?.uri)
    }

    @Test
    fun `an open Manager can only be resumed when its conversation advertises voice`() {
        val manager = ConversationMeta("local~agent-manager", "/state/manager", "Manager", null, false, features = listOf("voice"))
        fun target(row: ConversationMeta) = VoiceDirectory(directory.copy(openConversations = listOf(row)))
            .choices("Call Manager", workspaces = false, limit = 1).direct
        assertEquals("pimote:conversation:local~agent-manager", target(manager)?.uri)
        assertNull(target(manager.copy(features = emptyList())))
        assertNull(target(manager.copy(features = null)))
    }

    @Test
    fun `voice reaches a workspace beyond the host limit but never guesses an ambiguous or partial name`() {
        assertEquals(newCall("/repos/song-bird"), search("New conversation in Song Bird!").direct?.uri)
        assertNull(search("new in reviewer").direct)
        assertNull(search("new in other").direct)
        assertEquals(newCall("/work/cloud"), search("New in work cloud").direct?.uri)
        assertNull(search("new in cloud").direct)
        assertNull(search("resume notes").direct)
        assertNull(search("song bird").direct)
        assertNull(search("resume car").direct)
        assertNull(search("resume nonexistent").direct)
    }

    @Test
    fun `a text-only default still allows existing voice conversations but not new calls or unsupported redial`() {
        val mixed = directory.copy(
            harnesses = listOf(ConversationHarnessDescriptor("text", "Text", default = true, features = emptyList())),
            openConversations = listOf(
                directory.openConversations.first().copy(features = listOf("voice")),
                directory.openConversations[1].copy(features = emptyList(), liveStatus = null),
            ),
        )
        val contacts = VoiceDirectory(mixed, redial = "two")
        assertEquals(listOf(newCall("/state/manager"), "pimote:conversation:one"), contacts.choices("", false, 10).rows.map { it.uri })
        assertEquals("pimote:conversation:one", contacts.choices("resume update login", false, 1).direct?.uri)
        for (query in listOf("redial", "resume", "new in notes")) {
            assertNull(contacts.choices(query, false, 1).direct)
        }
        val queue = contacts.queue(listOf(
            RotationRow("two", "/repos/song-bird", "blocked"),
            RotationRow("one", "/repos/notes", "done"),
        ))
        assertEquals(listOf("pimote:conversation:one"), queue.map { it.uri })
        assertNull(contacts.find("pimote:conversation:two"))
        assertNull(contacts.find(newCall("/repos/notes")))
    }

    @Test
    fun `the queue offers new conversations but skips archived previews even before the directory catches up`() {
        val queue = VoiceDirectory(directory).queue(listOf(
            RotationRow("one", "/repos/notes", "done", archived = true),
            RotationRow("three", "/repos/notes", "new"),
        ))
        assertEquals(listOf("pimote:conversation:three"), queue.map { it.uri })
        assertTrue(queue.single().detail.startsWith("New"))
    }

    @Test
    fun `last car call must still be open and voice markers never become labels`() {
        val other = directory.copy(openConversations = directory.openConversations.drop(1), selectedConversationId = null)
        val contacts = VoiceDirectory(other, "one", 0)
        val choices = contacts.choices("", false, 10)
        assertFalse(choices.rows.any { it.title.contains("voice_call_started") })
        assertNull(contacts.choices("redial", false, 10).direct)
        assertNull(contacts.choices("resume", false, 10).direct)
        assertTrue(contacts.choices("new in notes", false, 0).rows.isEmpty())
    }
}
