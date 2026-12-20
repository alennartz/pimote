package com.pimote.android.ui.contacts

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.pimote.android.R
import com.pimote.android.call.SessionTarget
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.CallQuery
import com.pimote.android.session.CallRotation
import com.pimote.android.session.CallRow
import com.pimote.android.session.callQueue
import com.pimote.android.session.newCallRows
import com.pimote.android.session.openSessionRows
import com.pimote.android.ui.components.InsetRow
import com.pimote.android.ui.components.PimoteButton
import com.pimote.android.ui.components.SearchField
import com.pimote.android.ui.setup.GroupLabel
import com.pimote.android.ui.setup.MenuGroup
import com.pimote.android.ui.setup.MenuRow
import com.pimote.android.ui.setup.SettingRow
import com.pimote.android.ui.theme.PimoteTheme

private const val SEARCH = "Search sessions and workspaces"

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CallPicker(
    directory: CallDirectory,
    rotation: CallRotation,
    refreshing: Boolean,
    refresh: () -> Unit,
    callInterpreter: () -> Unit,
    callQueued: (CallRow) -> Unit,
    callResult: (CallRow) -> Unit,
) {
    var searching by rememberSaveable { mutableStateOf(false) }
    val sessions = remember(directory) { directory.openSessionRows(System.currentTimeMillis()) }
    val queue = remember(directory, rotation) {
        val byId = sessions.associateBy { it.sessionId }
        directory.callQueue(rotation.snapshot?.rows.orEmpty()).map { entry ->
            val row = byId.getValue(entry.sessionId)
            row.copy(subtitle = "${entry.phase} · ${row.subtitle}")
        }
    }
    Column(Modifier.padding(horizontal = 16.dp)) {
        Spacer(Modifier.height(16.dp))
        PimoteButton(SessionTarget.VoiceInterpreter.ACTION, callInterpreter, Modifier.fillMaxWidth(),
            enabled = directory.voiceSupported == true, leadingIcon = painterResource(R.drawable.lu_phone_call))
        Spacer(Modifier.height(12.dp))
        MenuGroup { MenuRow(SEARCH, R.drawable.lu_search) { searching = true } }
        PullToRefreshBox(isRefreshing = refreshing, onRefresh = refresh) {
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 18.dp)) {
                item { GroupLabel("Work queue") }
                when {
                    rotation.failed -> item {
                        TextButton(onClick = refresh, enabled = !refreshing) { Text("Couldn’t load work queue. Retry") }
                    }
                    rotation.snapshot == null || !directory.profileLoaded -> item { ListLabel("Loading…") }
                    queue.isEmpty() -> item { ListLabel("You’re caught up. No sessions need attention.") }
                    else -> calls(queue, callQueued)
                }
            }
        }
    }
    if (searching) {
        ModalBottomSheet(
            onDismissRequest = { searching = false },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            containerColor = PimoteTheme.colors.sunken,
            contentColor = PimoteTheme.colors.ink,
        ) {
            CallSearch(directory, sessions, refreshing, refresh, close = { searching = false }) { row ->
                searching = false
                callResult(row)
            }
        }
    }
}

@Composable
private fun CallSearch(
    directory: CallDirectory,
    sessions: List<CallRow>,
    refreshing: Boolean,
    refresh: () -> Unit,
    close: () -> Unit,
    dial: (CallRow) -> Unit,
) {
    var text by rememberSaveable { mutableStateOf("") }
    val focus = remember { FocusRequester() }
    var filter by rememberSaveable { mutableStateOf<Char?>(null) }
    val query = remember(text, filter) { CallQuery(text, filter) }
    fun toggle(scope: Char) {
        filter = if (query.scope == scope) null else scope
        text = query.term
        focus.requestFocus()
    }
    val workspaces = remember(directory.workspaces) { directory.newCallRows(System.currentTimeMillis()) }
    Column(Modifier.fillMaxHeight().padding(horizontal = 16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            SearchField(text, { text = it }, SEARCH, Modifier.weight(1f).focusRequester(focus))
            IconButton(onClick = close) { Icon(painterResource(R.drawable.lu_x), "Close search") }
        }
        LaunchedEffect(focus) { focus.requestFocus() }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(query.scope == '#', { toggle('#') }, { Text("# Workspaces") })
            FilterChip(query.scope == '@', { toggle('@') }, { Text("@ Sessions") })
        }
        key(text, filter) {
            val showWorkspaces = query.scope != '@'
            val showSessions = query.scope != '#'
            val destinations = if (showWorkspaces && directory.workspacesLoaded) query.matches(workspaces) else emptyList()
            val open = if (showSessions && directory.profileLoaded) query.matches(sessions) else emptyList()
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 18.dp)) {
                if (destinations.isNotEmpty()) {
                    item { GroupLabel("Workspaces · New session") }
                    calls(destinations, dial)
                }
                if (open.isNotEmpty()) {
                    item { Spacer(Modifier.height(12.dp)); GroupLabel("Sessions · Resume") }
                    calls(open, dial)
                }
                when {
                    showWorkspaces && directory.workspaceLoadFailed -> item {
                        TextButton(onClick = refresh, enabled = !refreshing) { Text("Couldn’t load workspaces. Retry") }
                    }
                    showWorkspaces && !directory.workspacesLoaded || showSessions && !directory.profileLoaded ->
                        item { ListLabel("Loading…") }
                    destinations.isEmpty() && open.isEmpty() -> item { ListLabel("No matching results.") }
                }
            }
        }
    }
}

private fun LazyListScope.calls(rows: List<CallRow>, dial: (CallRow) -> Unit) {
    itemsIndexed(rows, key = { _, row -> row.dialUri }) { index, row ->
        InsetRow(index, rows.size) {
            SettingRow(row.title, if (row.sessionId == null) R.drawable.lu_folder else R.drawable.lu_message_square,
                row.subtitle, Modifier.clickable(role = Role.Button, onClickLabel = "Call") { dial(row) }) {
                Icon(painterResource(R.drawable.lu_phone), null, Modifier.size(16.dp), tint = PimoteTheme.colors.inkSecondary)
            }
        }
    }
}

@Composable
private fun ListLabel(text: String) {
    Text(text, style = PimoteTheme.typography.bodyMedium, color = PimoteTheme.colors.inkSecondary,
        modifier = Modifier.padding(16.dp))
}
