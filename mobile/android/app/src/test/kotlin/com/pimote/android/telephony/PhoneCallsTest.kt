package com.pimote.android.telephony

import android.Manifest
import android.app.Application
import androidx.activity.ComponentActivity
import com.pimote.android.app.AppContainer
import com.pimote.android.app.PhoneCalls
import com.pimote.android.net.TypedResponse
import com.pimote.android.protocol.CallAbortCommand
import com.pimote.android.protocol.CallBindCommand
import com.pimote.android.conversation.NativeAccount
import com.pimote.android.settings.Settings
import com.pimote.android.ui.call.InCallActivity
import com.pimote.android.voice.PeerState
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class PhoneCallsTest {
    private val config = Settings.Config("https://example.test", user = "home", id = "one", siteCalls = true)
    private val servers = MutableStateFlow(listOf(config))
    private val activity by lazy {
        shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(
            Manifest.permission.RECORD_AUDIO, Manifest.permission.BLUETOOTH_CONNECT,
        )
        Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
    }

    private fun container(fixture: CallDialerTest.Calls): AppContainer {
        val source = mockk<NativeAccount> {
            every { calls } returns fixture.account
            every { ws.state } returns fixture.ws.state
            every { close() } returns Unit
        }
        return mockk {
            every { dialer } returns fixture.dialer
            every { callController } returns fixture.signals
            every { settings.servers } returns this@PhoneCallsTest.servers
            every { access.signedIn } returns MutableStateFlow(emptyMap())
            every { account(config) } returns source
        }
    }

    @Test
    fun `a new site cannot use an existing microphone grant to dial silently`() = runTest {
        val calls = CallDialerTest.Calls(backgroundScope)
        val site = config.copy(siteCalls = false)
        servers.value = listOf(site)
        val tab = PhoneCalls(container(calls), site)
        val opening = async { tab.open(activity, "call.start", JSONObject().put("conversationId", "s1")) }
        runCurrent()
        org.robolectric.shadows.ShadowAlertDialog.getLatestAlertDialog().cancel()
        shadowOf(android.os.Looper.getMainLooper()).idle()
        runCurrent()
        assertTrue(opening.isCompleted)
        opening.await()
        assertEquals(0, calls.foregroundStarts)
        assertTrue(calls.names.isEmpty())
    }

    @Test
    fun `the tab can reattach after admission and control only its own pinned call`() = runTest {
        val calls = CallDialerTest.Calls(backgroundScope)
        val app = container(calls)
        val tab = PhoneCalls(app, config)
        val publicId = "server~s1"
        val opening = async { tab.open(activity, "call.start", JSONObject().put("conversationId", publicId)) }
        runCurrent()
        assertTrue(calls.names.isEmpty())
        val row = calls.directory.value.openConversations.single().copy(conversationId = publicId)
        calls.directory.value = calls.directory.value.copy(openConversations = listOf(row))
        calls.ready.complete(Unit)
        opening.await()
        runCurrent()
        assertEquals(1, calls.foregroundStarts)
        val screen = shadowOf(activity).nextStartedActivity
        assertEquals(InCallActivity::class.java.name, screen.component?.className)
        assertEquals(calls.dialer.currentCall!!.id, screen.getStringExtra("callId"))
        activity.finish()
        assertEquals(publicId, (calls.ws.sent.single() as CallBindCommand).conversationId)
        assertEquals("binding", tab.state.first().getString("phase"))
        calls.bind("canonical")
        runCurrent()
        val active = tab.state.first()
        assertEquals("connected", active.getString("phase"))
        assertEquals("canonical", active.getString("conversationId"))
        assertFalse(active.getBoolean("queue"))
        val id = active.getString("id")
        val command = JSONObject().put("id", id)
        val other = PhoneCalls(app, config.copy(id = "two", user = "work"))
        assertTrue(other.state.first().isNull("conversationId"))
        other.send("call.end", command)
        val reattached = PhoneCalls(app, config)
        reattached.send("call.end", JSONObject().put("id", "stale"))
        reattached.send("call.mute", command.put("muted", true))
        reattached.send("call.route", command.put("route", "speaker"))
        runCurrent()
        assertEquals(listOf(calls.controls.speaker), calls.controls.requested)
        assertTrue(calls.peer.muted == true)
        calls.controls.currentCallEndpoint.value = calls.controls.speaker
        calls.connection.setHeld(true)
        runCurrent()
        val current = reattached.state.first()
        assertEquals(active.getLong("startedAt"), current.getLong("startedAt"))
        assertEquals("speaker", current.getString("route"))
        assertTrue(current.getBoolean("held"))
        assertTrue(current.getBoolean("micMuted"))
        reattached.send("call.abort", command)
        runCurrent()
        val abort = calls.ws.sent.last() as CallAbortCommand
        assertEquals("canonical", abort.conversationId)
        calls.ws.respondNext(TypedResponse(abort.id, true, Unit, null))
        runCurrent()
        reattached.send("call.end", command)
        runCurrent()
        assertEquals("idle", reattached.state.first().getString("phase"))
        assertTrue(calls.peer.disconnected)
    }

    @Test
    fun `a failed car call stays out of the phone tab even on resume`() = runTest {
        val calls = CallDialerTest.Calls(backgroundScope)
        val tab = PhoneCalls(container(calls), config)
        calls.ready.complete(Unit)
        assertTrue(calls.dialer.placeCall(calls.account, "pimote:conversation:s1", fromCar = true))
        runCurrent()
        calls.bind()
        runCurrent()
        assertEquals("idle", tab.state.first().getString("phase"))
        calls.peer.state.value = PeerState.Failed("ice_disconnected")
        runCurrent()
        assertTrue(calls.peer.disconnected)
        assertNull(calls.dialer.currentCall)
        assertTrue(tab.state.first().isNull("lastError"))
    }

    @Test
    fun `projected web calls leave the screen and audio controls to the car`() = runTest {
        val calls = CallDialerTest.Calls(backgroundScope)
        calls.projected = true
        calls.ready.complete(Unit)
        val tab = PhoneCalls(container(calls), config)
        tab.open(activity, "call.start", JSONObject().put("conversationId", "s1"))
        runCurrent()
        assertEquals(1, calls.foregroundStarts)
        assertTrue(calls.dialer.currentCall!!.handsFree)
        assertFalse(calls.dialer.currentCall!!.launchScreenFromService)
        assertNull(shadowOf(activity).nextStartedActivity)
        val id = tab.state.first().getString("id")
        calls.bind()
        runCurrent()
        calls.peer.state.value = PeerState.Failed("ice_disconnected")
        runCurrent()
        val ended = tab.state.first()
        assertEquals("peer_failed", ended.getString("lastError"))
        assertEquals(id, ended.getString("errorId"))
        assertEquals(id, tab.state.first().getString("errorId"))
    }

    @Test
    fun `missing and conflicting targets cannot start a queue call`() = runTest {
        val calls = CallDialerTest.Calls(backgroundScope)
        calls.ready.complete(Unit)
        val tab = PhoneCalls(container(calls), config)
        tab.open(activity, "call.start", JSONObject().put("conversationId", JSONObject.NULL))
        tab.open(activity, "call.start", JSONObject().put("conversationId", "s1").put("queue", true))
        runCurrent()
        assertTrue(calls.names.isEmpty())
        assertTrue(calls.ws.sent.isEmpty())
    }

    @Test
    fun `queue abort uses the returned Manager without ending the call`() = runTest {
        val calls = CallDialerTest.Calls(backgroundScope)
        val app = container(calls)
        calls.ready.complete(Unit)
        PhoneCalls(app, config).open(activity, "call.start", JSONObject().put("queue", true))
        runCurrent()
        assertEquals(InCallActivity::class.java.name, shadowOf(activity).nextStartedActivity.component?.className)
        assertEquals("call_bind", calls.ws.sent.single().type)
        calls.bind("manager")
        runCurrent()
        val tab = PhoneCalls(app, config)
        val state = tab.state.first()
        assertTrue(state.getBoolean("queue"))
        assertEquals("manager", state.getString("conversationId"))
        tab.send("call.abort", state)
        runCurrent()
        val abort = calls.ws.sent.last() as CallAbortCommand
        assertEquals("manager", abort.conversationId)
        calls.ws.respondNext(TypedResponse<Unit>(abort.id, false, null, "not_call_holder"))
        runCurrent()
        assertEquals("call_abort_failed", tab.state.first().getString("lastError"))
        assertFalse(calls.peer.disconnected)
        tab.send("call.end", state)
    }

    @Test
    fun `profile loss during Telecom admission prevents the call from binding`() = runTest {
        val calls = CallDialerTest.Calls(backgroundScope)
        val tab = PhoneCalls(container(calls), config)
        val opening = async { tab.open(activity, "call.start", JSONObject().put("conversationId", "s1")) }
        runCurrent()
        assertEquals(1, calls.names.size)
        servers.value = emptyList()
        calls.ready.complete(Unit)
        opening.await()
        runCurrent()
        assertTrue(calls.ws.sent.isEmpty())
        assertEquals(0, calls.foregroundStarts)
        assertEquals("start_failed", tab.state.first().getString("lastError"))
    }
}
