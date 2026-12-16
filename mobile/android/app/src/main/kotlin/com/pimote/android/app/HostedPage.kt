package com.pimote.android.app

import com.pimote.android.call.CallState
import com.pimote.android.call.SessionTarget
import org.json.JSONObject

/** A sender belongs to one loaded document, even when reloading the same saved server. */
internal class HostedPage(val serverId: String) {
    private var sender: ((JSONObject) -> Unit)? = null
    private var ready = false
    val canSend get() = ready && sender != null
    private var focused = false
    private var downloads = emptySet<String>()
    var dirty = false
        private set

    fun attach(send: ((JSONObject) -> Unit)?) {
        sender = send
        ready = false
        focused = false
        dirty = false
        downloads = emptySet()
    }

    fun handshake(version: Int): Boolean {
        ready = sender != null && version == 1
        return ready
    }

    fun focus(message: JSONObject) {
        focused = message.optBoolean("focused")
        dirty = message.optBoolean("dirty")
        val sessions = message.optJSONArray("sessionIds")
        downloads = if (sessions != null && message.optBoolean("ready")) {
            (0 until sessions.length()).mapTo(mutableSetOf()) { sessions.optString(it) }
        } else emptySet()
    }

    fun send(message: JSONObject): Boolean {
        val target = sender ?: return false
        if (!ready) return false
        target(message)
        return true
    }

    fun showPush(id: String, payload: JSONObject): Boolean {
        if (!focused || id != serverId) return false
        if (payload.optString("reason") == "download") return payload.optString("sessionId") in downloads && ready
        return send(JSONObject().put("type", "push").put("payload", payload))
    }

    fun navigate(intent: JSONObject): Boolean {
        if (intent.optString("serverId") != serverId) return false
        val destination = JSONObject().put("type", "notification")
        for (key in listOf("sessionId", "workspacePath", "notificationId", "openDownloads")) {
            if (intent.has(key)) destination.put(key, intent.get(key))
        }
        return send(destination)
    }

    fun sendCall(state: CallState, owner: String?, id: String?, muted: Boolean, startedAt: Long?, error: String? = null) {
        val phase = when {
            state is CallState.Idle || state is CallState.Ended -> "idle"
            owner != serverId || id == null -> "busy"
            state is CallState.Active -> "connected"
            else -> "connecting"
        }
        val session = when (state) {
            is CallState.Active -> state.sessionId
            is CallState.Binding -> state.sessionId
            is CallState.Negotiating -> state.sessionId
            is CallState.Dialing -> (state.target as? SessionTarget.ExistingSession)?.sessionId
            else -> null
        }
        val owned = phase == "connecting" || phase == "connected"
        send(JSONObject().put("type", "call").put("phase", phase)
            .put("sessionId", session?.takeIf { owned } ?: JSONObject.NULL)
            .put("callId", id?.takeIf { owned } ?: JSONObject.NULL)
            .put("startedAt", startedAt?.takeIf { phase == "connected" } ?: JSONObject.NULL)
            .put("muted", owned && muted).put("error", error))
    }
}
