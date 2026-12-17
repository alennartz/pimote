package com.pimote.android.ui.setup

import android.content.Intent
import android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS
import android.provider.Settings.EXTRA_APP_PACKAGE
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.core.app.NotificationManagerCompat
import com.pimote.android.settings.Settings
import com.pimote.android.net.PhoneAccess
import com.pimote.android.settings.SettingsError
import com.pimote.android.ui.components.PimoteButton
import com.pimote.android.ui.components.PimoteButtonVariant
import com.pimote.android.ui.components.PimoteSnackbarHost
import com.pimote.android.ui.components.PimoteSnackbarVariant
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ServerPicker(
    settings: Settings,
    access: PhoneAccess,
    grants: Map<String, Boolean>,
    signingIn: String?,
    signIn: (Settings.Config) -> Unit,
    watchStatus: String?,
    syncWatch: () -> Unit,
    onOpen: (Settings.Config) -> Unit,
    onDrive: () -> Unit,
    onCalls: (Settings.Config) -> Unit,
    onBrowser: (Settings.Config) -> Unit,
    notificationStatus: (Settings.Config) -> String,
    onRequestNotifications: () -> Unit,
    blockedId: String? = null,
) {
    val loaded by settings.loaded.collectAsState()
    val failed by settings.loadFailed.collectAsState()
    val servers by settings.servers.collectAsState()
    val current by settings.current.collectAsState()
    var editor by rememberSaveable { mutableStateOf<String?>(null) }
    val editing = servers.firstOrNull { it.id == editor }
    val adding = servers.isEmpty() || editor == ""
    val showEditor = !failed && loaded && (adding || editing != null)
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var saving by remember { mutableStateOf(false) }
    val busy = saving || signingIn != null

    fun change(action: suspend () -> Unit) {
        if (busy) return
        saving = true
        scope.launch {
            try {
                action()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val message = (e as? SettingsError)?.message ?: "Couldn’t update this server. Try again."
                scope.launch { snackbar.showSnackbar(message) }
            } finally {
                saving = false
            }
        }
    }

    val close: (() -> Unit)? = if (showEditor && servers.isNotEmpty()) ({ editor = null }) else null
    BackHandler(enabled = close != null || saving) { if (!busy) close?.invoke() }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(if (!showEditor) "Servers" else if (adding) "Add server" else "Edit server") },
                actions = {
                    if (close != null) TextButton(onClick = close, enabled = !busy) {
                        Text("Cancel")
                    }
                },
            )
        },
        snackbarHost = { PimoteSnackbarHost(snackbar, variant = PimoteSnackbarVariant.Error) },
    ) { padding ->
        key(editor, showEditor) {
            Column(
                modifier = Modifier.fillMaxSize().padding(padding).imePadding()
                    .verticalScroll(rememberScrollState()).padding(PimoteTheme.spacing.ml),
                verticalArrangement = Arrangement.spacedBy(PimoteTheme.spacing.m),
            ) {
                when {
                    !loaded -> Text("Loading saved servers…")
                    failed -> Text("Couldn’t read saved servers. Reopen Pimote and try again.")
                    showEditor -> ServerEditor(
                        saved = editing,
                        busy = busy,
                        blocked = editing != null && editing.id == blockedId,
                        onSave = { draft ->
                            change {
                                val saved = settings.save(draft)
                                if (editing?.oauth == true && !saved.oauth) access.clear(saved.id)
                                editor = null
                                if (saved.oauth && !saved.hasRequiredGrant(grants)) signIn(saved)
                            }
                        },
                        onRemove = { id ->
                            change {
                                withContext(NonCancellable) {
                                    settings.remove(id)
                                    access.clear(id)
                                }
                                editor = null
                            }
                        },
                    )
                    else -> {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            PimoteButton("Add server", onClick = { editor = "" }, enabled = !busy)
                            TextButton(onClick = onDrive, enabled = !busy && current?.hasRequiredGrant(grants) == true) {
                                Text("Drive")
                            }
                        }
                        Hint("The server you choose here also applies to Android Auto and your watch.")
                        for (server in servers.sortedByDescending { it.id == current?.id }) {
                            val selected = current?.id == server.id
                            val signedIn = grants[server.id] == true
                            ServerCard(
                                server = server,
                                selected = selected,
                                busy = busy,
                                status = if (server.notifications) notificationStatus(server) else "",
                                open = { onOpen(server) },
                                calls = { onCalls(server) },
                                browser = { onBrowser(server) },
                                edit = { editor = server.id },
                                select = { change { settings.select(server.id) } },
                                signedIn = signedIn,
                                signingIn = signingIn == server.id,
                                canChangeAccess = server.id != blockedId,
                                signIn = { signIn(server) },
                                signOut = {
                                    change {
                                        if (server.notifications) settings.setNotifications(server.id, false)
                                        access.clear(server.id)
                                    }
                                },
                                watchStatus = watchStatus,
                                syncWatch = syncWatch,
                                setAlerts = { enabled ->
                                    change {
                                        settings.setNotifications(server.id, enabled)
                                        if (enabled) onRequestNotifications()
                                    }
                                },
                            )
                        }
                        if (servers.any { it.notifications }) {
                            Hint("After a test alert, turn off notifications for this site in Chrome on this phone to avoid duplicates. Keep other devices enabled.")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ServerCard(
    server: Settings.Config,
    selected: Boolean,
    busy: Boolean,
    status: String,
    open: () -> Unit,
    calls: () -> Unit,
    browser: () -> Unit,
    edit: () -> Unit,
    select: () -> Unit,
    signedIn: Boolean,
    signingIn: Boolean,
    canChangeAccess: Boolean,
    signIn: () -> Unit,
    signOut: () -> Unit,
    watchStatus: String?,
    syncWatch: () -> Unit,
    setAlerts: (Boolean) -> Unit,
) {
    val context = LocalContext.current
    val secure = server.pimoteOrigin.startsWith("https://")
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(PimoteTheme.spacing.m), verticalArrangement = Arrangement.spacedBy(PimoteTheme.spacing.xs)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(server.label, Modifier.weight(1f), style = PimoteTheme.typography.titleMedium)
                TextButton(onClick = edit, enabled = !busy) { Text("Edit") }
            }
            Hint("${server.pimoteOrigin} · ${server.user}")
            if (!secure) Hint("Add the HTTPS address to use this server in Pimote.")
            if (server.accessClientId != null && server.accessClientSecret == null) {
                Hint("Access secret unavailable. Edit this server to re-enter it.")
            }
            val nativeReady = !server.oauth || signedIn
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PimoteTheme.spacing.s)) {
                FilterChip(selected, onClick = select, enabled = !busy && secure,
                    label = { Text(if (selected) "Selected" else "Select") })
                TextButton(onClick = open, enabled = !busy && secure) { Text("Open") }
                TextButton(onClick = calls, enabled = !busy && secure && nativeReady) { Text("Calls") }
                TextButton(onClick = browser, enabled = !busy) { Text("Open in browser") }
            }
            if (secure) {
                val account = when {
                    signingIn -> "Signing in…"
                    server.oauth && signedIn -> "Signed in for calls and alerts"
                    server.oauth -> "Sign in for calls, alerts and watch access"
                    server.direct -> "Network access"
                    else -> "Service token · Sign in to use this server on your watch"
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(account, Modifier.weight(1f), style = PimoteTheme.typography.bodyMedium)
                    if (server.oauth && signedIn) {
                        TextButton(onClick = signOut, enabled = !busy && canChangeAccess) { Text("Sign out") }
                    } else {
                        TextButton(onClick = signIn, enabled = !busy && canChangeAccess) { Text("Sign in") }
                    }
                }
                if (selected && nativeReady && (server.oauth || server.direct)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(watchStatus ?: "Open Pimote on your watch to connect", Modifier.weight(1f),
                            style = PimoteTheme.typography.bodyMedium)
                        TextButton(onClick = syncWatch, enabled = !busy) { Text("Sync watch") }
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Notifications")
                    if (status.isNotBlank()) Hint(status)
                }
                Switch(
                    checked = server.notifications,
                    onCheckedChange = setAlerts,
                    enabled = !busy && secure && (nativeReady || server.notifications),
                    modifier = Modifier.semantics { contentDescription = "Notifications for ${server.label}, ${server.user}" },
                )
            }
            if (server.notifications && !NotificationManagerCompat.from(context).areNotificationsEnabled()) {
                TextButton(onClick = {
                    context.startActivity(Intent(ACTION_APP_NOTIFICATION_SETTINGS).putExtra(EXTRA_APP_PACKAGE, context.packageName))
                }) { Text("Allow notifications in Android settings") }
            }
        }
    }
}

@Composable
internal fun Hint(text: String) {
    Text(text, style = PimoteTheme.typography.bodyMedium, color = PimoteTheme.colors.inkSecondary)
}
