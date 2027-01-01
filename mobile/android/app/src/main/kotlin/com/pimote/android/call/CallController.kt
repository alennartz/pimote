package com.pimote.android.call

import android.os.Build
import com.pimote.android.net.WsClient
import com.pimote.android.net.WsState
import com.pimote.android.protocol.CallAbortCommand
import com.pimote.android.protocol.CallBindCommand
import com.pimote.android.protocol.CallBindErrorCodes
import com.pimote.android.protocol.CallBindResponseData
import com.pimote.android.protocol.CallConnectedCommand
import com.pimote.android.protocol.CallEndCommand
import com.pimote.android.protocol.CallEndReasonWire
import com.pimote.android.protocol.CallEndedEvent
import com.pimote.android.protocol.WorkspaceInfo
import com.pimote.android.protocol.OpenConversationCommand
import com.pimote.android.protocol.OpenConversationResponseData
import com.pimote.android.telephony.CallConnection
import com.pimote.android.util.L
import com.pimote.android.voice.PeerState
import com.pimote.android.voice.SpeechmuxPeer
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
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
    data object WorkQueue : ConversationTarget {
        const val NAME = "Work queue"
        const val ACTION = "Call $NAME"
    }
    data class ExistingConversation(val conversationId: String) : ConversationTarget
    data class NewConversationInWorkspace(val workspacePath: String) : ConversationTarget
}

sealed interface CallState {
    object Idle : CallState
    data class Dialing(val target: ConversationTarget) : CallState
    data class Binding(val conversationId: String?, val awaitingTakeover: Boolean = false) : CallState
    data class Negotiating(val conversationId: String) : CallState
    data class Active(val conversationId: String) : CallState {
        val startedAt = System.currentTimeMillis()
    }
    data class Ended(
        val conversationId: String?,
        val reason: CallEndReason,
        val serverId: String? = null,
        val webCallId: String? = null,
    ) : CallState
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

    fun startOutgoing(target: ConversationTarget, connection: CallConnection, fromCar: Boolean = false, webCallId: String? = null)
    fun endCurrentCall()
    fun confirmTakeover()
    fun abortRun()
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
    internal val failedAbortId = MutableStateFlow<String?>(null)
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
    private val canStartNewCall: (String) -> Boolean = { true },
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
    private data class Binding(val id: String, val conversationId: String, val signalUrl: String)

    private class Call(val connection: CallConnection, val car: Boolean, val target: ConversationTarget, val webCallId: String?) {
        lateinit var job: Job
        var conversationId: String? = null
        var binding: Binding? = null
        val takeover = CompletableDeferred<Unit>()
        var peer: SpeechmuxPeer? = null
        var localMute = false
    }

    private var current: Call? = null

    @Synchronized
    override fun startOutgoing(target: ConversationTarget, connection: CallConnection, fromCar: Boolean, webCallId: String?) {
        endCurrentCall()
        val call = Call(connection, fromCar, target, webCallId)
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
        signals.failedAbortId.value = null
        _isMicMuted.value = false
        _isHeld.value = false
        _audioRoute.value = null
        speaker.value = false
        _state.value = CallState.Dialing(target)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audioRouter?.start()
        connection.reportDialing()
        call.job.start()
    }

    private suspend fun openConversation(path: String): String? {
        val result = wsClient.request(OpenConversationCommand(newId(), path), OpenConversationResponseData.serializer())
        return result.data?.takeIf { result.success }?.also {
            onConversationOpened?.invoke(it.conversationId, it.workspacePath ?: path, it.workspace)
        }?.conversationId
    }

