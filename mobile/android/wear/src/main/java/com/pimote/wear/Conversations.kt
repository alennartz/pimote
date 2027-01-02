package com.pimote.wear

import com.pimote.android.net.WsTransport
import com.pimote.android.protocol.normalizeUserName
import com.pimote.android.theme.UiTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.receiveAsFlow
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

class SignInRequired : Exception()
class StaleDecision : Exception()
class CommandRejected : Exception()

fun conversations(
    scope: CoroutineScope,
    transport: WsTransport,
    origin: String,
    profile: String,
    connectionId: String? = null,
    onTheme: (suspend (UiTheme) -> Unit)? = null,
    onNotifications: (Long, Set<Long>) -> Unit = { _, _ -> },
): QueueSource = Conversations(ConversationNotifications(normalizeUserName(profile), onNotifications), connectionId) { events ->
    Wire(scope, transport, origin, profile, onTheme, events)
}

private fun previousQuery(role: String) = JSONObject()
    .put("anchor", JSONObject().put("kind", "previous").put("role", role))
    .put("count", 1)

private fun JSONObject.message(id: String?) = getJSONArray("entries").objects()
    .firstOrNull { it.string("id") == id }?.optJSONObject("message")

private fun JSONObject.text() = getJSONArray("content").objects().mapNotNull { part ->
    when (part.string("type")) {
        "text" -> part.string("text")
        "image" -> part.optJSONObject("image")?.string("url")?.takeIf(imageRef::matches)?.let { "\n![]($it)\n" }
        else -> null
    }
}.joinToString("\n").trim('\r', '\n')
    .ifEmpty { string("errorMessage").orEmpty() }

private fun JSONObject.details(): ConversationDetails {
    val context = optJSONObject("contextUsage")
    return ConversationDetails(
        gitBranch = string("gitBranch"),
        gitScope = string("gitScope"),
        costUsd = optDouble("lifetimeCostUsd").takeIf { it.isFinite() && it >= 0 },
        contextPercent = context?.optDouble("percent")?.takeIf { it.isFinite() && it >= 0 },
        contextWindow = context?.optInt("contextWindow")?.takeIf { it > 0 },
    )
}

