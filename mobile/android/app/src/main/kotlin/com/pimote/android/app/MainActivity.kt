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
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.browser.auth.AuthTabIntent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.pimote.android.car.DriveSheet
import com.pimote.android.car.driveLauncher
import com.pimote.android.settings.Settings
import com.pimote.android.ui.contacts.ContactsScreen
import com.pimote.android.ui.setup.PhoneMenu
import com.pimote.android.ui.theme.PhoneTheme
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

private sealed interface WebLaunch {
    data object Resolving : WebLaunch
    data class Verifying(val target: PhoneTarget) : WebLaunch
    data object Launched : WebLaunch
    data class Failed(val target: PhoneTarget) : WebLaunch
}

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
    private var web by mutableStateOf<WebLaunch?>(null)
    private var opening: Job? = null
    private val callPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        if (grants.values.any { !it }) notice("Allow microphone and nearby device access to call.")
    }
    private val alertPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { app.nativePush.refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) {
            coldDrive = intent.opensDrive()
            receiveIntent(intent)
        } else {
            coldDrive = savedInstanceState.getBoolean("coldDrive")
            drive = savedInstanceState.getBoolean("drive")
            contacts = savedInstanceState.getBoolean("contacts")
            val server = savedInstanceState.getString("server")
            val url = savedInstanceState.getString("url")
            if (server != null && url != null) {
                val target = PhoneTarget(server, Uri.parse(url))
                if (savedInstanceState.getBoolean("failed")) web = WebLaunch.Failed(target)
                else openWeb(target)
            } else if (savedInstanceState.getBoolean("resolving")) receiveIntent(intent)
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
        setContent { PhoneTheme(app, directoryOpen = contacts || drive) { Phone() } }
    }

    override fun onResume() {
        super.onResume()
        // Keep the menu out of the browser's entrance transition. Only returning reveals it.
        if (web == WebLaunch.Launched) web = null
        app.nativePush.refresh()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("coldDrive", coldDrive)
        outState.putBoolean("drive", drive)
        outState.putBoolean("contacts", contacts)
        outState.putBoolean("resolving", web == WebLaunch.Resolving)
        outState.putBoolean("failed", web is WebLaunch.Failed)
        val target = (web as? WebLaunch.Verifying)?.target ?: (web as? WebLaunch.Failed)?.target
        target?.let {
            outState.putString("server", it.serverId)
            outState.putString("url", it.url.toString())
        }
        super.onSaveInstanceState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        receiveIntent(intent)
    }

    private fun Intent.opensDrive() = component == driveLauncher() && action == Intent.ACTION_MAIN && hasCategory(Intent.CATEGORY_LAUNCHER)

    private fun receiveIntent(intent: Intent) {
        if (intent.opensDrive()) {
            cancelOpening()
            drive = true
            return
        }
        openWeb()
    }

    private fun resolve(intent: Intent): PhoneTarget? {
        if (intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)) {
            return settings.current.value?.takeIf { it.pimoteOrigin.startsWith("https://") }?.home()
        }
        // Reading another server's alert must not redirect the watch or the car.
        return app.tray.consume(intent, settings.servers.value)
    }

    private fun Settings.Config.home() = PhoneTarget(id, Uri.parse(pimoteOrigin))

    private fun cancelOpening() {
        opening?.cancel()
        web = null
    }

    private fun openWeb(destination: PhoneTarget? = null) {
        opening?.cancel()
        val request = intent
        web = if (destination == null) WebLaunch.Resolving else WebLaunch.Verifying(destination)
        opening = lifecycleScope.launch {
            settings.loaded.first { it }
            val target = destination ?: resolve(request)
            if (target == null || settings.servers.value.none { it.id == target.serverId }) {
                web = null
                return@launch
            }
            drive = false
            coldDrive = false
            contacts = false
            web = WebLaunch.Verifying(target)
            web = if (openVerified(target.url)) WebLaunch.Launched else WebLaunch.Failed(target)
        }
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
        val loaded by settings.loaded.collectAsState()
        val current by settings.current.collectAsState()
        val grants by app.access.signedIn.collectAsState()
        val problem by signIn.error.collectAsState()
        Surface(Modifier.fillMaxSize(), color = PimoteTheme.colors.void) {
            Box(Modifier.systemBarsPadding().imePadding()) {
                val launch = web
                if (launch != null && launch !is WebLaunch.Failed) {
                    BackHandler(onBack = ::cancelOpening)
                    var slow by remember { mutableStateOf(false) }
                    LaunchedEffect(Unit) { delay(700); slow = true }
                    if (slow && launch != WebLaunch.Launched) CircularProgressIndicator(Modifier.align(Alignment.Center))
                    return@Box
                }
                if (contacts && current?.hasRequiredGrant(grants) == true) {
                    ContactsScreen(app, onOpenDrive = { drive = true }, onBack = { contacts = false })
                    BackHandler { contacts = false }
                } else if (loaded && !coldDrive) {
                    PhoneMenu(
                        app = app,
                        signIn = signIn,
                        onOpen = { server -> openWeb(server.home()) },
                        onDrive = { drive = true; requestCallPermissions() },
                        onCalls = { contacts = true; requestCallPermissions() },
                        onBrowser = { server -> browser(Uri.parse(server.pimoteOrigin)) },
                        onRequestNotifications = {
                            if (Build.VERSION.SDK_INT >= 33) alertPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                            else app.nativePush.refresh()
                        },
                        onExit = ::finish,
                    )
                }
                if (drive) DriveSheet(app, onClose = { drive = false; if (coldDrive) finish() })
                if (launch is WebLaunch.Failed) {
                    val servers by settings.servers.collectAsState()
                    servers.find { it.id == launch.target.serverId }?.let { VerificationError(it, launch.target) }
                } else problem?.let { message ->
                    AlertDialog(
                        onDismissRequest = signIn::dismissError,
                        title = { Text("Native sign-in unavailable") },
                        text = { SelectionContainer { Text(message) } },
                        confirmButton = { TextButton(onClick = signIn::dismissError) { Text("OK") } },
                    )
                }
            }
        }
    }

    @Composable
    private fun VerificationError(server: Settings.Config, destination: PhoneTarget) {
        AlertDialog(
            onDismissRequest = { web = null },
            title = { Text("Couldn’t verify ${server.label}") },
            text = {
                SelectionContainer {
                    Text("Your browser couldn’t verify this app at ${server.pimoteOrigin}/.well-known/assetlinks.json. The file must match this app and be accessible without sign-in. Calls and alerts use a separate sign-in.")
                }
            },
            confirmButton = {
                TextButton(onClick = { web = null; browser(destination.url) }) { Text("Open in browser") }
            },
            dismissButton = { TextButton(onClick = { web = null }) { Text("Menu") } },
        )
    }
}
