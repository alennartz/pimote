package com.pimote.android.shortcuts

import com.pimote.android.session.CallDirectory
import com.pimote.android.session.WorkspaceMeta
import com.pimote.android.session.SessionMeta
import com.pimote.android.session.SessionWorkspaceGroup
import com.pimote.android.telephony.PhoneAccountRules
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * Pure unit tests for [ShortcutsSync] \u2014 desired-set derivation, diff,
 * synonyms, and fuzzy-match resolver. Mirrors `ContactsSyncTest` in scope:
 * everything tested here is plain Kotlin (no Android types).
 */
class ShortcutsSyncTest {

    private fun group(path: String, name: String, lastModified: String = ""): SessionWorkspaceGroup =
        SessionWorkspaceGroup(
            workspace = WorkspaceMeta(workspacePath = path, workspaceName = name),
            sessions = emptyList<SessionMeta>(),
            lastModified = lastModified,
        )

    // ----------------------------------------------- computeDesiredShortcuts

    @Test
    fun `result always contains the fallback shortcut at rank 0`() {
        val out = ShortcutsSync.computeDesiredShortcuts(emptyList(), maxShortcuts = 5)
        assertEquals(1, out.size)
        val fallback = out.first()
        assertEquals(ShortcutsSync.FALLBACK_SHORTCUT_ID, fallback.shortcutId)
        assertEquals(0, fallback.rank)
        assertEquals(ShortcutsSync.FALLBACK_PARAMETER, fallback.capabilityParameter)
        assertEquals(ShortcutsSync.FALLBACK_SYNONYMS, fallback.synonyms)
        assertNull(fallback.pimoteUri)
    }

    @Test
    fun `result is capped at maxShortcuts entries`() {
        val groups = (1..20).map { group("/work/repo$it", "repo$it", "2026-04-0${it.coerceAtMost(9)}T00:00:00Z") }
        val out = ShortcutsSync.computeDesiredShortcuts(groups, maxShortcuts = 5)
        assertEquals(5, out.size)
    }

    @Test
    fun `top maxShortcuts minus one workspaces are picked from the head of the input ordering`() {
        // Caller passes already-sorted groups (most-recent first). The function
        // should preserve that ordering when picking the top N-1.
        val groups = listOf(
            group("/work/alpha", "alpha", "2026-04-09T00:00:00Z"),
            group("/work/beta", "beta", "2026-04-08T00:00:00Z"),
            group("/work/gamma", "gamma", "2026-04-07T00:00:00Z"),
            group("/work/delta", "delta", "2026-04-06T00:00:00Z"),
        )
        val out = ShortcutsSync.computeDesiredShortcuts(groups, maxShortcuts = 3)
        // 1 fallback + 2 workspaces
        assertEquals(3, out.size)
        val workspaceIds = out.drop(1).map { it.shortcutId }
        assertEquals(
            listOf(
                PhoneAccountRules.workspaceHandleId("/work/alpha"),
                PhoneAccountRules.workspaceHandleId("/work/beta"),
            ),
            workspaceIds,
        )
    }

    @Test
    fun `workspace short label names the workspace and long label starts with Call`() {
        val groups = listOf(group("/repos/pimote", "pimote", "2026-04-09T00:00:00Z"))
        val out = ShortcutsSync.computeDesiredShortcuts(groups, maxShortcuts = 5)
        val workspace = out.first { it.shortcutId != ShortcutsSync.FALLBACK_SHORTCUT_ID }
        assertEquals("repos pimote", workspace.shortLabel)
        assertTrue(workspace.longLabel.startsWith("Call "))
    }

    @Test
    fun `workspace shortcuts carry a pimote workspace URI`() {
        val groups = listOf(group("/work/repo", "repo", "2026-04-09T00:00:00Z"))
        val out = ShortcutsSync.computeDesiredShortcuts(groups, maxShortcuts = 5)
        val workspace = out.first { it.shortcutId != ShortcutsSync.FALLBACK_SHORTCUT_ID }
        assertNotNull(workspace.pimoteUri)
        assertEquals("pimote:${PhoneAccountRules.workspaceHandleId("/work/repo")}", workspace.pimoteUri)
    }

    @Test
    fun `workspace rank is non-zero and ascending by recency`() {
        val groups = listOf(
            group("/work/alpha", "alpha", "2026-04-09T00:00:00Z"),
            group("/work/beta", "beta", "2026-04-08T00:00:00Z"),
        )
        val out = ShortcutsSync.computeDesiredShortcuts(groups, maxShortcuts = 5)
        val ranks = out.map { it.rank }
        assertEquals(listOf(0, 1, 2), ranks)
    }

    @Test
    fun `maxShortcuts of 1 returns only the fallback`() {
        // Edge: cap leaves no room for any workspace.
        val groups = listOf(group("/work/repo", "repo", "2026-04-09T00:00:00Z"))
        val out = ShortcutsSync.computeDesiredShortcuts(groups, maxShortcuts = 1)
        assertEquals(1, out.size)
        assertEquals(ShortcutsSync.FALLBACK_SHORTCUT_ID, out.single().shortcutId)
    }

