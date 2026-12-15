package com.pimote.wear

import android.app.Application
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.wear.tiles.TileService
import com.pimote.android.net.OkHttpWsTransport
import com.pimote.wear.auth.Credentials
import com.pimote.wear.auth.WearAuth
import com.pimote.wear.tile.QueueTileService
import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class MainActivity : ComponentActivity() {
    private val watch by viewModels<WatchModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { WatchScreen(watch) }
    }

    override fun onStart() {
        super.onStart()
        watch.start()
    }

    override fun onStop() {
        watch.stop()
        super.onStop()
    }
}

class WearApp : Application() {
    val auth by lazy { WearAuth(this) }
    private val client = OkHttpClient.Builder().followRedirects(false).retryOnConnectionFailure(false)
        .pingInterval(30, TimeUnit.SECONDS).build()

    fun sessionsFor(scope: CoroutineScope, credentials: Credentials): QueueSource {
        val authorized = client.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            require(request.url.isHttps && request.url.host == credentials.host)
            chain.proceed(request.newBuilder().header("Authorization", "Bearer ${credentials.token}").build())
        }.build()
        return sessions(scope, OkHttpWsTransport(authorized), "https://${credentials.host}", credentials.profile)
    }

    suspend fun summary(): Summary? = withContext(Dispatchers.IO.limitedParallelism(1)) {
        val credentials = auth.credentials() ?: return@withContext null
        try {
            sessionsFor(this, credentials).rotation().summary()
        } finally {
            coroutineContext.cancelChildren()
        }
    }

    fun refreshTile() = TileService.getUpdater(this).requestUpdate(QueueTileService::class.java)
}
