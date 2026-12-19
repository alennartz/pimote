package com.pimote.android.ui.contacts

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pimote.android.R
import com.pimote.android.session.CallRow
import com.pimote.android.ui.setup.GroupLabel
import com.pimote.android.ui.setup.MenuHeader
import com.pimote.android.ui.setup.MenuGroup
import com.pimote.android.ui.setup.Rule
import com.pimote.android.ui.components.InsetRow
import com.pimote.android.ui.components.SearchField
import androidx.compose.material3.Icon
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.Surface
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.runtime.key
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.flowWithLifecycle
import com.pimote.android.app.AppContainer
import com.pimote.android.call.CallEndReason
import com.pimote.android.call.CallState
import com.pimote.android.session.NativeAccount
import com.pimote.android.settings.Settings
import kotlinx.coroutines.flow.StateFlow
import com.pimote.android.net.WsState
import com.pimote.android.session.newCallRows
import com.pimote.android.session.openSessionRows
import com.pimote.android.ui.setup.SettingRow
import com.pimote.android.ui.components.PimoteSnackbarHost
import com.pimote.android.ui.components.PimoteSnackbarVariant
import com.pimote.android.ui.components.StatusPill
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun rememberDirectory(container: AppContainer, selection: StateFlow<Settings.Config?>): NativeAccount? {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val directory = remember(container, selection, lifecycle) {
        container.directory(selection).flowWithLifecycle(lifecycle)
    }
    val account by directory.collectAsState(initial = null)
    return account
}

@Composable
internal fun ContactsScreen(container: AppContainer, onOpenDrive: () -> Unit, onBack: () -> Unit, switchServer: () -> Unit) {
    val selected by container.settings.current.collectAsState()
    val account = rememberDirectory(container, container.settings.current)?.takeIf { it.config == selected } ?: return
    key(account) { Contacts(container, account, onOpenDrive, onBack, switchServer) }
}

