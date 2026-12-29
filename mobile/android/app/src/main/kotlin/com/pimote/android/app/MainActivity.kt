package com.pimote.android.app

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import com.pimote.android.settings.Settings
import com.pimote.android.ui.setup.ServerPicker
import com.pimote.android.ui.theme.PhoneTheme
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

private sealed interface WebLaunch {
    data class Opening(val target: PhoneTarget?) : WebLaunch
    data object Launched : WebLaunch
}

// A distinct component lets CLEAR_TOP return to the launcher below the old browser.
class ServerPickerActivity : MainActivity()

open class MainActivity : ComponentActivity() {
    private val app get() = pimoteContainer
    private lateinit var signIn: PhoneSignIn
    private val settings get() = app.settings
    private var web by mutableStateOf<WebLaunch?>(null)
    private var opening: Job? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        signIn = bindPhoneSignIn()
        if (savedInstanceState == null) {
            openWeb()
        } else {
            if (savedInstanceState.getBoolean("launched")) web = WebLaunch.Launched
            val server = savedInstanceState.getString("server")
            val url = savedInstanceState.getString("url")
            if (server != null && url != null) {
                openWeb(PhoneTarget(server, Uri.parse(url)), restored = true)
            } else if (savedInstanceState.getBoolean("resolving")) openWeb()
        }
        setContent { PhoneTheme(app, directoryOpen = false) { Phone() } }
    }

    override fun onResume() {
        super.onResume()
        app.nativePush.resume()
        if (web == WebLaunch.Launched) finish()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("launched", web == WebLaunch.Launched)
        val pending = web as? WebLaunch.Opening
        outState.putBoolean("resolving", pending != null && pending.target == null)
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

    private fun openWeb(destination: PhoneTarget? = null, restored: Boolean = false) {
        opening?.cancel()
        val request = intent
        web = WebLaunch.Opening(destination)
        opening = lifecycleScope.launch {
            settings.loaded.first { it }
            val target = destination ?: resolve(request)
            val server = settings.servers.value.find { it.id == target?.serverId }
            if (target == null || server == null) {
                web = null
                return@launch
            }
            web = WebLaunch.Opening(target)
            signIn.beforeOpen(server, restored, ::supportsSignIn)
            val launched = openTrustedWebActivity(target.url, server = server) ||
                lifecycle.withResumed { browser(target.url.forPhoneLaunch()) }
            web = if (launched) WebLaunch.Launched else null
        }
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
        Surface(Modifier.fillMaxSize(), color = PimoteTheme.colors.void) {
            Box(Modifier.systemBarsPadding().imePadding()) {
                val launch = web
                if (launch != null) {
                    BackHandler(enabled = launch is WebLaunch.Opening, onBack = ::cancelOpening)
                    var slow by remember { mutableStateOf(false) }
                    LaunchedEffect(Unit) { delay(700); slow = true }
                    if (slow && launch !is WebLaunch.Launched) CircularProgressIndicator(Modifier.align(Alignment.Center))
                    return@Box
                }
                if (loaded) {
                    ServerPicker(
                        app = app,
                        onOpen = { server ->
                            if (this@MainActivity is ServerPickerActivity) {
                                // Replace the previous browser tab rather than stacking servers.
                                startActivity(Intent(this@MainActivity, MainActivity::class.java)
                                    .setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
                                finish()
                            } else openWeb(server.home())
                        },
                        onExit = ::finish,
                    )
                }
            }
        }
    }
}
