package com.pimote.android.ui.contacts

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.res.painterResource
import com.pimote.android.R
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.unit.dp
import com.pimote.android.session.CallRow
import com.pimote.android.ui.setup.MenuHeader
import com.pimote.android.ui.setup.Rule
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import com.pimote.android.ui.components.ContactKind
import com.pimote.android.ui.components.ContactRow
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
fun ContactsScreen(container: AppContainer, onOpenDrive: () -> Unit, onBack: () -> Unit) {
    val account = rememberDirectory(container, container.settings.current) ?: return
    key(account) { Contacts(container, account, onOpenDrive, onBack) }
}

@Composable
private fun Contacts(container: AppContainer, account: NativeAccount, onOpenDrive: () -> Unit, onBack: () -> Unit) {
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
    val placeCall: (String) -> Unit = { uri -> dial(uri, false) }

    Scaffold(
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        containerColor = PimoteTheme.colors.sunken,
        topBar = {
            MenuHeader("Calls", onBack) {
                Row {
                    IconButton(onClick = onOpenDrive) {
                        Icon(painterResource(R.drawable.ic_car_voice), contentDescription = "Drive")
                    }
                    IconButton(
                        enabled = connected && !refreshing,
                        onClick = {
                            scope.launch {
                                refreshing = true
                                try {
                                    account.repository.refresh()
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (e: Exception) {
                                    snackbar.showSnackbar("Refresh failed: ${e.message ?: "unknown error"}")
                                } finally {
                                    refreshing = false
                                }
                            }
                        },
                    ) {
                        Icon(Icons.Default.Refresh, contentDescription = "Refresh")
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
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        modifier = Modifier.fillMaxWidth().padding(14.dp),
                        shape = RoundedCornerShape(11.dp),
                        singleLine = true,
                        leadingIcon = { Icon(Icons.Default.Search, null) },
                        placeholder = { Text("Search sessions and workspaces", style = PimoteTheme.typography.bodyMedium) },
                        trailingIcon = if (query.isEmpty()) null else ({
                            IconButton(onClick = { query = "" }) { Icon(Icons.Default.Close, "Clear search") }
                        }),
                    )
                    val term = query.trim()
                    fun CallRow.matches() = title.contains(term, true) || subtitle.contains(term, true)
                    key(term) {
                        LazyColumn {
                            callGroup("Open sessions", ContactKind.Session, sessions.filter { it.matches() },
                                directory.profileLoaded, "No open sessions", placeCall)
                            callGroup("New call in workspace", ContactKind.Workspace, workspaces.filter { it.matches() },
                                directory.workspacesLoaded, "No workspaces", placeCall)
                        }
                    }
                }
            }
        }
    }
}

private fun LazyListScope.callGroup(
    label: String,
    kind: ContactKind,
    rows: List<CallRow>,
    loaded: Boolean,
    empty: String,
    dial: (String) -> Unit,
) {
    item { ListLabel(label) }
    when {
        !loaded -> item { ListLabel("Loading…") }
        rows.isEmpty() -> item { ListLabel(empty) }
        else -> items(rows, key = { it.dialUri }) { row ->
            ContactRow(row.title, row.subtitle, kind, onTap = { dial(row.dialUri) })
            Rule()
        }
    }
}

@Composable
private fun ListLabel(text: String) {
    Text(
        text,
        style = PimoteTheme.typography.labelMedium,
        color = PimoteTheme.colors.inkSecondary,
        modifier = Modifier.padding(horizontal = PimoteTheme.spacing.ml, vertical = PimoteTheme.spacing.m),
    )
}
