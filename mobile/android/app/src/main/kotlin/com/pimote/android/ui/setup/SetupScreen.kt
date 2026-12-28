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
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.foundation.clickable
import com.pimote.android.ui.contacts.ContactsScreen
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.pimote.android.R
import com.pimote.android.app.AppContainer
import com.pimote.android.app.PhoneMenuDestination
import com.pimote.android.app.PhoneMenuEntry
import com.pimote.android.app.PhoneSignIn
import com.pimote.android.app.notificationStatus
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
    Menu("Pimote"), Switch("Servers"), Settings("Settings"), Add("Add server"), Edit("Edit server"),
    Watch("Watch"), Profile("Profile"),
}

private val Settings.Config.secure get() = pimoteOrigin.startsWith("https://")
private val Settings.Config.identity get() = "$pimoteOrigin · $user"
private val Settings.Config.profileLabel get() = if (user == "default") "Default profile" else user

@Composable
internal fun PhoneMenu(
    app: AppContainer,
    signIn: PhoneSignIn,
    callsOpen: Boolean,
    closeCalls: () -> Unit,
    onOpen: (Settings.Config) -> Unit,
    onDrive: () -> Unit,
    onCalls: () -> Unit,
    onBrowser: (Settings.Config) -> Unit,
    onRequestNotifications: () -> Unit,
    onExit: () -> Unit,
    entry: PhoneMenuEntry? = null,
) {
    val settings = app.settings
    val failed by settings.loadFailed.collectAsState()
    val servers by settings.servers.collectAsState()
    val current by settings.current.collectAsState()
    val grants by app.access.signedIn.collectAsState()
    val signingIn by signIn.active.collectAsState()
    val root = when (entry?.destination) {
        PhoneMenuDestination.Servers -> Page.Switch
        PhoneMenuDestination.Profile -> Page.Profile
        PhoneMenuDestination.Watch -> Page.Watch
        null -> Page.Menu
    }
    var page by rememberSaveable(entry) { mutableStateOf(root) }
    var otherId by rememberSaveable(entry) { mutableStateOf<String?>(null) }
    val selected = current
    val managedId = if (root == Page.Profile) entry?.serverId else otherId
    val managed = if (managedId == null) selected else servers.find { it.id == managedId }
    if ((root == Page.Profile && managed == null) ||
        (root == Page.Watch && (selected?.id != entry?.serverId || selected?.hasRequiredGrant(grants) != true))
    ) {
        LaunchedEffect(Unit) { onExit() }
        return
    }
    val firstSetup = servers.isEmpty() && !failed
    val screen = when {
        firstSetup -> Page.Add
        (page == Page.Edit || page == Page.Profile || page == Page.Watch) && managed == null -> Page.Settings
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
            screen == Page.Menu && callsOpen -> closeCalls()
            firstSetup || screen == root || screen == Page.Menu -> onExit()
            screen == Page.Switch -> page = Page.Menu
            screen != Page.Settings -> page = Page.Settings
            otherId != null -> otherId = null
            else -> page = root
        }
    }

    BackHandler { back() }
    if (screen == Page.Menu && callsOpen) {
        ContactsScreen(app, onOpenDrive = onDrive, onBack = ::back, switchServer = { page = Page.Switch })
        return
    }
    Scaffold(
        containerColor = PimoteTheme.colors.sunken,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        topBar = {
            val navigateBack = if (firstSetup || screen == Page.Menu) null else ::back
            MenuHeader(screen.title, navigateBack, enabled = !saving) {
                if (screen == Page.Menu) IconButton(onClick = { page = Page.Settings }, enabled = !busy) {
                    Icon(painterResource(R.drawable.lu_settings), "Settings")
                }
            }
        },
        snackbarHost = { PimoteSnackbarHost(snackbar, variant = PimoteSnackbarVariant.Error) },
    ) { padding ->
        key(screen, otherId) {
            Column(
                modifier = Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(23.dp),
            ) {
                when {
                    failed -> Text("Couldn’t read saved servers. Reopen Pimote and try again.")
                    screen == Page.Menu -> {
                        val server = selected?.takeIf { it.secure }
                        if (server != null) {
                            val ready = server.hasRequiredGrant(grants)
                            MenuGroup {
                                MenuRow("Return to Pimote", R.drawable.lu_panels_top_left, server.label, enabled = !busy) {
                                    onOpen(server)
                                }
                            }
                            MenuGroup("On this phone") {
                                MenuRow("Calls", R.drawable.lu_phone, enabled = !busy) {
                                    if (ready) onCalls() else page = Page.Settings
                                }
                                Rule()
                                MenuRow("Drive", R.drawable.lu_car, enabled = !busy) {
                                    if (ready) onDrive() else page = Page.Settings
                                }
                            }
                        }
                        MenuGroup("Server") {
                            MenuRow(server?.label ?: "Choose server", R.drawable.lu_server,
                                server?.profileLabel, enabled = !busy, arrow = R.drawable.lu_chevron_down) { page = Page.Switch }
                        }
                    }
                    screen == Page.Switch -> {
                        MenuGroup("Use on phone, watch and Android Auto") {
                            servers.forEachIndexed { index, server ->
                                if (index != 0) Rule()
                                val ambiguous = servers.any { it.id != server.id && it.label == server.label && it.user == server.user }
                                MenuRow(server.label, R.drawable.lu_server, if (ambiguous) server.identity else server.profileLabel,
                                    enabled = !busy && server.secure, selected = server.id == selected?.id) {
                                    change {
                                        if (!settings.select(server.id)) throw SettingsError("Server not available.")
                                        if (root == Page.Switch) {
                                            onOpen(server)
                                        } else if (callsOpen && !server.hasRequiredGrant(grants)) {
                                            closeCalls()
                                            page = Page.Settings
                                        } else page = Page.Menu
                                    }
                                }
                            }
                        }
                        if (root == Page.Switch) MenuGroup {
                            MenuRow("Manage servers", R.drawable.lu_settings, enabled = !busy) { page = Page.Settings }
                        }
                    }
                    screen == Page.Watch && selected != null -> {
                        val watch by app.watchSync.status.collectAsState()
                        MenuGroup("Paired device") {
                            SettingRow("Watch", R.drawable.lu_watch, "${selected.label} · ${selected.profileLabel}",
                                Modifier.clickable(role = Role.Button, onClick = app.watchSync::publish)) { Hint("Sync again") }
                        }
                        Hint(watch?.forServer(selected.id) ?: "Open Pimote on your watch to connect.")
                    }
                    screen == Page.Settings || screen == Page.Profile -> {
                        if (managed != null) {
                            ServerSettings(
                                server = managed,
                                app = app,
                                selected = managed.id == selected?.id,
                                signedIn = grants[managed.id] == true,
                                signingIn = signingIn == managed.id,
                                busy = busy,
                                edit = { page = Page.Edit },
                                profile = { page = Page.Profile },
                                showProfile = screen == Page.Profile,
                                watch = { page = Page.Watch },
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
                                        app.access.signOut(managed)
                                    }
                                },
                                revokeCalls = { change { settings.setSiteCalls(managed.id, false) } },
                                setAlerts = { enabled ->
                                    change {
                                        settings.setNotifications(managed.id, enabled)
                                        if (enabled && !app.nativePush.permission.value) onRequestNotifications()
                                    }
                                },
                            )
                        }
                        if (otherId == null && screen == Page.Settings) {
                            AndroidNotificationSettings(app)
                            MenuGroup("Manage servers") {
                                for (server in servers.filter { it.id != selected?.id }) {
                                    MenuRow(server.label, R.drawable.lu_server, server.identity,
                                        enabled = !busy) { otherId = server.id }
                                    Rule()
                                }
                                MenuRow("Add server", R.drawable.lu_plus, enabled = !busy) { page = Page.Add }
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
                                    if (firstSetup) onOpen(saved)
                                    else if (saved.oauth && editing?.oauth != true) signIn.start(saved)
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
private fun AndroidNotificationSettings(app: AppContainer) {
    val context = LocalContext.current
    val allowed by app.nativePush.permission.collectAsState()
    MenuGroup("Android") {
        MenuRow("Notification permission", R.drawable.lu_bell,
            if (allowed) "Allowed for Pimote" else "Not allowed for Pimote") {
            context.startActivity(Intent(ACTION_APP_NOTIFICATION_SETTINGS).putExtra(EXTRA_APP_PACKAGE, context.packageName))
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
    profile: () -> Unit,
    showProfile: Boolean,
    watch: () -> Unit,
    browser: () -> Unit,
    signIn: () -> Unit,
    signOut: () -> Unit,
    revokeCalls: () -> Unit,
    setAlerts: (Boolean) -> Unit,
) {
    val nativeReady = !server.oauth || signedIn
    val status by app.nativePush.status.collectAsState()
    val connected = server.oauth && signedIn
    val authBusy = busy || server.id == app.callServerId
    if (showProfile) {
        MenuGroup("Connection") {
            SettingRow(server.user, R.drawable.lu_user_round, server.pimoteOrigin)
            Rule()
            MenuRow("Open in browser", R.drawable.lu_external_link,
                detail = if (selected) null else "Switch to this server and open it", enabled = !busy, onClick = browser)
        }
        if (server.secure) MenuGroup("Calls and alerts") {
            if (connected) MenuRow("Sign out", R.drawable.lu_log_out, "Turn off native access and alerts",
                enabled = !authBusy, onClick = signOut)
            else MenuRow("Sign in", R.drawable.lu_log_in, if (server.oauth) "Use your browser" else "Currently using network access",
                enabled = !authBusy, onClick = signIn)
            if (server.siteCalls) {
                Rule()
                MenuRow("Reset call permission", R.drawable.lu_phone, "Ask before this site can start Android calls again",
                    enabled = !authBusy, onClick = revokeCalls)
            }
        }
        return
    }
    MenuGroup("Connection") {
        MenuRow("Server", R.drawable.lu_server, server.label, enabled = !busy, onClick = edit)
        Rule()
        MenuRow("Profile", R.drawable.lu_user_round, if (server.user == "default") "Default" else server.user,
            enabled = !busy, onClick = profile)
        if (server.secure && !nativeReady) {
            Rule()
            MenuRow(if (signingIn) "Signing in…" else "Sign in", R.drawable.lu_log_in,
                "Required for calls, alerts and your watch", enabled = !authBusy, onClick = signIn)
        }
    }
    if (!server.secure) {
        Hint("Add the HTTPS address to use this server in Pimote.")
        return
    }
    MenuGroup("Alerts for ${server.label}") {
        if (!nativeReady && !server.notifications) {
            MenuRow("Notifications", R.drawable.lu_bell, "Sign in to enable", enabled = !authBusy, onClick = signIn)
        } else {
            SettingRow(
                "Notifications", R.drawable.lu_bell,
                detail = if (server.notifications) server.notificationStatus(status) else null,
                modifier = Modifier.toggleable(server.notifications, !busy, Role.Switch, onValueChange = setAlerts),
                enabled = !busy,
            ) { Hint(if (server.notifications) "On" else "Off") }
        }
    }
    if (selected && nativeReady) {
        MenuGroup("On this device") {
            val report by app.watchSync.status.collectAsState()
            SettingRow("Watch", R.drawable.lu_watch, modifier = Modifier.clickable(role = Role.Button, onClick = watch)) {
                Hint(when (report?.forServer(server.id)) {
                    "Watch connected", "Watch synced" -> "Synced"
                    null -> "Connect"
                    else -> "Check watch"
                })
            }
        }
    }
    if (selected) MenuGroup("Appearance") {
        val colors = PimoteTheme.colors
        SettingRow("Theme", if (colors.dark) R.drawable.lu_moon else R.drawable.lu_sun) {
            Hint(colors.themeName)
        }
    }
}
