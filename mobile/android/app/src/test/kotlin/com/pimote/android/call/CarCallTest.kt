package com.pimote.android.call

import com.pimote.android.net.TypedResponse
import com.pimote.android.net.WsState
import com.pimote.android.protocol.CallBindCommand
import com.pimote.android.protocol.CallBindErrorCodes
import com.pimote.android.protocol.CallBindResponseData
import com.pimote.android.protocol.CallConnectedCommand
import com.pimote.android.protocol.CallEndCommand
import com.pimote.android.protocol.CallEndReasonWire
import com.pimote.android.protocol.CallEndedEvent
import com.pimote.android.protocol.OpenConversationResponseData
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

@OptIn(ExperimentalCoroutinesApi::class)
class CarCallTest {
    private val ws = FakeWsClient()
    private val peer = FakeSpeechmuxPeer()
    private val connection = FakeCallConnection()
    private val target = ConversationTarget.ExistingConversation("home")
    private val bluetooth = AudioRouteSnapshot(false, AudioRoute.BLUETOOTH, setOf(AudioRoute.BLUETOOTH))

    private fun TestScope.dial(destination: ConversationTarget = target): CallControllerImpl {
        val controller = CallControllerImpl(ws, { peer }, backgroundScope)
        controller.startOutgoing(destination, connection, fromCar = true)
        runCurrent()
        return controller
    }

    private fun TestScope.bind() {
        val command = ws.sent.last() as CallBindCommand
        assertEquals(true, command.car)
        ws.respondNext(TypedResponse(command.id, true, CallBindResponseData("home", "wss://signal"), null))
        runCurrent()
    }

    @Test
    fun `the car can mute before joining and hold and resume without losing a local mute`() = runTest {
        val controller = dial()
        controller.onAudioStateChanged(bluetooth.copy(isMuted = true))
        bind()
        assertEquals(true, peer.muted)
        assertTrue(controller.isMicMuted.value)
        controller.onAudioStateChanged(bluetooth)
        assertEquals(false, peer.muted)
        controller.setHeld(true)
        assertTrue(peer.playbackPaused)
        assertEquals(true, peer.muted)
        controller.setMicMuted(true)
        controller.onAudioStateChanged(bluetooth.copy(route = AudioRoute.SPEAKER))
        controller.setHeld(false)
        assertFalse(peer.playbackPaused)
        assertEquals(true, peer.muted)
        controller.endCurrentCall()
        runCurrent()
        assertTrue(peer.disconnected)
        assertEquals((ws.sent.first() as CallBindCommand).id, ws.sent.filterIsInstance<CallEndCommand>().single().bindId)
    }

    @Test
    fun `a SpeechMux bye releases the Pimote binding even while the server connection is healthy`() = runTest {
        val controller = dial()
        bind()
        peer.disconnect()
        runCurrent()
        assertEquals(CallState.Ended("home", CallEndReason.SERVER_ENDED), controller.state.value)
        assertEquals(ws.sent.first().id, ws.sent.filterIsInstance<CallEndCommand>().single().bindId)
    }

    @Test
    fun `hangup during a network handoff stops media now and releases the binding after reconnect`() = runTest {
        val controller = dial()
        bind()
        ws.state.value = WsState.Reconnecting(1, 500)
        controller.endCurrentCall()
        runCurrent()
        assertTrue(peer.disconnected)
        assertFalse(ws.sent.any { it is CallEndCommand })
        ws.state.value = WsState.Connected
        runCurrent()
        assertEquals(ws.sent.first().id, ws.sent.filterIsInstance<CallEndCommand>().single().bindId)
    }

    @Test
    fun `an occupied conversation never silently moves a web call to the car`() = runTest {
        val controller = dial()
        ws.respondNext(TypedResponse<CallBindResponseData>("bind", false, null, CallBindErrorCodes.OWNED))
        runCurrent()
        assertEquals(CallState.Ended("home", CallEndReason.IN_USE), controller.state.value)
        assertEquals(1, ws.sent.size)
    }