    private suspend fun connect(call: Call) = coroutineScope {
        if (call.target is ConversationTarget.NewConversationInWorkspace && !canStartNewCall(call.target.workspacePath)) {
            return@coroutineScope finish(call, CallEndReason.BIND_FAILED, failure = "New conversations do not support voice calls")
        }
        val requested = when (val target = call.target) {
            ConversationTarget.WorkQueue -> null
            is ConversationTarget.ExistingConversation -> target.conversationId
            is ConversationTarget.NewConversationInWorkspace -> openConversation(target.workspacePath)
                ?: return@coroutineScope finish(call, CallEndReason.BIND_FAILED)
        }
        synchronized(this@CallControllerImpl) {
            if (current !== call) return@coroutineScope
            call.conversationId = requested
            _state.value = CallState.Binding(requested)
        }

        // Speechmux can end the call before the bind reply tells us the canonical conversation.
        val earlyEnds = mutableMapOf<Pair<String, String?>, CallEndReason>()
        launch(start = CoroutineStart.UNDISPATCHED) {
            wsClient.events.filterIsInstance<CallEndedEvent>().collect { end ->
                val reason = when (end.reason) {
                    CallEndReasonWire.USER_HANGUP -> CallEndReason.USER_HANGUP
                    CallEndReasonWire.DISPLACED -> CallEndReason.DISPLACED
                    CallEndReasonWire.SERVER_ENDED -> CallEndReason.SERVER_ENDED
                    CallEndReasonWire.ERROR -> CallEndReason.PEER_FAILED
                }
                synchronized(this@CallControllerImpl) {
                    val binding = call.binding
                    if (binding == null) earlyEnds[end.conversationId to end.bindId] = reason
                    else if (end.conversationId == binding.conversationId && (end.bindId == null || end.bindId == binding.id)) {
                        finish(call, reason, remote = true)
                    }
                }
            }
        }
        val binding = bind(call, requested) ?: return@coroutineScope
        val id = binding.conversationId
        synchronized(this@CallControllerImpl) {
            if (current !== call) return@coroutineScope
            val end = earlyEnds[id to binding.id] ?: earlyEnds[id to null]
            if (end != null) return@coroutineScope finish(call, end, remote = true)
        }
        val peer = peerFactory(binding.signalUrl)
        synchronized(this@CallControllerImpl) {
            if (current !== call) {
                peer.disconnect()
                return@coroutineScope
            }
            call.peer = peer
            updateAudio(call)
            _state.value = CallState.Negotiating(id)
        }
        peer.connect(binding.signalUrl, id)
        launch(start = CoroutineStart.UNDISPATCHED) {
            // A SpeechMux bye closes only the media leg. Only Pimote's call_ended
            // confirms that the binding has already been released.
            when (peer.state.first { it is PeerState.Failed || it is PeerState.Closed }) {
                PeerState.Closed -> finish(call, CallEndReason.SERVER_ENDED)
                else -> finish(call, CallEndReason.PEER_FAILED)
            }
        }
        if (synchronized(this@CallControllerImpl) { current !== call }) return@coroutineScope
        val connected = wsClient.request(CallConnectedCommand(newId(), binding.conversationId, binding.id), Unit.serializer())
        if (!connected.success) return@coroutineScope finish(call, CallEndReason.BIND_FAILED)
        synchronized(this@CallControllerImpl) {
            if (current !== call) return@coroutineScope
            call.connection.reportActive()
            if (call.car && call.target != ConversationTarget.WorkQueue) onDriveActive(id)
            _state.value = CallState.Active(id)
        }
    }

    private suspend fun bind(call: Call, id: String?): Binding? {
        // A handset call can explicitly transfer an existing binding. An in-car request
        // must never take the microphone away from another client.
        var force = false
        while (true) {
            if (synchronized(this) { current !== call }) return null
            val command = CallBindCommand(
                newId(), conversationId = id, queue = true.takeIf { call.target == ConversationTarget.WorkQueue },
                force = force, car = true.takeIf { call.car },
            )
            // Drain the bounded request even if the driver hangs up: the server may have
            // granted the call. Only a confirmed binding may be released.
            val result = withContext(NonCancellable) {
                wsClient.request(command, CallBindResponseData.serializer(), timeoutMillis = 30_000)
            }
            val data = result.data
            if (result.success && data != null && data.conversationId.isNotBlank()) {
                val binding = Binding(command.id, data.conversationId, data.webrtcSignalUrl)
                synchronized(this) {
                    if (current !== call) {
                        release(binding)
                        return null
                    }
                    call.conversationId = data.conversationId
                    call.binding = binding
                }
                return binding
            }
            val reason = when (result.error) {
                CallBindErrorCodes.OWNED -> when {
                    force -> CallEndReason.BIND_FAILED
                    call.car || !allowTakeover -> CallEndReason.IN_USE
                    awaitTakeover(call) -> {
                        force = true
                        continue
                    }
                    else -> CallEndReason.IN_USE
                }
                CallBindErrorCodes.CONVERSATION_NOT_FOUND -> CallEndReason.CONVERSATION_GONE
                else -> CallEndReason.BIND_FAILED
            }
            val failure = if (result.error == CallBindErrorCodes.UNSUPPORTED_CONVERSATION) "This conversation does not support voice calls" else null
            finish(call, reason, failure = failure)
            return null
        }
    }

    private suspend fun awaitTakeover(call: Call): Boolean {
        synchronized(this) {
            if (current !== call) return false
            _state.value = CallState.Binding(call.conversationId, awaitingTakeover = true)
        }
        if (withTimeoutOrNull(30_000) { call.takeover.await() } == null) return false
        synchronized(this) {
            if (current !== call) return false
            _state.value = CallState.Binding(call.conversationId)
        }
        return true
    }

    @Synchronized
    override fun confirmTakeover() {
        if ((_state.value as? CallState.Binding)?.awaitingTakeover == true) current?.takeover?.complete(Unit)
    }

    private fun release(binding: Binding) {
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
        if (reason == CallEndReason.CONVERSATION_GONE) call.conversationId?.let(onConversationGone)
        _state.value = CallState.Ended(call.conversationId, reason, serverId, call.webCallId)
    }

    @Synchronized
    override fun endCurrentCall() {
        current?.let { finish(it, CallEndReason.USER_HANGUP) }
    }

    @Synchronized
    override fun abortRun() {
        val call = current ?: return
        val binding = call.binding ?: return
        signals.failedAbortId.value = null
        scope.launch(call.job) {
            val command = CallAbortCommand(newId(), binding.conversationId)
            val success = try {
                wsClient.request(command, Unit.serializer()).success
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
            synchronized(this@CallControllerImpl) {
                if (current === call) signals.failedAbortId.value = command.id.takeUnless { success }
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
