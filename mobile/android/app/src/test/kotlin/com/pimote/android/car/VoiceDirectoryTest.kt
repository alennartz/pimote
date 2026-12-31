package com.pimote.android.car

import com.pimote.android.protocol.RotationRow
import com.pimote.android.protocol.SessionHarnessDescriptor
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.WorkspaceMeta
import com.pimote.android.session.SessionMeta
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
        openSessions = listOf(
            SessionMeta("one", "/repos/notes", "notes", "Update login", false),
            SessionMeta("two", "/repos/song-bird", "song-bird", "Car Audio", false, liveStatus = "working"),
            SessionMeta("three", "/repos/notes", "notes", null, false, firstMessage = "<voice_call_started/>"),
        ),
        selectedSessionId = "two",
        profileLoaded = true, workspacesLoaded = true, voiceSupported = true,
    )

    private fun search(text: String) = VoiceDirectory(directory, "one", 0).choices(text, workspaces = false, limit = 1)
    private fun newCall(path: String) = "pimote:" + PhoneAccountRules.workspaceHandleId(path)

    @Test
    fun `home, current, and last call are distinct even with a one-row display`() {
        assertEquals("pimote:session:two", search("").rows.single().uri)
        assertNull(search("").direct)
        assertTrue(search("resume").direct!!.busy)
        assertEquals("pimote:session:one", search("Redial.").direct?.uri)
        assertEquals("pimote:session:two", search("Resume car audio").direct?.uri)
        assertNull(search("Call Manager").direct)
    }

    @Test
    fun `voice reaches a workspace beyond the host limit but never guesses an ambiguous or partial name`() {
        assertEquals(newCall("/repos/song-bird"), search("New session in Song Bird!").direct?.uri)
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
    fun `a text-only default still allows existing voice sessions but not new calls or unsupported redial`() {
        val mixed = directory.copy(
            harnesses = listOf(SessionHarnessDescriptor("text", "Text", default = true, features = emptyList())),
            openSessions = listOf(
                directory.openSessions.first().copy(features = listOf("voice")),
                directory.openSessions[1].copy(features = emptyList(), liveStatus = null),
            ),
        )
        val contacts = VoiceDirectory(mixed, redial = "two")
        assertEquals(listOf("pimote:session:one"), contacts.choices("", false, 10).rows.map { it.uri })
        assertEquals("pimote:session:one", contacts.choices("resume update login", false, 1).direct?.uri)
        for (query in listOf("redial", "resume", "call manager", "new in notes")) {
            assertNull(contacts.choices(query, false, 1).direct)
        }
        val queue = contacts.queue(listOf(
            RotationRow("two", "/repos/song-bird", "waiting"),
            RotationRow("one", "/repos/notes", "done"),
        ))
        assertEquals(listOf("pimote:session:one"), queue.map { it.uri })
        assertNull(contacts.find("pimote:session:two"))
        assertNull(contacts.find(newCall("/repos/notes")))
    }

    @Test
    fun `last car call must still be open and voice markers never become labels`() {
        val other = directory.copy(openSessions = directory.openSessions.drop(1), selectedSessionId = null)
        val contacts = VoiceDirectory(other, "one", 0)
        val choices = contacts.choices("", false, 10)
        assertFalse(choices.rows.any { it.title.contains("voice_call_started") })
        assertNull(contacts.choices("redial", false, 10).direct)
        assertNull(contacts.choices("resume", false, 10).direct)
        assertTrue(contacts.choices("new in notes", false, 0).rows.isEmpty())
    }
}
