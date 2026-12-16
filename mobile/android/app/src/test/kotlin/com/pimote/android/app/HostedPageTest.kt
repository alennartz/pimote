package com.pimote.android.app

import com.pimote.android.call.CallState
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
class HostedPageTest {
    @Test
    fun `a cold notification waits for its own document and never follows a server switch`() {
        val intent = JSONObject().put("serverId", "work").put("sessionId", "same-id").put("openDownloads", true)
        val messages = mutableListOf<JSONObject>()
        val work = HostedPage("work")
        work.attach { messages.add(it) }
        assertFalse(work.navigate(intent))
        assertFalse(work.handshake(2))
        assertTrue(work.handshake(1))
        assertTrue(work.navigate(intent))
        work.attach(null)
        assertFalse(work.navigate(intent))
        val home = HostedPage("home")
        home.attach { messages.add(it) }
        home.handshake(1)
        assertFalse(home.navigate(intent))
        assertTrue(messages.single().getBoolean("openDownloads"))
        assertFalse(messages.single().has("serverId"))
    }

    @Test
    fun `a focused reconnecting page cannot swallow an offer and a different server cannot control the call`() {
        val page = HostedPage("work")
        val messages = mutableListOf<JSONObject>()
        page.attach { messages.add(it) }
        page.handshake(1)
        val focus = JSONObject().put("focused", true).put("ready", false).put("sessionIds", JSONArray().put("session"))
        val offer = JSONObject().put("reason", "download").put("sessionId", "session")
        page.focus(focus)
        assertFalse(page.showPush("work", offer))
        page.focus(focus.put("ready", true))
        assertTrue(page.showPush("work", offer))
        assertFalse(page.showPush("home", offer))
        page.sendCall(CallState.Active("session"), "home", "private", true, 100)
        val busy = messages.single()
        assertEquals("busy", busy.getString("phase"))
        assertTrue(busy.isNull("callId"))
        assertTrue(busy.isNull("sessionId"))
        page.sendCall(CallState.Active("session"), "work", "local", true, 100)
        assertEquals("local", messages.last().getString("callId"))
        page.attach(null)
        assertFalse(page.showPush("work", offer))
    }
}
