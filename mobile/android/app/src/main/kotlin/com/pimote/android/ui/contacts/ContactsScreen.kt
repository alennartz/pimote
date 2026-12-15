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
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.pimote.android.app.AppContainer
import com.pimote.android.car.DriveSelection
import com.pimote.android.car.driveKey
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

class ContactsViewModel(private val container: AppContainer) : ViewModel() {
    companion object {
        fun factory(container: AppContainer): ViewModelProvider.Factory = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T = ContactsViewModel(container) as T
        }
    }

    val directory = container.sessionRepository.directory
    internal val carConnection = container.carConnection
    internal val call = container.callController.state
    internal val profile = container.settings.current
    internal val settingsLoaded = container.settings.loaded
    val wsState = container.wsClient.state

    internal suspend fun startDriveCall(selection: DriveSelection, hasPermission: () -> Boolean) =
        container.dialer.placeDriveCall(selection.destination) {
            profile.value?.driveKey == selection.account && wsState.value == WsState.Connected && hasPermission()
        }

    suspend fun refresh() = container.sessionRepository.refresh()
    suspend fun placeCall(uri: String) = container.dialer.placeCall(uri)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ContactsScreen(viewModel: ContactsViewModel, onOpenDrive: () -> Unit, onEditSettings: () -> Unit) {
    val directory by viewModel.directory.collectAsState()
    val wsState by viewModel.wsState.collectAsState()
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
    val placeCall: (String) -> Unit = remember(viewModel, scope, snackbar) {
        { uri ->
            scope.launch {
                if (!viewModel.placeCall(uri)) snackbar.showSnackbar("Couldn't place call")
            }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Pimote") },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = PimoteTheme.colors.surfacePlus),
                actions = {
                    TextButton(onClick = onOpenDrive) { Text("Drive", color = PimoteTheme.colors.indigo) }
                    IconButton(
                        enabled = connected && !refreshing,
                        onClick = {
                            scope.launch {
                                refreshing = true
                                try {
                                    viewModel.refresh()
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
