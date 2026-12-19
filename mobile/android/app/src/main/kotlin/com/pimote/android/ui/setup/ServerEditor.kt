package com.pimote.android.ui.setup

import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.pimote.android.app.pimoteContainer
import com.pimote.android.net.AndroidNetworkAvailabilityMonitor
import com.pimote.android.net.OkHttpWsTransport
import com.pimote.android.net.WsClientImpl
import com.pimote.android.net.WsState
import com.pimote.android.protocol.DEFAULT_USER
import com.pimote.android.protocol.ListUsersCommand
import com.pimote.android.protocol.ListUsersResponseData
import com.pimote.android.protocol.UserSummary
import com.pimote.android.protocol.normalizeUserName
import com.pimote.android.settings.Settings
import com.pimote.android.settings.SettingsError
import com.pimote.android.settings.normalized
import com.pimote.android.ui.components.PimoteOutlinedTextField
import com.pimote.android.ui.theme.PimoteTheme
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

@Composable
internal fun ServerEditor(
    saved: Settings.Config?,
    busy: Boolean,
    blocked: Boolean,
    onSave: (Settings.Config) -> Unit,
    onRemove: (String) -> Unit,
) {
    // Credentials must not enter saved activity state.
    var draft by remember { mutableStateOf(saved ?: Settings.Config("", user = "")) }
    var advanced by remember { mutableStateOf(saved?.signalingOrigin != null) }
    var removing by remember { mutableStateOf(false) }
    var searching by remember { mutableStateOf(false) }
    var lookupError by remember { mutableStateOf<String?>(null) }
    var users by remember { mutableStateOf(emptyList<UserSummary>()) }
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val enabled = !busy && !blocked && !searching && (saved == null || saved.pimoteOrigin.startsWith("https://"))

    fun changeCredentials(updated: Settings.Config) {
        users = emptyList()
        lookupError = null
        draft = updated
    }

    MenuGroup("Connection") {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (saved == null) {
                Hint("Use the same profile as in your browser. This profile controls native calls and alerts, not browser sign-in.")
                PimoteOutlinedTextField(
                    value = draft.pimoteOrigin,
                    onValueChange = { changeCredentials(draft.copy(pimoteOrigin = it)) },
                    label = "Pimote server URL",
                    placeholder = "https://pimote.example.com",
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    enabled = enabled,
                )
                PimoteOutlinedTextField(
                    value = draft.user,
                    onValueChange = { draft = draft.copy(user = it) },
                    label = "User profile",
                    placeholder = DEFAULT_USER,
                    enabled = enabled,
                )
            } else {
                Text("${saved.pimoteOrigin} · ${saved.user}", style = PimoteTheme.typography.bodyMedium)
                Hint(if (blocked) "Finish the call before editing or removing this server."
                    else "To use a different address or profile, add a separate server.")
            }
            PimoteOutlinedTextField(
                value = draft.label,
                onValueChange = { draft = draft.copy(label = it) },
                label = "Name on this phone (optional)",
                placeholder = "Work",
                enabled = enabled,
            )
            if (saved == null && !draft.oauth) {
                TextButton(
                    enabled = enabled && draft.pimoteOrigin.isNotBlank(),
                    onClick = {
                        searching = true
                        lookupError = null
                        scope.launch {
                            try {
                                users = listProfiles(context, draft.normalized())
                                if (users.isEmpty()) lookupError = "No profiles found. Enter a profile name above."
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                lookupError = (e as? SettingsError)?.message ?: "Can’t load profiles. You can still enter one and save."
                            } finally {
                                searching = false
                            }
                        }
                    },
                ) { Text(if (searching) "Looking for profiles…" else "Find profiles on server") }
                lookupError?.let { Hint(it) }
                if (users.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(PimoteTheme.spacing.s)) {
                        for (user in users) {
                            FilterChip(
                                selected = user.name == normalizeUserName(draft.user),
                                onClick = { draft = draft.copy(user = user.name) },
                                enabled = enabled,
                                label = { Text("${user.name} (${user.sessionCount})") },
                            )
                        }
                    }
                }
            }
        }
    }
    MenuGroup("Calls and alerts") {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PimoteTheme.spacing.s)) {
                FilterChip(selected = !draft.oauth, enabled = enabled, label = { Text("Network") },
                    onClick = { changeCredentials(draft.copy(oauth = false)) })
                FilterChip(selected = draft.oauth, enabled = enabled, label = { Text("Browser sign-in") },
                    onClick = { changeCredentials(draft.copy(oauth = true)) })
            }
            Hint(if (draft.oauth) "Sign in through your browser with a proxy that supports OAuth."
                else "Use Network for a VPN or trusted network. Other servers may require sign-in.")
            TextButton(onClick = { advanced = !advanced }) {
                Text(if (advanced) "Hide voice settings" else "Voice settings")
            }
            if (advanced) NativeAccess(draft, enabled, ::changeCredentials)
        }
    }
    Button(
        onClick = { onSave(draft) },
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        shape = RoundedCornerShape(12.dp),
        enabled = enabled && draft.pimoteOrigin.isNotBlank(),
    ) {
        Text(if (draft.oauth && saved?.oauth != true) "Save and sign in" else "Save server",
            style = PimoteTheme.typography.bodyMedium)
    }
    if (saved != null) {
        TextButton(onClick = { removing = true }, enabled = !busy && !blocked, modifier = Modifier.fillMaxWidth()) {
            Text("Remove server", color = PimoteTheme.colors.danger)
        }
        if (removing) AlertDialog(
            onDismissRequest = { removing = false },
            title = { Text("Remove ${saved.label}?") },
            text = { Text("Remove ${saved.user} at ${saved.pimoteOrigin} from this phone? This clears native alerts and saved credentials. Browser data and server sessions are unchanged.") },
            confirmButton = {
                TextButton(onClick = { removing = false; onRemove(saved.id) }, enabled = !busy && !blocked) {
                    Text("Remove", color = PimoteTheme.colors.danger)
                }
            },
            dismissButton = { TextButton(onClick = { removing = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun NativeAccess(draft: Settings.Config, enabled: Boolean, update: (Settings.Config) -> Unit) {
    PimoteOutlinedTextField(
        value = draft.signalingOrigin.orEmpty(),
        onValueChange = { update(draft.copy(signalingOrigin = it)) },
        label = "Trusted voice server (optional)",
        placeholder = "https://voice.example.com",
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
        enabled = enabled,
    )
    Hint("This origin receives your credentials. Only trust a voice server in the same Access application.")
}

private suspend fun listProfiles(context: Context, config: Settings.Config): List<UserSummary> = withContext(Dispatchers.IO) {
    withTimeoutOrNull(10_000) {
        val socket = WsClientImpl(
            transport = OkHttpWsTransport(context.pimoteContainer.access.client(config)),
            networkMonitor = AndroidNetworkAvailabilityMonitor(context),
            scope = this,
        )
        try {
            socket.connect(config.pimoteOrigin, config.user)
            socket.state.first { it is WsState.Connected || it is WsState.Failed }
            val response = socket.request(ListUsersCommand(UUID.randomUUID().toString()), ListUsersResponseData.serializer())
            check(response.success)
            checkNotNull(response.data).users
        } finally {
            socket.disconnect()
        }
    } ?: throw SettingsError("Server not responding. You can still enter a profile and save.")
}
