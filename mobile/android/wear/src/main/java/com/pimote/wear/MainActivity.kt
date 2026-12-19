package com.pimote.wear

import android.Manifest
import android.app.Application
import android.os.Build
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.flow.combine
import android.content.Intent
import android.os.Bundle
import android.hardware.display.DisplayManager
import android.view.Display
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.wear.tiles.TileService
import com.pimote.android.net.OkHttpWsTransport
import com.pimote.android.net.WsTransport
import com.pimote.android.theme.ThemeCache
import com.pimote.android.theme.UiTheme
import com.pimote.android.theme.fallback
import com.pimote.wear.auth.Credentials
import com.pimote.wear.auth.WearAuth
import com.pimote.wear.tile.QueueTileService
import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.io.IOException
import java.util.concurrent.TimeUnit

class MainActivity : ComponentActivity(), DisplayManager.DisplayListener {
    private val displays by lazy { getSystemService(DisplayManager::class.java) }
    private val watch by viewModels<WatchModel>()
    private var displayOn by mutableStateOf(false)
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        val app = application as WearApp
        val selection = app.selection.connection.value?.selection
        if (selection != null && watch.state.value.page is Page.Queue) app.phone.report(selection, "ready")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) route(intent)
        val app = application as WearApp
        if (Build.VERSION.SDK_INT >= 33) lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                combine(app.phone.notifications, watch.state) { enabled, state ->
                    enabled && state.page is Page.Queue
                }.collect { active ->
                    val prefs = getSharedPreferences("permissions", MODE_PRIVATE)
                    if (active && !app.alerts.allowed() && !prefs.getBoolean("asked", false)) {
                        prefs.edit().putBoolean("asked", true).apply()
                        permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }
                }
            }
        }
        setContent {
            val state by watch.state.collectAsStateWithLifecycle()
            val account = (state.page as? Page.Queue)?.item?.key?.connectionId
            val images = remember(account) { app.images(account) }
            CompositionLocalProvider(LocalWatchImages provides if (displayOn) images else null) {
                val theme by watch.theme.collectAsStateWithLifecycle()
                WatchScreen(watch, theme)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        route(intent)
    }

    private fun route(intent: Intent) {
        if (intent.action == Intent.ACTION_VIEW) watch.openAlert(intent.data)
    }

    override fun onStart() {
        super.onStart()
        displays.registerDisplayListener(this, null)
        updateDisplay()
    }

    // Wear can keep the activity started while the display dozes.
    private fun updateDisplay() {
        displayOn = displays.getDisplay(Display.DEFAULT_DISPLAY)?.state == Display.STATE_ON
        if (displayOn) watch.start() else watch.stop()
    }

    override fun onDisplayChanged(displayId: Int) {
        if (displayId == Display.DEFAULT_DISPLAY) updateDisplay()
    }
    override fun onDisplayAdded(displayId: Int) = Unit
    override fun onDisplayRemoved(displayId: Int) = Unit

    override fun onStop() {
        displays.unregisterDisplayListener(this)
        displayOn = false
        watch.stop()
        super.onStop()
    }
}

class WearApp : Application() {
    internal fun auth(selection: PhoneSelection) = WearAuth(this, selection.id)
    private val client = OkHttpClient.Builder().followRedirects(false).retryOnConnectionFailure(false)
        .pingInterval(30, TimeUnit.SECONDS).build()

    internal val themes by lazy { ThemeCache(this) }

    internal fun cachedTheme(profile: PhoneSelection? = selection.connection.value?.selection): UiTheme =
        profile?.let { themes.read(it.origin, it.profile) } ?: fallback(dark = true)

    internal val alerts by lazy { WatchAlerts(this) }
    internal val phone by lazy { PhoneLink(this) }
    internal val selection by lazy {
        SelectionSync(phone.cached(), phone::read, phone::save, { WearAuth.retain(this, it) }, { previous ->
            if (previous?.oauth == true) auth(previous).cancelLogin()
            alerts.sync(PhoneState())
            complication.clear()
        }, ::refreshTile)
    }

    private fun authorized(account: WatchConnection, credentials: Credentials) = client.newBuilder().addInterceptor { chain ->
        val request = chain.request()
        val origin = "https://${credentials.host}".toHttpUrl()
        if (selection.connection.value !== account || !request.url.isHttps ||
            request.url.host != origin.host || request.url.port != origin.port) throw IOException()
        val token = credentials.token
        chain.proceed(if (token == null) request else request.newBuilder().header("Authorization", "Bearer $token").build())
    }.build()

    internal fun images(connectionId: String?): WatchImages? {
        val account = selection.connection.value?.takeIf { it.id == connectionId } ?: return null
        val selected = account.selection ?: return null
        return WatchImages({ selected.credentials { auth(selected).credentials() } }, { authorized(account, it) })
    }

    internal fun sessionsFor(
        scope: CoroutineScope,
        account: WatchConnection,
        credentials: Credentials,
        onTheme: (suspend (UiTheme) -> Unit)? = null,
    ): QueueSource {
        val transport = OkHttpWsTransport(authorized(account, credentials))
        val pinned = object : WsTransport {
            override fun open(url: String): WsTransport.Connection {
                val socket = transport.open(url)
                return object : WsTransport.Connection by socket {
                    override fun send(text: String) = selection.connection.value === account && socket.send(text)
                }
            }
        }
        return sessions(scope, pinned, "https://${credentials.host}", credentials.profile, account.id, onTheme) { version, pending ->
            if (selection.connection.value === account) alerts.reconcile(credentials, version, pending)
        }
    }

    internal val complication by lazy { com.pimote.wear.tile.QueueComplication(this) }

    suspend fun summary(): Summary? {
        val account = selection.refresh()
        return complication.tileSummary { fetchSummary(account) }
    }

    internal suspend fun fetchSummary(): Summary? = fetchSummary(selection.refresh())

    private suspend fun fetchSummary(account: WatchConnection): Summary? = withContext(Dispatchers.IO.limitedParallelism(1)) {
        if (selection.connection.value !== account) return@withContext null
        val selected = account.selection ?: return@withContext null
        val credentials = selected.credentials {
            auth(selected).credentials(refreshDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3))
        } ?: return@withContext null
        try {
            sessionsFor(this, account, credentials).rotation().summary().takeIf { selection.connection.value === account }
        } finally {
            coroutineContext.cancelChildren()
        }
    }

    fun refreshTile() = TileService.getUpdater(this).requestUpdate(QueueTileService::class.java)
}
