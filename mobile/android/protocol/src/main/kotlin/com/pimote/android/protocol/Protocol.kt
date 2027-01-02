package com.pimote.android.protocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonContentPolymorphicSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

// Android's subset of shared/src/protocol.ts.

const val DEFAULT_USER: String = "user"
private const val MAX_USER_NAME_LENGTH = 64

/** Matches shared `resolveUserName`: trim, cap length, blank/null → DEFAULT_USER. */
fun normalizeUserName(raw: String?): String =
    raw?.trim().orEmpty().ifEmpty { DEFAULT_USER }.take(MAX_USER_NAME_LENGTH)

// Shared data types

@Serializable
data class AgentInfo(
    val name: String? = null,
    val description: String? = null,
)

@Serializable
data class WorkspaceInfo(
    val path: String,
    val name: String,
    val nature: String = "code",
    val agent: AgentInfo? = null,
    val favorite: Boolean = false,
    /** Curation flag; a row flipped to archived leaves the unarchived set the contact list mirrors. */
    val archived: Boolean = false,
    /** Epoch ms of the row's most recent conversation activity (server-computed). */
    val lastActivity: Long? = null,
    val activeConversationCount: Int = 0,
)

@Serializable
data class UserConversationRef(
    val conversationId: String,
    val workspacePath: String,
)

@Serializable
data class UserSummary(
    val name: String,
    val conversationCount: Int,
)

@Serializable
data class HarnessModelInfo(
    val provider: String,
    val id: String,
    val name: String,
)

@Serializable
data class HandoffOrigin(
    val conversationId: String,
    val entryId: String? = null,
    val title: String? = null,
)

@Serializable
data class ConversationInfo(
    val id: String,
    val name: String? = null,
    val created: String,
    val modified: String,
    val messageCount: Int,
    val firstMessage: String? = null,
    val archived: Boolean? = null,
    val liveStatus: String? = null,
    val cwd: String? = null,
    val harnessId: String? = null,
    val harnessLabel: String? = null,
    val features: List<String>? = null,
    val handedOffFrom: HandoffOrigin? = null,
)

@Serializable
data class ConversationHarnessDescriptor(
    val id: String,
    val label: String,
    val default: Boolean? = null,
    val features: List<String>? = null,
    val icon: String? = null,
    val models: List<HarnessModelInfo>? = null,
)

// Commands (client → server)

@Serializable
sealed interface PimoteCommand {
    val id: String
    val type: String
}

@Serializable
@SerialName("list_workspaces")
data class ListWorkspacesCommand(
    override val id: String,
    /** Window start into the server's pinned order; null → 0. */
    val offset: Int? = null,
    /** Window size; the server clamps to [1, 200] and defaults to 100. */
    val limit: Int? = null,
    /** Token this window should be served under; null reuses the connection's pin. */
    val orderToken: String? = null,
    /** Explicit refresh: replace this connection's pinned order. */
    val repin: Boolean = false,
    override val type: String = "list_workspaces",
) : PimoteCommand

@Serializable
data class GetUiThemeCommand(
    override val id: String,
    override val type: String = "get_ui_theme",
) : PimoteCommand

@Serializable
data class GetRotationCommand(
    override val id: String,
    override val type: String = "get_rotation",
) : PimoteCommand

@Serializable
data class RotationSnapshot(val rows: List<RotationRow>)

@Serializable
data class RotationRow(
    val conversationId: String,
    val workspacePath: String,
    val phase: String,
    val park: JsonObject? = null,
    val archived: Boolean = false,
)

@Serializable
@SerialName("list_users")
data class ListUsersCommand(
    override val id: String,
    override val type: String = "list_users",
) : PimoteCommand

@Serializable
@SerialName("list_conversations")
data class ListConversationsCommand(
    override val id: String,
    val workspacePath: String,
    val includeArchived: Boolean? = null,
    override val type: String = "list_conversations",
) : PimoteCommand

@Serializable
@SerialName("open_conversation")
data class OpenConversationCommand(
    override val id: String,
    val workspacePath: String,
    val provider: String? = null,
    val modelId: String? = null,
    override val type: String = "open_conversation",
) : PimoteCommand

/**
 * Mirrors `SwitchHarnessCommand` and `HandoffCommand` from `shared/src/protocol.ts`.
 * Kept outside `sealed interface PimoteCommand` until the Android `WsClient` dispatches them,
 * preserving exhaustive `when` matching in `WsClient.encodeCommand`.
 */
@Serializable
@SerialName("switch_harness")
data class SwitchHarnessCommand(
    val id: String,
    val conversationId: String,
    val harnessId: String,
    val modelId: String? = null,
    val provider: String? = null,
    val compactionPrompt: String? = null,
    val type: String = "switch_harness",
)

