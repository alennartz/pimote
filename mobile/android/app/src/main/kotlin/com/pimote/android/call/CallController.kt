package com.pimote.android.call

import android.os.Build
import com.pimote.android.net.WsClient
import com.pimote.android.net.WsState
import com.pimote.android.protocol.CallAbortCommand
import com.pimote.android.protocol.CallBindCommand
import com.pimote.android.protocol.CallBindErrorCodes
import com.pimote.android.protocol.CallBindResponseData
import com.pimote.android.protocol.CallEndCommand
import com.pimote.android.protocol.CallEndReasonWire
import com.pimote.android.protocol.CallEndedEvent
import com.pimote.android.protocol.WorkspaceInfo
import com.pimote.android.protocol.OpenConversationCommand
import com.pimote.android.protocol.OpenConversationResponseData
import com.pimote.android.protocol.OpenVoiceInterpreterCommand
import com.pimote.android.protocol.OpenVoiceInterpreterResponseData
import com.pimote.android.telephony.CallConnection
import com.pimote.android.util.L
import com.pimote.android.voice.PeerState
import com.pimote.android.voice.SpeechmuxPeer
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.builtins.serializer

sealed interface ConversationTarget {
    data object VoiceInterpreter : ConversationTarget {
        const val NAME = "Voice Interpreter"
        const val ACTION = "Call $NAME"
    }
    data class ExistingConversation(val conversationId: String) : ConversationTarget
    data class NewConversationInWorkspace(val workspacePath: String) : ConversationTarget
}

sealed interface CallState {
    object Idle : CallState
    data class Dialing(val target: ConversationTarget) : CallState
    data class Binding(val conversationId: String) : CallState
    data class Negotiating(val conversationId: String) : CallState
    data class Active(val conversationId: String) : CallState {
        val startedAt = System.currentTimeMillis()
    }
    data class Ended(val conversationId: String?, val reason: CallEndReason, val serverId: String? = null) : CallState
}

enum class CallEndReason {
    USER_HANGUP, REMOTE_HANGUP, DISPLACED, SERVER_ENDED, PEER_FAILED, BIND_FAILED, CONVERSATION_GONE, IN_USE,
}

data class AudioRouteSnapshot(
    val isMuted: Boolean,
    val route: AudioRoute,
    val supportedRoutes: Set<AudioRoute>,
)

enum class AudioRoute { EARPIECE, SPEAKER, BLUETOOTH, WIRED_HEADSET, STREAMING }

interface CallController {
    val state: StateFlow<CallState>
    val isMicMuted: StateFlow<Boolean>
    val isHeld: StateFlow<Boolean>
    val audioRoute: StateFlow<AudioRouteSnapshot?>
    val isSpeakerphoneOn: StateFlow<Boolean>

    fun startOutgoing(target: ConversationTarget, connection: CallConnection, fromCar: Boolean = false)
    fun endCurrentCall()
    fun abortInterpreter()
    fun onAppShutdown()
    fun setMicMuted(muted: Boolean)
    fun setHeld(held: Boolean)
    fun onAudioStateChanged(audioState: AudioRouteSnapshot)
    fun setAudioRoute(route: AudioRoute)
    fun setSpeakerphone(enabled: Boolean)
}

/** Shared across admissions; only the current Telecom controller can publish changes. */
class CallSignals {
    internal val phase = MutableStateFlow<CallState>(CallState.Idle)
    internal val abortFailed = MutableStateFlow(false)
    internal val muted = MutableStateFlow(false)
    internal val held = MutableStateFlow(false)
    internal val route = MutableStateFlow<AudioRouteSnapshot?>(null)
    internal val speaker = MutableStateFlow(false)
    val state = phase.asStateFlow()
    val isMicMuted = muted.asStateFlow()
    val isHeld = held.asStateFlow()
    val audioRoute = route.asStateFlow()
    val isSpeakerphoneOn = speaker.asStateFlow()
}

