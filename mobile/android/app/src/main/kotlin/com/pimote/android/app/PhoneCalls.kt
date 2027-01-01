package com.pimote.android.app

import android.Manifest
import android.app.AlertDialog
import android.os.Build
import androidx.activity.ComponentActivity
import androidx.lifecycle.Lifecycle
import com.pimote.android.call.AudioRoute
import com.pimote.android.call.CallEndReason
import com.pimote.android.call.CallForegroundService
import com.pimote.android.call.CallState
import com.pimote.android.call.ConversationTarget
import com.pimote.android.net.WsState
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.settings.Settings
import com.pimote.android.telephony.PhoneAccountRules
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID
import kotlin.coroutines.resume
import org.json.JSONArray
import org.json.JSONObject

internal suspend fun ComponentActivity.awaitCallPermissions(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        awaitPermissions(Manifest.permission.RECORD_AUDIO, Manifest.permission.BLUETOOTH_CONNECT)
    } else {
        awaitPermissions(Manifest.permission.RECORD_AUDIO)
    }

internal class PhoneCalls(private val app: AppContainer, private val config: Settings.Config) {
    private val signals = app.callController
    private val dialer = app.dialer

    // A fresh tab should reattach to a live call, not replay the last failed attempt.
    private class Failure(val reason: String, val id: String)
    private class Attempt(val before: CallState, error: String? = null) {
        val failure = error?.let { Failure(it, UUID.randomUUID().toString()) }
    }
    private val attempt = MutableStateFlow(Attempt(signals.state.value))

    val state: Flow<JSONObject> = combine(
        signals.state, signals.isMicMuted, signals.isHeld, signals.audioRoute, signals.failedAbortId, attempt,
    ) { snapshot() }.filterNotNull().distinctUntilChangedBy { it.toString() }

    private fun snapshot(): JSONObject? {
        val call = dialer.currentCall?.takeIf { it.serverId == config.id && it.fromWeb }
        val phase = signals.state.value
        val live = call != null && phase !is CallState.Ended && phase != CallState.Idle
        val conversationId = when (phase) {
            is CallState.Dialing -> (phase.target as? ConversationTarget.ExistingConversation)?.conversationId
            is CallState.Binding -> phase.conversationId
            is CallState.Negotiating -> phase.conversationId
            is CallState.Active -> phase.conversationId
            else -> null
        }
        val failure = when {
            live -> signals.failedAbortId.value?.let { Failure("call_abort_failed", it) }
            phase === attempt.value.before -> attempt.value.failure
            phase is CallState.Ended && phase.serverId == config.id && phase.webCallId != null -> when (phase.reason) {
                CallEndReason.USER_HANGUP, CallEndReason.REMOTE_HANGUP, CallEndReason.SERVER_ENDED -> null
                else -> Failure(phase.reason.name.lowercase(), phase.webCallId)
            }
            else -> null
        }
        val audio = signals.audioRoute.value.takeIf { live }
        val result = JSONObject()
            .put("phase", when {
                !live -> "idle"
                phase is CallState.Active -> "connected"
                phase is CallState.Negotiating -> "connecting"
                else -> "binding"
            })
            .put("id", call?.id?.takeIf { live } ?: JSONObject.NULL)
            .put("conversationId", conversationId?.takeIf { live } ?: JSONObject.NULL)
            .put("queue", live && call.queue)
            .put("startedAt", (phase as? CallState.Active)?.startedAt?.takeIf { live } ?: JSONObject.NULL)
            .put("micMuted", live && signals.isMicMuted.value)
            .put("systemMuted", audio?.isMuted == true)
            .put("held", live && signals.isHeld.value)
            .put("route", audio?.route?.name?.lowercase() ?: JSONObject.NULL)
            .put("routes", JSONArray(audio?.supportedRoutes.orEmpty().map { it.name.lowercase() }))
            .put("lastError", failure?.reason ?: JSONObject.NULL)
            .put("errorId", failure?.id)
        // Signals are process-wide. Never pair the next admission's state with the previous call's ID.
        return result.takeUnless { live && dialer.currentCall !== call }
    }