@Serializable
@SerialName("handoff")
data class HandoffCommand(
    val id: String,
    val conversationId: String,
    val prompt: String,
    val harnessId: String? = null,
    val modelId: String? = null,
    val provider: String? = null,
    val workspacePath: String? = null,
    val fromEntryId: String? = null,
    val openInComposer: Boolean? = null,
    val type: String = "handoff",
)

@Serializable
@SerialName("call_bind")
data class CallBindCommand(
    override val id: String,
    val conversationId: String? = null,
    val queue: Boolean? = null,
    val force: Boolean? = null,
    val car: Boolean? = null,
    override val type: String = "call_bind",
) : PimoteCommand {
    init {
        require(if (queue == true) conversationId == null else !conversationId.isNullOrBlank())
    }
}

@Serializable
@SerialName("call_connected")
data class CallConnectedCommand(
    override val id: String,
    val conversationId: String,
    val bindId: String,
    override val type: String = "call_connected",
) : PimoteCommand

@Serializable
@SerialName("call_abort")
data class CallAbortCommand(
    override val id: String,
    val conversationId: String,
    override val type: String = "call_abort",
) : PimoteCommand

@Serializable
@SerialName("call_end")
data class CallEndCommand(
    override val id: String,
    val conversationId: String,
    val bindId: String? = null,
    override val type: String = "call_end",
) : PimoteCommand

// Response payloads

/** Wire envelope for a request/response (matches PimoteResponse<T> on the TS side). */
@Serializable
data class PimoteResponse(
    val id: String,
    val success: Boolean,
    val data: JsonElement? = null,
    val error: String? = null,
)

@Serializable
data class OpenConversationResponseData(
    val conversationId: String,
    val workspacePath: String? = null,
    val restoreMode: String? = null,
    val workspace: WorkspaceInfo? = null,
)

@Serializable
data class CallBindResponseData(
    val conversationId: String,
    val webrtcSignalUrl: String,
)

@Serializable
data class ListWorkspacesResponseData(
    val workspaces: List<WorkspaceInfo>,
    /** Server-canonical Manager path, separate from scan roots. */
    val managerRoot: String? = null,
    val orderToken: String? = null,
    /** True when more rows exist past this window — keep paging. */
    val more: Boolean = false,
    /** Monotonic epoch the window was served under; baseline for workspaces_changed deltas. */
    val epoch: Long = 0,
)

@Serializable
data class ListUsersResponseData(val users: List<UserSummary>)

@Serializable
data class ListConversationsResponseData(val conversations: List<ConversationInfo>)

/** Reason codes the server returns in [PimoteResponse.error] for a failed call_bind. */
object CallBindErrorCodes {
    const val CONVERSATION_NOT_FOUND = "call_bind_failed_conversation_not_found"
    const val UNSUPPORTED_CONVERSATION = "call_bind_failed_unsupported_conversation"
    const val OWNED = "call_bind_failed_owned"
    const val INTERNAL = "call_bind_failed_internal"
}

// Events (server → client)

@Serializable(with = PimoteEventSerializer::class)
sealed interface PimoteEvent {
    val type: String
}

@Serializable
data class RotationChangedEvent(override val type: String = "rotation_changed") : PimoteEvent

@Serializable
@SerialName("conversation_opened")
data class ConversationOpenedEvent(
    val conversationId: String,
    val workspace: WorkspaceInfo,
    val harnessId: String? = null,
    val harnessLabel: String? = null,
    val features: List<String>? = null,
    override val type: String = "conversation_opened",
) : PimoteEvent

@Serializable
@SerialName("conversation_renamed")
data class ConversationRenamedEvent(
    val conversationId: String,
    val workspacePath: String,
    val name: String,
    override val type: String = "conversation_renamed",
) : PimoteEvent

@Serializable
@SerialName("conversation_archived")
data class ConversationArchivedEvent(
    val conversationId: String,
    val workspacePath: String,
    val archived: Boolean,
    override val type: String = "conversation_archived",
) : PimoteEvent

/** Reason a conversation was closed by the server. */
enum class ConversationClosedReasonWire {
    @SerialName("archived") ARCHIVED,
    @SerialName("killed") KILLED,
    @SerialName("replaced") REPLACED,
}

@Serializable
@SerialName("conversation_closed")
data class ConversationClosedEvent(
    val conversationId: String,
    val reason: ConversationClosedReasonWire? = null,
    override val type: String = "conversation_closed",
) : PimoteEvent

@Serializable
@SerialName("conversation_deleted")
data class ConversationDeletedEvent(
    val conversationId: String,
    val workspacePath: String,
    override val type: String = "conversation_deleted",
) : PimoteEvent

