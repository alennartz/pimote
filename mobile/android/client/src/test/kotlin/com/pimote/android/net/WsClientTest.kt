package com.pimote.android.net

import com.pimote.android.protocol.CallBindCommand
import com.pimote.android.protocol.CallBindResponseData
import com.pimote.android.protocol.CallConnectedCommand
import com.pimote.android.protocol.CallReadyEvent
import com.pimote.android.protocol.PimoteEvent
import com.pimote.android.protocol.UserConversationsChangedEvent
import com.pimote.android.theme.UiTheme
import com.pimote.android.theme.fallback
import com.pimote.android.theme.uiThemes
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.random.Random

/**
 * Behavioral tests for [WsClientImpl]. The implementation is exercised
 * through the [WsTransport] and [NetworkAvailabilityMonitor] test seams so
 * the test runs as pure JVM \u2014 no OkHttp, no `ConnectivityManager`.
 *
 * The brainstorm explicitly named "wait 16 s after coming back into wifi
 * range" as the failure mode the network-aware reset is designed to prevent;
 * those behaviors are pinned here.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class WsClientTest {

    /** Hand-rolled in-memory WsTransport. Each open() returns a controllable connection. */
    private class FakeWsTransport : WsTransport {
        val opens = mutableListOf<String>()
        val connections = ArrayDeque<FakeConnection>()
        /** Pre-seed connections so each `open()` consumes one in order. */
        fun nextConnection(): FakeConnection {
            val c = FakeConnection()
            connections.addLast(c)
            return c
        }
        override fun open(url: String): WsTransport.Connection {
            opens.add(url)
            return connections.removeFirst()
        }
    }

    private class FakeConnection : WsTransport.Connection {
        val sent = mutableListOf<String>()
        var closed = false
        private val flow = MutableSharedFlow<WsTransport.Event>(extraBufferCapacity = 32)
        override val events = flow.asSharedFlow()
        override fun send(text: String): Boolean {
            if (closed) return false
            sent.add(text); return true
        }
        override fun close(code: Int, reason: String?) {
            closed = true
        }
        suspend fun emit(ev: WsTransport.Event) = flow.emit(ev)
    }

    private class FakeNetworkMonitor : NetworkAvailabilityMonitor {
        private val flow = MutableSharedFlow<Boolean>(replay = 1, extraBufferCapacity = 8)
        override val available = flow
        suspend fun emit(v: Boolean) = flow.emit(v)
    }

    private fun fixedIds(vararg ids: String): () -> String {
        val q = ArrayDeque(ids.toList()); return { q.removeFirst() }
    }

    @Test
    fun `request correlates response by id`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope, random = Random(0), idGenerator = fixedIds("R1"))

        client.connect("https://pimote.example.com")
        advanceUntilIdle()
        conn.emit(WsTransport.Event.Open)
        advanceUntilIdle()

        val deferred = scope.async {
            client.request(
                CallBindCommand(id = "R1", conversationId = "S"),
                CallBindResponseData.serializer(),
            )
        }
        advanceUntilIdle()

        // The command went out on the wire with id=R1.
        assertEquals(Json.parseToJsonElement("""{"type":"call_bind","id":"R1","conversationId":"S"}"""),
            Json.parseToJsonElement(conn.sent.single()))

        // Server responds.
        conn.emit(
            WsTransport.Event.TextMessage(
                """{"id":"R1","success":true,"data":{"conversationId":"S","webrtcSignalUrl":"wss://x"}}""",
            ),
        )
        advanceUntilIdle()

        val resp = deferred.await()
        assertEquals(true, resp.success)
        assertEquals("S", resp.data?.conversationId)
    }

    @Test
    fun `binding the work queue omits conversationId and returns the Manager and signaling endpoint`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val client = WsClientImpl(transport, FakeNetworkMonitor().apply { emit(true) }, backgroundScope)
        client.connect("https://example.org", "alice")
        runCurrent()
        conn.emit(WsTransport.Event.Open)
        runCurrent()
        val opening = async {
            client.request(CallBindCommand("bind", queue = true), CallBindResponseData.serializer())
        }
        runCurrent()
        assertEquals(Json.parseToJsonElement("""{"type":"call_bind","id":"bind","queue":true}"""),
            Json.parseToJsonElement(conn.sent.single()))
        conn.emit(WsTransport.Event.TextMessage("""{"id":"bind","success":true,"data":{"conversationId":"manager","webrtcSignalUrl":"wss://test"}}"""))
        assertEquals(CallBindResponseData("manager", "wss://test"), opening.await().data)
        val confirmation = async { client.request(CallConnectedCommand("rtc", "manager", "bind"), Unit.serializer()) }
        runCurrent()
        assertEquals(Json.parseToJsonElement("""{"type":"call_connected","id":"rtc","conversationId":"manager","bindId":"bind"}"""),
            Json.parseToJsonElement(conn.sent.last()))
        conn.emit(WsTransport.Event.TextMessage("""{"id":"rtc","success":true}"""))
        assertTrue(confirmation.await().success)
    }

    @Test
    fun `themes follow saved selection and catalog changes without resetting on failed refresh`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val client = WsClientImpl(transport, FakeNetworkMonitor().apply { emit(true) }, backgroundScope)
        val seen = mutableListOf<UiTheme>()
        backgroundScope.launch { client.uiThemes().collect { seen.add(it) } }
        client.connect("https://example.org", "alice")
        runCurrent()
        suspend fun receive(json: String) {
            conn.emit(WsTransport.Event.TextMessage(json))
            runCurrent()
        }
        suspend fun respond(data: String) {
            val command = Json.parseToJsonElement(conn.sent.removeAt(0)).jsonObject
            assertEquals("get_ui_theme", command["type"]?.jsonPrimitive?.content)
            receive("""{"id":${command["id"]},"success":true,"data":$data}""")
        }
        conn.emit(WsTransport.Event.Open)
        runCurrent()
        respond(fallback(false).toJson().toString())
        val profile = """{"type":"user_conversations_changed","conversations":[],"selectedThemeId":"alice/sky"}"""
        receive(profile)
        respond("""{"id":"alice/sky","colorScheme":"dark","ui":{"background":"#aabbcc88","foreground":"#ffffffff","primary":"#405060ff"}}""")
        assertEquals(0x88aabbcc.toInt(), seen.last().color("background"))
        receive(profile)
        assertTrue(conn.sent.isEmpty())
        receive("""{"type":"theme_catalog_changed","revision":2}""")
        respond("{}")
        assertEquals("alice/sky", seen.last().id)
        receive("""{"type":"theme_catalog_changed","revision":3}""")
        respond(fallback(true).toJson().toString())
        assertEquals(listOf("pimote/light", "alice/sky", "pimote/dark"), seen.map { it.id })
        client.disconnect()
    }

    @Test
    fun `request times out`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope, idGenerator = fixedIds("T1"))
        client.connect("https://pimote.example.com")
        conn.emit(WsTransport.Event.Open)
        advanceUntilIdle()

        val def = scope.async {
            runCatching {
                client.request(
                    CallBindCommand(id = "T1", conversationId = "S"),
                    CallBindResponseData.serializer(),
                    timeoutMillis = 100,
                )
            }
        }
        advanceTimeBy(150)
        advanceUntilIdle()
        val r = def.await()
        assertTrue(r.isFailure)
        assertTrue(r.exceptionOrNull() is WsRequestTimeout)
    }

    @Test
    fun `in-flight request fails with WsConnectionLost on socket drop`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        transport.nextConnection() // for the auto-reconnect
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope, idGenerator = fixedIds("C1"))
        client.connect("https://pimote.example.com")
        conn.emit(WsTransport.Event.Open)
        advanceUntilIdle()

        val def = scope.async {
            runCatching {
                client.request(
                    CallBindCommand(id = "C1", conversationId = "S"),
                    CallBindResponseData.serializer(),
                )
            }
        }
        advanceUntilIdle()

        conn.emit(WsTransport.Event.Closed(1006, "drop"))
        advanceUntilIdle()
        val r = def.await()
        assertTrue(r.isFailure)
        assertTrue(r.exceptionOrNull() is WsConnectionLost)
    }

    @Test
    fun `events flow surfaces server events`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope)
        client.connect("https://pimote.example.com")
        conn.emit(WsTransport.Event.Open)
        advanceUntilIdle()

        val collected = mutableListOf<PimoteEvent>()
        val job = scope.launch { client.events.collect { collected.add(it) } }
        advanceUntilIdle()

        conn.emit(WsTransport.Event.TextMessage("""{"type":"call_ready","conversationId":"S"}"""))
        advanceUntilIdle()

        assertTrue(collected.any { it is CallReadyEvent && it.conversationId == "S" })
        job.cancel()
    }

    @Test
    fun `transcript, conversation chat, subagent, and presentation frames do not surface as events`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope)
        client.connect("https://pimote.example.com")
        conn.emit(WsTransport.Event.Open)
        advanceUntilIdle()

        val collected = mutableListOf<PimoteEvent>()
        val job = scope.launch { client.events.collect { collected.add(it) } }
        advanceUntilIdle()

        listOf(
            """{"type":"presentation_update","conversationId":"S","toolCallId":"call-1","presentation":{"kind":"subagent"}}""",
            """{"type":"presentation_update","conversationId":"S","toolCallId":"call-1","ops":[{"op":"append","path":["body"],"text":"x"}]}""",
            """{"type":"subagent_snapshot","conversationId":"S","sequence":3,"ready":true,"rootCwd":"/w","nodes":[{"path":["worker"],"held":true}]}""",
            """{"type":"subagent_event","conversationId":"S","cursor":9,"sequence":4,"kind":"node_updated","node":{"path":["worker"],"held":false}}""",
            """{"type":"subagent_event","conversationId":"S","cursor":10,"sequence":5,"kind":"runtime_replaced","path":["worker"],"incarnation":"i2","oldConversationId":"a","newConversationId":"b"}""",
            """{"type":"subagent_event","conversationId":"S","cursor":11,"sequence":6,"kind":"ready"}""",
            """{"type":"full_resync","conversationId":"S","chat":{"participants":["alice"],"pending":[]},"messages":[{"role":"user","username":"alice","submissionId":"post-1"},{"role":"custom","presentations":[{"kind":"subagent"}]}]}""",
            """{"type":"conversation_chat","conversationId":"S","cursor":12,"chat":{"participants":["alice","bob"],"pending":[]}}""",
            """{"type":"full_resync_data_chunk","conversationId":"S","snapshotId":"ss","field":"chat","offset":0,"data":"{}","final":true}""",
            """{"type":"message_end","conversationId":"S","cursor":12,"message":{"content":[{"type":"tool_call","presentation":{"kind":"subagent"}}]}}""",
        ).forEach { conn.emit(WsTransport.Event.TextMessage(it)) }
        conn.emit(WsTransport.Event.TextMessage("""{"type":"call_ready","conversationId":"S"}"""))
        advanceUntilIdle()

        assertEquals(listOf<PimoteEvent>(CallReadyEvent(conversationId = "S")), collected)
        job.cancel()
    }

    @Test
    fun `unexpected close transitions to Reconnecting with attempt counter`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        transport.nextConnection() // next attempt
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope, random = Random(0))
        client.connect("https://pimote.example.com")
        conn.emit(WsTransport.Event.Open)
        advanceUntilIdle()
        assertEquals(WsState.Connected, client.state.value)

        conn.emit(WsTransport.Event.Closed(1006, "drop"))
        advanceUntilIdle()

        val s = client.state.value
        assertTrue(s is WsState.Reconnecting, "state was $s")
        s as WsState.Reconnecting
        assertEquals(1, s.attempt)
        assertTrue(s.nextDelayMs >= 0)
    }

    @Test
    fun `surfaces Failed after repeated consecutive failures and recovers to Connected`() = runTest {
        val transport = FakeWsTransport()
        val c1 = transport.nextConnection()
        val c2 = transport.nextConnection()
        val c3 = transport.nextConnection()
        val c4 = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope, random = Random(0))
        client.connect("https://pimote.example.com")
        advanceUntilIdle()

        // First two failures stay in Reconnecting (transient drops shouldn't alarm).
        c1.emit(WsTransport.Event.Failed("dns-1"))
        advanceUntilIdle()
        assertTrue(client.state.value is WsState.Reconnecting, "after 1 failure: ${client.state.value}")

        c2.emit(WsTransport.Event.Failed("dns-2"))
        advanceUntilIdle()
        assertTrue(client.state.value is WsState.Reconnecting, "after 2 failures: ${client.state.value}")

        // Third consecutive failure surfaces Failed (with the latest reason).
        c3.emit(WsTransport.Event.Failed("dns-3"))
        advanceUntilIdle()
        val failed = client.state.value
        assertTrue(failed is WsState.Failed, "after 3 failures: $failed")
        failed as WsState.Failed
        assertEquals("dns-3", failed.reason)

        // Not terminal: a subsequent successful open returns to Connected.
        c4.emit(WsTransport.Event.Open)
        advanceUntilIdle()
        assertEquals(WsState.Connected, client.state.value)
    }

    @Test
    fun `network availability resumes immediately resetting backoff`() = runTest {
        val transport = FakeWsTransport()
        val first = transport.nextConnection()
        val second = transport.nextConnection()
        val third = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope, random = Random(0))
        client.connect("https://pimote.example.com")
        first.emit(WsTransport.Event.Open)
        advanceUntilIdle()

        first.emit(WsTransport.Event.Closed(1006, "drop"))
        runCurrent()
        val firstRetry = client.state.value as WsState.Reconnecting
        assertEquals(1, transport.opens.size, "already being online must not skip backoff")
        advanceTimeBy(firstRetry.nextDelayMs)
        runCurrent()

        second.emit(WsTransport.Event.Failed("dns"))
        runCurrent()
        assertEquals(2, (client.state.value as WsState.Reconnecting).attempt)

        net.emit(false)
        runCurrent()
        assertEquals(2, transport.opens.size)
        net.emit(true)
        runCurrent()
        assertEquals(3, transport.opens.size, "network recovery must reconnect without advancing time")

        third.emit(WsTransport.Event.Failed("dns"))
        runCurrent()
        assertEquals(1, (client.state.value as WsState.Reconnecting).attempt)
        client.disconnect()
    }

    @Test
    fun `disconnect stops the reconnect loop`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope)
        client.connect("https://pimote.example.com")
        conn.emit(WsTransport.Event.Open)
        advanceUntilIdle()

        client.disconnect()
        advanceUntilIdle()
        assertEquals(WsState.Disconnected, client.state.value)

        // Even with a long simulated delay no new attempts are scheduled.
        val opensBefore = transport.opens.size
        advanceTimeBy(60_000)
        advanceUntilIdle()
        assertEquals(opensBefore, transport.opens.size)
    }

    @Test
    fun `connect is idempotent for the same origin`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope)
        client.connect("https://pimote.example.com")
        client.connect("https://pimote.example.com")
        client.connect("https://pimote.example.com")
        conn.emit(WsTransport.Event.Open)
        advanceUntilIdle()
        assertEquals(1, transport.opens.size)
    }

    @Test
    fun `connect with a different origin reconfigures`() = runTest {
        val transport = FakeWsTransport()
        val first = transport.nextConnection()
        val second = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope)

        client.connect("https://a.example.com")
        first.emit(WsTransport.Event.Open)
        advanceUntilIdle()
        client.connect("https://b.example.com")
        advanceUntilIdle()

        assertEquals(2, transport.opens.size)
        assertTrue(transport.opens[0].startsWith("https://a.example.com") || transport.opens[0].startsWith("wss://a.example.com") || transport.opens[0].contains("a.example.com"))
        assertTrue(transport.opens[1].contains("b.example.com"))
    }

    @Test
    fun `connection targets the saved user and switches profiles on the same server`() = runTest {
        val transport = FakeWsTransport()
        val first = transport.nextConnection()
        val second = transport.nextConnection()
        val net = FakeNetworkMonitor().apply { emit(true) }
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val client = WsClientImpl(transport, net, scope, clientId = "cid-1")

        client.connect("https://pimote.example.com", user = "  ")
        first.emit(WsTransport.Event.Open)
        advanceUntilIdle()
        assertTrue(transport.opens.first().contains("user=default"))

        client.connect("https://pimote.example.com", user = "alice & bob")
        second.emit(WsTransport.Event.Open)
        advanceUntilIdle()

        assertTrue(first.closed)
        val query = java.net.URI(transport.opens.last()).rawQuery.split("&").associate { field ->
            field.substringBefore('=') to java.net.URLDecoder.decode(field.substringAfter('='), "UTF-8")
        }
        assertEquals("alice & bob", query["user"])
    }

    @Test
    fun `delivers the connect burst profile to conversation consumers`() = runTest {
        val transport = FakeWsTransport()
        val conn = transport.nextConnection()
        val client = WsClientImpl(transport, FakeNetworkMonitor(), backgroundScope)
        val snapshot = async {
            client.events.first { it is UserConversationsChangedEvent } as UserConversationsChangedEvent
        }
        client.connect("https://pimote.example.com", user = "alice")
        runCurrent()
        conn.emit(WsTransport.Event.Open)
        conn.emit(WsTransport.Event.TextMessage(
            """{"type":"user_conversations_changed","conversations":[{"conversationId":"open","workspacePath":"/work"}],"views":[],"order":["open"],"selectedConversationId":"open","orderVersion":0,"fresh":false}""",
        ))

        assertEquals("open", snapshot.await().conversations.single().conversationId)
    }
}
