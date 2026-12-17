package com.pimote.android.app

import com.pimote.android.settings.Settings
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class WatchSelectionTest {
    @Test
    fun `switches retain other grants but removing or signing out withdraws authorization`() {
        val home = Settings.Config("https://home.test:9000", user = "a", id = "home")
        val work = Settings.Config("https://work.test", user = "b", id = "work", oauth = true)
        val servers = listOf(home, work)
        val loggedIn = mapOf(work.id to true)
        assertNull(WatchSelection.from(servers, home, emptyMap()))
        assertEquals(WatchSelection("work", work.pimoteOrigin, "b", "oauth", listOf("work")),
            WatchSelection.from(servers, work, loggedIn))
        assertEquals(WatchSelection("home", home.pimoteOrigin, "a", "direct", listOf("work")),
            WatchSelection.from(servers, home, loggedIn))
        val empty = WatchSelection("", "", "", "", emptyList())
        assertEquals(empty, WatchSelection.from(servers, work, mapOf(work.id to false)))
        assertEquals(empty, WatchSelection.from(listOf(home), null, loggedIn))
        assertEquals(empty, WatchSelection.from(emptyList(), null, emptyMap()))
    }

    @Test
    fun `a shared service credential is neither a direct connection nor an OAuth grant`() {
        val saved = Settings.Config("https://work.test", "client", "secret", "a", "test")
        assertEquals(WatchSelection("test", "https://work.test", "a", "service", emptyList()),
            WatchSelection.from(listOf(saved), saved, mapOf("test" to true)))
    }
}
