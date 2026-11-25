package com.pimote.android.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonContentPolymorphicSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

// Android's call and directory subset of shared/src/protocol.ts.

// ---------------------------------------------------------------------------
// Shared data types
// ---------------------------------------------------------------------------

@Serializable
data class PersonaInfo(
    val name: String? = null,
)

@Serializable
data class FolderInfo(
    val path: String,
    val name: String,
    val persona: PersonaInfo? = null,
    val favorite: Boolean = false,
    /** Curation flag; a row flipped to archived leaves the unarchived set the contact list mirrors. */
    val archived: Boolean = false,
    /** Epoch ms of the row's most recent session activity (server-computed). */
    val lastActivity: Long? = null,
    val activeSessionCount: Int = 0,
)

@Serializable
data class UserSessionRef(
    val sessionId: String,
    val folderPath: String,
)

@Serializable
data class UserSummary(
    val name: String,
    val sessionCount: Int,
)

@Serializable
data class SessionInfo(
    val id: String,
    val name: String? = null,
    val created: String,
    val modified: String,
    val messageCount: Int,
    val firstMessage: String? = null,
    val archived: Boolean? = null,
    val liveStatus: String? = null,
    val cwd: String? = null,
)

// ---------------------------------------------------------------------------
// Commands (client → server)
// ---------------------------------------------------------------------------

@Serializable
sealed interface PimoteCommand {
    val id: String
    val type: String
}

@Serializable
@SerialName("list_folders")
data class ListFoldersCommand(
    override val id: String,
    /** Window start into the server's pinned order; null → 0. */
    val offset: Int? = null,
    /** Window size; the server clamps to [1, 200] and defaults to 100. */
    val limit: Int? = null,
    /** Token this window should be served under; null reuses the connection's pin. */
    val orderToken: String? = null,
    /** Explicit refresh: replace this connection's pinned order. */
    val repin: Boolean = false,
    override val type: String = "list_folders",
) : PimoteCommand

@Serializable
@SerialName("list_users")
data class ListUsersCommand(
    override val id: String,
    override val type: String = "list_users",
) : PimoteCommand

@Serializable
@SerialName("list_sessions")
data class ListSessionsCommand(
    override val id: String,
    val folderPath: String,
    val includeArchived: Boolean? = null,
    override val type: String = "list_sessions",
) : PimoteCommand

@Serializable
@SerialName("open_session")
data class OpenSessionCommand(
    override val id: String,
    val folderPath: String,
    override val type: String = "open_session",
) : PimoteCommand

@Serializable
@SerialName("call_bind")
data class CallBindCommand(
    override val id: String,
    val sessionId: String,
    val force: Boolean? = null,
    override val type: String = "call_bind",
) : PimoteCommand

@Serializable
@SerialName("call_end")
data class CallEndCommand(
    override val id: String,
    val sessionId: String,
    override val type: String = "call_end",
) : PimoteCommand

// ---------------------------------------------------------------------------
// Response payloads
// ---------------------------------------------------------------------------

/** Wire envelope for a request/response (matches PimoteResponse<T> on the TS side). */
@Serializable
data class PimoteResponse(
    val id: String,
    val success: Boolean,
    val data: JsonElement? = null,
    val error: String? = null,
)

@Serializable
data class OpenSessionResponseData(
    val sessionId: String,
    val folderPath: String? = null,
    val restoreMode: String? = null,
    val folder: FolderInfo? = null,
)

@Serializable
data class CallBindResponseData(
    val sessionId: String,
    val webrtcSignalUrl: String,
)

@Serializable
data class ListFoldersResponseData(
    val folders: List<FolderInfo>,
    /** Server-canonical manager persona path, separate from scan roots. */
    val managerRoot: String? = null,
    val orderToken: String? = null,
    /** True when more rows exist past this window — keep paging. */
    val more: Boolean = false,
    /** Monotonic epoch the window was served under; baseline for folders_changed deltas. */
    val epoch: Long = 0,
)

