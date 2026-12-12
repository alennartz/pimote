package com.pimote.android.call

import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import androidx.annotation.RequiresApi
import com.pimote.android.util.L
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/** Follow the endpoint selected by Telecom; WebRTC's VOICE_RECOGNITION input
 * does not automatically follow an output handoff to the car or a headset. */
@RequiresApi(Build.VERSION_CODES.S)
class CallAudioRouter(
    private val audioManager: AudioManager,
) {
    private val _preferredInputDevice = MutableStateFlow<AudioDeviceInfo?>(null)
    /**
     * The capture device that matches the currently selected communication
     * device. `setCommunicationDevice` routes *output* to the chosen device,
     * but the WebRTC `AudioRecord` does not follow that selection on its own —
     * it stays bound to whatever input it opened against. The ADM owner
     * (SpeechmuxPeerImpl) observes this flow and re-points capture via
     * `setPreferredInputDevice` so the mic follows the route: the BT SCO /
     * BLE earbud mic, the Android Auto car mic, or the builtin mic. Null means
     * "no opinion" — let the OS/WebRTC default stand.
     */
    val preferredInputDevice: StateFlow<AudioDeviceInfo?> = _preferredInputDevice.asStateFlow()

    private val executor: Executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "call-audio-router").apply { isDaemon = true }
    }

    private var active = false
    private val commDeviceListener = AudioManager.OnCommunicationDeviceChangedListener { refresh() }
    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) = refresh()
        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) = refresh()
    }

    @Synchronized
    fun start() {
        if (active) return
        active = true
        runCatching {
            audioManager.addOnCommunicationDeviceChangedListener(executor, commDeviceListener)
            audioManager.registerAudioDeviceCallback(deviceCallback, null)
        }.onFailure { L.w("Audio", "Cannot monitor communication devices", it) }
        refresh()
    }

    @Synchronized
    fun stop() {
        if (!active) return
        active = false
        runCatching { audioManager.removeOnCommunicationDeviceChangedListener(commDeviceListener) }
        runCatching { audioManager.unregisterAudioDeviceCallback(deviceCallback) }
        _preferredInputDevice.value = null
    }

    @Synchronized
    private fun refresh() {
        if (!active) return
        _preferredInputDevice.value = runCatching {
            pickInputDevice(audioManager.communicationDevice, audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS).toList())
        }.onFailure { L.w("Audio", "Cannot find the call microphone", it) }.getOrNull()
    }

    companion object {
        /**
         * Map the selected communication ([comm]) device to the capture device
         * the AudioRecord should bind to, given the available [inputs]
         * (`GET_DEVICES_INPUTS`). Pure: no Android calls, fully testable.
         *
         * `setCommunicationDevice` takes an output-oriented endpoint; for a
         * headset the matching mic is the same physical device, matched by
         * type and — for BT, where several may be present — by `address`.
         * Builtin earpiece/speaker output maps to the builtin mic. An unknown
         * or absent comm device yields null ("no opinion": leave the default),
         * which is safer than forcing a guess.
         */
        internal fun pickInputDevice(
            comm: AudioDeviceInfo?,
            inputs: List<AudioDeviceInfo>,
        ): AudioDeviceInfo? {
            if (comm == null) return null
            fun match(vararg types: Int): AudioDeviceInfo? {
                for (t in types) {
                    inputs.firstOrNull { it.type == t && it.address == comm.address }?.let { return it }
                }
                for (t in types) {
                    inputs.firstOrNull { it.type == t }?.let { return it }
                }
                return null
            }
            return when (comm.type) {
                AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> match(AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
                AudioDeviceInfo.TYPE_BLE_HEADSET -> match(AudioDeviceInfo.TYPE_BLE_HEADSET)
                AudioDeviceInfo.TYPE_WIRED_HEADSET -> match(AudioDeviceInfo.TYPE_WIRED_HEADSET)
                AudioDeviceInfo.TYPE_USB_HEADSET ->
                    match(AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE)
                AudioDeviceInfo.TYPE_USB_DEVICE ->
                    match(AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET)
                AudioDeviceInfo.TYPE_HEARING_AID ->
                    match(AudioDeviceInfo.TYPE_HEARING_AID, AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
                AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
                AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
                ->
                    inputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
                else -> null
            }
        }
    }
}
