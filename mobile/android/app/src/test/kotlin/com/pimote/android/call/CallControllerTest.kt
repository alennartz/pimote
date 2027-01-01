package com.pimote.android.call

import com.pimote.android.net.TypedResponse
import com.pimote.android.protocol.CallBindCommand
import com.pimote.android.protocol.CallBindErrorCodes
import com.pimote.android.protocol.CallBindResponseData
import com.pimote.android.protocol.CallConnectedCommand
import com.pimote.android.protocol.CallEndCommand
import com.pimote.android.protocol.CallEndReasonWire
import com.pimote.android.protocol.CallEndedEvent
import com.pimote.android.protocol.CallReadyEvent
import com.pimote.android.protocol.OpenConversationCommand
import com.pimote.android.protocol.OpenConversationResponseData
import com.pimote.android.voice.PeerConnectionFailed
import com.pimote.android.voice.PeerState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * Behavioral tests for [CallControllerImpl]. Drives the controller through
 * its outgoing-call flow with hand-rolled fakes for [WsClient],
 * [SpeechmuxPeer], and the Telecom [CallConnection]. Pure-JVM — no Android.
 *
 * The state machine, error branches, and event-filtering rules under test
 * are documented at length in [CallController]'s KDoc.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class CallControllerTest {

    private fun newController(
        ws: FakeWsClient,
        peer: FakeSpeechmuxPeer,
        scope: CoroutineScope,
    ) = CallControllerImpl(
        wsClient = ws,
        peerFactory = { peer },
        scope = scope,
        allowTakeover = true,
    )

    private data class ActiveCall(
        val controller: CallControllerImpl,
        val ws: FakeWsClient,
        val peer: FakeSpeechmuxPeer,
        val connection: FakeCallConnection,
    )

    private suspend fun TestScope.startActiveCall(): ActiveCall {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.ExistingConversation("S1"), conn)
        advanceUntilIdle()
        val bind = ws.sent.filterIsInstance<CallBindCommand>().single()
        ws.respondNext(
            TypedResponse(bind.id, success = true, data = CallBindResponseData("S1", "wss://m"), error = null),
        )
        advanceUntilIdle()
        ws.emit(CallReadyEvent("S1"))
        advanceUntilIdle()
        assertEquals(CallState.Active("S1"), cc.state.value)
        return ActiveCall(cc, ws, peer, conn)
    }

    // happy paths

    @Test
    fun `existing-conversation call drives Idle to Active in order`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.ExistingConversation("S1"), conn)
        advanceUntilIdle()

        // Bind request was issued.
        val bindCmd = ws.sent.single { it is CallBindCommand } as CallBindCommand
        assertEquals("S1", bindCmd.conversationId)
        assertEquals(false, bindCmd.force ?: false)

        ws.respondNext(
            TypedResponse(
                id = bindCmd.id,
                success = true,
                data = CallBindResponseData(conversationId = "S1", webrtcSignalUrl = "wss://m"),
                error = null,
            ),
        )
        advanceUntilIdle()

        // Peer was asked to connect with the URL from the bind response.
        assertEquals(listOf("wss://m" to "S1"), peer.connectCalls)
        // Now emit call_ready and verify Active.
        ws.emit(CallReadyEvent(conversationId = "S1"))
        advanceUntilIdle()

        assertTrue(cc.state.value is CallState.Active)
        assertEquals("S1", (cc.state.value as CallState.Active).conversationId)
        assertTrue(conn.transitions.contains("active"))
    }

    @Test
    fun `new-conversation-in-workspace opens conversation before binding`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.NewConversationInWorkspace("/work/repo"), conn)
        advanceUntilIdle()

        val openCmd = ws.sent.first() as OpenConversationCommand
        assertEquals("/work/repo", openCmd.workspacePath)

        ws.respondNext(
            TypedResponse(openCmd.id, success = true, data = OpenConversationResponseData("S2"), error = null),
        )
        advanceUntilIdle()

        val bindCmd = ws.sent.last { it is CallBindCommand } as CallBindCommand
        assertEquals("S2", bindCmd.conversationId)

        ws.respondNext(
            TypedResponse(bindCmd.id, success = true, data = CallBindResponseData("S2", "wss://m"), error = null),
        )
        advanceUntilIdle()

        ws.emit(CallReadyEvent(conversationId = "S2"))
        advanceUntilIdle()

        assertEquals(CallState.Active("S2"), cc.state.value)
    }

    // bind failures

    @Test
    fun `an occupied direct call retries only after handset confirmation`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.ExistingConversation("S1"), conn)
        advanceUntilIdle()

        val first = ws.sent.last { it is CallBindCommand } as CallBindCommand
        assertEquals(false, first.force ?: false)
        ws.respondNext(
            TypedResponse<CallBindResponseData>(first.id, success = false, data = null, error = CallBindErrorCodes.OWNED),
        )
        runCurrent()
        assertEquals(CallState.Binding("S1", awaitingTakeover = true), cc.state.value)
        assertEquals(listOf(first), ws.sent)
        cc.confirmTakeover()
        advanceUntilIdle()

        val retry = ws.sent.last { it is CallBindCommand } as CallBindCommand
        assertEquals(true, retry.force)
        ws.respondNext(
            TypedResponse(retry.id, success = true, data = CallBindResponseData("S1", "wss://m"), error = null),
        )
        advanceUntilIdle()

        ws.emit(CallReadyEvent("S1"))
        advanceUntilIdle()
        assertTrue(cc.state.value is CallState.Active)
    }

    @Test
    fun `leaving takeover unanswered never moves the call`() = runTest {
        val ws = FakeWsClient()
        val cc = newController(ws, FakeSpeechmuxPeer(), TestScope(StandardTestDispatcher(testScheduler)))
        cc.startOutgoing(ConversationTarget.WorkQueue, FakeCallConnection())
        runCurrent()
        val first = ws.sent.single()
        ws.respondNext(TypedResponse<CallBindResponseData>(first.id, false, null, CallBindErrorCodes.OWNED))
        advanceUntilIdle()
        assertEquals(CallState.Ended(null, CallEndReason.IN_USE), cc.state.value)
        cc.confirmTakeover()
        runCurrent()
        assertEquals(listOf(first), ws.sent)
    }

    @Test
    fun `explicit queue takeover retries the same target and releases the successful bind`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        cc.startOutgoing(ConversationTarget.WorkQueue, FakeCallConnection())
        advanceUntilIdle()
        val first = ws.sent.single() as CallBindCommand
        ws.respondNext(TypedResponse<CallBindResponseData>(first.id, false, null, CallBindErrorCodes.OWNED))
        runCurrent()
        cc.confirmTakeover()
        advanceUntilIdle()
        val retry = ws.sent.last() as CallBindCommand
        assertEquals(true, retry.queue)
        assertEquals(null, retry.conversationId)
        assertEquals(true, retry.force)
        ws.respondNext(TypedResponse(retry.id, true, CallBindResponseData("manager", "wss://test"), null))
        advanceUntilIdle()
        val connected = ws.sent.filterIsInstance<CallConnectedCommand>().single()
        assertEquals("manager", connected.conversationId)
        assertEquals(retry.id, connected.bindId)
        cc.endCurrentCall()
        advanceUntilIdle()
        val end = ws.sent.last() as CallEndCommand
        assertEquals("manager", end.conversationId)
        assertEquals(retry.id, end.bindId)
    }

    @Test
    fun `conversation_not_found bind failure ends with CONVERSATION_GONE without force retry or call_end`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.ExistingConversation("S1"), conn)
        advanceUntilIdle()
        val first = ws.sent.last { it is CallBindCommand } as CallBindCommand
        ws.respondNext(
            TypedResponse<CallBindResponseData>(first.id, success = false, data = null, error = CallBindErrorCodes.CONVERSATION_NOT_FOUND),
        )
        advanceUntilIdle()

        val ended = cc.state.value
        assertTrue(ended is CallState.Ended)
        assertEquals(CallEndReason.CONVERSATION_GONE, (ended as CallState.Ended).reason)
        assertEquals("S1", ended.conversationId)
        assertTrue(conn.transitions.any { it.startsWith("disconnectWithError:") })
        // Definitive failure: exactly one bind, no force retry, nothing to tell the server.
        assertEquals(1, ws.sent.count { it is CallBindCommand })
        assertTrue(ws.sent.none { it is CallEndCommand })
        assertFalse(peer.disconnected)
    }

    @Test
    fun `generic bind failure ends with BIND_FAILED and disconnectWithError`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.ExistingConversation("S1"), conn)
        advanceUntilIdle()
        val first = ws.sent.last { it is CallBindCommand } as CallBindCommand
        ws.respondNext(
            TypedResponse<CallBindResponseData>(first.id, success = false, data = null, error = CallBindErrorCodes.INTERNAL),
        )
        advanceUntilIdle()

        val ended = cc.state.value
        assertTrue(ended is CallState.Ended)
        assertEquals(CallEndReason.BIND_FAILED, (ended as CallState.Ended).reason)
        assertTrue(conn.transitions.any { it.startsWith("disconnectWithError:") })
    }

    @Test
    fun `a conversation that cannot bind voice fails without falling back to a new conversation`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.ExistingConversation("text-conversation"), conn)
        advanceUntilIdle()
        val bind = ws.sent.filterIsInstance<CallBindCommand>().single()
        ws.respondNext(TypedResponse<CallBindResponseData>(bind.id, false, null, CallBindErrorCodes.UNSUPPORTED_CONVERSATION))
        advanceUntilIdle()

        assertEquals(CallState.Ended("text-conversation", CallEndReason.BIND_FAILED), cc.state.value)
        assertTrue(ws.sent.none { it is OpenConversationCommand || it is CallEndCommand })
        assertTrue(peer.connectCalls.isEmpty())
    }

    @Test
    fun `an outdated workspace shortcut cannot open a new conversation when the default no longer supports calls`() = runTest {
        val ws = FakeWsClient()
        val cc = CallControllerImpl(ws, { FakeSpeechmuxPeer() }, TestScope(StandardTestDispatcher(testScheduler)), canStartNewCall = { false })

        cc.startOutgoing(ConversationTarget.NewConversationInWorkspace("/work/repo"), FakeCallConnection())
        advanceUntilIdle()

        assertEquals(CallState.Ended(null, CallEndReason.BIND_FAILED), cc.state.value)
        assertTrue(ws.sent.none { it is OpenConversationCommand })
    }

    @Test
    fun `open_conversation failure ends with BIND_FAILED and null conversationId`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.NewConversationInWorkspace("/p"), conn)
        advanceUntilIdle()
        val open = ws.sent.first() as OpenConversationCommand
        ws.respondNext(
            TypedResponse<OpenConversationResponseData>(open.id, success = false, data = null, error = "open_conversation_failed"),
        )
        advanceUntilIdle()

        val ended = cc.state.value as CallState.Ended
        assertEquals(null, ended.conversationId)
        assertEquals(CallEndReason.BIND_FAILED, ended.reason)
        // No call_bind ever issued.
        assertTrue(ws.sent.none { it is CallBindCommand })
    }

    // in-call failures

    @Test
    fun `peer connect failure ends with PEER_FAILED and best-effort call_end`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer().apply { connectFailure = PeerConnectionFailed("ice timeout") }
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.ExistingConversation("S1"), conn)
        advanceUntilIdle()
        val bind = ws.sent.last { it is CallBindCommand } as CallBindCommand
        ws.respondNext(
            TypedResponse(bind.id, success = true, data = CallBindResponseData("S1", "wss://m"), error = null),
        )
        advanceUntilIdle()

        val ended = cc.state.value as CallState.Ended
        assertEquals(CallEndReason.PEER_FAILED, ended.reason)
        assertEquals("S1", ended.conversationId)
        assertTrue(conn.transitions.any { it.startsWith("disconnectWithError:") })
        assertTrue(ws.sent.any { it is CallEndCommand })
    }

    @Test
    fun `server call_ended while Active triggers disconnectAsRemoteEnded and peer disconnect`() = runTest {
        val (cc, ws, peer, conn) = startActiveCall()

        ws.emit(CallEndedEvent("S1", reason = CallEndReasonWire.SERVER_ENDED))
        advanceUntilIdle()

        val ended = cc.state.value as CallState.Ended
        assertEquals(CallEndReason.SERVER_ENDED, ended.reason)
        assertTrue(peer.disconnected)
        assertTrue(conn.transitions.any { it.startsWith("disconnectAsRemoteEnded:") })
    }

    @Test
    fun `peer state transitions to Failed during Active triggers PEER_FAILED`() = runTest {
        val (cc, ws, peer) = startActiveCall()

        // Now the peer fails mid-call.
        peer.state.value = PeerState.Failed("ice disconnected")
        advanceUntilIdle()

        val ended = cc.state.value as CallState.Ended
        assertEquals(CallEndReason.PEER_FAILED, ended.reason)
        assertTrue(ws.sent.any { it is CallEndCommand })
    }

    @Test
    fun `endCurrentCall sends CallEnd best-effort and ends with USER_HANGUP`() = runTest {
        val (cc, ws, peer, conn) = startActiveCall()

        cc.endCurrentCall()
        advanceUntilIdle()

        val ended = cc.state.value as CallState.Ended
        assertEquals(CallEndReason.USER_HANGUP, ended.reason)
        assertTrue(peer.disconnected)
        assertTrue(ws.sent.any { it is CallEndCommand })
        // Critical: the Telecom connection must be torn down on user hangup so
        // the system leaves MODE_IN_COMMUNICATION and releases the mic. Without
        // this, other apps see the mic as "already in use."
        assertTrue(
            conn.transitions.contains("disconnectAsLocalHangup"),
            "expected disconnectAsLocalHangup; got transitions=${conn.transitions}",
        )
    }

    // event filtering

    @Test
    fun `events for a different conversationId are ignored while Active`() = runTest {
        val (cc, ws, peer) = startActiveCall()

        // call_ended for a stranger conversation — must be ignored.
        ws.emit(CallEndedEvent("OTHER", reason = CallEndReasonWire.SERVER_ENDED))
        advanceUntilIdle()

        assertTrue(cc.state.value is CallState.Active)
        assertFalse(peer.disconnected)
    }

    @Test
    fun `call_bind_failed_owned retry that also fails ends with BIND_FAILED`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.ExistingConversation("S1"), conn)
        advanceUntilIdle()
        val first = ws.sent.last { it is CallBindCommand } as CallBindCommand
        ws.respondNext(
            TypedResponse<CallBindResponseData>(first.id, success = false, data = null, error = CallBindErrorCodes.OWNED),
        )
        runCurrent()
        cc.confirmTakeover()
        advanceUntilIdle()
        val retry = ws.sent.last { it is CallBindCommand } as CallBindCommand
        assertEquals(true, retry.force)
        ws.respondNext(
            TypedResponse<CallBindResponseData>(retry.id, success = false, data = null, error = CallBindErrorCodes.OWNED),
        )
        advanceUntilIdle()

        // No third bind — the retry is single-shot.
        assertEquals(2, ws.sent.count { it is CallBindCommand })
        val ended = cc.state.value as CallState.Ended
        assertEquals(CallEndReason.BIND_FAILED, ended.reason)
        assertEquals("S1", ended.conversationId)
        assertTrue(conn.transitions.any { it.startsWith("disconnectWithError:") })
    }

    @Test
    fun `server call_ended maps wire user_hangup to USER_HANGUP`() = runTest {
        assertWireReasonMaps(CallEndReasonWire.USER_HANGUP, CallEndReason.USER_HANGUP)
    }

    @Test
    fun `server call_ended maps wire displaced to DISPLACED`() = runTest {
        assertWireReasonMaps(CallEndReasonWire.DISPLACED, CallEndReason.DISPLACED)
    }

    private suspend fun TestScope.assertWireReasonMaps(wire: CallEndReasonWire, expected: CallEndReason) {
        val (cc, ws) = startActiveCall()
        ws.emit(CallEndedEvent("S1", reason = wire))
        advanceUntilIdle()

        val ended = cc.state.value as CallState.Ended
        assertEquals(expected, ended.reason)
    }

    @Test
    fun `setAudioRoute forwards to the active connection`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher(testScheduler)))
        val conn = FakeCallConnection()

        // Before any call: setAudioRoute is a no-op (no connection bound).
        cc.setAudioRoute(AudioRoute.SPEAKER)
        assertTrue(conn.routeRequests.isEmpty())

        cc.startOutgoing(ConversationTarget.ExistingConversation("S1"), conn)
        advanceUntilIdle()

        cc.setAudioRoute(AudioRoute.SPEAKER)
        cc.setAudioRoute(AudioRoute.EARPIECE)
        assertEquals(listOf(AudioRoute.SPEAKER, AudioRoute.EARPIECE), conn.routeRequests)
    }

    @Test
    fun `onAudioStateChanged updates audioRoute snapshot`() {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val cc = newController(ws, peer, TestScope(StandardTestDispatcher()))

        assertEquals(null, cc.audioRoute.value)
        val snap = AudioRouteSnapshot(
            isMuted = false,
            route = AudioRoute.SPEAKER,
            supportedRoutes = setOf(AudioRoute.EARPIECE, AudioRoute.SPEAKER),
        )
        cc.onAudioStateChanged(snap)
        assertEquals(snap, cc.audioRoute.value)
    }

    @Test
    fun `state starts at Idle`() {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val scope = TestScope(StandardTestDispatcher())
        val cc = newController(ws, peer, scope)
        assertEquals(CallState.Idle, cc.state.value)
    }

    @Test
    fun `NewConversationInWorkspace notifies onConversationOpened when open_conversation succeeds`() = runTest {
        val ws = FakeWsClient()
        val peer = FakeSpeechmuxPeer()
        val opened = mutableListOf<Pair<String, String>>()
        val cc = CallControllerImpl(
            wsClient = ws,
            peerFactory = { peer },
            scope = TestScope(StandardTestDispatcher(testScheduler)),
            onConversationOpened = { conversationId, workspacePath, _ -> opened.add(conversationId to workspacePath) },
        )
        val conn = FakeCallConnection()

        cc.startOutgoing(ConversationTarget.NewConversationInWorkspace("/work/repo"), conn)
        advanceUntilIdle()

        val openCmd = ws.sent.filterIsInstance<OpenConversationCommand>().single()
        ws.respondNext(
            TypedResponse(
                openCmd.id,
                success = true,
                data = OpenConversationResponseData(conversationId = "new-conversation", workspacePath = "/work/repo"),
                error = null,
            ),
        )
        advanceUntilIdle()

        assertEquals(listOf("new-conversation" to "/work/repo"), opened)
    }
}