@Serializable
data class ListUsersResponseData(val users: List<UserSummary>)

@Serializable
data class ListSessionsResponseData(val sessions: List<SessionInfo>)

/** Reason codes the server returns in [PimoteResponse.error] for a failed call_bind. */
object CallBindErrorCodes {
    const val SESSION_NOT_FOUND = "call_bind_failed_session_not_found"
    const val OWNED = "call_bind_failed_owned"
    const val INTERNAL = "call_bind_failed_internal"
}

// ---------------------------------------------------------------------------
// Events (server → client)
// ---------------------------------------------------------------------------

@Serializable(with = PimoteEventSerializer::class)
sealed interface PimoteEvent {
    val type: String
}

@Serializable
@SerialName("session_opened")
data class SessionOpenedEvent(
    val sessionId: String,
    val folder: FolderInfo,
    override val type: String = "session_opened",
) : PimoteEvent

@Serializable
@SerialName("session_renamed")
data class SessionRenamedEvent(
    val sessionId: String,
    val folderPath: String,
    val name: String,
    override val type: String = "session_renamed",
) : PimoteEvent

@Serializable
@SerialName("session_archived")
data class SessionArchivedEvent(
    val sessionId: String,
    val folderPath: String,
    val archived: Boolean,
    override val type: String = "session_archived",
) : PimoteEvent

/** Reason a session was closed by the server. */
enum class SessionClosedReasonWire {
    @SerialName("archived") ARCHIVED,
    @SerialName("killed") KILLED,
    @SerialName("replaced") REPLACED,
}

@Serializable
@SerialName("session_closed")
data class SessionClosedEvent(
    val sessionId: String,
    val reason: SessionClosedReasonWire? = null,
    override val type: String = "session_closed",
) : PimoteEvent

@Serializable
@SerialName("session_deleted")
data class SessionDeletedEvent(
    val sessionId: String,
    val folderPath: String,
    override val type: String = "session_deleted",
) : PimoteEvent

@Serializable
@SerialName("session_replaced")
data class SessionReplacedEvent(
    val oldSessionId: String,
    val newSessionId: String,
    val folder: FolderInfo,
    override val type: String = "session_replaced",
) : PimoteEvent

@Serializable
@SerialName("session_state_changed")
data class SessionStateChangedEvent(
    val sessionId: String,
    val folderPath: String,
    val liveStatus: String? = null,
    val folderActiveSessionCount: Int? = null,
    /** Display name; empty string explicitly clears a previously shown name. */
    val sessionName: String? = null,
    val firstMessage: String? = null,
    val messageCount: Int? = null,
    override val type: String = "session_state_changed",
) : PimoteEvent

/** Per-user open-session snapshot sent in the connect burst and after every profile mutation. */
@Serializable
@SerialName("user_sessions_changed")
data class UserSessionsChangedEvent(
    val sessions: List<UserSessionRef>,
    val order: List<String> = emptyList(),
    val selectedSessionId: String? = null,
    override val type: String = "user_sessions_changed",
) : PimoteEvent

/** Server capabilities sent in the connect burst. */
@Serializable
@SerialName("server_capabilities")
data class ServerCapabilitiesEvent(
    val voice: Boolean = false,
    override val type: String = "server_capabilities",
) : PimoteEvent

/** Delta over the windowed folder listing, broadcast after any folder
 *  registry/discovery mutation. `epoch` is monotonic and contiguous per
 *  mutation; a gap means a delta was missed and the set needs a refetch. */
@Serializable
@SerialName("folders_changed")
data class FoldersChangedEvent(
    val changed: List<FolderInfo>,
    val removedPaths: List<String>,
    val epoch: Long,
    override val type: String = "folders_changed",
) : PimoteEvent

@Serializable
@SerialName("call_bind_response")
data class CallBindResponseEvent(
    val id: String,
    val sessionId: String,
    val webrtcSignalUrl: String,
    override val type: String = "call_bind_response",
) : PimoteEvent

