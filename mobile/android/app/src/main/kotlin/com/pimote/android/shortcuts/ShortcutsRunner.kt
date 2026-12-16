package com.pimote.android.shortcuts

import com.pimote.android.session.CallDirectory
import com.pimote.android.session.SessionRepository
import com.pimote.android.session.buildSessionWorkspaceGroups
import com.pimote.android.settings.Settings
import com.pimote.android.util.L
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/** Publish only from an in-use directory for the selected driving account. */
internal class ShortcutsRunner(
    private val manager: ShortcutManagerFacade,
    private val settings: Settings,
) {
    suspend fun pruneStale() {
        settings.loaded.first { it }
        if (settings.loadFailed.value) return
        settings.driving.map { it?.id }.distinctUntilChanged().collect { id ->
            synchronized(this) {
                runCatching {
                    if (manager.getDynamicShortcuts().any { id == null || it.serverId != id }) {
                        manager.setDynamicShortcuts(emptyList())
                    }
                }.onFailure { L.w("Shortcuts", "Could not clear obsolete shortcuts", it) }
            }
        }
    }

    @OptIn(FlowPreview::class)
    suspend fun follow(serverId: String, repository: SessionRepository) {
        combine(settings.driving, repository.directory) { config, book ->
            book.takeIf { config?.id == serverId && it.workspacesLoaded && it.profileLoaded }
        }.debounce(500).collect { book ->
            if (book != null) runCatching { publish(serverId, book) }
                .onFailure { L.w("Shortcuts", "Could not refresh shortcuts", it) }
        }
    }

    @Synchronized
    private fun publish(serverId: String, book: CallDirectory) {
        if (settings.driving.value?.id != serverId) return
        val groups = buildSessionWorkspaceGroups(book.workspaces, book.openSessions)
        val desired = ShortcutsSync.computeDesiredShortcuts(groups, manager.getMaxShortcutCountPerActivity(), serverId)
        if (desired != manager.getDynamicShortcuts()) manager.setDynamicShortcuts(desired)
    }
}