    suspend fun send(action: String, data: JSONObject) {
        val id = data.opt("id") as? String ?: return
        if (dialer.currentCall?.let { it.id == id && it.fromWeb } != true) return
        dialer.control(config.id, id) {
            when (action) {
                "call.end" -> endCurrentCall()
                "call.abort" -> abortRun()
                "call.mute" -> (data.opt("muted") as? Boolean)?.let(::setMicMuted)
                "call.route" -> AudioRoute.entries.find { it.name.lowercase() == data.opt("route") }?.let(::setAudioRoute)
            }
        }
    }

    suspend fun open(activity: ComponentActivity, action: String, data: JSONObject) {
        if (action != "call.start") return
        val id = when {
            data.opt("queue") == true && !data.has("conversationId") -> null
            data.has("queue") && data.opt("queue") != false -> return
            else -> (data.opt("conversationId") as? String)?.takeIf { it.isNotBlank() } ?: return
        }
        attempt.value = Attempt(signals.state.value)
        val error = try {
            val saved = app.settings.servers.value.find { it.id == config.id }
            when {
                dialer.serverId != null -> "in_use"
                saved == null || !saved.hasRequiredGrant(app.access.signedIn.value) -> "signed_out"
                !saved.siteCalls && !confirmCalls(activity) -> null
                !activity.awaitCallPermissions() -> "permission_denied"
                else -> {
                    if (!saved.siteCalls) app.settings.setSiteCalls(config.id, true)
                    start(activity, id)
                }
            }
        } catch (e: CancellationException) {
            if (!activity.isFinishing) attempt.value = Attempt(signals.state.value, "start_failed")
            throw e
        } catch (_: Exception) {
            "start_failed"
        }
        if (error != null) attempt.value = Attempt(signals.state.value, error)
    }

    // Chrome may allow an intent back to the calling app without a tap. Android's
    // microphone permission belongs to the APK, not to every site it can open.
    private suspend fun confirmCalls(activity: ComponentActivity) = suspendCancellableCoroutine { result ->
        val dialog = AlertDialog.Builder(activity)
            .setTitle("Allow Android calls?")
            .setMessage("${config.pimoteOrigin} can start calls using your microphone for ${config.user}. Calls continue when you leave Pimote or lock your phone.")
            .setPositiveButton("Allow") { _, _ -> result.resume(true) }
            .setNegativeButton("Cancel") { _, _ -> result.resume(false) }
            .setOnCancelListener { result.resume(false) }
            .show()
        result.invokeOnCancellation { dialog.dismiss() }
    }

    private suspend fun start(activity: ComponentActivity, conversationId: String?): String? {
        val server = app.settings.servers.value.find {
            it.id == config.id && it.siteCalls && it.user == config.user && it.pimoteOrigin == config.pimoteOrigin
        } ?: return "start_failed"
        fun authorized() = server in app.settings.servers.value && server.hasRequiredGrant(app.access.signedIn.value)
        if (!authorized()) return "signed_out"
        val uri = if (conversationId == null) PhoneAccountRules.WORK_QUEUE_URI else {
            val uri = "pimote:${PhoneAccountRules.conversationHandleId(conversationId)}"
            if (PhoneAccountRules.parseDialUri(uri) != PhoneAccountRules.ParsedDial.Conversation(conversationId)) return "conversation_gone"
            uri
        }
        fun CallDirectory.hasTarget() = conversationId == null || (profileLoaded && openConversations.any { it.conversationId == conversationId })
        app.account(server).use { source ->
            val directory = source.calls.directory
            val ready = withTimeoutOrNull(12_000) {
                directory.first { book ->
                    book.voiceSupported == false || (book.voiceSupported == true && book.hasTarget() &&
                        book.openConversations.none { it.conversationId == conversationId && it.loading && it.features == null })
                }
            } ?: return if (directory.value.profileLoaded && !directory.value.hasTarget()) "conversation_gone" else "start_failed"
            if (ready.voiceSupported != true) return "start_failed"
            val placed = dialer.placeCall(source.calls, uri, fromWeb = true, allowTakeover = true) {
                val latest = directory.value
                !activity.isFinishing && activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) &&
                    authorized() && source.ws.state.value == WsState.Connected && latest.voiceSupported == true && latest.hasTarget()
            }
            if (!placed) return "start_failed"
            // Launch while the tap activity is foreground, before it finishes. A service
            // alone cannot reliably bring the call screen forward on modern Android.
            val call = dialer.currentCall ?: return null
            if (!call.fromCar) activity.startActivity(CallForegroundService.inCallIntent(activity, call))
            return null
        }
    }
}
