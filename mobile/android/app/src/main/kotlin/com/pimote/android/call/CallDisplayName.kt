package com.pimote.android.call

import com.pimote.android.session.CallDirectory
import com.pimote.android.session.sessionDisplayName

internal fun callDisplayName(state: CallState, directory: CallDirectory): String? {
    val id = when (state) {
        is CallState.Dialing -> when (val target = state.target) {
            SessionTarget.VoiceInterpreter -> return SessionTarget.VoiceInterpreter.NAME
            is SessionTarget.ExistingSession -> target.sessionId
            is SessionTarget.NewSessionInWorkspace -> return directory.workspaceLabel(target.workspacePath)
        }
        is CallState.Binding -> state.sessionId
        is CallState.Negotiating -> state.sessionId
        is CallState.Active -> state.sessionId
        is CallState.Ended -> state.sessionId
        CallState.Idle -> null
    }
    return directory.openSessions.firstOrNull { it.sessionId == id }?.let(::sessionDisplayName)
}