    @Test
    fun `voice server failure during ICE releases Telecom and cannot later go active`() = runTest {
        val gate = CompletableDeferred<Unit>()
        peer.connectionGate = gate
        val controller = dial()
        bind()
        assertEquals(CallState.Negotiating("home"), controller.state.value)
        assertFalse(ws.sent.any { it is CallConnectedCommand })
        ws.emit(CallEndedEvent("home", CallEndReasonWire.ERROR))
        runCurrent()
        gate.complete(Unit)
        runCurrent()
        assertEquals(CallState.Ended("home", CallEndReason.PEER_FAILED), controller.state.value)
        assertTrue(peer.disconnected)
        assertFalse("active" in connection.transitions)
        assertFalse(ws.sent.any { it is CallConnectedCommand })
        assertFalse(ws.sent.any { it is CallEndCommand })
    }

    @Test
    fun `a rejected RTC confirmation drops media before Telecom reports active`() = runTest {
        ws.rejectConnection = true
        val controller = dial()
        bind()
        assertEquals(CallState.Ended("home", CallEndReason.BIND_FAILED), controller.state.value)
        assertTrue(peer.disconnected)
        assertFalse("active" in connection.transitions)
        assertEquals(ws.sent.first().id, ws.sent.filterIsInstance<CallEndCommand>().single().bindId)
    }

    @Test
    fun `hands-free hangup can arrive before the work queue bind reply`() = runTest {
        val controller = dial(ConversationTarget.WorkQueue)
        val request = ws.sent.single()
        ws.emit(CallEndedEvent("manager", CallEndReasonWire.USER_HANGUP, bindId = request.id))
        ws.emit(CallEndedEvent("manager", CallEndReasonWire.DISPLACED, bindId = "older"))
        runCurrent()
        ws.respondNext(TypedResponse(request.id, true, CallBindResponseData("manager", "wss://signal"), null))
        runCurrent()
        assertEquals(CallState.Ended("manager", CallEndReason.USER_HANGUP), controller.state.value)
        assertTrue(peer.connectCalls.isEmpty())
        assertEquals(listOf(request), ws.sent)
    }

    @Test
    fun `a canceled queue bind releases only its own late admission to the same Manager`() = runTest {
        val controller = dial(ConversationTarget.WorkQueue)
        val original = ws.sent.single() as CallBindCommand
        controller.endCurrentCall()
        assertFalse(ws.sent.any { it is CallEndCommand })
        controller.startOutgoing(target, FakeCallConnection(), fromCar = true)
        runCurrent()
        val next = ws.sent.last() as CallBindCommand
        ws.emit(CallEndedEvent("home", CallEndReasonWire.ERROR, bindId = original.id))
        runCurrent()
        ws.respondNext(TypedResponse(original.id, true, CallBindResponseData("home", "wss://old"), null))
        runCurrent()
        val end = ws.sent.filterIsInstance<CallEndCommand>().single()
        assertEquals(original.id, end.bindId)
        assertEquals("home", end.conversationId)
        ws.respondNext(TypedResponse(next.id, true, CallBindResponseData("home", "wss://new"), null))
        runCurrent()
        assertEquals(listOf("wss://new" to "home"), peer.connectCalls)
        assertEquals(next.id, ws.sent.filterIsInstance<CallConnectedCommand>().single().bindId)
        ws.emit(CallEndedEvent("home", CallEndReasonWire.DISPLACED, bindId = original.id))
        runCurrent()
        assertEquals(CallState.Active("home"), controller.state.value)
        ws.emit(CallEndedEvent("home", CallEndReasonWire.DISPLACED, bindId = next.id))
        runCurrent()
        assertEquals(CallState.Ended("home", CallEndReason.DISPLACED), controller.state.value)
    }

    @Test
    fun `hanging up during workspace creation cannot steal a second call`() = runTest {
        val cc = CallControllerImpl(ws, { peer }, backgroundScope)
        cc.startOutgoing(ConversationTarget.NewConversationInWorkspace("/repo"), FakeCallConnection(), fromCar = true)
        runCurrent()
        cc.endCurrentCall()
        cc.startOutgoing(target, connection, fromCar = true)
        runCurrent()
        ws.respondNext(TypedResponse("open", true, OpenConversationResponseData("old"), null))
        runCurrent()
        bind()
        assertEquals(CallState.Active("home"), cc.state.value)
        assertEquals(listOf("home"), ws.sent.filterIsInstance<CallBindCommand>().map { it.conversationId })
    }
}
