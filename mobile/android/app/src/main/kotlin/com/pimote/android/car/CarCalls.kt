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
import com.pimote.android.settings.Settings
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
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
    val loaded: Boolean = false,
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
    val ready get() = loaded && account != null && connection == WsState.Connected &&
        directory.voiceSupported == true && directory.profileLoaded
    val contacts by lazy { VoiceDirectory(directory, redial) }
    val queue by lazy { contacts.queue(rotation?.rows.orEmpty()) }
}

internal interface CarCalls {
    val status: StateFlow<CarStatus>
    fun missingPermission(): String?
    suspend fun dial(uri: String): Boolean
    fun retry()
    fun mute(muted: Boolean)
    fun end()
}

internal val Settings.Config.driveKey get() = "$pimoteOrigin\n$user"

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
    private val ws = container.wsClient
    private val settings = container.settings
    private val directory = container.sessionRepository.directory
    private data class Rotation(val account: String, val snapshot: RotationSnapshot?)

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private val rotation = combine(settings.current, ws.state) { config, socket ->
        config?.driveKey?.takeIf { socket == WsState.Connected }
    }.distinctUntilChanged().transformLatest { account ->
        emit(null)
        if (account == null) return@transformLatest
        ws.events.filterIsInstance<RotationChangedEvent>().map { Unit }.onStart { emit(Unit) }
            .conflate().collect {
                val snapshot = try {
                    ws.request(GetRotationCommand(UUID.randomUUID().toString()), RotationSnapshot.serializer()).data
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
                emit(Rotation(account, snapshot))
            }
    }
    private val profile = combine(settings.loaded, settings.current, ws.state, directory, rotation) { loaded, config, socket, book, result ->
        val current = result?.takeIf { it.account == config?.driveKey && socket == WsState.Connected }
        CarStatus(config?.driveKey, loaded, socket, book,
            rotation = current?.snapshot, rotationFailed = current != null && current.snapshot == null)
    }
    override val status = combine(
        profile, controller.state, controller.isMicMuted, controller.isHeld, controller.audioRoute,
    ) { state, call, muted, held, route ->
        state.copy(
            call = call, redial = state.account?.let(container.driveHistory::last),
            muted = muted, held = held, systemMuted = route?.isMuted == true,
        )
    }.stateIn(scope, SharingStarted.Eagerly, CarStatus())

    override fun missingPermission() = app.missingCallPermission()

    override suspend fun dial(uri: String): Boolean {
        if (ws.state.value != WsState.Connected || missingPermission() != null) return false
        return container.dialer.placeCall(uri, fromCar = true)
    }

    override fun retry() {
        val config = settings.current.value ?: return
        if (status.value.inCall) return
        ws.disconnect()
        ws.connect(config.pimoteOrigin, config.user)
    }

    override fun mute(muted: Boolean) = controller.setMicMuted(muted)
    override fun end() = controller.endCurrentCall()
}

internal fun Context.missingCallPermission(): String? {
    fun missing(permission: String) = ContextCompat.checkSelfPermission(this, permission) != PackageManager.PERMISSION_GRANTED
    return when {
        missing(Manifest.permission.RECORD_AUDIO) -> "Microphone"
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && missing(Manifest.permission.BLUETOOTH_CONNECT) -> "Nearby devices"
        else -> null
    }
}
