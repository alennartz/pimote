package com.pimote.android.ui.call

import com.pimote.android.call.CallEndReason
/** Formats a duration in seconds as `MM:SS`. Minutes may exceed 99. */
fun formatCallDuration(seconds: Long): String {
    val safe = if (seconds < 0) 0 else seconds
    val m = safe / 60
    val s = safe % 60
    return "%02d:%02d".format(m, s)
}

fun describeEndReason(r: CallEndReason): String = when (r) {
    CallEndReason.USER_HANGUP -> "Hung up"
    CallEndReason.REMOTE_HANGUP -> "Remote hung up"
    CallEndReason.DISPLACED -> "Displaced by another client"
    CallEndReason.SERVER_ENDED -> "Server ended call"
    CallEndReason.PEER_FAILED -> "Voice connection failed"
    CallEndReason.BIND_FAILED -> "Could not start voice mode"
    CallEndReason.IN_USE -> "Already in a call on another device"
    CallEndReason.CONVERSATION_GONE -> "Conversation no longer exists on the server"
}