/** Owns the single voice call across screen, activity and projection lifetimes. */
class CallControllerImpl(
    private val wsClient: WsClient,
    private val peerFactory: (signalUrl: String) -> SpeechmuxPeer,
    private val scope: CoroutineScope,
    private val audioRouter: CallAudioRouter? = null,
    /** Invoked after `open_conversation` creates a new conversation so local state stays in sync. */
    private val onConversationOpened: ((conversationId: String, workspacePath: String, workspace: WorkspaceInfo?) -> Unit)? = null,
    private val canStartNewCall: () -> Boolean = { true },
    private val signals: CallSignals = CallSignals(),
    private val serverId: String? = null,
    private val allowTakeover: Boolean = false,
    private val onConversationGone: (String) -> Unit = {},
    private val onDriveActive: (String) -> Unit = {},
) : CallController {
    private val _state = signals.phase
    override val state = signals.state
    private val _isMicMuted = signals.muted
    override val isMicMuted = signals.isMicMuted
    private val _isHeld = signals.held
    override val isHeld = signals.isHeld
    private val _audioRoute = signals.route
    override val audioRoute = signals.audioRoute
    private val speaker = signals.speaker
    override val isSpeakerphoneOn = signals.isSpeakerphoneOn

    // Identity, not conversation id, distinguishes two successive attempts on the same workspace.
    // All transitions synchronize on the controller. Network and ICE waits never hold it.
    private class Call(val connection: CallConnection, val car: Boolean, val target: ConversationTarget) {
        lateinit var job: Job
        var conversationId: String? = null
        var binding: CallBindCommand? = null
        var peer: SpeechmuxPeer? = null
        var localMute = false
    }

    private var current: Call? = null

    @Synchronized
    override fun startOutgoing(target: ConversationTarget, connection: CallConnection, fromCar: Boolean) {
        endCurrentCall()
        val call = Call(connection, fromCar, target)
        call.job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                connect(call)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                L.w("Call", "Voice setup failed", error)
                synchronized(this@CallControllerImpl) {
                    finish(call, if (call.binding == null) CallEndReason.BIND_FAILED else CallEndReason.PEER_FAILED)
                }
            }
        }
        current = call
        signals.abortFailed.value = false
        _isMicMuted.value = false
        _isHeld.value = false
        _audioRoute.value = null
        speaker.value = false
        _state.value = CallState.Dialing(target)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audioRouter?.start()
        connection.reportDialing()
        call.job.start()
    }

    private suspend fun resolve(target: ConversationTarget): String? = when (target) {
        ConversationTarget.VoiceInterpreter -> {
            val result = wsClient.request(OpenVoiceInterpreterCommand(newId()), OpenVoiceInterpreterResponseData.serializer())
            result.data?.conversationId?.takeIf { result.success && it.isNotBlank() }
        }
        is ConversationTarget.ExistingConversation -> target.conversationId
        is ConversationTarget.NewConversationInWorkspace -> {
            val result = wsClient.request(
                OpenConversationCommand(newId(), target.workspacePath), OpenConversationResponseData.serializer(),
            )
            result.data?.takeIf { result.success }?.also {
                onConversationOpened?.invoke(it.conversationId, it.workspacePath ?: target.workspacePath, it.workspace)
            }?.conversationId
        }
    }

    private suspend fun connect(call: Call) = coroutineScope {
        if (call.target is ConversationTarget.NewConversationInWorkspace && !canStartNewCall()) {
            return@coroutineScope finish(call, CallEndReason.BIND_FAILED, failure = "New conversations do not support voice calls")
        }
        val id = resolve(call.target) ?: return@coroutineScope finish(call, CallEndReason.BIND_FAILED)
        synchronized(this@CallControllerImpl) {
            if (current !== call) return@coroutineScope
            call.conversationId = id
            _state.value = CallState.Binding(id)
        }
        // Speechmux can end the call before the bind reply, or while ICE is still connecting.
        launch(start = CoroutineStart.UNDISPATCHED) {
            val end = wsClient.events.filterIsInstance<CallEndedEvent>().first { it.conversationId == id }
            val reason = when (end.reason) {
                CallEndReasonWire.USER_HANGUP -> CallEndReason.USER_HANGUP
                CallEndReasonWire.DISPLACED -> CallEndReason.DISPLACED
                CallEndReasonWire.SERVER_ENDED -> CallEndReason.SERVER_ENDED
                CallEndReasonWire.ERROR -> CallEndReason.PEER_FAILED
            }
            finish(call, reason, remote = true)
        }
        val data = bind(call, id) ?: return@coroutineScope
        val peer = peerFactory(data.webrtcSignalUrl)
        synchronized(this@CallControllerImpl) {
            if (current !== call) {
                peer.disconnect()
                return@coroutineScope
            }
            call.peer = peer
            updateAudio(call)
            _state.value = CallState.Negotiating(id)
        }
        peer.connect(data.webrtcSignalUrl, id)
        synchronized(this@CallControllerImpl) {
            if (current !== call) return@coroutineScope
            call.connection.reportActive()
            if (call.car && call.target != ConversationTarget.VoiceInterpreter) onDriveActive(id)
            _state.value = CallState.Active(id)
        }
        when (peer.state.first { it is PeerState.Failed || it is PeerState.Closed }) {
            // A SpeechMux bye closes only the media leg. Only Pimote's call_ended
            // confirms that the binding has already been released.
            PeerState.Closed -> finish(call, CallEndReason.SERVER_ENDED)
            else -> finish(call, CallEndReason.PEER_FAILED)
        }
    }

    private suspend fun bind(call: Call, id: String): CallBindResponseData? {
        // A handset call can explicitly transfer an existing binding. An in-car request
        // must never take the microphone away from another client.
        val attempts = if (call.car || !allowTakeover) listOf(false) else listOf(false, true)
        for (force in attempts) {
            if (synchronized(this) { current !== call }) return null
            val command = CallBindCommand(newId(), id, force, car = true.takeIf { call.car })
            // Drain the bounded request even if the driver hangs up: the server may have
            // granted the call. Only a confirmed binding may be released.
            val result = withContext(NonCancellable) {
                wsClient.request(command, CallBindResponseData.serializer())
            }
            if (result.success && result.data != null) {
                synchronized(this) {
                    if (current !== call) {
                        release(command)
                        return null
                    }
                    call.binding = command
                }
                return result.data
            }
            val reason = when (result.error) {
                CallBindErrorCodes.OWNED -> if (call.car || !allowTakeover) CallEndReason.IN_USE else continue
                CallBindErrorCodes.CONVERSATION_NOT_FOUND -> CallEndReason.CONVERSATION_GONE
                else -> CallEndReason.BIND_FAILED
            }
            val failure = if (result.error == CallBindErrorCodes.UNSUPPORTED_CONVERSATION) "This conversation does not support voice calls" else null
            finish(call, reason, failure = failure)
            return null
        }
        finish(call, CallEndReason.BIND_FAILED)
        return null
    }

    private fun release(binding: CallBindCommand) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            runCatching {
                // The WebRTC leg can outlive a cellular handoff or a transfer.
                if (wsClient.state.value != WsState.Connected) {
                    val ready = withTimeoutOrNull(30_000) {
                        wsClient.state.first { it == WsState.Connected || it == WsState.Disconnected }
                    }
                    if (ready != WsState.Connected) return@launch
                }
                wsClient.send(CallEndCommand(newId(), binding.conversationId, bindId = binding.id))
            }.onFailure { L.w("Call", "Could not release voice call", it) }
        }
    }

    @Synchronized
    private fun finish(call: Call, reason: CallEndReason, remote: Boolean = false, failure: String? = null) {
        if (current !== call) return
        current = null
        call.job.cancel()
        if (!remote) call.binding?.let(::release)
        runCatching { call.peer?.disconnect() }.onFailure { L.w("Call", "Could not close media", it) }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audioRouter?.stop()
        runCatching {
            when (reason) {
                CallEndReason.USER_HANGUP -> call.connection.disconnectAsLocalHangup()
                CallEndReason.DISPLACED, CallEndReason.SERVER_ENDED, CallEndReason.REMOTE_HANGUP ->
                    call.connection.disconnectAsRemoteEnded(reason)
                else -> call.connection.disconnectWithError(failure ?: reason.name.lowercase())
            }
        }.onFailure { L.w("Call", "Could not disconnect Telecom", it) }
        if (reason == CallEndReason.CONVERSATION_GONE && call.target != ConversationTarget.VoiceInterpreter) call.conversationId?.let(onConversationGone)
        _state.value = CallState.Ended(call.conversationId, reason, serverId)
    }

    @Synchronized
    override fun endCurrentCall() {
        current?.let { finish(it, CallEndReason.USER_HANGUP) }
    }

    @Synchronized
    override fun abortInterpreter() {
        val call = current ?: return
        if (call.target != ConversationTarget.VoiceInterpreter) return
        val binding = call.binding ?: return
        signals.abortFailed.value = false
        scope.launch(call.job) {
            val success = try {
                wsClient.request(CallAbortCommand(newId(), binding.conversationId), Unit.serializer()).success
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
            synchronized(this@CallControllerImpl) {
                if (current === call) signals.abortFailed.value = !success
            }
        }
    }

    @Synchronized
    override fun onAppShutdown() {
        endCurrentCall()
        _state.value = CallState.Idle
    }

    @Synchronized
    override fun onAudioStateChanged(audioState: AudioRouteSnapshot) {
        _audioRoute.value = audioState
        speaker.value = audioState.route == AudioRoute.SPEAKER
        current?.let(::updateAudio)
    }

    @Synchronized
    override fun setMicMuted(muted: Boolean) {
        val call = current ?: return
        call.localMute = muted
        updateAudio(call)
    }

    @Synchronized
    override fun setHeld(held: Boolean) {
        val call = current ?: return
        _isHeld.value = held
        updateAudio(call)
    }

    private fun updateAudio(call: Call) {
        val held = _isHeld.value
        _isMicMuted.value = call.localMute || _audioRoute.value?.isMuted == true
        call.peer?.setMicMuted(held || _isMicMuted.value)
        call.peer?.pausePlayback(held)
    }

    @Synchronized
    override fun setAudioRoute(route: AudioRoute) {
        current?.connection?.setAudioRoute(route)
    }

    override fun setSpeakerphone(enabled: Boolean) {
        val available = _audioRoute.value?.supportedRoutes.orEmpty()
        val preferred = listOf(AudioRoute.BLUETOOTH, AudioRoute.WIRED_HEADSET, AudioRoute.EARPIECE)
        setAudioRoute(if (enabled) AudioRoute.SPEAKER else preferred.firstOrNull { it in available } ?: AudioRoute.EARPIECE)
    }

    private fun newId() = UUID.randomUUID().toString()
}
