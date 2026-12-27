package com.pimote.android.auth

import com.pimote.android.auth.ManagedOAuth.Credentials
import org.json.JSONObject

/** Only for a point-to-point Wear request/reply, never a replicated DataItem. */
class WatchAccess(val id: String, val origin: String, val profile: String, val rejected: String? = null) {
    companion object {
        const val PATH = "/pimote/access"

        fun parse(bytes: ByteArray): WatchAccess {
            val data = JSONObject(bytes.decodeToString())
            return WatchAccess(data.getString("id"), data.getString("origin"), data.getString("profile"),
                data.optString("rejected").takeIf { it.isNotEmpty() })
        }
    }

    fun request() = JSONObject().put("id", id).put("origin", origin).put("profile", profile)
        .put("rejected", rejected).toString().encodeToByteArray()

    fun reply(grant: Credentials): ByteArray {
        require("https://${grant.host}" == origin)
        return JSONObject().put("token", requireNotNull(grant.token)).put("expiresAt", grant.expiresAt)
            .toString().encodeToByteArray()
    }

    fun credentials(reply: ByteArray): Credentials? {
        if (reply.isEmpty()) return null
        val data = JSONObject(reply.decodeToString())
        return Credentials(origin.removePrefix("https://"), profile, data.getString("token"), data.getLong("expiresAt"))
    }
}