@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
private fun Contacts(container: AppContainer, account: NativeAccount, onOpenDrive: () -> Unit, onBack: () -> Unit, switchServer: () -> Unit) {
    var query by rememberSaveable { mutableStateOf("") }
    val directory by account.repository.directory.collectAsState()
    val wsState by account.ws.state.collectAsState()
    val callState by container.callController.state.collectAsState()
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    var refreshing by remember { mutableStateOf(false) }
    val connected = wsState == WsState.Connected
    val personaPaths = remember(directory.workspaces) {
        directory.workspaces.asSequence()
            .filter { it.personaName != null }
            .map { it.workspacePath }
            .toSet()
    }
    val sessions = remember(
        directory.openSessions,
        directory.selectedSessionId,
        directory.managerRoot,
        personaPaths,
    ) {
        directory.openSessionRows(System.currentTimeMillis())
    }
    val workspaces = remember(directory.workspaces) {
        directory.newCallRows(System.currentTimeMillis())
    }
    fun dial(uri: String, takeover: Boolean) {
        scope.launch {
            val placed = container.settings.current.value == account.config &&
                container.dialer.placeCall(account.calls, uri, allowTakeover = takeover) {
                    account.ws.state.value == WsState.Connected && directory.voiceSupported == true &&
                        (sessions.any { it.dialUri == uri } || workspaces.any { it.dialUri == uri })
                }
            if (!placed) snackbar.showSnackbar("Couldn’t place call")
        }
    }
    val colors = PimoteTheme.colors

    Scaffold(
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        containerColor = PimoteTheme.colors.sunken,
        topBar = {
            MenuHeader("Calls", onBack) {
                Row(
                    Modifier.widthIn(max = 190.dp).clip(RoundedCornerShape(10.dp))
                        .clickable(role = Role.Button, onClick = switchServer).heightIn(min = 48.dp).padding(horizontal = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(account.config.label, Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis,
                        style = PimoteTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                    Icon(painterResource(R.drawable.lu_chevron_down), null)
                }
            }
        },
        bottomBar = {
            Surface(color = colors.void, contentColor = colors.ink) {
                Column {
                    Rule()
                    Row(
                        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onOpenDrive).heightIn(min = 52.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(9.dp, Alignment.CenterHorizontally),
                    ) {
                        Icon(painterResource(R.drawable.lu_car), null)
                        Text("Drive", style = PimoteTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                    }
                }
            }
        },
        snackbarHost = { PimoteSnackbarHost(snackbar, variant = PimoteSnackbarVariant.Error) },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            StatusPill(wsState, Modifier.padding(horizontal = PimoteTheme.spacing.ml, vertical = PimoteTheme.spacing.s))
            val occupied = (callState as? CallState.Ended)?.takeIf {
                it.serverId == account.config.id && it.reason == CallEndReason.IN_USE
            }
            val retry = occupied?.sessionId?.let { id -> sessions.singleOrNull { it.dialUri == "pimote:session:$id" } }
            if (connected && retry != null) {
                TextButton(onClick = { dial(retry.dialUri, true) }) {
                    Text("Transfer ${retry.title} from the other device")
                }
            }
            when {
                !connected -> Unit
                directory.voiceSupported == false -> ListLabel("Voice calls are not enabled on this server")
                else -> {
                    Column(Modifier.padding(horizontal = 16.dp)) {
                        SearchField(query, { query = it }, "Search sessions and workspaces", Modifier.padding(top = 16.dp))
                        val term = query.trim()
                        fun refresh() {
                            if (refreshing) return
                            refreshing = true
                            scope.launch {
                                try {
                                    account.repository.refresh()
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (_: Exception) {
                                    snackbar.showSnackbar("Couldn’t refresh calls")
                                } finally {
                                    refreshing = false
                                }
                            }
                        }
                        if (directory.workspaceLoadFailed) TextButton(onClick = ::refresh, enabled = !refreshing) {
                            Text("Couldn’t load workspaces. Retry")
                        }
                        PullToRefreshBox(isRefreshing = refreshing, onRefresh = ::refresh) {
                            key(term) {
                                CallList(sessions, workspaces, directory.profileLoaded, directory.workspacesLoaded, term) {
                                    dial(it, false)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun CallList(
    sessions: List<CallRow>,
    workspaces: List<CallRow>,
    sessionsLoaded: Boolean,
    workspacesLoaded: Boolean,
    query: String,
    dial: (String) -> Unit,
) {
    fun CallRow.matches() = title.contains(query, true) || subtitle.contains(query, true)
    val open = sessions.filter { it.matches() }
    val destinations = workspaces.filter { it.matches() }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 18.dp)) {
        if (query.isNotEmpty() && open.isEmpty() && destinations.isEmpty() && sessionsLoaded && workspacesLoaded) {
            item { ListLabel("No matching sessions or workspaces") }
        } else {
            if (query.isEmpty() || open.isNotEmpty() || !sessionsLoaded) {
                callGroup("Open sessions", open, sessionsLoaded, true, dial)
            }
            if (query.isEmpty() || destinations.isNotEmpty() || !workspacesLoaded) {
                callGroup("New call in workspace", destinations, workspacesLoaded, false, dial)
            }
        }
    }
}

private fun LazyListScope.callGroup(
    label: String,
    rows: List<CallRow>,
    loaded: Boolean,
    session: Boolean,
    dial: (String) -> Unit,
) {
    item { Spacer(Modifier.height(23.dp)); GroupLabel(label) }
    when {
        !loaded -> item { MenuGroup { ListLabel("Loading…") } }
        rows.isEmpty() -> item { MenuGroup { ListLabel(if (session) "No open sessions" else "No workspaces") } }
        else -> itemsIndexed(rows, key = { _, row -> row.dialUri }) { index, row ->
            InsetRow(index, rows.size) {
                SettingRow(row.title, if (session) R.drawable.lu_message_square else R.drawable.lu_folder,
                    if (session) row.subtitle else null,
                    Modifier.clickable(role = Role.Button, onClickLabel = "Call") { dial(row.dialUri) }) {
                    Icon(painterResource(R.drawable.lu_phone), null, Modifier.size(16.dp), tint = PimoteTheme.colors.inkSecondary)
                }
            }
        }
    }
}

@Composable
private fun ListLabel(text: String) {
    Text(text, style = PimoteTheme.typography.bodyMedium, color = PimoteTheme.colors.inkSecondary,
        modifier = Modifier.padding(16.dp))
}
