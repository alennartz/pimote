package com.pimote.android.telephony

import android.os.ParcelUuid
import android.telecom.DisconnectCause
import androidx.core.telecom.CallControlResult
import androidx.core.telecom.CallControlScope
import androidx.core.telecom.CallEndpointCompat
import com.pimote.android.call.AudioRoute
import com.pimote.android.call.CallControllerImpl
import com.pimote.android.call.CallSignals
import com.pimote.android.call.CallState
import com.pimote.android.call.FakeSpeechmuxPeer
import com.pimote.android.call.FakeWsClient
import com.pimote.android.net.TypedResponse
import com.pimote.android.protocol.CallBindCommand
import com.pimote.android.protocol.CallBindResponseData
import com.pimote.android.protocol.CallBindErrorCodes
import com.pimote.android.protocol.CallEndCommand
import com.pimote.android.protocol.OpenConversationCommand
import com.pimote.android.protocol.OpenConversationResponseData
import com.pimote.android.protocol.ConversationHarnessDescriptor
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.WorkspaceMeta
import com.pimote.android.conversation.ConversationMeta
import com.pimote.android.conversation.driveWorkspaces
import com.pimote.android.conversation.driveConversations
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

@OptIn(ExperimentalCoroutinesApi::class)
class CallDialerTest {
    internal class Controls(scope: CoroutineScope) : CallControlScope, CoroutineScope by scope {
        val finished = CompletableDeferred<Unit>()
        var activations = 0
        var disconnects = 0
        val requested = mutableListOf<CallEndpointCompat>()
        var activationResult: CallControlResult = CallControlResult.Success()
        val car = CallEndpointCompat("Car", CallEndpointCompat.TYPE_BLUETOOTH, ParcelUuid(UUID.randomUUID()))
        val speaker = CallEndpointCompat("Speaker", CallEndpointCompat.TYPE_SPEAKER, ParcelUuid(UUID.randomUUID()))
        override val currentCallEndpoint = MutableStateFlow(car)
        override val availableEndpoints = MutableStateFlow(listOf(car, speaker))
        override val isMuted = MutableStateFlow(false)

        override suspend fun setActive(): CallControlResult {
            activations++
            return activationResult
        }

        override suspend fun disconnect(disconnectCause: DisconnectCause): CallControlResult {
            disconnects++
            finished.complete(Unit)
            return CallControlResult.Success()
        }

        override suspend fun requestEndpointChange(endpoint: CallEndpointCompat): CallControlResult {
            requested += endpoint
            return CallControlResult.Success()
        }

        override suspend fun setInactive(): CallControlResult = error("Unexpected hold request")
        override suspend fun answer(callType: Int): CallControlResult = error("Unexpected answer request")
        override fun getCallId(): ParcelUuid = error("Not used")
    }

    internal class Calls(scope: CoroutineScope) : TelecomFacade {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val opened = mutableListOf<String>()
        val driveHistory = mutableListOf<String>()
        val signals = CallSignals()
        val controller = CallControllerImpl(ws, { peer }, scope, signals = signals, serverId = "one",
            canStartNewCall = { directory.value.canOpenForCall(it) },
            onConversationOpened = { id, _, _ -> opened += id }, onDriveActive = { driveHistory += it })
        val ready = CompletableDeferred<Unit>()
        val directory = MutableStateFlow(CallDirectory(
            workspaces = listOf(WorkspaceMeta("/work/coach", "Coach")),
            openConversations = listOf(ConversationMeta("s1", "/work/app", "app", "Fix\n  login", false)),
            voiceSupported = true, profileLoaded = true, workspacesLoaded = true,
        ))
        val names = mutableListOf<String>()
        var projected = false
        var reject = false
        lateinit var controls: Controls
        lateinit var connection: PimoteConnection
        val account = CallAccount("one", directory) { PinnedController(controller) {} }
        var foregroundStarts = 0
        val dialer = CallDialer(scope, this, { projected }) { foregroundStarts++ }

