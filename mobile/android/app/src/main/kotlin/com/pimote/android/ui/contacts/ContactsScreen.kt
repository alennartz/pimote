package com.pimote.android.ui.contacts

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.runtime.key
import androidx.compose.ui.platform.LocalLifecycleOwner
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
import com.pimote.android.ui.components.StatusPillState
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
fun ContactsScreen(container: AppContainer, onOpenDrive: () -> Unit, onEditSettings: () -> Unit) {
    val account = rememberDirectory(container, container.settings.current) ?: return
    key(account) { Contacts(container, account, onOpenDrive, onEditSettings) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Contacts(container: AppContainer, account: NativeAccount, onOpenDrive: () -> Unit, onEditSettings: () -> Unit) {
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
        topBar = {
            TopAppBar(
                title = { Text(account.config.label) },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = PimoteTheme.colors.surfacePlus),
                actions = {
                    TextButton(onClick = onOpenDrive) { Text("Drive", color = PimoteTheme.colors.indigo) }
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
                    IconButton(onClick = onEditSettings) {
                        Icon(Icons.Default.Settings, contentDescription = "Settings")
                    }
                },
            )
        },
        snackbarHost = { PimoteSnackbarHost(snackbar, variant = PimoteSnackbarVariant.Error) },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            StatusPill(
                state = when (val state = wsState) {
                    WsState.Disconnected -> StatusPillState.Disconnected
                    WsState.Connecting -> StatusPillState.Connecting
                    WsState.Connected -> StatusPillState.Connected
                    is WsState.Reconnecting -> StatusPillState.Reconnecting(state.attempt)
                    is WsState.Failed -> StatusPillState.Failed(state.reason)
                },
                modifier = Modifier.padding(horizontal = PimoteTheme.spacing.ml, vertical = PimoteTheme.spacing.s),
            )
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
                else -> LazyColumn {
                    item { ListLabel("Open sessions") }
                    when {
                        !directory.profileLoaded -> item { ListLabel("Loading open sessions…") }
                        sessions.isEmpty() -> item { ListLabel("No open sessions. Choose a workspace to start a call.") }
                        else -> items(sessions, key = { it.dialUri }) { row ->
                            val onTap = remember(row.dialUri, placeCall) { { placeCall(row.dialUri) } }
                            ContactRow(row.title, row.subtitle, ContactKind.Session, onTap = onTap)
                        }
                    }
                    item { ListLabel("New call") }
                    when {
                        !directory.workspacesLoaded -> item { ListLabel("Loading workspaces…") }
                        workspaces.isEmpty() -> item { ListLabel("No workspaces") }
                        else -> items(workspaces, key = { it.dialUri }) { row ->
                            val onTap = remember(row.dialUri, placeCall) { { placeCall(row.dialUri) } }
                            ContactRow(row.title, row.subtitle, ContactKind.Workspace, onTap = onTap)
                        }
                    }
                }
            }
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
