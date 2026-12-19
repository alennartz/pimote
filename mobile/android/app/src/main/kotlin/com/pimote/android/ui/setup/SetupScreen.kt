package com.pimote.android.ui.setup

import android.content.Intent
import android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS
import android.provider.Settings.EXTRA_APP_PACKAGE
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.rememberVectorPainter
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.core.app.NotificationManagerCompat
import com.pimote.android.R
import com.pimote.android.app.AppContainer
import com.pimote.android.app.PhoneSignIn
import com.pimote.android.settings.Settings
import com.pimote.android.settings.SettingsError
import com.pimote.android.ui.components.PimoteSnackbarHost
import com.pimote.android.ui.components.PimoteSnackbarVariant
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private enum class Page(val title: String) {
    Menu("Pimote"), Switch("Switch server"), Settings("Settings"), Add("Add server"), Edit("Edit server"),
}

private val Settings.Config.secure get() = pimoteOrigin.startsWith("https://")
private val Settings.Config.identity get() = "$pimoteOrigin · $user"

@Composable
internal fun PhoneMenu(
    app: AppContainer,
    signIn: PhoneSignIn,
    onOpen: (Settings.Config) -> Unit,
    onDrive: () -> Unit,
    onCalls: () -> Unit,
    onBrowser: (Settings.Config) -> Unit,
    onRequestNotifications: () -> Unit,
    onExit: () -> Unit,
) {
    val settings = app.settings
    val failed by settings.loadFailed.collectAsState()
    val servers by settings.servers.collectAsState()
    val current by settings.current.collectAsState()
    val grants by app.access.signedIn.collectAsState()
    val signingIn by signIn.active.collectAsState()
    var page by rememberSaveable { mutableStateOf(Page.Menu) }
    var otherId by rememberSaveable { mutableStateOf<String?>(null) }
    val selected = current
    val managed = if (otherId == null) selected else servers.find { it.id == otherId }
    val firstSetup = servers.isEmpty() && !failed
    val screen = when {
        firstSetup -> Page.Add
        page == Page.Edit && managed == null -> Page.Settings
        else -> page
    }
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

    fun back() {
        if (saving) return
        when {
            firstSetup || screen == Page.Menu -> onExit()
            screen == Page.Add || screen == Page.Edit -> page = Page.Settings
            otherId != null -> otherId = null
            else -> page = Page.Menu
        }
    }

    BackHandler { back() }
    Scaffold(
        containerColor = PimoteTheme.colors.sunken,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        topBar = {
            val navigateBack = if (firstSetup || screen == Page.Menu) null else ::back
            MenuHeader(screen.title, navigateBack, enabled = !saving)
        },
        snackbarHost = { PimoteSnackbarHost(snackbar, variant = PimoteSnackbarVariant.Error) },
    ) { padding ->
        key(screen, otherId) {
            Column(
                modifier = Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp, vertical = 20.dp),
                verticalArrangement = Arrangement.spacedBy(20.dp),
            ) {
                when {
                    failed -> Text("Couldn’t read saved servers. Reopen Pimote and try again.")
                    screen == Page.Menu -> {
                        if (selected != null && selected.secure) {
                            val ready = selected.hasRequiredGrant(grants)
                            MenuGroup {
                                MenuRow("Return to Pimote", painterResource(R.drawable.ic_chat_bubble_outlined), enabled = !busy) {
                                    onOpen(selected)
                                }
                                Rule()
                                MenuRow("Calls", painterResource(R.drawable.ic_call_outlined), enabled = !busy) {
                                    if (ready) onCalls() else page = Page.Settings
                                }
                                Rule()
                                MenuRow("Drive", painterResource(R.drawable.ic_car_voice), enabled = !busy) {
                                    if (ready) onDrive() else page = Page.Settings
                                }
                            }
                        }
                        MenuGroup {
                            MenuRow("Server", painterResource(R.drawable.ic_dashboard_outlined),
                                selected?.takeIf { it.secure }?.let { "${it.label} · ${it.user}" } ?: "Choose an HTTPS server",
                                enabled = !busy) { page = Page.Switch }
                            Rule()
                            MenuRow("Settings", rememberVectorPainter(Icons.Outlined.Settings)) { page = Page.Settings }
                        }
                    }
                    screen == Page.Switch -> {
                        MenuGroup("Saved servers") {
                            servers.forEachIndexed { index, server ->
                                if (index != 0) Rule()
                                MenuRow(server.label, painterResource(R.drawable.ic_dashboard_outlined), server.identity,
                                    enabled = !busy && server.secure, selected = server.id == selected?.id) {
                                    change {
                                        if (!settings.select(server.id)) throw SettingsError("Server not available.")
                                        page = Page.Menu
                                    }
                                }
                            }
                        }
                        Hint("Your watch and Android Auto use the same server and profile. Add or edit servers in Settings.")
                    }
                    screen == Page.Settings -> {
                        if (managed != null) {
                            ServerSettings(
                                server = managed,
                                app = app,
                                selected = managed.id == selected?.id,
                                signedIn = grants[managed.id] == true,
                                signingIn = signingIn == managed.id,
                                busy = busy,
                                edit = { page = Page.Edit },
                                browser = {
                                    change {
                                        if (!settings.select(managed.id)) throw SettingsError("Server not available.")
                                        otherId = null
                                        onBrowser(managed)
                                    }
                                },
                                signIn = { signIn.start(managed) },
                                signOut = {
                                    change {
                                        if (managed.notifications) settings.setNotifications(managed.id, false)
                                        app.access.clear(managed.id)
                                    }
                                },
                                setAlerts = { enabled ->
                                    change {
                                        settings.setNotifications(managed.id, enabled)
                                        if (enabled) onRequestNotifications()
                                    }
                                },
                            )
                        }
                        if (otherId == null) {
                            MenuGroup(if (selected == null) "Servers" else "Other servers") {
                                for (server in servers.filter { it.id != selected?.id }) {
                                    MenuRow(server.label, painterResource(R.drawable.ic_dashboard_outlined), server.identity,
                                        enabled = !busy) { otherId = server.id }
                                    Rule()
                                }
                                MenuRow("Add server", rememberVectorPainter(Icons.Outlined.Add), enabled = !busy) { page = Page.Add }
                            }
                        }
                    }
                    else -> {
                        val editing = managed.takeIf { screen == Page.Edit }
                        ServerEditor(
                            saved = editing,
                            busy = busy,
                            blocked = editing != null && editing.id == app.callServerId,
                            onSave = { draft ->
                                change {
                                    val saved = settings.save(draft)
                                    if (editing?.oauth == true && !saved.oauth) app.access.clear(saved.id)
                                    page = if (firstSetup) Page.Menu else Page.Settings
                                    if (saved.oauth && !saved.hasRequiredGrant(grants)) signIn.start(saved)
                                    else if (firstSetup) onOpen(saved)
                                }
                            },
                            onRemove = { id ->
                                change {
                                    withContext(NonCancellable) {
                                        settings.remove(id)
                                        app.access.clear(id)
                                    }
                                    otherId = null
                                    page = if (settings.servers.value.isEmpty()) Page.Menu else Page.Settings
                                }
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ServerSettings(
    server: Settings.Config,
    app: AppContainer,
    selected: Boolean,
    signedIn: Boolean,
    signingIn: Boolean,
    busy: Boolean,
    edit: () -> Unit,
    browser: () -> Unit,
    signIn: () -> Unit,
    signOut: () -> Unit,
    setAlerts: (Boolean) -> Unit,
) {
    val context = LocalContext.current
    val nativeReady = !server.oauth || signedIn
    val status by app.nativePush.status.collectAsState()
    MenuGroup(server.label) {
        MenuRow("Edit server", rememberVectorPainter(Icons.Outlined.Edit), server.identity, enabled = !busy, onClick = edit)
        Rule()
        MenuRow("Open in browser", painterResource(R.drawable.ic_chat_bubble_outlined),
            detail = if (selected) null else "Switch to this server and open it", enabled = !busy, onClick = browser)
    }
    if (!server.secure) {
        Hint("Add the HTTPS address to use this server in Pimote.")
        return
    }
    MenuGroup("Calls and alerts") {
        val connected = server.oauth && signedIn
        val account = when {
            signingIn -> "Signing in…"
            connected -> "Signed in for calls and alerts"
            server.oauth -> "Sign in to use Calls, Drive, notifications and your watch."
            else -> "Using network access. Sign in if your server requires it."
        }
        MenuRow(if (connected) "Sign out" else "Sign in", rememberVectorPainter(Icons.Outlined.AccountCircle),
            account, enabled = !busy && server.id != app.callServerId, onClick = if (connected) signOut else signIn)
        Rule()
        val enabled = !busy && (nativeReady || server.notifications)
        SettingRow(
            "Notifications", rememberVectorPainter(Icons.Outlined.Notifications),
            detail = if (server.notifications) status[server.id] else null,
            modifier = Modifier.toggleable(server.notifications, enabled, Role.Switch, onValueChange = setAlerts),
            enabled = enabled,
        ) { Switch(checked = server.notifications, onCheckedChange = null, enabled = enabled) }
        if (server.notifications && !NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            Rule()
            MenuRow("Android notification settings", rememberVectorPainter(Icons.Outlined.Settings)) {
                context.startActivity(Intent(ACTION_APP_NOTIFICATION_SETTINGS).putExtra(EXTRA_APP_PACKAGE, context.packageName))
            }
        }
    }
    if (server.notifications) {
        Hint("Allow notifications in Pimote on your watch. To avoid duplicates, turn off notifications for this site in Chrome on your phone.")
    }
    if (selected && nativeReady) {
        val watch by app.watchSync.status.collectAsState()
        MenuGroup("Watch") {
            MenuRow("Sync watch", painterResource(R.drawable.ic_sync), watch ?: "Open Pimote on your watch to connect",
                enabled = !busy, onClick = app.watchSync::publish)
        }
    }
}