@Serializable
@SerialName("call_ready")
data class CallReadyEvent(
    val sessionId: String,
    override val type: String = "call_ready",
) : PimoteEvent

enum class CallEndReasonWire {
    @SerialName("user_hangup") USER_HANGUP,
    @SerialName("displaced") DISPLACED,
    @SerialName("server_ended") SERVER_ENDED,
    @SerialName("error") ERROR,
}

@Serializable
@SerialName("call_ended")
data class CallEndedEvent(
    val sessionId: String,
    val reason: CallEndReasonWire,
    override val type: String = "call_ended",
) : PimoteEvent

enum class CallStatusWire {
    @SerialName("binding") BINDING,
    @SerialName("ringing") RINGING,
    @SerialName("connected") CONNECTED,
    @SerialName("ended") ENDED,
}

@Serializable
@SerialName("call_status")
data class CallStatusEvent(
    val sessionId: String,
    val status: CallStatusWire,
    override val type: String = "call_status",
) : PimoteEvent

@Serializable
data class FeedCursor(
    val epoch: String,
    val sequence: Long,
)

@Serializable
data class SubagentPresentationManifest(
    val hiddenToolNames: List<String> = emptyList(),
    val hiddenCustomTypes: List<String> = emptyList(),
)

// Pimote projects subagent content for the web transcript. Android does not
// consume transcript rows, but it decodes these events before deliberately
// discarding them so a wire cut cannot disrupt calls or session control.
@Serializable
@SerialName("subagent_content_start")
data class SubagentContentStartEvent(
    val sessionId: String,
    val cursor: Long,
    val timestamp: String? = null,
    val parentMessageId: String,
    val contentIndex: Int,
    val operationId: String,
    val kind: String,
    val placement: JsonElement? = null,
    val content: JsonElement? = null,
    override val type: String = "subagent_content_start",
) : PimoteEvent

@Serializable
@SerialName("subagent_content_delta")
data class SubagentContentDeltaEvent(
    val sessionId: String,
    val cursor: Long,
    val timestamp: String? = null,
    val parentMessageId: String,
    val contentIndex: Int,
    val operationId: String,
    val kind: String,
    val data: JsonElement? = null,
    override val type: String = "subagent_content_delta",
) : PimoteEvent

@Serializable
@SerialName("subagent_content_end")
data class SubagentContentEndEvent(
    val sessionId: String,
    val cursor: Long,
    val timestamp: String? = null,
    val parentMessageId: String,
    val contentIndex: Int,
    val operationId: String,
    val kind: String,
    val state: String,
    val content: JsonElement? = null,
    override val type: String = "subagent_content_end",
) : PimoteEvent

/** Transcript snapshots are decoded only to discard projected content. */
@Serializable
@SerialName("full_resync")
data class FullResyncEvent(
    val sessionId: String,
    val state: JsonElement? = null,
    val messages: List<JsonElement> = emptyList(),
    val activeSubagentContent: List<JsonElement> = emptyList(),
    val branchEntryIds: List<String>? = null,
    val streamingMessage: JsonElement? = null,
    val runningToolCallIds: List<String> = emptyList(),
    override val type: String = "full_resync",
) : PimoteEvent

@Serializable
@SerialName("subagent_view_snapshot")
data class SubagentViewSnapshotEvent(
    val sessionId: String,
    val childSessionId: String? = null,
    val path: List<String> = emptyList(),
    val incarnation: String? = null,
    val attachmentGeneration: String? = null,
    val viewCursor: Long = 0,
    val state: JsonElement? = null,
    val messages: List<JsonElement> = emptyList(),
    val activeSubagentContent: List<JsonElement> = emptyList(),
    val branchEntryIds: List<String>? = null,
    val streamingMessage: JsonElement? = null,
    val runningToolCallIds: List<String> = emptyList(),
    override val type: String = "subagent_view_snapshot",
) : PimoteEvent

