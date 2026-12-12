package com.pimote.android.session

import java.time.Instant

/**
 * Pure helper that groups sessions under their parent workspace, sorts
 * sessions by recency within each group, and sorts the groups by their
 * most-recent session.
 *
 * Mirrors `client/src/lib/session-list-groups.ts` so the Android in-app
 * contacts screen has the same layout rhythm as the PWA session list.
 */
data class SessionWorkspaceGroup(
    val workspace: WorkspaceMeta,
    val sessions: List<SessionMeta>,
    /** ISO-8601 UTC of the group's first session after recency sorting. */
    val lastModified: String,
)

/**
 * Build the list of workspace groups for display.
 *
 * - Empty workspaces ARE kept (unlike the PWA, which drops them). On mobile,
 *   the workspace header is the call-into-a-new-session affordance, so empty
 *   workspaces must remain visible.
 * - Sessions sort newest-first by `modified`, breaking ties on `created`
 *   then `sessionId` ascending.
 * - Groups sort newest-first by `lastModified`, breaking ties on
 *   `workspace.workspaceName` ascending. Empty groups have no `lastModified`;
 *   they sort to the bottom (epoch 0) and break ties alphabetically.
 */
fun buildSessionWorkspaceGroups(
    workspaces: List<WorkspaceMeta>,
    sessions: List<SessionMeta>,
): List<SessionWorkspaceGroup> {
    val byPath: Map<String, List<SessionMeta>> = sessions.groupBy { it.workspacePath }
    val sessionComparator: Comparator<SessionMeta> =
        compareByDescending<SessionMeta> { parseTimestamp(it.modified) }
            .thenByDescending { parseTimestamp(it.created) }
            .thenBy { it.sessionId }

    val groups = workspaces.map { p ->
        val workspaceSessions = byPath[p.workspacePath].orEmpty()
        val sorted = workspaceSessions.sortedWith(sessionComparator)
        SessionWorkspaceGroup(
            workspace = p,
            sessions = sorted,
            lastModified = sorted.firstOrNull()?.modified ?: "",
        )
    }

    val groupComparator: Comparator<SessionWorkspaceGroup> =
        compareByDescending<SessionWorkspaceGroup> { it.workspace.favorite }
            .thenByDescending { group ->
                maxOf(parseTimestamp(group.lastModified), group.workspace.lastActivityMs ?: 0L)
            }
            .thenBy { it.workspace.displayName }

    return groups.sortedWith(groupComparator)
}

private fun parseTimestamp(s: String): Long = try {
    Instant.parse(s).toEpochMilli()
} catch (_: Throwable) {
    0L
}
