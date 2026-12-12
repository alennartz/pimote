package com.pimote.android.app

import android.content.Context
import android.os.Build
import androidx.car.app.connection.CarConnection
import androidx.lifecycle.asFlow
import com.pimote.android.call.CallAudioRouter
import com.pimote.android.call.CallController
import com.pimote.android.call.CallControllerImpl
import com.pimote.android.call.CallEndReason
import com.pimote.android.call.CallForegroundService
import com.pimote.android.call.CallState
import com.pimote.android.call.ProximityScreenLock
import com.pimote.android.call.shouldHoldProximityLock
import com.pimote.android.contacts.ContactSyncRunner
import com.pimote.android.car.DriveHistory
import com.pimote.android.car.driveKey
import com.pimote.android.net.AccessAuthInterceptor
import com.pimote.android.net.AndroidNetworkAvailabilityMonitor
import com.pimote.android.net.OkHttpWsTransport
import com.pimote.android.net.WsClient
import com.pimote.android.net.WsClientImpl
import com.pimote.android.session.SessionRepository
import com.pimote.android.session.SessionRepositoryImpl
import com.pimote.android.settings.Settings
import com.pimote.android.settings.SettingsImpl
import com.pimote.android.shortcuts.AndroidShortcutManagerFacade
import com.pimote.android.shortcuts.ShortcutManagerFacade
import com.pimote.android.shortcuts.ShortcutsRunner
import com.pimote.android.telephony.AndroidTelecomFacade
import com.pimote.android.telephony.CallDialer
import com.pimote.android.util.L
import com.pimote.android.voice.SpeechmuxPeer
import com.pimote.android.voice.SpeechmuxPeerImpl
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import org.webrtc.PeerConnectionFactory
import org.webrtc.audio.JavaAudioDeviceModule

/** Process-wide dependencies for the handset and the projected app. */
class AppContainer(private val appContext: Context) {
    val applicationScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val settings: Settings = SettingsImpl(appContext, applicationScope)

    /**
     * Process-wide OkHttp client. The [AccessAuthInterceptor] reads the
     * current Cloudflare Access service-token credentials from [settings]
     * on every request, so the same client is safe to reuse across the
     * WebSocket transport, the speechmux signaling socket, and any future
     * REST callers — credential changes take effect on the next request
     * without reconstructing the client.
     */
    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .addInterceptor(AccessAuthInterceptor(settings.current))
        .build()

    val wsClient: WsClient = WsClientImpl(
        transport = OkHttpWsTransport(httpClient),
        networkMonitor = AndroidNetworkAvailabilityMonitor(appContext),
        scope = applicationScope,
    )

    val sessionRepository: SessionRepository = SessionRepositoryImpl(wsClient, applicationScope)

    private var connectionSettings: Settings.Config? = null

    @Synchronized
    fun applyConnectionSettings() {
        val config = settings.current.value
        if (config == connectionSettings) return
        if (connectionSettings != null) {
            wsClient.disconnect()
            sessionRepository.stop()
        }
        connectionSettings = config
        if (config != null) {
            sessionRepository.start()
            wsClient.connect(config.pimoteOrigin, config.user)
        }
    }

    val contactSyncRunner: ContactSyncRunner =
        ContactSyncRunner(appContext, sessionRepository, applicationScope)

    val shortcutManagerFacade: ShortcutManagerFacade =
        AndroidShortcutManagerFacade(appContext)
    val shortcutsRunner: ShortcutsRunner =
        ShortcutsRunner(appContext, sessionRepository, shortcutManagerFacade, applicationScope)