        override suspend fun addCall(dialUri: String, displayName: String, connection: PimoteConnection) {
            names += displayName
            if (reject) throw SecurityException("No permission")
            this.connection = connection
            coroutineScope {
                controls = Controls(this)
                ready.await()
                connection.attach(controls)
                controls.finished.await()
            }
        }

        fun bind(conversationId: String? = null) {
            val cmd = ws.sent.filterIsInstance<CallBindCommand>().last()
            ws.respondNext(TypedResponse(cmd.id, true, CallBindResponseData(conversationId ?: requireNotNull(cmd.conversationId), "wss://test"), null))
        }
    }

    @Test
    fun `queue calls bind once without a conversation and use the returned Manager without changing redial`() = runTest {
        for (car in listOf(false, true)) {
            val calls = Calls(backgroundScope)
            calls.directory.value = CallDirectory(
                voiceSupported = true,
                harnesses = listOf(ConversationHarnessDescriptor("text", "Text", default = true, features = emptyList())),
            )
            calls.ready.complete(Unit)
            assertTrue(calls.dialer.placeCall(calls.account, PhoneAccountRules.WORK_QUEUE_URI, fromCar = car))
            runCurrent()
            assertEquals(listOf("Work queue"), calls.names)
            val binding = calls.ws.sent.single() as CallBindCommand
            assertEquals(true, binding.queue)
            assertEquals(null, binding.conversationId)
            assertEquals(car, binding.car == true)
            assertFalse(binding.force == true)
            calls.bind("manager")
            runCurrent()
            assertEquals(CallState.Active("manager"), calls.controller.state.value)
            assertEquals(listOf("wss://test" to "manager"), calls.peer.connectCalls)
            assertTrue(calls.opened.isEmpty())
            assertTrue(calls.driveHistory.isEmpty())
            calls.controller.endCurrentCall()
            runCurrent()
            val end = calls.ws.sent.last() as CallEndCommand
            assertEquals("manager", end.conversationId)
            assertEquals(binding.id, end.bindId)
        }
    }

    @Test
    fun `a direct Manager call opens the pinned chat without subscribing to the queue`() = runTest {
        val calls = Calls(backgroundScope)
        calls.directory.value = calls.directory.value.copy(
            managerRoot = "/manager",
            harnesses = listOf(ConversationHarnessDescriptor("text", "Text", default = true, features = emptyList())),
        )
        calls.ready.complete(Unit)
        val manager = calls.directory.value.driveWorkspaces().single().destination
        assertTrue(calls.dialer.placeDriveCall(calls.account, manager) { true })
        runCurrent()
        val open = calls.ws.sent.single() as OpenConversationCommand
        assertEquals("/manager", open.workspacePath)
        calls.ws.respondNext(TypedResponse(open.id, true, OpenConversationResponseData("local~agent-manager"), null))
        runCurrent()
        val bind = calls.ws.sent.last() as CallBindCommand
        assertEquals("local~agent-manager", bind.conversationId)
        assertEquals(null, bind.queue)
        calls.bind()
        runCurrent()
        assertEquals(CallState.Active("local~agent-manager"), calls.controller.state.value)
        calls.controller.endCurrentCall()
    }

    @Test
    fun `queue failure never falls back to an open conversation`() = runTest {
        val calls = Calls(backgroundScope)
        calls.ready.complete(Unit)
        assertTrue(calls.dialer.placeCall(calls.account, PhoneAccountRules.WORK_QUEUE_URI))
        runCurrent()
        val bind = calls.ws.sent.single() as CallBindCommand
        calls.ws.respondNext(TypedResponse<CallBindResponseData>(bind.id, false, null, "not available"))
        runCurrent()
        assertTrue(calls.controller.state.value is CallState.Ended)
        assertEquals(listOf(bind), calls.ws.sent)
        assertEquals(1, calls.controls.disconnects)
    }

