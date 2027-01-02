package com.pimote.wear

import com.pimote.android.net.WsTransport
import com.pimote.android.net.WsTransport.Event
import com.pimote.android.theme.UiTheme
import com.pimote.android.theme.fallback
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ConversationTest {
    @Test fun `a slow or outdated theme never blocks the queue or replaces a newer selection`() = runTest {
        val server = Server()
        val seen = mutableListOf<UiTheme>()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex", onTheme = { seen.add(it) })
        val row = remote.rotation().first()
        val dark = fallback(dark = true)
        val light = fallback(dark = false)
        server.respondTheme(dark)
        testScheduler.runCurrent()
        assertEquals(listOf(dark), seen)

        val profile = """{"type":"user_conversations_changed","selectedThemeId":"${light.id}"}"""
        server.push(profile)
        testScheduler.runCurrent()
        server.push(profile)
        server.push("""{"type":"user_conversations_changed","selectedThemeId":null}""")
        server.push("""{"type":"theme_catalog_changed","revision":3}""")
        server.respondTheme(light)
        testScheduler.runCurrent()
        assertEquals(listOf(dark), seen)
        server.respondTheme(null)
        testScheduler.runCurrent()
        assertEquals(listOf(dark), seen)

        server.push("""{"type":"user_conversations_changed","selectedThemeId":null}""")
        testScheduler.runCurrent()
        assertEquals(3, server.themeReads)
        server.push("""{"type":"theme_catalog_changed","revision":4}""")
        testScheduler.runCurrent()
        server.respondTheme(light)
        assertEquals("Where?", remote.open(row).text)
        testScheduler.runCurrent()
        assertEquals(listOf(dark, light), seen)
    }

    @Test fun `manual Park uses the shared rotation and never responds to a pending question`() = runTest {
        val server = Server()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val item = remote.open(remote.rotation().first())
        remote.submit(item, Action.Park)
        val command = server.writes.single()
        assertEquals("rotation_action", command.getString("type"))
        val park = command.getJSONObject("action")
        assertEquals("park", park.getString("op"))
        assertEquals("s", park.getString("conversationId"))
        assertEquals("manual", park.getJSONObject("park").getString("kind"))
    }

    @Test fun `a pending question overrides tool history and is answered as a vote`() = runTest {
        val server = Server()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val rows = remote.rotation()
        assertEquals(listOf("s", "finished"), rows.map { it.id })
        val item = remote.open(rows.first())
        assertEquals("Where?", item.text)
        assertEquals(listOf("North", "South"), item.options)
        remote.submit(item, Action.Choose(1))
        val answer = server.writes.single()
        assertEquals("extension_ui_response", answer.getString("type"))
        assertEquals("ask", answer.getString("requestId"))
        assertEquals(1, answer.getJSONObject("vote").getInt("optionIndex"))
    }

    @Test fun `windowed conversation reads the assistant not the tool result and archives only that revision`() = runTest {
        val server = Server()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val item = remote.open(remote.rotation().last())
        assertEquals("Implemented", item.text)
        assertTrue(item.deferred)
        assertEquals("Implemented the feature", remote.read(item, previous = false))
        remote.submit(item, Action.Archive)
        val archive = server.writes.single().getJSONObject("action")
        assertEquals("conversation", archive.getString("scope"))
        assertEquals("b", archive.getString("revision"))
        assertEquals("fresh", archive.getString("token"))
    }

    @Test fun `the watch skips Team boards and allows replies but not archive for durable Agents`() = runTest {
        val server = Server().apply { durable = true }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val rows = remote.rotation()
        assertFalse(rows.any { it.id == "board" })
        val item = remote.open(rows.last())
        assertTrue(item.canReply)
        assertFalse(item.canArchive)
    }

    @Test fun `an idle Blocked conversation can be archived from the queue without answering it`() = runTest {
        val server = Server().apply { phase = "blocked" }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val decision = Decision("finished", "b")
        val queue = startQueue(backgroundScope, remote, decision)
        val blocked = queue.state.first { it.page is Page.Queue }.page as Page.Queue
        assertFalse(requireNotNull(blocked.item).done)
        queue.act(decision, Action.Archive)
        queue.state.first { (it.page as? Page.Queue)?.item?.key?.conversationId == "s" }
        val archive = server.writes.single().getJSONObject("action")
        assertEquals("archive", archive.getString("op"))
        assertEquals("finished", archive.getString("conversationId"))
        assertEquals("conversation", archive.getString("scope"))
        assertEquals("b", archive.getString("revision"))
    }

    @Test fun `conversation details follow the attached workspace and live usage without reopening`() = runTest {
        val server = Server()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val row = remote.rotation().last()
        val item = remote.open(row)
        assertEquals("Pimote", item.details.primary)
        assertEquals("wear-os", item.details.gitBranch)
        assertEquals(2.34, item.details.costUsd)
        assertEquals(42.5, item.details.contextPercent)
        assertEquals(200000, item.details.contextWindow)
        assertEquals(listOf(2.0, 5.0, 10.0, 15.0), item.details.costBands)
        server.push("""{"type":"conversation_meta_updated","conversationId":"finished","meta":{"gitBranch":"main","lifetimeCostUsd":3.21,"contextUsage":null}}""")
        withTimeout(1_000) { remote.changes.first() }
        val updated = remote.open(row)
        assertEquals("main", updated.details.gitBranch)
        assertEquals(3.21, updated.details.costUsd)
        assertNull(updated.details.contextPercent)
        assertEquals(1, server.connections)
    }

    @Test fun `an inline chart and attached image are included in the reply`() = runTest {
        val chart = "```chart\n" +
            """{"type":"metrics","title":"Builds","items":[{"label":"OK","value":5}]}""" + "\n```"
        val url = "/i/" + "a".repeat(64)
        val server = Server().apply {
            assistantText = chart
            imageUrl = url
        }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val item = remote.open(remote.rotation().last())
        assertTrue(item.text.startsWith(chart))
        val image = parseMessage(item.text, WatchPalette(fallback(dark = true))).filterIsInstance<ReadingBlock.Picture>().single()
        assertEquals(url, image.source)
    }

    @Test fun `a rotation change while dictating prevents the reply from becoming a steer`() = runTest {
        val server = Server()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val item = remote.open(remote.rotation().last())
        server.revision = "new"
        val failure = runCatching { remote.submit(item, Action.Reply("Long answer")) }.exceptionOrNull()
        assertTrue(failure is StaleDecision)
        assertTrue(server.writes.isEmpty())
    }

    @Test fun `unsupported dialogs never fall back to an ordinary reply`() = runTest {
        val server = Server().apply { method = "editor" }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val item = remote.open(remote.rotation().first())
        assertFalse(item.canReply)
        assertTrue(item.options.isEmpty())
        assertFalse(item.canArchive)
    }

    @Test fun `a pending chat does not offer an older assistant response as the current decision`() = runTest {
        val server = Server().apply { pending = true }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val item = remote.open(remote.rotation().last())
        assertFalse(item.canReply)
        assertFalse(item.canArchive)
        assertNotEquals("Implemented", item.text)
    }

    @Test fun `reply targets the displayed conversation and custom answers are votes, never prompts`() = runTest {
        val server = Server()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val rows = remote.rotation()
        remote.submit(remote.open(rows.first()), Action.Reply("East"))
        remote.submit(remote.open(rows.last()), Action.Reply("Keep going"))
        assertEquals("East", server.writes.first().getJSONObject("vote").getString("customAnswer"))
        assertEquals("prompt", server.writes.last().getString("type"))
        assertEquals("finished", server.writes.last().getString("conversationId"))
        assertEquals("Keep going", server.writes.last().getString("message"))
        assertEquals(2, server.writes.size)
    }

    @Test fun `a detached conversation and a replacement both invalidate the watch even without rotation events`() = runTest {
        val server = Server()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        remote.open(remote.rotation().first())
        server.push("""{"type":"user_conversations_changed","conversations":[]}""")
        withTimeout(1_000) { remote.changes.first() }
        server.push("""{"type":"conversation_replaced","oldConversationId":"s","newConversationId":"replacement"}""")
        withTimeout(1_000) { remote.changes.first() }
    }

    @Test fun `interrupted user turns cannot show an earlier answer and tool-only Done can be archived`() = runTest {
        val server = Server().apply { newer = true }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val interrupted = remote.open(remote.rotation().last())
        assertNotEquals("Implemented", interrupted.text)
        assertFalse(interrupted.canReply)
        server.newer = false
        server.assistantText = ""
        server.revision = "tools only"
        val done = remote.open(remote.rotation().last())
        assertTrue(done.canArchive)
    }

    @Test fun `changing sibling task token does not reconnect or replace this decision`() = runTest {
        val server = Server()
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val row = remote.rotation().last()
        val before = remote.open(row)
        assertEquals(before, remote.open(row.copy(taskToken = "updated")))
        assertEquals(1, server.connections)
    }

    private fun snapshot(vararg pending: String, version: Long = 100) =
        """{"type":"notification_state","user":"alex","version":$version,"pending":[${pending.joinToString()}]}"""

    private val question = """{"conversationId":"s","notificationId":1,"reason":"interaction","itemId":"ask"}"""
    private val second = """{"conversationId":"finished","notificationId":2,"reason":"interaction","itemId":"other"}"""
    private val completion = """{"conversationId":"finished","notificationId":3,"reason":"idle"}"""

    @Test fun `a watch handoff opens and answers the second question instead of the resumed row`() = runTest {
        val server = Server().apply {
            secondQuestion = true
            notifications = snapshot(question, second, completion)
        }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val alert = ConversationAlert("account", "finished", "interaction", 2)
        val queue = startQueue(backgroundScope, remote, Decision("s", "a", "ask"), alert)
        val page = queue.state.first { it.page is Page.Queue }.page as Page.Queue
        val item = requireNotNull(page.item)
        assertEquals(Decision("finished", "b", "other"), item.key)
        assertNull(item.readableId)
        assertTrue(server.writes.isEmpty())
        queue.act(item.key, Action.Choose(1))
        queue.state.first { (it.page as? Page.Queue)?.item?.key?.conversationId == "s" }
        val (answer, ack) = server.writes
        assertEquals("extension_ui_response", answer.getString("type"))
        assertEquals("finished", answer.getString("conversationId"))
        assertEquals("other", answer.getString("requestId"))
        assertEquals("acknowledge_notification", ack.getString("type"))
        assertEquals(3L, ack.getLong("notificationId"))
    }

    @Test fun `resolved, unsupported and ineligible alerts never open the first row or offer a prompt`() = runTest {
        for (alert in listOf(
            ConversationAlert("account", "finished", "interaction", 2),
            ConversationAlert("account", "s", "interaction", 1),
            ConversationAlert("account", "skip", "idle", 3),
            ConversationAlert("account", "finished", "idle", 4),
        )) {
            val server = Server().apply {
                notifications = snapshot(question, second, completion)
                method = "editor"
            }
            val remote = conversations(backgroundScope, server, "https://example.org", "alex")
            val queue = startQueue(backgroundScope, remote, alert = alert)
            val page = queue.state.first { it.page !is Page.Loading }.page
            assertTrue(page is Page.Unavailable)
            assertTrue(server.writes.isEmpty())
        }
    }

    @Test fun `resolution while viewing an alert stops the watch instead of rotating to another decision`() = runTest {
        val server = Server().apply { notifications = snapshot(question) }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val queue = startQueue(backgroundScope, remote, alert = ConversationAlert("account", "s", "interaction", 1))
        val page = queue.state.first { it.page is Page.Queue }.page as Page.Queue
        server.push(snapshot(version = 101))
        server.push(snapshot(question, version = 99))
        queue.state.first { it.page is Page.Unavailable }
        queue.act(requireNotNull(page.item).key, Action.Choose(0))
        assertTrue(server.writes.isEmpty())
    }

    @Test fun `only a deliberate read of the full reply acknowledges its exact completion`() = runTest {
        val server = Server().apply { notifications = snapshot(completion) }
        val remote = conversations(backgroundScope, server, "https://example.org", "alex")
        val queue = startQueue(backgroundScope, remote, alert = ConversationAlert("account", "finished", "idle", 3))
        val preview = queue.state.first { it.page is Page.Queue }.page as Page.Queue
        val item = requireNotNull(preview.item)
        assertNull(item.readableId)
        queue.act(item.key, Action.Expand)
        queue.state.first { (it.page as? Page.Queue)?.item?.readableId == 3L }
        queue.act(item.key, Action.MarkRead(4))
        assertTrue(server.writes.isEmpty())
        queue.act(item.key, Action.MarkRead(3))
        queue.state.first { (it.page as? Page.Queue)?.item?.alert == null }
        val ack = server.writes.single()
        assertEquals("acknowledge_notification", ack.getString("type"))
        assertEquals("finished", ack.getString("conversationId"))
        assertEquals(3L, ack.getLong("notificationId"))
    }

    @Test fun `successful response only clears the completion shown before sending and rejection clears nothing`() = runTest {
        for (accepted in listOf(true, false)) {
            val server = Server().apply {
                notifications = snapshot(completion)
                afterPrompt = snapshot(completion.replace(":3", ":4"), version = 101)
                acceptPrompt = accepted
            }
            val remote = conversations(backgroundScope, server, "https://example.org", "alex")
            val item = remote.open(remote.rotation().last())
            val outcome = runCatching { remote.submit(item, Action.Reply("Keep going")) }
            assertEquals(accepted, outcome.isSuccess)
            assertEquals(if (accepted) 2 else 1, server.writes.size)
            if (accepted) assertEquals(3L, server.writes.last().getLong("notificationId"))
        }
    }

    private class Server : WsTransport {
        var themeReads = 0
        lateinit var respondTheme: (UiTheme?) -> Unit
        var notifications: String? = null
        var secondQuestion = false
        var afterPrompt: String? = null
        var acceptPrompt = true
        var assistantText = "Implemented"
        var imageUrl: String? = null
        var newer = false
        var connections = 0
        lateinit var push: (String) -> Unit
        var method = "select"
        var pending = false
        val writes = mutableListOf<JSONObject>()
        var revision = "b"
        var phase = "done"
        var durable = false
        override fun open(url: String): WsTransport.Connection = object : WsTransport.Connection {
            val frames = Channel<Event>(Channel.UNLIMITED).apply { trySend(Event.Open) }
            init { connections++; push = ::emit; notifications?.let(::emit) }
            override val events = frames.receiveAsFlow()
            override fun close(code: Int, reason: String?) { frames.close() }
            private fun emit(frame: String) { frames.trySend(Event.TextMessage(frame)) }
            override fun send(text: String): Boolean {
                val command = JSONObject(text)
                val data = when (command.getString("type")) {
                    "get_ui_theme" -> {
                        themeReads++
                        respondTheme = { theme ->
                            emit("""{"id":"${command.getString("id")}","success":${theme != null},"data":${theme?.toJson()}}""")
                        }
                        return true
                    }
                    "get_rotation" -> JSONObject("""{"rows":[
                        {"conversationId":"skip","phase":"blocked","park":{"kind":"manual"}},
                        {"conversationId":"busy","phase":"active"},{"conversationId":"new","phase":"new"},
                        {"conversationId":"leaving","phase":"done"},
                        {"conversationId":"preview","phase":"done","archived":true},
                        {"conversationId":"board","phase":"blocked","workspacePath":"team:board","teamName":"Platform","durable":true,"revision":"board"},
                        {"conversationId":"s","workspacePath":"/a/work","revision":"a","phase":"blocked"},
                        {"conversationId":"finished","workspacePath":"/a/repo","revision":"$revision","phase":"$phase","durable":$durable,"task":{"name":"Watch","token":"fresh"}}
                    ],"tasks":[{"path":"/a/repo","primary":"/a/Pimote"}],"costBands":[2,5,10,15],"archives":[{"conversationIds":["leaving"]}]}""")
                    "open_conversation" -> {
                        val conversation = command.getString("conversationId")
                        val window = command.getJSONObject("transcript").getJSONObject("initial")
                        assertEquals(1, window.getInt("count"))
                        assertEquals("assistant", window.getJSONObject("anchor").getString("role"))
                        val content = JSONArray().put(JSONObject().put("type", "text").put("text", assistantText))
                        imageUrl?.let {
                            content.put(JSONObject().put("type", "image").put("image", JSONObject().put("url", it)))
                        }
                        emit("""{"type":"transcript_sync","conversationId":"$conversation","leafId":"tail","state":{"conversationName":"Feature"},"chat":{"pending":${if (pending) "[{}]" else "[]"}},"window":{"anchorId":"msg","hasNewer":$newer,"entries":[
                            {"id":"msg","message":{"role":"assistant","deferred":true,"content":$content}},
                            {"id":"tail","message":{"role":"toolResult","content":[{"type":"text","text":"tool"}]}}
                        ]}}""")
                        if (conversation == "s") emit("""{"type":"event_batch","events":[{"type":"extension_ui_request","conversationId":"s","requestId":"ask","method":"$method","question":{"voteCount":0},"title":"Where?","options":["North","South"],"allowCustomAnswer":true}]}""")
                        if (conversation == "finished" && secondQuestion) {
                            emit("""{"type":"extension_ui_request","conversationId":"finished","requestId":"other","method":"select","title":"When?","options":["Now","Later"]}""")
                        }
                        JSONObject().put("conversationId", conversation).put("meta", JSONObject("""{
                            "gitBranch":"wear-os","lifetimeCostUsd":2.34,"contextUsage":{"percent":42.5,"contextWindow":200000}
                        }"""))
                    }
                    "get_transcript_window" -> {
                        val anchor = command.getJSONObject("query").getJSONObject("anchor")
                        JSONObject().put("anchorId", if (anchor.has("entryId")) "old-user" else "new-user")
                    }
                    "get_entry_content" -> JSONObject("""{"entries":[{"id":"msg","message":{"role":"assistant","content":[{"type":"text","text":"Implemented the feature"}]}}]}""")
                    else -> { writes.add(command); null }
                }
                val prompt = command.getString("type") == "prompt"
                if (prompt) afterPrompt?.let(::emit)
                emit(JSONObject().put("id", command.getString("id")).put("success", !prompt || acceptPrompt).put("data", data).toString())
                return true
            }
        }
    }
}