    // ------------------------------------------------------------- synonymsFor

    @Test
    fun `synonymsFor includes the bare workspace name`() {
        val syn = ShortcutsSync.synonymsFor("repos", "pimote")
        assertTrue(syn.contains("pimote"))
    }

    @Test
    fun `synonymsFor includes a root-and-workspace combination`() {
        val syn = ShortcutsSync.synonymsFor("repos", "pimote")
        assertTrue(syn.contains("repos pimote"))
    }

    @Test
    fun `synonymsFor with null root returns just the workspace name`() {
        val syn = ShortcutsSync.synonymsFor(null, "pimote")
        assertEquals(listOf("pimote"), syn)
    }

    @Test
    fun `synonymsFor never includes pronunciation variants of Pimote`() {
        // Pronunciation variants belong only on the fallback shortcut.
        val syn = ShortcutsSync.synonymsFor("repos", "pimote")
        assertFalse(syn.any { it.contains("pee", ignoreCase = true) })
        assertFalse(syn.any { it.contains("pie", ignoreCase = true) })
    }

    @Test
    fun `Assistant names use exact matches and the generic shortcut resolves to the current session or Manager`() {
        val workspaces = listOf(WorkspaceMeta("/work/mail", "mail"), WorkspaceMeta("/repos/mail", "mail"))
        val book = CallDirectory(workspaces = workspaces, workspacesLoaded = true)
        assertNull(book.assistantTarget("Pimote"))
        assertNull(book.assistantTarget("mail"))
        assertNull(book.assistantTarget("work"))
        val workspaceUri = "pimote:${PhoneAccountRules.workspaceHandleId("/work/mail")}"
        assertEquals(workspaceUri, book.assistantTarget("work mail")?.uri)
        val manager = book.copy(managerRoot = "/manager")
        assertEquals("pimote:${PhoneAccountRules.workspaceHandleId("/manager")}", manager.assistantTarget("")?.uri)
        val opened = manager.copy(
            openSessions = listOf(SessionMeta("id", "/work/mail", "mail", "Inbox", false)),
            selectedSessionId = "id",
        )
        assertEquals("pimote:session:id", opened.assistantTarget(ShortcutsSync.FALLBACK_PARAMETER)?.uri)
    }

    // -------------------------------------------------------------------- diff

    private fun shortcut(
        id: String,
        label: String = "L",
        param: String = "p",
        synonyms: List<String> = listOf("p"),
        uri: String? = "pimote:$id",
        rank: Int = 1,
    ) = DesiredShortcut(
        shortcutId = id,
        shortLabel = label,
        longLabel = "Call $label",
        capabilityParameter = param,
        synonyms = synonyms,
        pimoteUri = uri,
        rank = rank,
    )

    @Test
    fun `diff emits upserts for ids only in desired`() {
        val ops = ShortcutsSync.diff(
            desired = listOf(shortcut("project:a")),
            existing = emptyList(),
        )
        assertEquals(listOf("project:a"), ops.toUpsert.map { it.shortcutId })
        assertTrue(ops.toDelete.isEmpty())
    }

    @Test
    fun `diff emits deletes for ids only in existing`() {
        val ops = ShortcutsSync.diff(
            desired = emptyList(),
            existing = listOf(shortcut("project:a")),
        )
        assertEquals(listOf("project:a"), ops.toDelete)
        assertTrue(ops.toUpsert.isEmpty())
    }

    @Test
    fun `diff emits upserts when content differs even if ids match`() {
        val ops = ShortcutsSync.diff(
            desired = listOf(shortcut("project:a", label = "New")),
            existing = listOf(shortcut("project:a", label = "Old")),
        )
        assertEquals(listOf("project:a"), ops.toUpsert.map { it.shortcutId })
        assertTrue(ops.toDelete.isEmpty())
    }

    @Test
    fun `diff treats rank, synonyms, pimoteUri, and capabilityParameter as content`() {
        // Architecture: diff by shortcutId + content equality. Any field that
        // is part of DesiredShortcut affects what gets pushed to the system,
        // so a change to any of them must trigger an upsert.
        val base = shortcut("project:a")
        val mutations = listOf(
            base.copy(rank = base.rank + 1),
            base.copy(synonyms = base.synonyms + "extra"),
            base.copy(pimoteUri = "pimote:project:different"),
            base.copy(capabilityParameter = "different-param"),
        )
        for (mutated in mutations) {
            val ops = ShortcutsSync.diff(
                desired = listOf(mutated),
                existing = listOf(base),
            )
            assertEquals(
                listOf("project:a"),
                ops.toUpsert.map { it.shortcutId },
                "expected upsert when mutating to $mutated",
            )
            assertTrue(ops.toDelete.isEmpty(), "unexpected delete for $mutated")
        }
    }

    @Test
    fun `diff is empty when desired equals existing`() {
        val s = shortcut("project:a")
        val ops = ShortcutsSync.diff(desired = listOf(s), existing = listOf(s))
        assertTrue(ops.toUpsert.isEmpty())
        assertTrue(ops.toDelete.isEmpty())
    }
}
