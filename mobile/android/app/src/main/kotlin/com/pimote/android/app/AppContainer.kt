package com.pimote.android.app

import android.content.Context
import android.os.Build
import androidx.car.app.connection.CarConnection
import androidx.lifecycle.asFlow
import com.pimote.android.call.CallAudioRouter
import com.pimote.android.call.CallControllerImpl
import com.pimote.android.call.CallSignals
import com.pimote.android.call.CallForegroundService
import com.pimote.android.call.ProximityScreenLock
import com.pimote.android.call.shouldHoldProximityLock
import com.pimote.android.car.DriveHistory
import com.pimote.android.net.PhoneAccess
import com.pimote.android.notifications.NotificationTray
import com.pimote.android.notifications.push.NativePush
import com.pimote.android.conversation.NativeAccount
import com.pimote.android.settings.Settings
import com.pimote.android.settings.SettingsImpl
import com.pimote.android.shortcuts.AndroidShortcutManagerFacade
import com.pimote.android.shortcuts.ShortcutsRunner
import com.pimote.android.telephony.AndroidTelecomFacade
import com.pimote.android.telephony.CallDialer
import com.pimote.android.telephony.PinnedController
import com.pimote.android.util.L
import com.pimote.android.voice.SpeechmuxPeer
import com.pimote.android.voice.SpeechmuxPeerImpl
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import org.webrtc.PeerConnectionFactory
import org.webrtc.audio.JavaAudioDeviceModule

/** Process-wide dependencies for the handset and the projected app. */
class AppContainer(private val appContext: Context) {
    val applicationScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val settings: Settings = SettingsImpl(appContext, applicationScope)

    internal val access = PhoneAccess(appContext, settings, applicationScope)
    internal val trustedBrowserVisibility = TrustedBrowserVisibility()
    internal val phoneActions = PhoneActions(applicationScope)
    val tray = NotificationTray(appContext, trustedBrowserVisibility::viewing)
    internal val watchSync = WatchSync(appContext, settings, access, applicationScope, tray)
    val nativePush = NativePush(appContext, settings, applicationScope, tray)
    private val shortcuts = ShortcutsRunner(AndroidShortcutManagerFacade(appContext), settings, access.signedIn)

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    internal fun directory(selection: StateFlow<Settings.Config?>): kotlinx.coroutines.flow.Flow<NativeAccount?> =
        combine(selection, access.signedIn) { config, signedIn ->
            config?.takeIf { it.hasRequiredGrant(signedIn) }
        }.distinctUntilChanged().transformLatest { config ->
            if (config == null) {
                emit(null)
            } else {
                account(config).use {
                    emit(it)
                    awaitCancellation()
                }
            }
        }

    internal fun account(config: Settings.Config) =
        NativeAccount(appContext, config, access.client(config), applicationScope, shortcuts, ::pin)

    private fun pin(account: NativeAccount, allowTakeover: Boolean): PinnedController? {
        val config = settings.pin(account.config.id) ?: return null
        if (account.config != config || !config.hasRequiredGrant(access.signedIn.value) || !account.retain()) {
            settings.unpin(config.id)
            return null
        }
        val job = SupervisorJob(applicationScope.coroutineContext[Job])
        val callScope = CoroutineScope(applicationScope.coroutineContext + job)
        val controller = CallControllerImpl(
            wsClient = account.ws,
            peerFactory = { signalUrl -> newPeer(config, signalUrl) },
            scope = callScope,
            audioRouter = callAudioRouter,
            signals = callController,
            serverId = config.id,
            allowTakeover = allowTakeover,
            canStartNewCall = { account.repository.directory.value.canOpenForCall(it) },
            onConversationOpened = { id, path, workspace -> account.repository.recordLocalConversationOpened(id, workspace, path) },
            onConversationGone = account.repository::removeConversation,
            onDriveActive = { driveHistory.remember(config.id, it) },
        )
        return PinnedController(controller) {
            // A cancelled call_bind can still succeed. Drain it and its guarded
            // call_end before closing the original socket or deleting credentials.
            try {
                while (job.children.any()) job.children.toList().joinAll()
            } finally {
                job.cancel()
                account.close()
                settings.unpin(config.id)
            }
        }
    }

    val callServerId: String? get() = dialer.serverId

    fun endCall(serverId: String, callId: String): Boolean =
        dialer.control(serverId, callId) { endCurrentCall() }

    fun muteCall(serverId: String, callId: String, muted: Boolean): Boolean =
        dialer.control(serverId, callId) { setMicMuted(muted) }

    // PeerConnectionFactory.initialize is idempotent-by-design — it sets up
    // libwebrtc's static native state. We do it once on first access and
    // never again. The actual PeerConnectionFactory + ADM, however, are now
    // built fresh per call (see [newPeer] below) so we can release the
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

    private fun newPeer(config: Settings.Config, signalUrl: String): SpeechmuxPeer {
        val (factory, adm) = newPeerConnectionFactoryAndAdm()
        return SpeechmuxPeerImpl(
            factory,
            adm,
            httpClient = access.client(config, signalUrl),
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

    val callController = CallSignals()

    internal val driveHistory = DriveHistory(appContext)
    internal val carConnection = CarConnection(appContext).type.asFlow()
        .stateIn(applicationScope, SharingStarted.Eagerly, null)

    internal val dialer = CallDialer(
        scope = applicationScope,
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
        applicationScope.launch { shortcuts.pruneStale() }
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