    // PeerConnectionFactory.initialize is idempotent-by-design — it sets up
    // libwebrtc's static native state. We do it once on first access and
    // never again. The actual PeerConnectionFactory + ADM, however, are now
    // built fresh per call (see [peerFactory] below) so we can release the
    // ADM after each call. Without per-call ADM release, JavaAudioDeviceModule
    // keeps the underlying AudioRecord allocated even after AudioRecord.stop(),
    // and Pixel's privacy mic indicator stays lit until release() is called.
    private val webrtcInitialized: Unit by lazy {
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(appContext)
                .createInitializationOptions(),
        )
        try {
            L.i(
                "Audio",
                "hwAec.platformAvailable=${android.media.audiofx.AcousticEchoCanceler.isAvailable()} " +
                    "hwNs.platformAvailable=${android.media.audiofx.NoiseSuppressor.isAvailable()} " +
                    "hwAgc.platformAvailable=${android.media.audiofx.AutomaticGainControl.isAvailable()}",
            )
        } catch (t: Throwable) {
            L.w("Audio", "audiofx availability probe threw", t)
        }
    }
    // Pixel's telephony DSP can mute VOICE_COMMUNICATION capture in a VoIP call.
    // Use VOICE_RECOGNITION with WebRTC's own AEC/NS, following the microphone
    // that matches the Telecom endpoint through CallAudioRouter.
    /**
     * Build a fresh PeerConnectionFactory + JavaAudioDeviceModule pair. The
     * caller (SpeechmuxPeerImpl) owns both and must dispose the factory and
     * release the ADM in [SpeechmuxPeer.disconnect].
     */
    private fun newPeerConnectionFactoryAndAdm(): Pair<PeerConnectionFactory, org.webrtc.audio.JavaAudioDeviceModule> {
        webrtcInitialized
        val adm = JavaAudioDeviceModule.builder(appContext)
            .setAudioSource(android.media.MediaRecorder.AudioSource.VOICE_RECOGNITION)
            .setUseHardwareAcousticEchoCanceler(false)
            .setUseHardwareNoiseSuppressor(false)
            .setAudioRecordStateCallback(object : org.webrtc.audio.JavaAudioDeviceModule.AudioRecordStateCallback {
                override fun onWebRtcAudioRecordStart() {
                    val am = appContext.getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
                    L.i(
                        "Audio",
                        "AudioRecord START audioMode=${audioModeName(am.mode)} " +
                            "speakerOn=${am.isSpeakerphoneOn} bt=${am.isBluetoothScoOn} " +
                            "micMute=${am.isMicrophoneMute}",
                    )
                }
                override fun onWebRtcAudioRecordStop() { L.i("Audio", "AudioRecord STOP") }
            })
            .setAudioRecordErrorCallback(object : org.webrtc.audio.JavaAudioDeviceModule.AudioRecordErrorCallback {
                override fun onWebRtcAudioRecordInitError(msg: String) { L.w("Audio", "AudioRecord initError: $msg") }
                override fun onWebRtcAudioRecordStartError(
                    code: org.webrtc.audio.JavaAudioDeviceModule.AudioRecordStartErrorCode,
                    msg: String,
                ) { L.w("Audio", "AudioRecord startError: code=$code msg=$msg") }
                override fun onWebRtcAudioRecordError(msg: String) { L.w("Audio", "AudioRecord error: $msg") }
            })
            .setAudioTrackStateCallback(object : org.webrtc.audio.JavaAudioDeviceModule.AudioTrackStateCallback {
                override fun onWebRtcAudioTrackStart() {
                    val am = appContext.getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
                    L.i(
                        "Audio",
                        "AudioTrack START audioMode=${audioModeName(am.mode)} " +
                            "speakerOn=${am.isSpeakerphoneOn} bt=${am.isBluetoothScoOn} " +
                            "voiceCallVol=${am.getStreamVolume(android.media.AudioManager.STREAM_VOICE_CALL)}/" +
                            "${am.getStreamMaxVolume(android.media.AudioManager.STREAM_VOICE_CALL)}",
                    )
                }
                override fun onWebRtcAudioTrackStop() { L.i("Audio", "AudioTrack STOP") }
            })
            .setAudioTrackErrorCallback(object : org.webrtc.audio.JavaAudioDeviceModule.AudioTrackErrorCallback {
                override fun onWebRtcAudioTrackInitError(msg: String) { L.w("Audio", "AudioTrack initError: $msg") }
                override fun onWebRtcAudioTrackStartError(
                    code: org.webrtc.audio.JavaAudioDeviceModule.AudioTrackStartErrorCode,
                    msg: String,
                ) { L.w("Audio", "AudioTrack startError: code=$code msg=$msg") }
                override fun onWebRtcAudioTrackError(msg: String) { L.w("Audio", "AudioTrack error: $msg") }
            })
            .createAudioDeviceModule()
        val factory = PeerConnectionFactory.builder()
            .setAudioDeviceModule(adm)
            .createPeerConnectionFactory()
        return factory to adm
    }

    val peerFactory: () -> SpeechmuxPeer = {
        val (factory, adm) = newPeerConnectionFactoryAndAdm()
        SpeechmuxPeerImpl(
            factory,
            adm,
            httpClient = httpClient,
            preferredInputDevice = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                callAudioRouter?.preferredInputDevice
            } else {
                null
            },
        )
    }

    /** Matches WebRTC capture to Telecom's communication device on API 31+. */
    val callAudioRouter: CallAudioRouter? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            CallAudioRouter(
                appContext.getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager,
            )
        } else {
            null
        }

    val callController: CallController =
        CallControllerImpl(
            wsClient = wsClient,
            peerFactory = peerFactory,
            scope = applicationScope,
            audioRouter = callAudioRouter,
            onSessionOpened = { sessionId, workspacePath, workspace ->
                sessionRepository.recordLocalSessionOpened(sessionId, workspace, workspacePath)
            },
        )

    internal val driveHistory = DriveHistory(appContext)
    internal val carConnection = CarConnection(appContext).type.asFlow()
        .stateIn(applicationScope, SharingStarted.Eagerly, null)

    internal val dialer = CallDialer(
        scope = applicationScope,
        controller = callController,
        directory = sessionRepository.directory,
        telecom = AndroidTelecomFacade(appContext),
        projected = { carConnection.value == CarConnection.CONNECTION_TYPE_PROJECTION },
        startForeground = { CallForegroundService.start(appContext) },
    )

    /**
     * Proximity-to-ear screen blanking. Acquired while the call is held to the
     * head (Active + earpiece), released on speaker/BT/headset and when the
     * call ends. See [shouldHoldProximityLock].
     */
    val proximityScreenLock: ProximityScreenLock = ProximityScreenLock(appContext)

    init {
        // Auto can replace the app's entire session with its system call screen.
        applicationScope.launch {
            callController.state.filterIsInstance<CallState.Active>().collect { active ->
                val key = settings.current.value?.driveKey
                if (key != null && dialer.currentCall?.handsFree == true) {
                    driveHistory.remember(key, active.sessionId)
                }
            }
        }

        // A definitive `call_bind_failed_session_not_found` ends the call as
        // SESSION_GONE — drop the stale contact row so the dead session stops
        // being callable from every surface fed by [SessionRepository].
        applicationScope.launch {
            callController.state
                .filterIsInstance<CallState.Ended>()
                .filter { it.reason == CallEndReason.SESSION_GONE && it.sessionId != null }
                .collect { ended -> sessionRepository.removeSession(ended.sessionId!!) }
        }

        // Drive the proximity-to-ear screen lock off call state + audio route.
        applicationScope.launch {
            kotlinx.coroutines.flow.combine(
                callController.state,
                callController.audioRoute,
                callController.isSpeakerphoneOn,
            ) { state, route, speakerOn ->
                shouldHoldProximityLock(state, route, speakerOn)
            }.collect { hold -> proximityScreenLock.apply(hold) }
        }
    }

    companion object {
        private fun audioModeName(mode: Int): String = when (mode) {
            android.media.AudioManager.MODE_NORMAL -> "NORMAL"
            android.media.AudioManager.MODE_RINGTONE -> "RINGTONE"
            android.media.AudioManager.MODE_IN_CALL -> "IN_CALL"
            android.media.AudioManager.MODE_IN_COMMUNICATION -> "IN_COMMUNICATION"
            else -> "UNKNOWN($mode)"
        }
    }
}
