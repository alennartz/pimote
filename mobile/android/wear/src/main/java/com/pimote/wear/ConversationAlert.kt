package com.pimote.wear

import android.net.Uri
import com.pimote.android.client.BuildConfig.HANDOFF_SCHEME
import com.pimote.android.protocol.normalizeUserName
import com.pimote.android.auth.ManagedOAuth.Credentials
import okhttp3.HttpUrl.Companion.toHttpUrl
import okio.ByteString.Companion.encodeUtf8
import org.json.JSONObject

data class ConversationAlert(val account: String, val conversationId: String, val kind: String, val notificationId: Long) {
    fun matches(credentials: Credentials) = account == accountFor(credentials)

    fun matches(origin: String, profile: String) = account == accountFor(origin, profile)

    companion object {
        fun accountFor(credentials: Credentials): String {
            val origin = "https://${credentials.host}".toHttpUrl().toString().trimEnd('/')
            return accountFor(origin, credentials.profile)
        }

        private fun accountFor(origin: String, profile: String) =
            "$origin\n${normalizeUserName(profile)}".encodeUtf8().sha256().hex()

        fun parse(uri: Uri): ConversationAlert? {
            if (uri.scheme != HANDOFF_SCHEME || uri.encodedAuthority != "conversation" || !uri.encodedPath.isNullOrEmpty() ||
                uri.fragment != null || uri.encodedQuery?.count { it == '&' } != 3) return null
            val account = uri.getQueryParameter("account")?.takeIf { it.matches(Regex("[0-9a-f]{64}")) } ?: return null
            val conversation = uri.getQueryParameter("conversationId")?.takeIf { it.isNotBlank() && it.none(Char::isISOControl) } ?: return null
            val kind = uri.getQueryParameter("kind")?.takeIf { it == "idle" || it == "interaction" } ?: return null
            val id = uri.getQueryParameter("notificationId")?.toLongOrNull()?.takeIf { it > 0 } ?: return null
            return ConversationAlert(account, conversation, kind, id)
        }
    }
}

/** Only the authenticated observer supplies the live request ID. */
internal class ConversationNotifications(
    private val profile: String,
    private val onSnapshot: (Long, Set<Long>) -> Unit = { _, _ -> },
) {
    private data class Pending(val conversationId: String, val kind: String, val id: Long, val requestId: String?)
    private var pending = emptyList<Pending>()
    private var version = -1L

    fun replace(frame: JSONObject): Boolean {
        val next = frame.optLong("version", -1)
        if (frame.string("user") != profile || next <= version) return false
        val entries = frame.optJSONArray("pending") ?: return false
        val updated = entries.objects().map {
            Pending(it.getString("conversationId"), it.getString("reason"), it.getLong("notificationId"), it.string("itemId"))
        }
        version = next
        onSnapshot(next, updated.mapTo(mutableSetOf()) { it.id })
        if (updated == pending) return false
        pending = updated
        return true
    }

    fun completion(conversation: String) = pending.singleOrNull { it.conversationId == conversation && it.kind == "idle" }?.id

    fun requestId(alert: ConversationAlert): String? {
        val entry = pending.singleOrNull {
            it.id == alert.notificationId && it.conversationId == alert.conversationId && it.kind == alert.kind
        } ?: throw StaleDecision()
        return if (entry.kind == "interaction") entry.requestId ?: throw StaleDecision() else null
    }
}