@Serializable
@SerialName("conversation_replaced")
data class ConversationReplacedEvent(
    val oldConversationId: String,
    val newConversationId: String,
    val workspace: WorkspaceInfo,
    override val type: String = "conversation_replaced",
) : PimoteEvent

@Serializable
@SerialName("conversation_state_changed")
data class ConversationStateChangedEvent(
    val conversationId: String,
    val workspacePath: String,
    val liveStatus: String? = null,
    val workspaceActiveConversationCount: Int? = null,
    /** Display name; empty string explicitly clears a previously shown name. */
    val conversationName: String? = null,
    val firstMessage: String? = null,
    val messageCount: Int? = null,
    val harnessId: String? = null,
    val harnessLabel: String? = null,
    val features: List<String>? = null,
    override val type: String = "conversation_state_changed",
) : PimoteEvent

/** Per-user open-conversation snapshot sent in the connect burst and after every profile mutation. */
@Serializable
@SerialName("user_conversations_changed")
data class UserConversationsChangedEvent(
    val conversations: List<UserConversationRef>,
    val order: List<String> = emptyList(),
    val selectedConversationId: String? = null,
    override val type: String = "user_conversations_changed",
    val selectedThemeId: String? = null,
) : PimoteEvent

@Serializable
data class ThemeCatalogChangedEvent(
    override val type: String = "theme_catalog_changed",
) : PimoteEvent

/** Server capabilities sent in the connect burst. */
@Serializable
@SerialName("server_capabilities")
data class ServerCapabilitiesEvent(
    val voice: Boolean = false,
    val harnesses: List<ConversationHarnessDescriptor>? = null,
    val serverId: String? = null,
    override val type: String = "server_capabilities",
) : PimoteEvent

/** Delta over the windowed workspace listing, broadcast after any workspace
 *  registry/discovery mutation. `epoch` is monotonic and contiguous per
 *  mutation; a gap means a delta was missed and the set needs a refetch. */
@Serializable
@SerialName("workspaces_changed")
data class WorkspacesChangedEvent(
    val changed: List<WorkspaceInfo>,
    val removedPaths: List<String>,
    val epoch: Long,
    override val type: String = "workspaces_changed",
) : PimoteEvent

@Serializable
@SerialName("call_bind_response")
data class CallBindResponseEvent(
    val id: String,
    val conversationId: String,
    val webrtcSignalUrl: String,
    override val type: String = "call_bind_response",
) : PimoteEvent

@Serializable
@SerialName("call_ready")
data class CallReadyEvent(
    val conversationId: String,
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
    val conversationId: String,
    val reason: CallEndReasonWire,
    val bindId: String? = null,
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
    val conversationId: String,
    val status: CallStatusWire,
    override val type: String = "call_status",
) : PimoteEvent

/**
 * Thrown when an event arrives whose `type` is not part of the native client
 * subset. WsClient catches it and drops the frame, so transcript, subagent,
 * and presentation events never reach call or conversation consumers.
 */
class UnknownPimoteEventTypeException(val eventType: String?) :
    IllegalArgumentException("Unknown PimoteEvent type: $eventType") {
    override fun fillInStackTrace(): Throwable = this
}

// Polymorphic deserializer keyed by `type`

object PimoteEventSerializer : JsonContentPolymorphicSerializer<PimoteEvent>(PimoteEvent::class) {
    fun serializerForType(type: String?): KSerializer<out PimoteEvent>? =
        when (type) {
            "conversation_opened" -> ConversationOpenedEvent.serializer()
            "conversation_renamed" -> ConversationRenamedEvent.serializer()
            "conversation_archived" -> ConversationArchivedEvent.serializer()
            "conversation_closed" -> ConversationClosedEvent.serializer()
            "conversation_deleted" -> ConversationDeletedEvent.serializer()
            "conversation_replaced" -> ConversationReplacedEvent.serializer()
            "conversation_state_changed" -> ConversationStateChangedEvent.serializer()
            "rotation_changed" -> RotationChangedEvent.serializer()
            "user_conversations_changed" -> UserConversationsChangedEvent.serializer()
            "theme_catalog_changed" -> ThemeCatalogChangedEvent.serializer()
            "server_capabilities" -> ServerCapabilitiesEvent.serializer()
            "workspaces_changed" -> WorkspacesChangedEvent.serializer()
            "call_bind_response" -> CallBindResponseEvent.serializer()
            "call_ready" -> CallReadyEvent.serializer()
            "call_ended" -> CallEndedEvent.serializer()
            "call_status" -> CallStatusEvent.serializer()
            else -> null
        }

    override fun selectDeserializer(element: JsonElement): KSerializer<out PimoteEvent> {
        val t = element.jsonObject["type"]?.jsonPrimitive?.content
        return serializerForType(t) ?: throw UnknownPimoteEventTypeException(t)
    }
}
