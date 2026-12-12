package com.pimote.android.session

import com.pimote.android.telephony.PhoneAccountRules
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.Instant

class CallRowsTest {
    private val now = Instant.parse("2026-04-10T00:00:00Z").toEpochMilli()

    @Test
    fun `head unit fits the current session first then the user's chip order`() {
        val directory = CallDirectory(
            selectedSessionId = "manager",
            managerRoot = "/srv/manager",
            openSessions = listOf(
                SessionMeta("first", "/work/a", "a", "First", false),
                SessionMeta("second", "/work/b", "b", "Second", false, modified = "2026-04-09T23:59:00Z"),
                SessionMeta("manager", "/srv/manager", "Manager", null, false, firstMessage = "Daily check"),
            ),
        )
        val rows = directory.openSessionRows(now, limit = 2)

        assertEquals(listOf("pimote:session:manager", "pimote:session:first"), rows.map { it.dialUri })
        assertEquals("Daily check", rows.first().title)
        assertTrue(rows.first().subtitle.contains("Manager"))
    }

    @Test
    fun `a fresh profile can start a call in a listed workspace with no sessions`() {
        val directory = CallDirectory(
            workspaces = listOf(
                WorkspaceMeta("/work/repo", "repo", lastActivityMs = now - 100),
                WorkspaceMeta("/work/coach", "coach", personaName = "Coach", favorite = true),
            ),
            profileLoaded = true,
        )
        assertTrue(directory.openSessionRows(now).isEmpty())
        val row = directory.newCallRows(now, limit = 1).single()
        assertEquals("Coach", row.title)
        assertEquals(PhoneAccountRules.ParsedDial.Workspace("/work/coach"), PhoneAccountRules.parseDialUri(row.dialUri))
    }
}
