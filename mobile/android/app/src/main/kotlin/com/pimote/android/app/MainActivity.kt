package com.pimote.android.app

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.viewModels
import androidx.browser.auth.AuthTabIntent
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.lifecycleScope
import com.pimote.android.car.DriveSheet
import com.pimote.android.car.driveLauncher
import com.pimote.android.settings.Settings
import com.pimote.android.ui.contacts.ContactsScreen
import com.pimote.android.ui.setup.ServerPicker
import com.pimote.android.ui.theme.PimoteTheme
import java.io.IOException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val app get() = pimoteContainer
    private val signIn by viewModels<PhoneSignIn>()
    private val authTab = AuthTabIntent.registerActivityResultLauncher(this) { result ->
        signIn.receive(result.resultUri.takeIf { result.resultCode == AuthTabIntent.RESULT_OK })
    }
    private val settings get() = app.settings
    private var contacts by mutableStateOf(false)
    private var drive by mutableStateOf(false)
    private var coldDrive = false
    private var target by mutableStateOf<PhoneTarget?>(null)
    private var selection: Job? = null
    private val callPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        if (grants.values.any { !it }) notice("Allow microphone and nearby device access to call.")
    }
    private val alertPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { app.nativePush.refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) {
            coldDrive = intent.opensDrive()
            receiveIntent(intent, initial = true)
        } else {
            coldDrive = savedInstanceState.getBoolean("coldDrive")
            drive = savedInstanceState.getBoolean("drive")
            contacts = savedInstanceState.getBoolean("contacts")
            val server = savedInstanceState.getString("server")
            val url = savedInstanceState.getString("url")
            if (server != null && url != null) target = PhoneTarget(server, Uri.parse(url))
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                launch {
                    for (url in signIn.requests) {
                        try {
                            launchSignIn(url, authTab)
                        } catch (_: Exception) {
                            signIn.receive(null)
                            notice("Use a browser that supports Android Auth Tabs.")
                        }
                    }
                }
                launch { for (message in signIn.notices) notice(message) }
            }
        }
        setContent { PimoteTheme { Phone() } }
    }

    override fun onResume() {
        super.onResume()
        app.nativePush.refresh()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("coldDrive", coldDrive)
        outState.putBoolean("drive", drive)
        outState.putBoolean("contacts", contacts)
        target?.let {
            outState.putString("server", it.serverId)
            outState.putString("url", it.url.toString())
        }
        super.onSaveInstanceState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        receiveIntent(intent, initial = false)
    }

    private fun Intent.opensDrive() = component == driveLauncher() && action == Intent.ACTION_MAIN && hasCategory(Intent.CATEGORY_LAUNCHER)

    private fun receiveIntent(intent: Intent, initial: Boolean) = navigate {
        if (intent.opensDrive()) {
            drive = true
            return@navigate
        }
        settings.loaded.first { it }
        val tap = app.tray.consume(intent, settings.servers.value)
        if (tap != null) {
            // Reading another server's alert must not redirect the watch or the car.
            drive = false
            coldDrive = false
            contacts = false
            target = tap
        } else if (initial && intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)) {
            settings.current.value?.takeIf { it.pimoteOrigin.startsWith("https://") }?.let {
                target = PhoneTarget(it.id, Uri.parse(it.pimoteOrigin))
            }
        }
    }

    private fun navigate(action: suspend () -> Unit) {
        selection?.cancel()
        target = null
        selection = lifecycleScope.launch {
            try {
                action()
            } catch (_: IOException) {
                notice("Couldn’t load the selected server.")
            }
        }
    }

    private suspend fun select(id: String): Boolean {
        val selected = settings.select(id)
        currentCoroutineContext().ensureActive()
        if (!selected) {
            notice("Server not available.")
            return false
        }
        contacts = false
        drive = false
        coldDrive = false
        return true
    }

    private fun open(server: Settings.Config) = navigate {
        if (select(server.id)) target = PhoneTarget(server.id, Uri.parse(server.pimoteOrigin))
    }

    private fun calls(server: Settings.Config) = navigate {
        if (!select(server.id)) return@navigate
        if (server.oauth && app.access.signedIn.value[server.id] != true) {
            signIn.start(server)
            return@navigate
        }
        contacts = true
        requestCallPermissions()
    }

    private fun requestCallPermissions() {
        val missing = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 31) add(Manifest.permission.BLUETOOTH_CONNECT)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) callPermissions.launch(missing.toTypedArray())
    }

    private fun browser(url: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            notice("No browser available.")
        }
    }

    private fun notice(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    @Composable
    private fun Phone() {
        val status by app.nativePush.status.collectAsState()
        val loaded by settings.loaded.collectAsState()
        val current by settings.current.collectAsState()
        val servers by settings.servers.collectAsState()
        val grants by app.access.signedIn.collectAsState()
        val pending by signIn.active.collectAsState()
        val problem by signIn.error.collectAsState()
        val watch by app.watchSync.status.collectAsState()
        val selected = current
        Surface(Modifier.fillMaxSize()) {
            Box(Modifier.systemBarsPadding().imePadding()) {
                if (contacts && selected != null && (!selected.oauth || grants[selected.id] == true)) {
                    ContactsScreen(app, onOpenDrive = { drive = true }, onEditSettings = { contacts = false })
                    BackHandler { contacts = false }
                } else if (!coldDrive) {
                    ServerPicker(
                        settings = settings,
                        access = app.access,
                        grants = grants,
                        signingIn = pending,
                        signIn = signIn::start,
                        watchStatus = watch,
                        syncWatch = app.watchSync::publish,
                        onOpen = ::open,
                        onDrive = { drive = true; requestCallPermissions() },
                        onCalls = ::calls,
                        onBrowser = { server -> navigate { if (select(server.id)) browser(Uri.parse(server.pimoteOrigin)) } },
                        notificationStatus = { status[it.id].orEmpty() }, blockedId = app.callServerId,
                        onRequestNotifications = {
                            if (Build.VERSION.SDK_INT >= 33) alertPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                            else app.nativePush.refresh()
                        })
                }
                if (drive) DriveSheet(app, onClose = { drive = false; if (coldDrive) finish() })
                problem?.let { message ->
                    AlertDialog(
                        onDismissRequest = signIn::dismissError,
                        title = { Text("Native sign-in unavailable") },
                        text = { androidx.compose.foundation.text.selection.SelectionContainer { Text(message) } },
                        confirmButton = { TextButton(onClick = signIn::dismissError) { Text("OK") } },
                    )
                }
                if (loaded) target?.let { destination ->
                    servers.find { it.id == destination.serverId }?.let { OpenPage(it, destination) }
                }
            }
        }
    }

    @Composable
    private fun OpenPage(server: Settings.Config, destination: PhoneTarget) {
        var failed by remember(destination) { mutableStateOf(false) }
        LaunchedEffect(destination) {
            if (openVerified(destination.url)) target = null else failed = true
        }
        AlertDialog(
            onDismissRequest = { target = null },
            title = { Text(if (failed) "Couldn’t verify ${server.label}" else "Opening ${server.label}…") },
            text = {
                Text(if (failed) "Your browser couldn’t verify this app at ${server.pimoteOrigin}/.well-known/assetlinks.json. The file must match this app and be accessible without sign-in. Calls and alerts use a separate sign-in."
                    else server.pimoteOrigin)
            },
            confirmButton = {
                if (failed) TextButton(onClick = { target = null; browser(destination.url) }) { Text("Open in browser") }
            },
            dismissButton = { TextButton(onClick = { target = null }) { Text(if (failed) "Servers" else "Cancel") } },
        )
    }
}
