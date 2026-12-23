package com.pimote.android.ui.contacts

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.flowWithLifecycle
import com.pimote.android.R
import com.pimote.android.app.AppContainer
import com.pimote.android.call.CallEndReason
import com.pimote.android.call.CallState
import com.pimote.android.net.WsState
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.CallRotation
import com.pimote.android.session.CallRow
import com.pimote.android.session.NativeAccount
import com.pimote.android.session.callQueue
import com.pimote.android.session.callRotation
import com.pimote.android.session.openSessionRows
import com.pimote.android.settings.Settings
import com.pimote.android.telephony.PhoneAccountRules
import com.pimote.android.ui.components.PimoteSnackbarHost
import com.pimote.android.ui.components.PimoteSnackbarVariant
import com.pimote.android.ui.components.StatusPill
import com.pimote.android.ui.setup.MenuHeader
import com.pimote.android.ui.setup.Rule
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.StateFlow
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

@Composable
private fun Contacts(container: AppContainer, account: NativeAccount, onOpenDrive: () -> Unit, onBack: () -> Unit, switchServer: () -> Unit) {
    var refreshKey by remember { mutableIntStateOf(0) }
    val rotation by remember(account, refreshKey) { account.ws.callRotation() }.collectAsState(CallRotation())
    val directory by account.repository.directory.collectAsState()
    val wsState by account.ws.state.collectAsState()
    val callState by container.callController.state.collectAsState()
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    var refreshing by remember { mutableStateOf(false) }
    val connected = wsState == WsState.Connected
    fun refresh() {
        if (refreshing) return
        refreshing = true
        refreshKey++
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

    fun place(uri: String, takeover: Boolean = false, available: (CallDirectory) -> Boolean = { true }) {
        scope.launch {
            val placed = container.dialer.placeCall(account.calls, uri, allowTakeover = takeover) {
                val latest = account.repository.directory.value
                container.settings.current.value == account.config && account.ws.state.value == WsState.Connected &&
                    account.config.hasRequiredGrant(container.access.signedIn.value) &&
                    latest.voiceSupported == true && available(latest)
            }
            if (!placed) snackbar.showSnackbar("Couldn’t place call")
        }
    }

    fun dial(row: CallRow, queued: Boolean = false, takeover: Boolean = false) {
        place(row.dialUri, takeover) { latest ->
            when {
                row.sessionId == null -> latest.workspacesLoaded && latest.workspaces.any { it.workspacePath == row.workspacePath }
                !latest.profileLoaded -> false
                queued -> latest.callQueue(rotation.snapshot?.rows.orEmpty()).any { it.sessionId == row.sessionId }
                else -> latest.openSessions.any { it.sessionId == row.sessionId && it.workspacePath == row.workspacePath }
            }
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
            val retry = occupied?.sessionId?.let { id ->
                directory.openSessionRows(System.currentTimeMillis()).singleOrNull { it.sessionId == id }
            }
            if (connected && retry != null) {
                TextButton(onClick = { dial(retry, takeover = true) }) {
                    Text("Transfer ${retry.title} from the other device")
                }
            }
            when {
                !connected -> Unit
                directory.voiceSupported == false -> Text("Voice calls are not enabled on this server",
                    Modifier.padding(16.dp), color = colors.inkSecondary)
                else -> CallPicker(directory, rotation, refreshing, ::refresh,
                    callInterpreter = { place(PhoneAccountRules.INTERPRETER_URI) },
                    callQueued = { dial(it, queued = true) }, callResult = { dial(it) })
            }
        }
    }
}
