package com.pimote.wear

import android.app.Application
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
import androidx.wear.tiles.TileService
import com.pimote.android.net.OkHttpWsTransport
import com.pimote.wear.auth.Credentials
import com.pimote.wear.auth.WearAuth
import com.pimote.wear.tile.QueueTileService
import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class MainActivity : ComponentActivity(), DisplayManager.DisplayListener {
    private val displays by lazy { getSystemService(DisplayManager::class.java) }
    private val watch by viewModels<WatchModel>()
    private var displayOn by mutableStateOf(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) route(intent)
        val app = application as WearApp
        setContent {
            CompositionLocalProvider(LocalWatchImages provides if (displayOn) app.images else null) {
                WatchScreen(watch)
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
    val auth by lazy { WearAuth(this) }
    private val client = OkHttpClient.Builder().followRedirects(false).retryOnConnectionFailure(false)
        .pingInterval(30, TimeUnit.SECONDS).build()

    private fun authorized(credentials: Credentials) = client.newBuilder().addInterceptor { chain ->
        val request = chain.request()
        require(request.url.isHttps && request.url.host == credentials.host)
        chain.proceed(request.newBuilder().header("Authorization", "Bearer ${credentials.token}").build())
    }.build()

    internal val images by lazy { WatchImages({ auth.credentials() }, ::authorized) }

    fun sessionsFor(scope: CoroutineScope, credentials: Credentials): QueueSource =
        sessions(scope, OkHttpWsTransport(authorized(credentials)), "https://${credentials.host}", credentials.profile)

    internal val complication by lazy { com.pimote.wear.tile.QueueComplication(this) }

    suspend fun summary(): Summary? = complication.tileSummary { fetchSummary() }

    internal suspend fun fetchSummary(): Summary? = withContext(Dispatchers.IO.limitedParallelism(1)) {
        val credentials = auth.credentials(refreshDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3))
            ?: return@withContext null
        try {
            sessionsFor(this, credentials).rotation().summary()
        } finally {
            coroutineContext.cancelChildren()
        }
    }

    fun refreshTile() = TileService.getUpdater(this).requestUpdate(QueueTileService::class.java)
}