    @Test
    fun `waiting for Telecom is cancellable and repeated taps cannot start a second call`() = runTest {
        val calls = Calls(backgroundScope)
        val request = async { calls.dialer.placeCall(calls.account, "pimote:conversation:s1", fromCar = true) }
        runCurrent()
        assertFalse(calls.dialer.placeCall(calls.account, "pimote:conversation:s2"))
        request.cancelAndJoin()
        calls.ready.complete(Unit)
        runCurrent()
        assertEquals(listOf("Fix login"), calls.names)
        assertTrue(calls.ws.sent.isEmpty())
        assertEquals(1, calls.controls.disconnects)
        assertTrue(calls.dialer.placeCall(calls.account, "pimote:conversation:s1"))
        calls.controller.endCurrentCall()
    }

    @Test
    fun `switching accounts during admission and negotiation pins media and hangup to the original server`() = runTest {
        val first = Calls(backgroundScope)
        val other = Calls(backgroundScope)
        val dialer = first.dialer
        val second = CallAccount("two", other.directory) { PinnedController(other.controller) {} }
        val uri = "pimote:conversation:s1"
        val request = async { dialer.placeCall(first.account, uri) }
        runCurrent()
        assertEquals("one", dialer.serverId)
        assertFalse(dialer.placeCall(second, uri))
        first.ready.complete(Unit)
        assertTrue(request.await())
        val firstId = dialer.currentCall!!.id
        val gate = CompletableDeferred<Unit>()
        first.peer.connectionGate = gate
        runCurrent()
        first.bind()
        runCurrent()
        assertTrue(first.controller.state.value is CallState.Negotiating)
        assertFalse(dialer.control("two", firstId) { endCurrentCall() })
        gate.complete(Unit)
        runCurrent()
        assertEquals(CallState.Active("s1"), first.controller.state.value)
        assertFalse(dialer.placeCall(second, uri))
        assertTrue(dialer.control("one", firstId) { endCurrentCall() })
        runCurrent()
        assertTrue(first.peer.disconnected)
        assertEquals("s1", first.ws.sent.filterIsInstance<CallEndCommand>().single().conversationId)
        assertTrue(other.ws.sent.isEmpty())
        assertTrue(dialer.placeCall(second, uri))
        runCurrent()
        other.bind()
        runCurrent()
        assertFalse(dialer.control("two", firstId) { endCurrentCall() })
        assertEquals(CallState.Active("s1"), other.controller.state.value)
        other.controller.endCurrentCall()
    }

    @Test
    fun `a projected phone call goes hands-free without taking over another client`() = runTest {
        val calls = Calls(backgroundScope)
        calls.projected = true
        calls.ready.complete(Unit)
        assertTrue(calls.dialer.placeCall(calls.account, "pimote:conversation:s1"))
        runCurrent()
        assertTrue(calls.dialer.currentCall!!.handsFree)
        val bind = calls.ws.sent.single() as CallBindCommand
        calls.ws.respondNext(TypedResponse<CallBindResponseData>(bind.id, false, null, CallBindErrorCodes.OWNED))
        runCurrent()
        assertEquals(1, calls.ws.sent.size)
        assertTrue(calls.controller.state.value is CallState.Ended)
    }