private class Conversations(
    private val notifications: ConversationNotifications,
    private val connectionId: String?,
    private val connect: ((JSONObject) -> Unit) -> Wire,
) : QueueSource {
    private val invalidations = Channel<Unit>(Channel.CONFLATED)
    override val changes = invalidations.receiveAsFlow()
    private var wire = connect(::event)
    private var attached: Row? = null
    private var baseline: JSONObject? = null
    private var meta = ConversationDetails()
    private var costBands = meta.costBands
    private var primaries = emptyMap<String, String>()
    private val dialogs = linkedMapOf<String, JSONObject>()
    private var opening = false
    private var invalid = false
    private var archiveFailed = false
    private var unanswered = false
    override fun takeArchiveFailure(): Boolean = archiveFailed.also { archiveFailed = false }

    private fun event(frame: JSONObject) {
        when (frame.string("type")) {
            "notification_state" -> {
                val conversation = attached?.id
                val before = conversation?.let(notifications::completion)
                if (!notifications.replace(frame) || conversation == null || opening) return
                val after = notifications.completion(conversation)
                if (after != null && after != before) invalid = true
                invalidations.trySend(Unit)
            }
            "rotation_changed", "rotation_archives", "user_conversations_changed" -> invalidations.trySend(Unit)
            "conversation_replaced" -> if (frame.string("oldConversationId") == attached?.id) {
                invalid = true
                invalidations.trySend(Unit)
            }
            "rotation_error" -> {
                archiveFailed = true
                invalidations.trySend(Unit)
            }
            else -> if (attached != null && frame.string("conversationId") == attached?.id) {
                when (frame.string("type")) {
                    "transcript_sync" -> {
                        baseline = frame
                        invalid = !opening || !frame.has("window")
                    }
                    "conversation_meta_updated", "agent_settled", "turn_end", "auto_compaction_end" -> {
                        meta = frame.optJSONObject("meta")?.details() ?: return
                    }
                    "conversation_state_changed" -> {
                        if (!frame.has("gitBranch")) return
                        val updated = meta.copy(gitBranch = frame.string("gitBranch"), gitScope = frame.string("gitScope"))
                        if (updated == meta) return
                        meta = updated
                    }
                    "extension_ui_request" -> {
                        if (frame.string("method") !in listOf("select", "confirm", "input", "editor")) return
                        dialogs[frame.getString("requestId")] = frame
                    }
                    "extension_ui_resolved" -> {
                        dialogs.remove(frame.getString("requestId"))
                        invalid = true
                    }
                    "agent_start", "agent_end", "conversation_closed" -> invalid = true
                    else -> return
                }
                if (!opening) invalidations.trySend(Unit)
            }
        }
    }

    override suspend fun rotation(): List<Row> {
        val data = wire.request("get_rotation")
        val bands = data.optJSONArray("costBands")
        if (bands != null && bands.length() == 4) costBands = List(4) { bands.getDouble(it) }
        primaries = data.optJSONArray("tasks")?.objects().orEmpty().associate {
            it.getString("path") to it.getString("primary").substringAfterLast('/')
        }
        val pending = data.getJSONArray("archives").objects().flatMap { archive ->
            val ids = archive.getJSONArray("conversationIds")
            (0 until ids.length()).map { ids.getString(it) }
        }.toSet()
        return data.getJSONArray("rows").objects().mapNotNull { entry ->
            val id = entry.getString("conversationId")
            val phase = entry.getString("phase")
            if (phase !in listOf("blocked", "done") || entry.optBoolean("archived") || !entry.isNull("park") || id in pending) return@mapNotNull null
            val path = entry.getString("workspacePath")
            // Decisions need a revision tied to the latest reply; a Team post doesn't revise the board.
            if (path.startsWith("team:")) return@mapNotNull null
            val task = entry.optJSONObject("task")
            val workspace = task?.string("name") ?: path.substringAfterLast('/')
            Row(id, entry.getString("revision"), workspace, phase == "done", task?.string("token"), path, entry.optBoolean("durable"))
        }
    }

    override suspend fun release() {
        if (attached == null) return
        // detach_conversation unlinks the user's conversation on every device. Drop just our observer instead.
        wire.close()
        attached = null
        baseline = null
        meta = ConversationDetails()
        dialogs.clear()
        wire = connect(::event)
        invalidations.trySend(Unit)
    }

    override suspend fun open(row: Row, alert: ConversationAlert?): Item {
        if (alert != null) {
            if (row.id != alert.conversationId) throw StaleDecision()
            notifications.requestId(alert)
        }
        if (!matches(row)) {
            release()
            attached = row
            invalid = false
            unanswered = false
            opening = true
            try {
                val opened = wire.request("open_conversation", row.id) {
                    put("workspacePath", row.path)
                    put("transcript", JSONObject().put("initial", previousQuery("assistant")))
                }
                meta = opened.optJSONObject("meta")?.details() ?: ConversationDetails()
                val sync = baseline ?: throw CommandRejected()
                val window = sync.getJSONObject("window")
                val anchor = window.string("anchorId")
                if (dialogs.isEmpty() && anchor != null && window.optBoolean("hasNewer")) {
                    val leaf = sync.string("leafId")
                    unanswered = previousUser(row.id, leaf, null) != previousUser(row.id, leaf, anchor)
                }
            } catch (e: CommandRejected) {
                baseline = null
                throw e
            } finally {
                opening = false
            }
        }
        if (baseline == null) throw CommandRejected()
        val item = current(row, alert)
        return item.copy(
            details = meta.copy(primary = primaries[row.path], costBands = costBands),
            alert = alert, completionId = notifications.completion(row.id),
        )
    }

    private fun matches(row: Row) = !invalid && attached?.copy(taskToken = row.taskToken) == row

    // An interrupted turn can leave a newer user message after the last assistant row.
    private suspend fun previousUser(conversation: String, leaf: String?, before: String?): String? =
        wire.request("get_transcript_window", conversation) {
            val query = previousQuery("user").put("leafId", leaf)
            query.getJSONObject("anchor").put("entryId", before)
            put("query", query)
        }.string("anchorId")

    private fun current(row: Row, alert: ConversationAlert?): Item {
        val sync = checkNotNull(baseline)
        val state = sync.getJSONObject("state")
        val title = state.string("conversationName")
        val dialog = if (alert == null) dialogs.values.firstOrNull() else {
            val requestId = notifications.requestId(alert)
            when {
                requestId != null -> dialogs[requestId] ?: throw StaleDecision()
                dialogs.isNotEmpty() -> throw StaleDecision()
                else -> null
            }
        }
        val key = Decision(row.id, row.revision, dialog?.getString("requestId"), connectionId)
        if (dialog != null) {
            val options = dialog.optJSONArray("options")
            if (dialog.string("method") != "select" || options == null || options.length() == 0) {
                return Item(key, row.workspace, title, row.done, "Open Pimote on your phone to answer this request.", canReply = false)
            }
            return Item(key, row.workspace, title, row.done, dialog.getString("title"),
                List(options.length()) { options.getString(it) }, canReply = dialog.optBoolean("allowCustomAnswer"))
        }
        if ((sync.optJSONObject("chat")?.optJSONArray("pending")?.length() ?: 0) > 0) {
            return Item(key, row.workspace, title, row.done, "Messages are pending. Check the chat on your phone.", canReply = false)
        }
        val idle = !state.optBoolean("isStreaming") && !state.optBoolean("isCompacting") && !state.optBoolean("isNavigatingTree")
        val canArchive = idle && !row.durable
        if (unanswered) return Item(key, row.workspace, title, row.done,
            "No reply to the latest message. Check your phone.", canReply = false, canArchive = canArchive)
        val window = sync.getJSONObject("window")
        val assistant = window.message(window.string("anchorId"))
        val text = assistant?.text().orEmpty()
        val deferred = assistant?.optBoolean("deferred") == true
        return Item(key, row.workspace, title, row.done, text.ifBlank { "No written reply. Check the conversation on your phone." },
            canReply = !state.optBoolean("isStreaming"), canArchive = canArchive,
            deferred = deferred, latestReply = idle && (deferred || text.isNotBlank()))
    }

    override suspend fun read(item: Item, previous: Boolean): String {
        val sync = checkNotNull(baseline)
        val id = item.key.conversationId
        val window = if (previous) wire.request("get_transcript_window", id) {
            put("query", previousQuery("user").put("leafId", sync.string("leafId")))
        } else sync.getJSONObject("window")
        val anchor = window.string("anchorId") ?: return ""
        val preview = window.message(anchor) ?: return ""
        if (!preview.optBoolean("deferred")) return preview.text()
        val full = wire.request("get_entry_content", id) {
            put("entryIds", JSONArray().put(anchor))
            put("leafId", sync.string("leafId"))
        }
        return full.message(anchor)?.text().orEmpty()
    }

    override suspend fun submit(item: Item, action: Action) {
        val id = item.key.conversationId
        val row = rotation().firstOrNull { it.id == id } ?: throw StaleDecision()
        if (!matches(row) || baseline == null || current(row, item.alert).key != item.key) throw StaleDecision()
        val dialog = dialogs[item.key.requestId]
        val completion = item.completionId?.takeIf { notifications.completion(id) == it }
        when {
            action is Action.MarkRead -> {
                if (completion != action.notificationId || item.readableId != completion) throw StaleDecision()
                acknowledge(id, action.notificationId)
            }
            action == Action.Park && item.canPark -> wire.request("rotation_action") {
                put("action", JSONObject().put("op", "park").put("conversationId", id)
                    .put("park", JSONObject().put("kind", "manual")))
            }
            dialog != null -> wire.request("extension_ui_response", id) {
                put("requestId", item.key.requestId)
                if (dialog.has("question")) {
                    val vote = when (action) {
                        is Action.Choose -> JSONObject().put("optionIndex", action.index)
                        is Action.Reply -> JSONObject().put("customAnswer", action.text)
                        else -> error("Expected an answer")
                    }
                    put("vote", vote)
                } else {
                    put("value", when (action) {
                        is Action.Choose -> item.options[action.index]
                        is Action.Reply -> action.text
                        else -> error("Expected an answer")
                    })
                }
            }
            action == Action.Archive && item.canArchive -> wire.request("rotation_action") {
                put("action", JSONObject().put("op", "archive").put("scope", "conversation").put("conversationId", id)
                    .put("revision", row.revision).put("token", row.taskToken))
            }
            action is Action.Reply && item.canReply -> {
                if (action.text.trimStart().startsWith("/")) throw CommandRejected()
                wire.request("prompt", id) {
                    put("message", action.text).put("clientMessageId", UUID.randomUUID().toString())
                }
            }
            else -> throw StaleDecision()
        }
        if (completion != null && (action is Action.Reply || action is Action.Choose)) {
            try {
                acknowledge(id, completion)
            } catch (_: CommandRejected) {
                // The response itself was accepted; never offer to send it again.
            }
        }
    }

    private suspend fun acknowledge(conversationId: String, completion: Long) {
        wire.request("acknowledge_notification", conversationId) { put("notificationId", completion) }
    }
}
