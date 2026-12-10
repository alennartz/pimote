package com.pimote.android.session

internal fun CallDirectory.sessionsInCallOrder(): List<SessionMeta> =
    callableSessions.sortedBy { it.sessionId != selectedSessionId }

internal fun CallDirectory.workspacesInCallOrder(): List<WorkspaceMeta> =
    newCallWorkspaces.sortedWith(
        compareByDescending<WorkspaceMeta> { it.favorite }
            .thenByDescending { it.activeSessionCount > 0 }
            .thenByDescending { it.lastActivityMs ?: 0L }
            .thenBy { it.displayName.lowercase() }
            .thenBy { it.workspacePath },
    )
