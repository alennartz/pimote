package com.pimote.android.notifications

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.wear.remote.interactions.RemoteActivityHelper
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.Wearable
import com.pimote.android.app.pimoteContainer
import com.pimote.android.settings.Settings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl.Companion.toHttpUrl
import okio.ByteString.Companion.encodeUtf8

internal fun watchIntent(config: Settings.Config, key: AlertKey): Intent {
    val origin = config.pimoteOrigin.toHttpUrl().toString().trimEnd('/')
    val account = "$origin\n${config.user}".encodeUtf8().sha256().hex()
    val uri = Uri.Builder().scheme("pimote-android").authority("session")
        .appendQueryParameter("account", account)
        .appendQueryParameter("sessionId", key.session)
        .appendQueryParameter("kind", key.reason)
        .appendQueryParameter("notificationId", key.id.toString())
        .build()
    return Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
}

/** Wear forwards the bridged action to this phone activity, not to the watch app. */
class OpenOnWatchActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        lifecycleScope.launch {
            val opened = try {
                withTimeoutOrNull(8_000) { launchOnSingleWatch() } == true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            if (!opened) Toast.makeText(
                applicationContext, "Can't open on watch. Tap the notification to open on this phone.", Toast.LENGTH_LONG,
            ).show()
            finish()
        }
    }

    private suspend fun launchOnSingleWatch(): Boolean {
        val settings = pimoteContainer.settings
        settings.loaded.first { it }
        // Omitting the node ID would broadcast to every connected watch.
        val nodes = Wearable.getNodeClient(applicationContext).connectedNodes
        val node = runInterruptible(Dispatchers.IO) { Tasks.await(nodes) }.singleOrNull() ?: return false
        val target = pimoteContainer.tray.watchTarget(intent, listOfNotNull(settings.current.value)) ?: return false
        val helper = RemoteActivityHelper(applicationContext, ContextCompat.getMainExecutor(this))
        val result = helper.startRemoteActivity(target, node.id)
        runInterruptible(Dispatchers.IO) { result.get() }
        return true
    }
}
