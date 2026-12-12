package com.pimote.android.session

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

/**
 * Pure unit tests for [buildSessionWorkspaceGroups]. Mirrors
 * `client/src/lib/session-list-groups.test.ts` so the Android in-app
 * contacts screen and the PWA session list share grouping/recency
 * semantics.
 */
class SessionListGroupsTest {

    private fun workspace(path: String, name: String) = WorkspaceMeta(workspacePath = path, workspaceName = name)

    private fun session(
        id: String,
        workspacePath: String,
        modified: String,
        created: String = modified,
    ) = SessionMeta(
        sessionId = id,
        workspacePath = workspacePath,
        workspaceName = workspacePath.trimStart('/'),
        name = null,
        archived = false,
        modified = modified,
        created = created,
        messageCount = 1,
        firstMessage = null,
        cwd = null,
    )

    @Test
    fun `keeps empty workspaces and sorts them after non-empty ones`() {
        // On mobile, the workspace header is the call-into-a-new-session
        // affordance, so empty workspaces must remain visible. They sort
        // below any workspace with sessions (epoch-0 lastModified) and
        // alphabetically among themselves.
        val groups = buildSessionWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha"), workspace("/b", "beta"), workspace("/c", "charlie")),
            sessions = listOf(session("b1", "/b", "2026-04-05T10:00:00.000Z")),
        )
        // beta has the only session → first. alpha and charlie are empty → alphabetical.
        assertEquals(listOf("beta", "alpha", "charlie"), groups.map { it.workspace.workspaceName })
        assertEquals(emptyList<String>(), groups[1].sessions.map { it.sessionId })
        assertEquals(emptyList<String>(), groups[2].sessions.map { it.sessionId })
    }

    @Test
    fun `sorts sessions newest-first within each workspace`() {
        val groups = buildSessionWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            sessions = listOf(
                session("older",  "/a", "2026-04-01T10:00:00.000Z"),
                session("newer",  "/a", "2026-04-05T12:00:00.000Z"),
                session("middle", "/a", "2026-04-03T09:00:00.000Z"),
            ),
        )
        assertEquals(listOf("newer", "middle", "older"), groups.single().sessions.map { it.sessionId })
        assertEquals("2026-04-05T12:00:00.000Z", groups.single().lastModified)
    }

    @Test
    fun `sorts workspace groups by their most recently active session`() {
        val groups = buildSessionWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha"), workspace("/b", "beta"), workspace("/c", "charlie")),
            sessions = listOf(
                session("a1", "/a", "2026-04-01T10:00:00.000Z"),
                session("b1", "/b", "2026-04-06T08:00:00.000Z"),
                session("c1", "/c", "2026-04-03T09:00:00.000Z"),
            ),
        )
        assertEquals(listOf("beta", "charlie", "alpha"), groups.map { it.workspace.workspaceName })
    }

    @Test
    fun `recency tie-breakers fall through to created then sessionId`() {
        val groups = buildSessionWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            sessions = listOf(
                session("z", "/a", "2026-04-05T10:00:00.000Z", created = "2026-04-01T00:00:00.000Z"),
                session("a", "/a", "2026-04-05T10:00:00.000Z", created = "2026-04-05T00:00:00.000Z"),
                session("m", "/a", "2026-04-05T10:00:00.000Z", created = "2026-04-05T00:00:00.000Z"),
            ),
        )
        // Same `modified` → sort by `created` desc → 'a' and 'm' come before 'z'.
        // Same `created` between 'a' and 'm' → sessionId asc → 'a' before 'm'.
        assertEquals(listOf("a", "m", "z"), groups.single().sessions.map { it.sessionId })
    }

    @Test
    fun `unparseable timestamps sort to the bottom`() {
        val groups = buildSessionWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            sessions = listOf(
                session("garbage", "/a", "not a real timestamp"),
                session("real",    "/a", "2026-04-05T10:00:00.000Z"),
            ),
        )
        assertEquals(listOf("real", "garbage"), groups.single().sessions.map { it.sessionId })
    }

    @Test
    fun `no workspaces yields empty groups`() {
        assertEquals(emptyList<SessionWorkspaceGroup>(), buildSessionWorkspaceGroups(emptyList(), emptyList()))
    }

    @Test
    fun `workspaces with no sessions still produce groups (mobile divergence from PWA)`() {
        val groups = buildSessionWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            sessions = emptyList(),
        )
        assertEquals(1, groups.size)
        assertEquals("alpha", groups.single().workspace.workspaceName)
        assertEquals(emptyList<String>(), groups.single().sessions.map { it.sessionId })
    }

    @Test
    fun `sessions whose workspacePath has no matching workspace are dropped`() {
        // No workspace for /b → its sessions don't surface even though they exist
        // in the snapshot. Matches PWA behavior where the workspace list is the
        // authoritative grouping driver.
        val groups = buildSessionWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            sessions = listOf(
                session("a1", "/a", "2026-04-01T10:00:00.000Z"),
                session("b1", "/b", "2026-04-06T08:00:00.000Z"),
            ),
        )
        assertEquals(listOf("alpha"), groups.map { it.workspace.workspaceName })
        assertEquals(listOf("a1"), groups.single().sessions.map { it.sessionId })
    }
}
