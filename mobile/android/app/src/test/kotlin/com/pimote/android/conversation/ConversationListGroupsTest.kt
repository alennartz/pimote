package com.pimote.android.conversation

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

/**
 * Pure unit tests for [buildConversationWorkspaceGroups]. Mirrors
 * `client/src/lib/conversation-list-groups.test.ts` so the Android in-app
 * contacts screen and the PWA conversation list share grouping/recency
 * semantics.
 */
class ConversationListGroupsTest {

    private fun workspace(path: String, name: String) = WorkspaceMeta(workspacePath = path, workspaceName = name)

    private fun conversation(
        id: String,
        workspacePath: String,
        modified: String,
        created: String = modified,
    ) = ConversationMeta(
        conversationId = id,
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
        // On mobile, the workspace header is the call-into-a-new-conversation
        // affordance, so empty workspaces must remain visible. They sort
        // below any workspace with conversations (epoch-0 lastModified) and
        // alphabetically among themselves.
        val groups = buildConversationWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha"), workspace("/b", "beta"), workspace("/c", "charlie")),
            conversations = listOf(conversation("b1", "/b", "2026-04-05T10:00:00.000Z")),
        )
        // beta has the only conversation → first. alpha and charlie are empty → alphabetical.
        assertEquals(listOf("beta", "alpha", "charlie"), groups.map { it.workspace.workspaceName })
        assertEquals(emptyList<String>(), groups[1].conversations.map { it.conversationId })
        assertEquals(emptyList<String>(), groups[2].conversations.map { it.conversationId })
    }

    @Test
    fun `sorts conversations newest-first within each workspace`() {
        val groups = buildConversationWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            conversations = listOf(
                conversation("older",  "/a", "2026-04-01T10:00:00.000Z"),
                conversation("newer",  "/a", "2026-04-05T12:00:00.000Z"),
                conversation("middle", "/a", "2026-04-03T09:00:00.000Z"),
            ),
        )
        assertEquals(listOf("newer", "middle", "older"), groups.single().conversations.map { it.conversationId })
        assertEquals("2026-04-05T12:00:00.000Z", groups.single().lastModified)
    }

    @Test
    fun `sorts workspace groups by their most recently active conversation`() {
        val groups = buildConversationWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha"), workspace("/b", "beta"), workspace("/c", "charlie")),
            conversations = listOf(
                conversation("a1", "/a", "2026-04-01T10:00:00.000Z"),
                conversation("b1", "/b", "2026-04-06T08:00:00.000Z"),
                conversation("c1", "/c", "2026-04-03T09:00:00.000Z"),
            ),
        )
        assertEquals(listOf("beta", "charlie", "alpha"), groups.map { it.workspace.workspaceName })
    }

    @Test
    fun `recency tie-breakers fall through to created then conversationId`() {
        val groups = buildConversationWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            conversations = listOf(
                conversation("z", "/a", "2026-04-05T10:00:00.000Z", created = "2026-04-01T00:00:00.000Z"),
                conversation("a", "/a", "2026-04-05T10:00:00.000Z", created = "2026-04-05T00:00:00.000Z"),
                conversation("m", "/a", "2026-04-05T10:00:00.000Z", created = "2026-04-05T00:00:00.000Z"),
            ),
        )
        // Same `modified` → sort by `created` desc → 'a' and 'm' come before 'z'.
        // Same `created` between 'a' and 'm' → conversationId asc → 'a' before 'm'.
        assertEquals(listOf("a", "m", "z"), groups.single().conversations.map { it.conversationId })
    }

    @Test
    fun `unparseable timestamps sort to the bottom`() {
        val groups = buildConversationWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            conversations = listOf(
                conversation("garbage", "/a", "not a real timestamp"),
                conversation("real",    "/a", "2026-04-05T10:00:00.000Z"),
            ),
        )
        assertEquals(listOf("real", "garbage"), groups.single().conversations.map { it.conversationId })
    }

    @Test
    fun `no workspaces yields empty groups`() {
        assertEquals(emptyList<ConversationWorkspaceGroup>(), buildConversationWorkspaceGroups(emptyList(), emptyList()))
    }

    @Test
    fun `workspaces with no conversations still produce groups (mobile divergence from PWA)`() {
        val groups = buildConversationWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            conversations = emptyList(),
        )
        assertEquals(1, groups.size)
        assertEquals("alpha", groups.single().workspace.workspaceName)
        assertEquals(emptyList<String>(), groups.single().conversations.map { it.conversationId })
    }

    @Test
    fun `conversations whose workspacePath has no matching workspace are dropped`() {
        // No workspace for /b → its conversations don't surface even though they exist
        // in the snapshot. Matches PWA behavior where the workspace list is the
        // authoritative grouping driver.
        val groups = buildConversationWorkspaceGroups(
            workspaces = listOf(workspace("/a", "alpha")),
            conversations = listOf(
                conversation("a1", "/a", "2026-04-01T10:00:00.000Z"),
                conversation("b1", "/b", "2026-04-06T08:00:00.000Z"),
            ),
        )
        assertEquals(listOf("alpha"), groups.map { it.workspace.workspaceName })
        assertEquals(listOf("a1"), groups.single().conversations.map { it.conversationId })
    }
}
