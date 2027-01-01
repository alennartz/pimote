package com.pimote.android.voice

import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory

class SpeechmuxPeerTest {
    @Test
    fun `ICE success alone cannot start speech and a peer failure terminates audio`() = runBlocking {
        val observer = slot<PeerConnection.Observer>()
        val factory = mockk<PeerConnectionFactory>(relaxed = true)
        every { factory.createPeerConnection(any<PeerConnection.RTCConfiguration>(), capture(observer)) } returns mockk<PeerConnection>(relaxed = true)
        val http = mockk<OkHttpClient>()
        every { http.newWebSocket(any(), any()) } answers {
            val socket = mockk<WebSocket>(relaxed = true)
            secondArg<WebSocketListener>().onOpen(socket, mockk())
            socket
        }
        val peer = SpeechmuxPeerImpl(factory, mockk(relaxed = true), http)
        try {
            withTimeout(15_000) {
                val connecting = async { peer.connect("wss://example.test/signal", "manager") }
                peer.state.first { it == PeerState.Negotiating }
                observer.captured.onIceConnectionChange(PeerConnection.IceConnectionState.CONNECTED)
                observer.captured.onIceConnectionChange(PeerConnection.IceConnectionState.COMPLETED)
                assertEquals(PeerState.Negotiating, peer.state.value)
                assertFalse(connecting.isCompleted)
                observer.captured.onConnectionChange(PeerConnection.PeerConnectionState.CONNECTED)
                connecting.await()
                assertEquals(PeerState.Connected, peer.state.value)
                observer.captured.onConnectionChange(PeerConnection.PeerConnectionState.FAILED)
                assertTrue(peer.state.value is PeerState.Failed)
            }
        } finally {
            peer.disconnect()
        }
    }
}