    @Test
    fun `the car call stays dialing until the peer connects and follows real endpoint and mute changes`() = runTest {
        val calls = Calls(backgroundScope)
        calls.ready.complete(Unit)
        assertTrue(calls.dialer.placeCall(calls.account, "pimote:conversation%3As1", fromCar = true))
        runCurrent()
        assertTrue(calls.dialer.currentCall!!.fromCar)
        assertEquals(0, calls.controls.activations)
        val binding = calls.ws.sent.filterIsInstance<CallBindCommand>().single()
        assertEquals("s1", binding.conversationId)
        assertEquals(true, binding.car)
        calls.bind()
        runCurrent()
        assertEquals(1, calls.controls.activations)
        calls.connection.setHeld(true)
        assertTrue(calls.peer.playbackPaused)
        calls.connection.setHeld(false)
        assertFalse(calls.peer.playbackPaused)
        calls.controls.isMuted.value = true
        calls.controller.setAudioRoute(AudioRoute.SPEAKER)
        runCurrent()
        assertTrue(calls.controller.isMicMuted.value)
        assertSame(calls.controls.speaker, calls.controls.requested.single())
        assertEquals(AudioRoute.BLUETOOTH, calls.controller.audioRoute.value!!.route)
        calls.controls.currentCallEndpoint.value = calls.controls.speaker
        runCurrent()
        assertEquals(AudioRoute.SPEAKER, calls.controller.audioRoute.value!!.route)
        calls.controller.endCurrentCall()
        calls.controller.endCurrentCall()
        runCurrent()
        assertEquals(1, calls.controls.disconnects)
    }

    @Test
    fun `remote hangup stops media without echoing disconnect or affecting the next call`() = runTest {
        val calls = Calls(backgroundScope)
        calls.ready.complete(Unit)
        assertTrue(calls.dialer.placeCall(calls.account, "pimote:conversation:s1"))
        runCurrent()
        calls.bind()
        runCurrent()
        val old = calls.connection
        old.disconnectedByTelecom()
        calls.controls.finished.complete(Unit)
        runCurrent()
        assertTrue(calls.peer.disconnected)
        assertEquals(0, calls.controls.disconnects)
        calls.projected = true
        assertTrue(calls.dialer.placeCall(calls.account, "pimote:${PhoneAccountRules.workspaceHandleId("/work/coach")}"))
        calls.controls.currentCallEndpoint.value = calls.controls.speaker
        runCurrent()
        assertEquals("Coach", calls.names.last())
        assertTrue(calls.dialer.currentCall!!.fromCar)
        assertSame(calls.controls.car, calls.controls.requested.single())
        assertEquals("/work/coach", calls.ws.sent.filterIsInstance<OpenConversationCommand>().single().workspacePath)
        old.setHeld(true)
        old.disconnectedByTelecom()
        assertFalse(calls.controller.isHeld.value)
        assertTrue(calls.controller.state.value is CallState.Dialing)
        calls.controller.endCurrentCall()
    }

    @Test
    fun `voice capability changes while Telecom admits a call invalidate phone and Drive destinations`() = runTest {
        val calls = Calls(backgroundScope)
        val book = calls.directory.value
        val resume = book.driveConversations().single().destination
        val create = book.driveWorkspaces().single().destination
        val request = async { calls.dialer.placeCall(calls.account, resume.dialUri) }
        runCurrent()
        val textOnly = book.copy(
            openConversations = book.openConversations.map { it.copy(features = emptyList()) },
            harnesses = listOf(ConversationHarnessDescriptor("text", "Text", default = true, features = emptyList())),
            managerRoot = "/manager",
        )
        calls.directory.value = textOnly
        calls.ready.complete(Unit)
        assertFalse(request.await())
        runCurrent()
        assertTrue(textOnly.driveConversations().isEmpty())
        assertEquals(listOf("/manager"), textOnly.driveWorkspaces().map { it.destination.workspacePath })
        for (destination in listOf(create, resume)) {
            assertFalse(calls.dialer.placeCall(calls.account, destination.dialUri))
            assertFalse(calls.dialer.placeDriveCall(calls.account, destination) { true })
        }
        assertTrue(calls.ws.sent.isEmpty())
        assertEquals(listOf("Fix login"), calls.names)
    }

