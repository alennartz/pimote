package com.pimote.android.notifications

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

private fun JSONObject.text(name: String) = (opt(name) as? String)?.takeIf { it.isNotBlank() }

private fun JSONObject.tick(name: String): Long? {
    val number = opt(name) as? Number ?: return null
    return number.toLong().takeIf { it in 1..9_007_199_254_740_991L && it.toDouble() == number.toDouble() }
}

internal data class AlertKey(val id: Long, val session: String, val reason: String) {
    val idle get() = reason == "idle"

    fun json(): JSONObject = JSONObject()
        .put("notificationId", id).put("sessionId", session).put("reason", reason)

    companion object {
        fun parse(data: JSONObject): AlertKey? {
            val id = data.tick("notificationId") ?: return null
            val session = data.text("sessionId") ?: return null
            val reason = data.text("reason") ?: return null
            if (reason != "idle" && reason != "interaction" && reason != "download") return null
            return AlertKey(id, session, reason)
        }
    }
}

/** Only keys survive on disk. The system notification itself owns the visible text. */
internal data class NotificationHistory(
    val version: Long = 0,
    val pending: Set<AlertKey> = emptySet(),
    val delivered: Set<AlertKey> = emptySet(),
) {
    fun accepts(key: AlertKey): Boolean = (key.id > version || key in pending) && delivered.none {
        it.id == key.id || (it.id > key.id && it.idle && key.idle && it.session == key.session)
    }

    fun record(key: AlertKey): NotificationHistory {
        val keep = delivered.filterNotTo(mutableSetOf()) { key.idle && it.idle && it.session == key.session }
        return copy(delivered = keep + key)
    }

    // A replacement snapshot can beat its push. Avoid flashing the previous completion off and on.
    fun keepVisible(key: AlertKey): Boolean = key.id > version || key in pending ||
        (key.idle && pending.any { it.idle && it.session == key.session && it.id > key.id })

    fun reconcile(state: JSONObject): NotificationHistory? {
        if (state.opt("type") != "notification_state") return null
        val through = state.tick("version") ?: return null
        if (through < version) return null
        if (through == version) return this
        val keys = keys(state.optJSONArray("pending") ?: return null) ?: return null
        if (keys.any { it.id > through }) return null
        return NotificationHistory(through, keys, delivered.filterTo(mutableSetOf()) { it.id > through || it in keys })
    }

    fun encode(): String = JSONObject().put("version", version)
        .put("pending", JSONArray(pending.map { it.json() }))
        .put("delivered", JSONArray(delivered.map { it.json() })).toString()

    companion object {
        private fun keys(items: JSONArray): Set<AlertKey>? = buildSet {
            for (index in 0 until items.length()) {
                add(AlertKey.parse(items.optJSONObject(index) ?: return null) ?: return null)
            }
        }

        fun decode(saved: String?): NotificationHistory {
            if (saved == null) return NotificationHistory()
            val data = JSONObject(saved)
            return NotificationHistory(
                data.getLong("version"),
                keys(data.getJSONArray("pending")).orEmpty(),
                keys(data.getJSONArray("delivered")).orEmpty(),
            )
        }
    }
}

internal data class SessionAlert(
    val key: AlertKey,
    val path: String,
    val workspace: String,
    val title: String,
    val body: String,
    val token: String = UUID.randomUUID().toString(),
) {
    fun route(serverId: String): JSONObject = JSONObject().put("serverId", serverId)
        .put("sessionId", key.session).put("notificationId", key.id)
        .put("workspacePath", path).put("openDownloads", key.reason == "download")

    fun json(): JSONObject = key.json().put("path", path).put("workspace", workspace)
        .put("title", title).put("body", body).put("token", token)

    companion object {
        fun restore(data: JSONObject) = SessionAlert(
            requireNotNull(AlertKey.parse(data)), data.getString("path"), data.getString("workspace"),
            data.getString("title"), data.getString("body"), data.getString("token"),
        )

        fun fromPush(data: JSONObject): SessionAlert? {
            val key = AlertKey.parse(data) ?: return null
            val path = data.text("workspacePath") ?: return null
            val workspace = data.text("workspaceName") ?: path
            val first = data.text("firstMessage")
            val title = data.text("sessionName") ?: first ?: workspace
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
                else -> data.text("lastAgentMessage") ?: first?.let { "Session idle: $it" } ?: "Session has finished working"
            }
            return SessionAlert(key, path, workspace, title, body)
        }
    }
}

internal data class AlertCard(val serverId: String, val label: String, val members: List<SessionAlert>) {
    val latest get() = members.first()
    val summary get() = members.size > 1
    val title get() = if (summary) "${latest.workspace} — ${members.size} sessions updated" else latest.title
    val body: String get() {
        if (!summary) return latest.body
        val names = members.take(3).joinToString("\n") { it.title }
        return if (members.size > 3) "$names\nand ${members.size - 3} more" else names
    }

    companion object {
        fun group(id: String, label: String, entries: List<SessionAlert>): List<AlertCard> {
            val (idle, other) = entries.partition { it.key.idle }
            return buildList {
                for (group in idle.groupBy { it.path }.values) {
                    if (group.size >= 3) add(AlertCard(id, label, group.sortedByDescending { it.key.id }))
                    else group.forEach { add(AlertCard(id, label, listOf(it))) }
                }
                other.forEach { add(AlertCard(id, label, listOf(it))) }
            }
        }
    }
}
