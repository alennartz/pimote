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
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.lifecycle.withResumed
import com.pimote.android.car.DriveSheet
import com.pimote.android.settings.Settings
import com.pimote.android.ui.setup.PhoneMenu
import com.pimote.android.ui.theme.PhoneTheme
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

private sealed interface WebLaunch {
    data class Opening(val target: PhoneTarget?, val external: Boolean) : WebLaunch
    class Launched : WebLaunch {
        var integrated = false
    }
}

// A distinct component lets CLEAR_TOP return to the launcher below the old browser.
class PhoneMenuActivity : MainActivity()

open class MainActivity : ComponentActivity() {
    private val app get() = pimoteContainer
    private val signIn by viewModels<PhoneSignIn> { viewModelFactory { initializer { PhoneSignIn(app) } } }
    private val authTab = AuthTabIntent.registerActivityResultLauncher(this) { result ->
        signIn.receive(result.resultUri.takeIf { result.resultCode == AuthTabIntent.RESULT_OK })
    }
    private val settings get() = app.settings
    private var contacts by mutableStateOf(false)
    private var drive by mutableStateOf(false)
    private var web by mutableStateOf<WebLaunch?>(null)
    private var opening: Job? = null
    private val callPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        if (grants.values.any { !it }) notice("Allow microphone and nearby device access to call.")
    }
    private val alertPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { app.nativePush.refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) {
            openWeb()
        } else {
            drive = savedInstanceState.getBoolean("drive")
            contacts = savedInstanceState.getBoolean("contacts")
            val server = savedInstanceState.getString("server")
            val url = savedInstanceState.getString("url")
            if (server != null && url != null) {
                openWeb(PhoneTarget(server, Uri.parse(url)), restored = true,
                    external = savedInstanceState.getBoolean("external"))
            } else if (savedInstanceState.getBoolean("resolving")) openWeb()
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
        val returning = web as? WebLaunch.Launched
        if (returning != null) {
            if (returning.integrated && intent.action == Intent.ACTION_MAIN) {
                finish()
                return
            }
            web = null
        }
        app.nativePush.refresh()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("drive", drive)
        outState.putBoolean("contacts", contacts)
        val pending = web as? WebLaunch.Opening
        outState.putBoolean("resolving", pending != null && pending.target == null)
        outState.putBoolean("external", pending?.external == true)
        pending?.target?.let {
            outState.putString("server", it.serverId)
            outState.putString("url", it.url.toString())
        }
        super.onSaveInstanceState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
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
        signIn.cancelOpening()
        web = null
    }

    private fun openWeb(destination: PhoneTarget? = null, restored: Boolean = false, external: Boolean = false) {
        opening?.cancel()
        val request = intent
        web = WebLaunch.Opening(destination, external)
        opening = lifecycleScope.launch {
            settings.loaded.first { it }
            val target = destination ?: resolve(request)
            val server = settings.servers.value.find { it.id == target?.serverId }
            if (target == null || server == null) {
                web = null
                return@launch
            }
            drive = false
            contacts = false
            web = WebLaunch.Opening(target, external)
            signIn.beforeOpen(server, restored, ::supportsSignIn)
            val launch = WebLaunch.Launched()
            val launched = (!external && openTrustedWebActivity(target.url, server = server) { launch.integrated = true }) ||
                lifecycle.withResumed { browser(target.url) }
            web = if (launched) launch else null
        }
    }

    private fun requestCallPermissions() {
        val missing = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 31) add(Manifest.permission.BLUETOOTH_CONNECT)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) callPermissions.launch(missing.toTypedArray())
    }

    private fun browser(url: Uri): Boolean {
        if (!url.isWebDestination()) return false
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
            true
        } catch (_: ActivityNotFoundException) {
            notice("No browser available.")
            false
        } catch (_: SecurityException) {
            notice("Couldn’t open the browser.")
            false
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
                if (launch != null) {
                    BackHandler(onBack = ::cancelOpening)
                    var slow by remember { mutableStateOf(false) }
                    LaunchedEffect(Unit) { delay(700); slow = true }
                    if (slow && launch !is WebLaunch.Launched) CircularProgressIndicator(Modifier.align(Alignment.Center))
                    return@Box
                }
                if (loaded) {
                    PhoneMenu(
                        app = app,
                        entry = if (this@MainActivity is PhoneMenuActivity) intent.phoneMenuEntry() else null,
                        callsOpen = contacts && current?.hasRequiredGrant(grants) == true,
                        closeCalls = { contacts = false },
                        signIn = signIn,
                        onOpen = { server ->
                            if (this@MainActivity is PhoneMenuActivity && intent.phoneMenuEntry()?.destination == PhoneMenuDestination.Servers) {
                                // Replace the old server's tab, not another tab above its switcher.
                                startActivity(Intent(this@MainActivity, MainActivity::class.java)
                                    .setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
                            } else openWeb(server.home())
                        },
                        onDrive = { drive = true; requestCallPermissions() },
                        onCalls = { contacts = true; requestCallPermissions() },
                        onBrowser = { server -> openWeb(server.home(), external = true) },
                        onRequestNotifications = {
                            if (Build.VERSION.SDK_INT >= 33) alertPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                            else app.nativePush.refresh()
                        },
                        onExit = ::finish,
                    )
                }
                if (drive) DriveSheet(app, onClose = { drive = false })
                problem?.let { message ->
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
}
