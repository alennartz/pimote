package com.pimote.android.car

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import com.pimote.android.app.pimoteContainer
import com.pimote.android.call.CallState
import com.pimote.android.net.WsState
import com.pimote.android.protocol.GetRotationCommand
import com.pimote.android.protocol.RotationChangedEvent
import com.pimote.android.protocol.RotationSnapshot
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.NativeAccount
import kotlinx.coroutines.flow.flatMapLatest
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn

internal data class CarStatus(
    val account: String? = null,
    val callId: String? = null,
    val otherServerBusy: Boolean = false,
    val loaded: Boolean = false,
    val signInRequired: Boolean = false,
    val connection: WsState = WsState.Disconnected,
    val directory: CallDirectory = CallDirectory(),
    val call: CallState = CallState.Idle,
    val redial: String? = null,
    val muted: Boolean = false,
    val systemMuted: Boolean = false,
    val held: Boolean = false,
    val rotation: RotationSnapshot? = null,
    val rotationFailed: Boolean = false,
) {
    val inCall get() = call !is CallState.Idle && call !is CallState.Ended
    val ready get() = loaded && !signInRequired && account != null && connection == WsState.Connected &&
        directory.voiceSupported == true && directory.profileLoaded
    val contacts by lazy { VoiceDirectory(directory, redial) }
    val queue by lazy { contacts.queue(rotation?.rows.orEmpty()) }
}

internal interface CarCalls {
    val status: StateFlow<CarStatus>
    fun missingPermission(): String?
    suspend fun dial(account: String, target: CarTarget, confirmed: Boolean): Boolean
    fun retry()
    fun mute(status: CarStatus, muted: Boolean)
    fun end(status: CarStatus)
}

internal class DriveHistory(context: Context) {
    private val history = context.getSharedPreferences("car_redial", Context.MODE_PRIVATE)
    fun last(key: String): String? = history.getString(key, null)
    fun remember(key: String, sessionId: String) {
        history.edit { putString(key, sessionId) }
    }
}

internal class ProjectedCalls(context: Context, scope: CoroutineScope) : CarCalls {
    private val app = context.applicationContext
    private val container = app.pimoteContainer
    private val controller = container.callController
    private val settings = container.settings
    private val accounts = container.directory(settings.current).stateIn(scope, SharingStarted.Eagerly, null)

    private data class Rotation(val snapshot: RotationSnapshot?)

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private fun profile(account: NativeAccount): kotlinx.coroutines.flow.Flow<CarStatus> {
        val ws = account.ws
        val rotation = ws.state.transformLatest { socket ->
            emit(null)
            if (socket != WsState.Connected) return@transformLatest
            ws.events.filterIsInstance<RotationChangedEvent>().map { Unit }.onStart { emit(Unit) }
                .conflate().collect {
                    val snapshot = try {
                        ws.request(GetRotationCommand(UUID.randomUUID().toString()), RotationSnapshot.serializer()).data
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        null
                    }
                    emit(Rotation(snapshot))
                }
        }
        return combine(ws.state, account.repository.directory, rotation) { socket, book, result ->
            CarStatus(account = account.config.id, loaded = true, connection = socket, directory = book,
                rotation = result?.snapshot, rotationFailed = result != null && result.snapshot == null)
        }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private val profile = accounts.flatMapLatest { account ->
        if (account == null) {
            combine(settings.loaded, settings.current, container.access.signedIn) { loaded, selected, grants ->
                CarStatus(
                    account = selected?.id, loaded = loaded,
                    signInRequired = selected?.oauth == true && grants[selected.id] == false,
                )
            }
        } else profile(account).onStart { emit(CarStatus(account = account.config.id)) }
    }

    override val status = combine(
        profile, controller.state, controller.isMicMuted, controller.isHeld, controller.audioRoute,
    ) { state, call, muted, held, route ->
        val presentation = container.dialer.currentCall
        val sameServer = presentation != null && presentation.serverId == state.account
        state.copy(
            call = if (sameServer || (call is CallState.Ended && call.serverId == state.account)) call else CallState.Idle,
            callId = presentation?.id?.takeIf { sameServer },
            otherServerBusy = !sameServer && call !is CallState.Ended && call !is CallState.Idle,
            redial = state.account?.let(container.driveHistory::last),
            muted = muted, held = held, systemMuted = route?.isMuted == true,
        )
    }.stateIn(scope, SharingStarted.Eagerly, CarStatus())

    override fun missingPermission() = app.missingCallPermission()

    override suspend fun dial(account: String, target: CarTarget, confirmed: Boolean): Boolean {
        val source = accounts.value?.takeIf { it.config.id == account } ?: return false
        return container.dialer.placeCall(source.calls, target.uri, fromCar = true) {
            val latest = status.value
            val current = if (target.queued) latest.queue.find { it.uri == target.uri }
                else VoiceDirectory(source.repository.directory.value).find(target.uri)
            settings.current.value == source.config && source.config.hasRequiredGrant(container.access.signedIn.value) &&
                source.ws.state.value == WsState.Connected && missingPermission() == null &&
                latest.account == account && current != null && !current.loading && (!current.busy || confirmed)
        }
    }

    override fun retry() {
        val account = accounts.value ?: return
        if (container.callServerId == account.config.id || settings.current.value != account.config ||
            !account.config.hasRequiredGrant(container.access.signedIn.value)
        ) return
        account.ws.disconnect()
        account.ws.connect(account.config.pimoteOrigin, account.config.user)
    }

    override fun mute(status: CarStatus, muted: Boolean) {
        container.muteCall(status.account ?: return, status.callId ?: return, muted)
    }

    override fun end(status: CarStatus) {
        container.endCall(status.account ?: return, status.callId ?: return)
    }
}

internal fun Context.missingCallPermission(): String? {
    fun missing(permission: String) = ContextCompat.checkSelfPermission(this, permission) != PackageManager.PERMISSION_GRANTED
    return when {
        missing(Manifest.permission.RECORD_AUDIO) -> "Microphone"
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && missing(Manifest.permission.BLUETOOTH_CONNECT) -> "Nearby devices"
        else -> null
    }
}
