package com.pimote.android.telephony

import com.pimote.android.call.AudioRoute
import com.pimote.android.call.CallEndReason

/** The controller reports progress and releases Telecom after it has released the peer. */
interface CallConnection {
    fun reportDialing()
    fun reportActive()
    fun disconnectWithError(reason: String)
    fun disconnectAsRemoteEnded(reason: CallEndReason)
    fun disconnectAsLocalHangup()
    fun setAudioRoute(route: AudioRoute)
}