@Serializable
@SerialName("subagent_snapshot")
data class SubagentSnapshotEvent(
    val sessionId: String,
    val cursor: FeedCursor = FeedCursor(epoch = "", sequence = 0),
    val manifest: SubagentPresentationManifest = SubagentPresentationManifest(),
    val nodes: List<JsonElement> = emptyList(),
    val activeOperations: List<JsonElement> = emptyList(),
    override val type: String = "subagent_snapshot",
) : PimoteEvent

@Serializable
@SerialName("subagent_view_event")
data class SubagentViewEvent(
    val sessionId: String,
    val childSessionId: String? = null,
    val path: List<String> = emptyList(),
    val incarnation: String? = null,
    val attachmentGeneration: String? = null,
    val viewCursor: Long = 0,
    val event: JsonElement? = null,
    override val type: String = "subagent_view_event",
) : PimoteEvent

@Serializable
@SerialName("subagent_view_closed")
data class SubagentViewClosedEvent(
    val sessionId: String,
    val path: List<String> = emptyList(),
    val incarnation: String? = null,
    val attachmentGeneration: String? = null,
    val reason: String? = null,
    override val type: String = "subagent_view_closed",
) : PimoteEvent

@Serializable
@SerialName("subagent_event")
data class SubagentTopologyEvent(
    val sessionId: String,
    val cursor: Long = 0,
    val timestamp: String? = null,
    val eventId: String? = null,
    val path: List<String> = emptyList(),
    val kind: String = "",
    val data: JsonElement? = null,
    val relatedPiEvents: List<JsonElement> = emptyList(),
    val providerCursor: FeedCursor? = null,
    override val type: String = "subagent_event",
) : PimoteEvent

/**
 * Thrown when an event arrives whose `type` is not part of the v1 native whose `type` is not part of the v1 native
 * client subset. Callers (e.g. WsClient) are expected to filter the firehose
 * before decoding, or catch this and skip.
 */
class UnknownPimoteEventTypeException(val eventType: String?) :
    IllegalArgumentException("Unknown PimoteEvent type: $eventType")

// ---------------------------------------------------------------------------
// Polymorphic deserializer keyed by `type`
// ---------------------------------------------------------------------------

object PimoteEventSerializer : JsonContentPolymorphicSerializer<PimoteEvent>(PimoteEvent::class) {
    override fun selectDeserializer(element: JsonElement) =
        when (val t = element.jsonObject["type"]?.jsonPrimitive?.content) {
            "session_opened" -> SessionOpenedEvent.serializer()
            "session_renamed" -> SessionRenamedEvent.serializer()
            "session_archived" -> SessionArchivedEvent.serializer()
            "session_closed" -> SessionClosedEvent.serializer()
            "session_deleted" -> SessionDeletedEvent.serializer()
            "session_replaced" -> SessionReplacedEvent.serializer()
            "session_state_changed" -> SessionStateChangedEvent.serializer()
            "user_sessions_changed" -> UserSessionsChangedEvent.serializer()
            "server_capabilities" -> ServerCapabilitiesEvent.serializer()
            "folders_changed" -> FoldersChangedEvent.serializer()
            "call_bind_response" -> CallBindResponseEvent.serializer()
            "call_ready" -> CallReadyEvent.serializer()
            "call_ended" -> CallEndedEvent.serializer()
            "call_status" -> CallStatusEvent.serializer()
            "subagent_content_start" -> SubagentContentStartEvent.serializer()
            "subagent_content_delta" -> SubagentContentDeltaEvent.serializer()
            "subagent_content_end" -> SubagentContentEndEvent.serializer()
            "full_resync" -> FullResyncEvent.serializer()
            "subagent_view_snapshot" -> SubagentViewSnapshotEvent.serializer()
            "subagent_snapshot" -> SubagentSnapshotEvent.serializer()
            "subagent_view_event" -> SubagentViewEvent.serializer()
            "subagent_view_closed" -> SubagentViewClosedEvent.serializer()
            "subagent_event" -> SubagentTopologyEvent.serializer()
            else -> throw UnknownPimoteEventTypeException(t)
        }
}
