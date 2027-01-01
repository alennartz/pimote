package com.pimote.android.notifications

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

private fun JSONObject.text(name: String) = (opt(name) as? String)?.takeIf { it.isNotBlank() }

private fun JSONObject.tick(name: String) = tick(opt(name))

private fun tick(value: Any?): Long? {
    val number = value as? Number ?: return null
    return number.toLong().takeIf { it in 1..9_007_199_254_740_991L && it.toDouble() == number.toDouble() }
}

internal data class AlertKey(val id: Long, val conversation: String, val reason: String) {
    val idle get() = reason == "idle"

    fun json(): JSONObject = JSONObject()
        .put("notificationId", id).put("conversationId", conversation).put("reason", reason)

    companion object {
        fun parse(data: JSONObject): AlertKey? {
            val id = data.tick("notificationId") ?: return null
            val conversation = data.text("conversationId") ?: return null
            val reason = data.text("reason") ?: return null
            if (reason != "idle" && reason != "interaction" && reason != "download") return null
            return AlertKey(id, conversation, reason)
        }
    }
}

/** Only keys survive on disk. The system notification itself owns the visible text. */
internal data class NotificationHistory(
    val version: Long = 0,
    val pending: Map<Long, AlertKey?> = emptyMap(),
    val delivered: Set<AlertKey> = emptySet(),
    val replacements: Set<AlertKey> = emptySet(),
) {
    fun keepVisible(key: AlertKey): Boolean {
        if (key.id <= version && (key.id !in pending || (pending[key.id] ?: key) != key)) return false
        return !key.idle || delivered.none { it.id > key.id && it.idle && it.conversation == key.conversation }
    }

    fun accepts(key: AlertKey) = keepVisible(key) && delivered.none { it.id == key.id }

    fun record(key: AlertKey): NotificationHistory {
        val keep = delivered.filterNotTo(mutableSetOf()) { key.idle && it.idle && it.conversation == key.conversation }
        return copy(delivered = keep + key, replacements = replacements - key)
    }

    // The snapshot can beat its replacement push. Only silence an identifiable successor.
    fun replacing(visible: List<ConversationAlert>): NotificationHistory {
        val quiet = replacements.toMutableSet()
        for ((old) in visible) {
            if (!old.idle || keepVisible(old)) continue
            val successor = pending.entries.singleOrNull { (id, key) ->
                id > old.id && (key == null || (key.idle && key.conversation == old.conversation))
            } ?: continue
            quiet.add(old.copy(id = successor.key))
        }
        return copy(replacements = quiet)
    }

    fun reconcile(state: JSONObject): NotificationHistory? {
        val through = state.tick("version") ?: return null
        if (through <= version) return null
        val pending = when (state.opt("type")) {
            "notification_state" -> keys(state.optJSONArray("pending") ?: return null)?.associateBy { it.id }
            null -> ids(state.optJSONArray("ids") ?: return null)
            else -> null
        } ?: return null
        if (pending.keys.any { it > through }) return null
        val updated = NotificationHistory(through, pending)
        return updated.copy(
            delivered = delivered.filterTo(mutableSetOf(), updated::keepVisible),
            replacements = replacements.filterTo(mutableSetOf(), updated::keepVisible),
        )
    }

    fun encode(): String = JSONObject().put("version", version)
        .put("pending", JSONArray(pending.map { (id, key) -> key?.json() ?: id }))
        .put("replacements", JSONArray(replacements.map { it.json() }))
        .put("delivered", JSONArray(delivered.map { it.json() })).toString()

    companion object {
        private fun keys(items: JSONArray): Set<AlertKey>? = buildSet {
            for (index in 0 until items.length()) {
                add(AlertKey.parse(items.optJSONObject(index) ?: return null) ?: return null)
            }
        }

        private fun ids(items: JSONArray): Map<Long, AlertKey?>? = buildMap {
            for (i in 0 until items.length()) put(tick(items.opt(i)) ?: return null, null)
        }

        fun decode(saved: String?): NotificationHistory {
            if (saved == null) return NotificationHistory()
            val data = JSONObject(saved)
            val pending = data.getJSONArray("pending")
            return NotificationHistory(
                data.getLong("version"),
                ids(pending) ?: keys(pending).orEmpty().associateBy { it.id },
                keys(data.getJSONArray("delivered")).orEmpty(),
                data.optJSONArray("replacements")?.let(::keys).orEmpty(),
            )
        }
    }
}

