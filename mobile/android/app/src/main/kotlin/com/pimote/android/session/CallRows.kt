package com.pimote.android.session

import com.pimote.android.telephony.PhoneAccountRules

internal data class CallRow(
    val title: String,
    val subtitle: String,
    val workspacePath: String,
    val sessionId: String? = null,
) {
    val dialUri = "pimote:" + (sessionId?.let(PhoneAccountRules::sessionHandleId)
        ?: PhoneAccountRules.workspaceHandleId(workspacePath))
}

internal class CallQuery(raw: String, filter: Char?) {
    private val prefix = raw.trimStart().firstOrNull()?.takeIf { it == '@' || it == '#' }
    val scope = prefix ?: filter
    val term = raw.trim().drop(if (prefix == null) 0 else 1).trimStart()

    fun matches(rows: List<CallRow>): List<CallRow> {
        if (term.isEmpty()) return if (scope == null) rows.take(3) else rows
        val words = term.split(Regex("\\s+"))
        return rows.filter { row ->
            words.all { word ->
                row.title.contains(word, true) || row.subtitle.contains(word, true) || row.workspacePath.contains(word, true)
            }
        }.sortedBy { row ->
            when {
                row.title.equals(term, true) -> 0
                row.title.startsWith(term, true) -> 1
                row.title.contains(term, true) -> 2
                else -> 3
            }
        }
    }
}

internal fun CallDirectory.sessionsInCallOrder(): List<SessionMeta> =
    openSessions.sortedBy { it.sessionId != selectedSessionId }

internal fun CallDirectory.openSessionRows(now: Long, limit: Int = Int.MAX_VALUE): List<CallRow> {
    val labels = PhoneAccountRules.disambiguateWorkspaceLabels(openSessions.map { it.workspacePath })
    val personaPaths = workspaces.filter { it.personaName != null }.map { it.workspacePath }.toSet()
    return sessionsInCallOrder().take(limit).map { session ->
        val workspaceLabel = if (session.workspacePath == managerRoot || session.workspacePath in personaPaths) {
            session.workspaceName
        } else {
            labels[session.workspacePath] ?: session.workspaceName
        }
        val status = when {
            session.sessionId == selectedSessionId -> "Current"
            session.liveStatus == "working" -> "Working"
            else -> null
        }
        val modified = session.modified.takeIf(String::isNotBlank)?.let { formatRelativeTime(it, now) }
        CallRow(
            title = sessionDisplayName(session),
            subtitle = listOfNotNull(status, workspaceLabel, modified).joinToString(" · "),
            workspacePath = session.workspacePath,
            sessionId = session.sessionId,
        )
    }
}

internal fun CallDirectory.workspacesInCallOrder(): List<WorkspaceMeta> =
    workspaces.sortedWith(
        compareByDescending<WorkspaceMeta> { it.favorite }
            .thenByDescending { it.activeSessionCount > 0 }
            .thenByDescending { it.lastActivityMs ?: 0L }
            .thenBy { it.displayName.lowercase() }
            .thenBy { it.workspacePath },
    )

internal fun CallDirectory.newCallRows(now: Long, limit: Int = Int.MAX_VALUE): List<CallRow> {
    val labels = PhoneAccountRules.disambiguateWorkspaceLabels(workspaces.map { it.workspacePath })
    return workspacesInCallOrder().take(limit).map { workspace ->
        val activity = workspace.lastActivityMs?.let { formatRelativeTimeMillis(it, now) }
        CallRow(
            title = workspace.personaName ?: labels[workspace.workspacePath] ?: workspace.workspaceName,
            subtitle = activity?.let { "New session · $it" } ?: "New session",
            workspacePath = workspace.workspacePath,
        )
    }
}