    @Test
    fun `stale workspace links and Drive selections cannot call an Agent home`() = runTest {
        val calls = Calls(backgroundScope)
        val book = calls.directory.value
        val destination = book.driveWorkspaces().single().destination
        calls.directory.value = book.copy(workspaces = book.workspaces.map { it.copy(isAgent = true) })
        calls.ready.complete(Unit)

        assertFalse(calls.dialer.placeCall(calls.account, destination.dialUri))
        assertFalse(calls.dialer.placeDriveCall(calls.account, destination) { true })
        assertTrue(calls.names.isEmpty())
    }

    @Test
    fun `a removed conversation is never bound or redirected even if Telecom was already admitting it`() = runTest {
        val calls = Calls(backgroundScope)
        val reviewed = calls.directory.value.driveConversations().single().destination
        val request = async { calls.dialer.placeDriveCall(calls.account, reviewed) { true } }
        runCurrent()
        assertEquals(listOf("Fix login"), calls.names)

        val replacement = calls.directory.value.openConversations.single().copy(conversationId = "s2")
        calls.directory.value = calls.directory.value.copy(openConversations = listOf(replacement), selectedConversationId = "s2")
        calls.ready.complete(Unit)
        assertFalse(request.await())
        runCurrent()
        assertTrue(calls.ws.sent.isEmpty())
        assertEquals(1, calls.controls.disconnects)
        assertFalse(calls.dialer.placeDriveCall(calls.account, reviewed) { true })
        assertEquals(listOf("Fix login"), calls.names)
    }

    @Test
    fun `a workspace removed while Telecom admits an Auto call is never opened`() = runTest {
        val calls = Calls(backgroundScope)
        val uri = "pimote:${PhoneAccountRules.workspaceHandleId("/work/coach")}"
        val request = async { calls.dialer.placeCall(calls.account, uri, fromCar = true) }
        runCurrent()
        calls.directory.value = calls.directory.value.copy(workspaces = emptyList())
        calls.ready.complete(Unit)
        assertFalse(request.await())
        runCurrent()
        assertTrue(calls.ws.sent.isEmpty())
        assertEquals(1, calls.controls.disconnects)
    }

    @Test
    fun `Drive opens a new conversation in the reviewed workspace without repurposing an open conversation`() = runTest {
        val calls = Calls(backgroundScope)
        val reviewed = calls.directory.value.driveWorkspaces().single().destination
        calls.directory.value = calls.directory.value.copy(selectedConversationId = "s1", managerRoot = "/manager")
        calls.ready.complete(Unit)
        assertTrue(calls.dialer.placeDriveCall(calls.account, reviewed) { true })
        runCurrent()
        assertTrue(calls.dialer.currentCall!!.handsFree)
        assertFalse(calls.dialer.currentCall!!.fromCar)
        assertTrue(calls.dialer.currentCall!!.launchScreenFromService)
        assertEquals("/work/coach", calls.ws.sent.filterIsInstance<OpenConversationCommand>().single().workspacePath)
        assertTrue(calls.ws.sent.none { it is CallBindCommand })
        calls.controller.endCurrentCall()
    }

    @Test
    fun `failed dispatch permits retry and failed activation tears down the peer and call`() = runTest {
        val calls = Calls(backgroundScope)
        calls.ready.complete(Unit)
        calls.reject = true
        assertFalse(calls.dialer.placeCall(calls.account, "not-a-dial-uri"))
        assertFalse(calls.dialer.placeCall(calls.account, "pimote:conversation:s1"))
        assertTrue(calls.ws.sent.isEmpty())
        calls.reject = false
        assertTrue(calls.dialer.placeCall(calls.account, "pimote:conversation:s1"))
        calls.controls.activationResult = CallControlResult.Error(androidx.core.telecom.CallException.ERROR_UNKNOWN)
        runCurrent()
        calls.bind()
        runCurrent()
        assertTrue(calls.peer.disconnected)
        assertEquals(1, calls.controls.disconnects)
        assertTrue(calls.controller.state.value is CallState.Ended)
    }
}
