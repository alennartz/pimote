package com.pimote.android.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * Wire-format tests for the hand-written Kotlin DTOs in [Protocol]. Validates
 * encoding for commands, decoding for responses, and the polymorphic event
 * dispatcher keyed off the `type` discriminator.
 */
class ProtocolJsonTest {

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        classDiscriminator = "_classDiscriminatorUnusedHere"
    }

    // Commands → JSON

    @Test
    fun `OpenSessionCommand encodes type and required workspacePath`() {
        val cmd = OpenSessionCommand(id = "cmd-1", workspacePath = "/work/repo")
        val tree = json.encodeToJsonElement(OpenSessionCommand.serializer(), cmd).jsonObject
        assertEquals("open_session", tree["type"]!!.jsonPrimitive.content)
        assertEquals("cmd-1", tree["id"]!!.jsonPrimitive.content)
        assertEquals("/work/repo", tree["workspacePath"]!!.jsonPrimitive.content)
    }

    @Test
    fun `OpenSessionCommand encodes optional provider and modelId`() {
        val cmd = OpenSessionCommand(
            id = "cmd-2",
            workspacePath = "/work/repo",
            provider = "anthropic",
            modelId = "claude-sonnet-4-6",
        )
        val encoded = json.encodeToString(OpenSessionCommand.serializer(), cmd)
        val decoded = json.decodeFromString(OpenSessionCommand.serializer(), encoded)
        assertEquals(cmd, decoded)
        val tree = json.encodeToJsonElement(OpenSessionCommand.serializer(), cmd).jsonObject
        assertEquals("anthropic", tree["provider"]!!.jsonPrimitive.content)
        assertEquals("claude-sonnet-4-6", tree["modelId"]!!.jsonPrimitive.content)
    }

    @Test
    fun `SwitchHarnessCommand round-trips with optional fields`() {
        val cmd = SwitchHarnessCommand(
            id = "sw-1",
            sessionId = "conv-1",
            harnessId = "claude",
            provider = "anthropic",
            modelId = "claude-opus-4-6",
            compactionPrompt = "Keep test results",
        )
        val encoded = json.encodeToString(SwitchHarnessCommand.serializer(), cmd)
        val decoded = json.decodeFromString(SwitchHarnessCommand.serializer(), encoded)
        assertEquals(cmd, decoded)
        val tree = json.encodeToJsonElement(SwitchHarnessCommand.serializer(), cmd).jsonObject
        assertEquals("switch_harness", tree["type"]!!.jsonPrimitive.content)
        assertEquals("conv-1", tree["sessionId"]!!.jsonPrimitive.content)
        assertEquals("claude", tree["harnessId"]!!.jsonPrimitive.content)
        assertEquals("Keep test results", tree["compactionPrompt"]!!.jsonPrimitive.content)
    }

    @Test
    fun `HandoffCommand round-trips with optional fields`() {
        val cmd = HandoffCommand(
            id = "ho-1",
            sessionId = "conv-1",
            prompt = "Implement the REST endpoint",
            harnessId = "pi",
            provider = "anthropic",
            modelId = "claude-sonnet-4-6",
            workspacePath = "/work/api",
            fromEntryId = "entry-9",
            openInComposer = true,
        )
        val encoded = json.encodeToString(HandoffCommand.serializer(), cmd)
        val decoded = json.decodeFromString(HandoffCommand.serializer(), encoded)
        assertEquals(cmd, decoded)
        val tree = json.encodeToJsonElement(HandoffCommand.serializer(), cmd).jsonObject
        assertEquals("handoff", tree["type"]!!.jsonPrimitive.content)
        assertEquals("Implement the REST endpoint", tree["prompt"]!!.jsonPrimitive.content)
        assertEquals(true, tree["openInComposer"]!!.jsonPrimitive.content.toBoolean())
    }

    @Test
    fun `ListSessionsCommand encodes includeArchived when set`() {
        val cmd = ListSessionsCommand(id = "x", workspacePath = "/p", includeArchived = false)
        val tree = json.encodeToJsonElement(ListSessionsCommand.serializer(), cmd).jsonObject
        assertEquals("list_sessions", tree["type"]!!.jsonPrimitive.content)
        assertEquals(false, tree["includeArchived"]!!.jsonPrimitive.content.toBoolean())
    }

    @Test
    fun `CallBindCommand encodes force flag`() {
        val cmd = CallBindCommand(id = "id1", sessionId = "s1", force = true)
        val tree = json.encodeToJsonElement(CallBindCommand.serializer(), cmd).jsonObject
        assertEquals("call_bind", tree["type"]!!.jsonPrimitive.content)
        assertEquals("s1", tree["sessionId"]!!.jsonPrimitive.content)
        assertEquals(true, tree["force"]!!.jsonPrimitive.content.toBoolean())
    }

    @Test
    fun `CallEndCommand encodes the type discriminator`() {
        val cmd = CallEndCommand(id = "id1", sessionId = "s1")
        val tree = json.encodeToJsonElement(CallEndCommand.serializer(), cmd).jsonObject
        assertEquals("call_end", tree["type"]!!.jsonPrimitive.content)
    }

    // Response payloads

    @Test
    fun `PimoteResponse decodes success with data slot`() {
        val raw = """{"id":"a","success":true,"data":{"sessionId":"S","webrtcSignalUrl":"wss://x"}}"""
        val resp = json.decodeFromString(PimoteResponse.serializer(), raw)
        assertEquals("a", resp.id)
        assertTrue(resp.success)
        assertNotNull(resp.data)
        val data = json.decodeFromJsonElement(CallBindResponseData.serializer(), resp.data!!)
        assertEquals("S", data.sessionId)
        assertEquals("wss://x", data.webrtcSignalUrl)
    }

    @Test
    fun `PimoteResponse decodes failure with error code`() {
        val raw = """{"id":"a","success":false,"error":"call_bind_failed_owned"}"""
        val resp = json.decodeFromString(PimoteResponse.serializer(), raw)
        assertEquals(false, resp.success)
        assertEquals(CallBindErrorCodes.OWNED, resp.error)
    }

    @Test
    fun `OpenSessionResponseData decodes minimal payload`() {
        val raw = """{"sessionId":"S1"}"""
        val data = json.decodeFromString(OpenSessionResponseData.serializer(), raw)
        assertEquals("S1", data.sessionId)
    }

    // Polymorphic events

    @Test
    fun `decodes session_opened event by discriminator`() {
        val raw = """{"type":"session_opened","sessionId":"S","workspace":{"path":"/p","name":"p"}}"""
        val ev = json.decodeFromString(PimoteEventSerializer, raw)
        assertTrue(ev is SessionOpenedEvent)
        ev as SessionOpenedEvent
        assertEquals("S", ev.sessionId)
        assertEquals("/p", ev.workspace.path)
        assertEquals("p", ev.workspace.name)
        assertEquals(null, ev.features)
    }

    @Test
    fun `decodes call_ready event`() {
        val raw = """{"type":"call_ready","sessionId":"S"}"""
        val ev = json.decodeFromString(PimoteEventSerializer, raw)
        assertTrue(ev is CallReadyEvent)
        assertEquals("S", (ev as CallReadyEvent).sessionId)
    }

    @Test
    fun `decodes call_ended with reason enum`() {
        val raw = """{"type":"call_ended","sessionId":"S","reason":"user_hangup"}"""
        val ev = json.decodeFromString(PimoteEventSerializer, raw)
        assertTrue(ev is CallEndedEvent)
        assertEquals(CallEndReasonWire.USER_HANGUP, (ev as CallEndedEvent).reason)
    }

    @Test
    fun `decodes call_ended with displaced reason`() {
        val raw = """{"type":"call_ended","sessionId":"S","reason":"displaced"}"""
        val ev = json.decodeFromString(PimoteEventSerializer, raw) as CallEndedEvent
        assertEquals(CallEndReasonWire.DISPLACED, ev.reason)
    }

    @Test
    fun `decodes call_status with all four statuses`() {
        listOf("binding", "ringing", "connected", "ended").forEach { s ->
            val raw = """{"type":"call_status","sessionId":"S","status":"$s"}"""
            val ev = json.decodeFromString(PimoteEventSerializer, raw)
            assertTrue(ev is CallStatusEvent)
        }
    }

    @Test
    fun `decodes session_replaced with old and new ids`() {
        val raw = """{"type":"session_replaced","oldSessionId":"O","newSessionId":"N",
                      "workspace":{"path":"/p","name":"p"}}"""
        val ev = json.decodeFromString(PimoteEventSerializer, raw)
        assertTrue(ev is SessionReplacedEvent)
        ev as SessionReplacedEvent
        assertEquals("O", ev.oldSessionId)
        assertEquals("N", ev.newSessionId)
    }

    @Test
    fun `decodes session_closed with each reason and with reason omitted`() {
        // Each named reason round-trips into the typed enum.
        listOf("archived" to SessionClosedReasonWire.ARCHIVED,
               "killed" to SessionClosedReasonWire.KILLED,
               "replaced" to SessionClosedReasonWire.REPLACED).forEach { (wire, parsed) ->
            val raw = """{"type":"session_closed","sessionId":"S","reason":"$wire"}"""
            val ev = json.decodeFromString(PimoteEventSerializer, raw)
            assertTrue(ev is SessionClosedEvent)
            ev as SessionClosedEvent
            assertEquals("S", ev.sessionId)
            assertEquals(parsed, ev.reason)
        }
        // Reason is optional for older closes.
        val noReason = json.decodeFromString(
            PimoteEventSerializer,
            """{"type":"session_closed","sessionId":"S"}""",
        )
        assertTrue(noReason is SessionClosedEvent)
        assertEquals(null, (noReason as SessionClosedEvent).reason)
    }

    @Test
    fun `decodes session_renamed and session_archived and session_deleted`() {
        val a = json.decodeFromString(
            PimoteEventSerializer,
            """{"type":"session_renamed","sessionId":"S","workspacePath":"/p","name":"hi"}""",
        )
        assertTrue(a is SessionRenamedEvent)

        val b = json.decodeFromString(
            PimoteEventSerializer,
            """{"type":"session_archived","sessionId":"S","workspacePath":"/p","archived":true}""",
        )
        assertTrue(b is SessionArchivedEvent)
        assertEquals(true, (b as SessionArchivedEvent).archived)

        val c = json.decodeFromString(
            PimoteEventSerializer,
            """{"type":"session_deleted","sessionId":"S","workspacePath":"/p"}""",
        )
        assertTrue(c is SessionDeletedEvent)
    }

    @Test
    fun `decodes call_bind_response event`() {
        val raw = """{"type":"call_bind_response","id":"i","sessionId":"S","webrtcSignalUrl":"wss://x"}"""
        val ev = json.decodeFromString(PimoteEventSerializer, raw)
        assertTrue(ev is CallBindResponseEvent)
        ev as CallBindResponseEvent
        assertEquals("wss://x", ev.webrtcSignalUrl)
    }

    @Test
    fun `unknown event type throws stackless UnknownPimoteEventTypeException`() {
        val raw = """{"type":"not_a_real_event","x":1}"""
        val ex = assertThrows(UnknownPimoteEventTypeException::class.java) {
            json.decodeFromString(PimoteEventSerializer, raw)
        }
        assertEquals("not_a_real_event", ex.eventType)
        assertEquals(0, ex.stackTrace.size)
        assertEquals(null, PimoteEventSerializer.serializerForType("not_a_real_event"))
        assertEquals(null, PimoteEventSerializer.serializerForType(null))
        assertNotNull(PimoteEventSerializer.serializerForType("call_ready"))
    }

    @Test
    fun `missing type discriminator throws`() {
        val raw = """{"sessionId":"S"}"""
        assertThrows(IllegalArgumentException::class.java) {
            json.decodeFromString(PimoteEventSerializer, raw)
        }
    }

    @Test
    fun `CallBindErrorCodes constants match wire strings`() {
        // These literal strings are part of the protocol surface — pin them.
        assertEquals("call_bind_failed_session_not_found", CallBindErrorCodes.SESSION_NOT_FOUND)
        assertEquals("call_bind_failed_unsupported_session", CallBindErrorCodes.UNSUPPORTED_SESSION)
        assertEquals("call_bind_failed_owned", CallBindErrorCodes.OWNED)
        assertEquals("call_bind_failed_internal", CallBindErrorCodes.INTERNAL)
    }

    // Current wire fixtures (drift tripwires)

    @Test
    fun `ListWorkspacesCommand encodes window params`() {
        val cmd = ListWorkspacesCommand(id = "x", offset = 200, limit = 200)
        val tree = json.encodeToJsonElement(ListWorkspacesCommand.serializer(), cmd).jsonObject
        assertEquals("list_workspaces", tree["type"]!!.jsonPrimitive.content)
        assertEquals(200, tree["offset"]!!.jsonPrimitive.content.toInt())
        assertEquals(200, tree["limit"]!!.jsonPrimitive.content.toInt())
    }

    @Test
    fun `list_workspaces response envelope decodes with paging and epoch fields`() {
        val raw = """{"workspaces":[{"path":"/p/a","name":"a","nature":"code","shortcutCount":1,
            "favorite":true,"archived":false,"tags":["t"],"missing":false,"activeSessionCount":2,
            "externalProcessCount":0,"lastActivity":123}],"roots":["/srv/code"],"managerRoot":"/srv/m",
            "total":41,"orderToken":"tok","more":true,"epoch":12}""".replace("\n", " ")
        val data = json.decodeFromString(ListWorkspacesResponseData.serializer(), raw)
        assertEquals(1, data.workspaces.size)
        assertEquals(true, data.more)
        assertEquals(12L, data.epoch)
        assertEquals("/p/a", data.workspaces[0].path)
        assertEquals(false, data.workspaces[0].archived)
    }

    @Test
    fun `list_sessions preserves known and unknown feature lists`() {
        val raw = """{"sessions":[
            {"id":"old","created":"","modified":"","messageCount":0},
            {"id":"text","created":"","modified":"","messageCount":0,"features":[]},
            {"id":"voice","created":"","modified":"","messageCount":0,"features":["voice"]}]}"""
        val sessions = json.decodeFromString(ListSessionsResponseData.serializer(), raw).sessions
        assertEquals(listOf(null, emptyList<String>(), listOf("voice")), sessions.map { it.features })
        assertEquals(listOf(null, null, null), sessions.map { it.handedOffFrom })
    }

    @Test
    fun `SessionInfo decodes optional handedOffFrom origin`() {
        val raw = """{"sessions":[
            {"id":"s2","created":"2026-01-01T00:00:00Z","modified":"2026-01-01T00:00:00Z","messageCount":2,
             "handedOffFrom":{"sessionId":"s1","entryId":"e4","title":"Initial design"}},
            {"id":"s3","created":"2026-01-01T00:00:00Z","modified":"2026-01-01T00:00:00Z","messageCount":1,
             "handedOffFrom":{"sessionId":"s2"}}]}""".replace("\n", " ")
        val sessions = json.decodeFromString(ListSessionsResponseData.serializer(), raw).sessions
        assertEquals(HandoffOrigin(sessionId = "s1", entryId = "e4", title = "Initial design"), sessions[0].handedOffFrom)
        assertEquals(HandoffOrigin(sessionId = "s2", entryId = null, title = null), sessions[1].handedOffFrom)
    }

    @Test
    fun `WorkspaceInfo decodes an archived row`() {
        val raw = """{"path":"/p/a","name":"a","archived":true,"activeSessionCount":0,"externalProcessCount":0}"""
        val row = json.decodeFromString(WorkspaceInfo.serializer(), raw)
        assertEquals(true, row.archived)
    }

    @Test
    fun `decodes workspaces_changed delta`() {
        val raw = """{"type":"workspaces_changed","changed":[{"path":"/p/new","name":"new",
            "activeSessionCount":0,"externalProcessCount":0}],"removedPaths":["/p/gone"],"epoch":34}""".replace("\n", " ")
        val ev = json.decodeFromString(PimoteEventSerializer, raw)
        assertTrue(ev is WorkspacesChangedEvent)
        ev as WorkspacesChangedEvent
        assertEquals("/p/new", ev.changed.single().path)
        assertEquals(listOf("/p/gone"), ev.removedPaths)
        assertEquals(34L, ev.epoch)
    }

    @Test
    fun `decodes session_state_changed with display metadata`() {
        val raw = """{"type":"session_state_changed","sessionId":"S","workspacePath":"/p",
            "liveStatus":"idle","connectedClientId":null,"workspaceActiveSessionCount":1,
            "workspaceActiveStatus":"idle","gitBranch":"main","sessionName":"Named",
            "firstMessage":"hi","messageCount":9,"harnessId":"fixture","harnessLabel":"Fixture","features":[]}""".replace("\n", " ")
        val ev = json.decodeFromString(PimoteEventSerializer, raw)
        assertTrue(ev is SessionStateChangedEvent)
        ev as SessionStateChangedEvent
        assertEquals("Named", ev.sessionName)
        assertEquals("hi", ev.firstMessage)
        assertEquals(9, ev.messageCount)
        assertEquals("fixture", ev.harnessId)
        assertEquals("Fixture", ev.harnessLabel)
        assertEquals(emptyList<String>(), ev.features)
    }

    @Test
    fun `decodes session_state_changed with blank name and omitted optional fields`() {
        val raw = """{"type":"session_state_changed","sessionId":"S","workspacePath":"/p",
            "liveStatus":null,"connectedClientId":null,"workspaceActiveSessionCount":0,
            "workspaceActiveStatus":null,"sessionName":""}""".replace("\n", " ")
        val ev = json.decodeFromString(PimoteEventSerializer, raw) as SessionStateChangedEvent
        assertEquals("", ev.sessionName)
        assertEquals(null, ev.firstMessage)
        assertEquals(null, ev.messageCount)
        assertEquals(null, ev.liveStatus)
        assertEquals(0, ev.workspaceActiveSessionCount)
    }

    @Test
    fun `decodes user_sessions_changed with order, selection, and ignored fields`() {
        val raw = """{"type":"user_sessions_changed",
            "sessions":[{"sessionId":"s1","workspacePath":"/work/a"},{"sessionId":"s2","workspacePath":"/srv/m"}],
            "views":[{"sessionId":"c1","rootSessionId":"s1","path":["worker"],"workspacePath":"/work/a"}],
            "order":["s2","s1"],
            "selectedSessionId":"s2",
            "orderVersion":4,
            "selectedThemeId":"pimote/dark",
            "fresh":false}""".replace("\n", " ")
        val ev = json.decodeFromString(PimoteEventSerializer, raw) as UserSessionsChangedEvent
        assertEquals(listOf(UserSessionRef("s1", "/work/a"), UserSessionRef("s2", "/srv/m")), ev.sessions)
        assertEquals(listOf("s2", "s1"), ev.order)
        assertEquals("s2", ev.selectedSessionId)
    }

    @Test
    fun `decodes server_capabilities event`() {
        val raw = """{"type":"server_capabilities","voice":true,"apps":true,"tagSnippets":[]}"""
        val ev = json.decodeFromString(PimoteEventSerializer, raw) as ServerCapabilitiesEvent
        assertTrue(ev.voice)
        assertEquals(null, ev.harnesses)
    }

    @Test
    fun `decodes the harness catalog with the default capability list`() {
        val raw = """{"type":"server_capabilities","voice":true,
            "harnesses":[{"id":"voice-harness","label":"Voice harness","default":true,"features":["voice"]},
            {"id":"text-harness","label":"Text harness","features":["cancel"]}]}"""
        val ev = json.decodeFromString(PimoteEventSerializer, raw) as ServerCapabilitiesEvent
        assertEquals(listOf("voice"), ev.harnesses?.single { it.default == true }?.features)
        assertEquals(null, ev.harnesses?.first()?.icon)
        assertEquals(null, ev.harnesses?.first()?.models)
    }

    @Test
    fun `decodes harness descriptors with icon and models`() {
        val raw = """{"type":"server_capabilities","voice":true,
            "harnesses":[
              {"id":"pi","label":"Pi","icon":"pi","default":true,"features":["voice"],
               "models":[{"provider":"anthropic","id":"claude-sonnet-4-6","name":"Claude Sonnet 4.6"}]},
              {"id":"claude","label":"Claude Agent","icon":"<svg/>","features":["manualCompaction"],
               "models":[{"provider":"anthropic","id":"claude-opus-4-6","name":"Claude Opus 4.6"}]}
            ]}""".replace("\n", " ")
        val ev = json.decodeFromString(PimoteEventSerializer, raw) as ServerCapabilitiesEvent
        val harnesses = ev.harnesses!!
        assertEquals(2, harnesses.size)
        assertEquals("pi", harnesses[0].icon)
        assertEquals(
            listOf(HarnessModelInfo(provider = "anthropic", id = "claude-sonnet-4-6", name = "Claude Sonnet 4.6")),
            harnesses[0].models,
        )
        assertEquals("<svg/>", harnesses[1].icon)
        assertEquals(
            listOf(HarnessModelInfo(provider = "anthropic", id = "claude-opus-4-6", name = "Claude Opus 4.6")),
            harnesses[1].models,
        )
    }

    @Test
    fun `ListUsersCommand and ListUsersResponseData round-trip`() {
        val cmd = ListUsersCommand(id = "u1")
        val tree = json.encodeToJsonElement(ListUsersCommand.serializer(), cmd).jsonObject
        assertEquals("list_users", tree["type"]!!.jsonPrimitive.content)

        val resp = json.decodeFromString(
            ListUsersResponseData.serializer(),
            """{"users":[{"name":"alice","sessionCount":2},{"name":"default","sessionCount":1}]}""",
        )
        assertEquals(listOf(UserSummary("alice", 2), UserSummary("default", 1)), resp.users)
    }

    @Test
    fun `list_workspaces decodes agent, favorite, lastActivity, and managerRoot`() {
        val raw = """{"workspaces":[{"path":"/srv/p","name":"coach","nature":"agent",
            "agent":{"name":"Coach","description":"Helps"},"favorite":true,"archived":false,
            "missing":false,"lastActivity":1700000000000,"activeSessionCount":1,"externalProcessCount":0}],
            "roots":["/srv"],"managerRoot":"/srv/manager","total":1,"orderToken":"tok-9","more":false,"epoch":3}"""
            .replace("\n", " ")
        val data = json.decodeFromString(ListWorkspacesResponseData.serializer(), raw)
        assertEquals("/srv/manager", data.managerRoot)
        assertEquals("tok-9", data.orderToken)
        val workspace = data.workspaces.single()
        assertEquals("agent", workspace.nature)
        assertEquals("Coach", workspace.agent?.name)
        assertEquals("Helps", workspace.agent?.description)
        assertTrue(workspace.favorite)
        assertEquals(1700000000000L, workspace.lastActivity)
    }
}
