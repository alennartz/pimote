package com.pimote.android.telephony

import android.telecom.DisconnectCause
import androidx.core.telecom.CallControlResult
import androidx.core.telecom.CallControlScope
import androidx.core.telecom.CallEndpointCompat
import com.pimote.android.call.AudioRoute
import com.pimote.android.call.AudioRouteSnapshot
import com.pimote.android.call.CallController
import com.pimote.android.call.CallEndReason
import com.pimote.android.call.ConversationTarget
import com.pimote.android.util.L
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** One outgoing call. Telecom may disconnect even before the caller resumes from admission. */
internal class PimoteConnection(
    private val controller: CallController,
    private val scope: CoroutineScope,
) : CallConnection {
    private val ready = CompletableDeferred<Boolean>()
    private val ended = CompletableDeferred<Unit>()
    private val routeChosen = AtomicBoolean()
    private var cancelledBeforeAdmission = false
    @Volatile private var held = false
    @Volatile private var control: CallControlScope? = null
    @Volatile private var endpoints: List<CallEndpointCompat> = emptyList()

    val closed: Boolean get() = ended.isCompleted
    @Volatile var presentation: CallPresentation? = null
        private set

    @Synchronized
    fun attach(scope: CallControlScope) {
        if (cancelledBeforeAdmission) scope.finish(DisconnectCause.LOCAL)
        if (closed) return
        control = scope
        ready.complete(true)
    }

    suspend fun dispatch(
        target: ConversationTarget,
        startForeground: () -> Unit,
        describe: () -> CallPresentation?,
    ): Boolean {
        try {
            if (!ready.await()) return false
            val caller = currentCoroutineContext()
            synchronized(this) {
                if (closed) return false
                caller.ensureActive()
                val call = describe()
                if (call == null) {
                    abort()
                    return false
                }
                presentation = call
                controller.startOutgoing(target, this, fromCar = call.handsFree, webCallId = call.id.takeIf { call.fromWeb })
                if (!closed) {
                    if (held) controller.setHeld(true)
                    val audio = checkNotNull(control).watchAudio()
                    ended.invokeOnCompletion { audio.cancel() }
                    startForeground()
                }
                return true
            }
        } catch (e: CancellationException) {
            abort()
            throw e
        } catch (e: Exception) {
            L.w("Tel", "Could not start voice call", e)
            abort()
            return false
        }
    }

    // Core-Telecom already placed an outgoing call in the dialing state at admission.
    override fun reportDialing() = Unit

    override fun reportActive() {
        val call = control ?: return
        call.launch {
            if (closed || held) return@launch
            if (!request("activate") { call.setActive() } && !held) abort()
        }
    }

    @Synchronized
    fun setHeld(value: Boolean) {
        if (closed || held == value) return
        held = value
        if (presentation != null) controller.setHeld(value)
    }

    private fun CallControlScope.watchAudio() = scope.launch {
        try {
            combine(
                currentCallEndpoint,
                availableEndpoints.onStart { emit(emptyList()) },
                isMuted.onStart { emit(false) },
            ) { current, available, muted ->
                val route = current.route() ?: return@combine null
                val routes = available.mapNotNull { it.route() }.toSet()
                available to AudioRouteSnapshot(muted, route, routes)
            }.filterNotNull().collect { (available, snapshot) -> updateAudio(available, snapshot) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            L.w("Tel", "Lost call audio state", e)
            abort()
        }
    }

    @Synchronized
    private fun updateAudio(available: List<CallEndpointCompat>, snapshot: AudioRouteSnapshot) {
        if (closed) return
        endpoints = available
        controller.onAudioStateChanged(snapshot)
        if (presentation?.fromCar != true) return
        // Some head units expose HFP only after dialing. Never undo a subsequent user handoff.
        if (snapshot.route == AudioRoute.BLUETOOTH) {
            routeChosen.set(true)
        } else if ((snapshot.route == AudioRoute.EARPIECE || snapshot.route == AudioRoute.SPEAKER) &&
            AudioRoute.BLUETOOTH in snapshot.supportedRoutes && routeChosen.compareAndSet(false, true)
        ) {
            setAudioRoute(AudioRoute.BLUETOOTH)
        }
    }

    override fun setAudioRoute(route: AudioRoute) {
        val call = control ?: return
        routeChosen.set(true)
        call.launch {
            if (closed) return@launch
            val endpoint = endpoints.firstOrNull { it.route() == route } ?: return@launch
            request("change audio endpoint") { call.requestEndpointChange(endpoint) }
        }
    }

    // A remote request completes Telecom's own transaction. Do not echo it back as disconnect().
    @Synchronized
    fun disconnectedByTelecom() = close(cause = null, stopController = true)

    @Synchronized
    private fun abort() = close(DisconnectCause.LOCAL, stopController = true)

    override fun disconnectAsLocalHangup() = close(DisconnectCause.LOCAL)
    override fun disconnectWithError(reason: String) = close(DisconnectCause.LOCAL)
    override fun disconnectAsRemoteEnded(reason: CallEndReason) = close(DisconnectCause.REMOTE)

    // Controller callbacks run under the controller's lock; they must not acquire this monitor.
    private fun close(cause: Int?, stopController: Boolean = false) {
        if (!ended.complete(Unit)) return
        val started = presentation != null
        presentation = null
        ready.complete(false)
        if (stopController && started) controller.endCurrentCall()
        if (cause != null) {
            // An in-flight addCall cannot be withdrawn. Release any late controls without dialing.
            cancelledBeforeAdmission = control == null
            control?.finish(cause)
        }
    }

    private fun CallControlScope.finish(cause: Int) {
        launch {
            // A failing child unwinds addCall even if Telecom never answers the disconnect.
            check(request("disconnect") { disconnect(DisconnectCause(cause)) })
        }
    }

    private suspend fun request(operation: String, perform: suspend () -> CallControlResult): Boolean {
        val result = try {
            withTimeoutOrNull(5_000) { perform() }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            L.w("Tel", "Could not $operation", e)
            return false
        }
        if (result is CallControlResult.Success) return true
        L.w("Tel", "Could not $operation: ${result ?: "timeout"}")
        return false
    }
}

private fun CallEndpointCompat.route(): AudioRoute? = when (type) {
    CallEndpointCompat.TYPE_EARPIECE -> AudioRoute.EARPIECE
    CallEndpointCompat.TYPE_SPEAKER -> AudioRoute.SPEAKER
    CallEndpointCompat.TYPE_BLUETOOTH -> AudioRoute.BLUETOOTH
    CallEndpointCompat.TYPE_WIRED_HEADSET -> AudioRoute.WIRED_HEADSET
    CallEndpointCompat.TYPE_STREAMING -> AudioRoute.STREAMING
    else -> null
}