internal data class ConversationAlert(
    val key: AlertKey,
    val path: String,
    val workspace: String,
    val title: String,
    val body: String,
    val sentAt: Long,
    val expiresAt: Long,
    val token: String = UUID.randomUUID().toString(),
) {
    fun json(): JSONObject = key.json().put("path", path).put("workspace", workspace)
        .put("title", title).put("body", body).put("token", token)
        .put("sentAt", sentAt).put("expiresAt", expiresAt)

    companion object {
        fun restore(data: JSONObject) = ConversationAlert(
            requireNotNull(AlertKey.parse(data)), data.getString("path"), data.getString("workspace"),
            data.getString("title"), data.getString("body"), data.optLong("sentAt", data.getLong("notificationId")),
            data.optLong("expiresAt"), data.getString("token"),
        )

        fun fromPush(data: JSONObject, key: AlertKey, now: Long): ConversationAlert? {
            val isQuestion = key.reason == "interaction"
            // Legacy servers allocated notification IDs from a millisecond clock.
            val sentAt = if (data.has("sentAt")) data.tick("sentAt") ?: return null
                else key.id.takeIf { it >= 1_000_000_000_000L } ?: now
            if (now - sentAt > (if (isQuestion) 30 else 10) * 60_000L) return null
            val deadline = minOf(sentAt, now) + (if (isQuestion) 12 else 2) * 3_600_000L
            val expiresAt = if (data.has("expiresAt")) minOf(deadline, data.tick("expiresAt") ?: return null) else deadline
            if (expiresAt <= now) return null
            val path = data.text("workspacePath") ?: return null
            val workspace = data.text("workspaceName") ?: path
            val first = data.text("firstMessage")
            val title = data.text("conversationName") ?: first ?: workspace
            val body = when (key.reason) {
                "download" -> {
                    val filename = data.optJSONObject("download")?.text("filename") ?: return null
                    "File ready to download: $filename"
                }
                "interaction" -> {
                    val interaction = data.optJSONObject("interaction") ?: return null
                    val question = interaction.text("title") ?: "Your input is needed"
                    val message = interaction.text("message")
                    val options = interaction.optJSONArray("options")
                    when {
                        message != null -> "$question: $message"
                        options != null -> buildString {
                            append(question)
                            for (i in 0 until options.length()) append("\n${i + 1}. ${options.optString(i)}")
                        }
                        else -> question
                    }
                }
                else -> data.text("lastAgentMessage") ?: first?.let { "Conversation idle: $it" } ?: "Conversation has finished working"
            }
            return ConversationAlert(key, path, workspace, title, body, sentAt, expiresAt)
        }
    }
}

internal data class AlertCard(val serverId: String, val label: String, val members: List<ConversationAlert>) {
    val latest get() = members.first()
    val summary get() = members.size > 1
    val expiresAt get() = members.minOf { it.expiresAt }
    val title get() = if (summary) "${latest.workspace} — ${members.size} conversations updated" else latest.title
    val body: String get() {
        if (!summary) return latest.body
        val names = members.take(3).joinToString("\n") { it.title }
        return if (members.size > 3) "$names\nand ${members.size - 3} more" else names
    }

    companion object {
        fun group(id: String, label: String, entries: List<ConversationAlert>): List<AlertCard> {
            val (idle, other) = entries.partition { it.key.idle }
            return buildList {
                for (group in idle.groupBy { it.path }.values) {
                    // Android expires a notification as a whole, so group only a recent burst.
                    val cutoff = group.maxOf { it.expiresAt } - 10 * 60_000L
                    val (recent, older) = group.partition { it.expiresAt >= cutoff }
                    if (recent.size >= 3) add(AlertCard(id, label, recent.sortedByDescending { it.key.id }))
                    else recent.forEach { add(AlertCard(id, label, listOf(it))) }
                    older.forEach { add(AlertCard(id, label, listOf(it))) }
                }
                other.forEach { add(AlertCard(id, label, listOf(it))) }
            }
        }
    }
}
