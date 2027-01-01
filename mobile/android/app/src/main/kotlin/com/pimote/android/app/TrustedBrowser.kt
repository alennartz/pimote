package com.pimote.android.app

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.annotation.MainThread
import androidx.browser.customtabs.CustomTabsCallback
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsService
import androidx.browser.customtabs.CustomTabsServiceConnection
import androidx.browser.customtabs.CustomTabsSession
import androidx.browser.trusted.TrustedWebActivityIntentBuilder
import androidx.lifecycle.withResumed
import com.pimote.android.settings.Settings
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

internal data class PhoneTarget(val serverId: String, val url: Uri)

@MainThread
internal class TrustedBrowserVisibility {
    private val conversations = mutableMapOf<String, Pair<String, String>>()

    fun viewing(server: String, conversation: String) = conversations.containsValue(server to conversation)

    fun update(channel: String, server: String, conversation: String?) {
        if (conversation == null) conversations.remove(channel) else conversations[channel] = server to conversation
    }
}

internal fun ComponentActivity.trustedBrowser(): String? {
    val service = Intent(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION)
        .addCategory(CustomTabsService.TRUSTED_WEB_ACTIVITY_CATEGORY)
    return listOfNotNull(CustomTabsClient.getPackageName(this, null), "com.android.chrome")
        .firstOrNull { packageManager.resolveService(service.setPackage(it), 0) != null }
}

internal fun Uri.isWebDestination() = scheme == "https" && !host.isNullOrEmpty() && userInfo == null

internal fun Uri.forPhoneLaunch(): Uri = buildUpon().appendQueryParameter("pimoteAndroid", "1").build()

internal suspend fun ComponentActivity.openTrustedWebActivity(
    url: Uri, files: List<Uri> = emptyList(), server: Settings.Config? = null,
): Boolean {
    if (!url.isWebDestination()) return false
    val provider = trustedBrowser() ?: return false
    // The browser verifies navigation itself. Only file grants must wait for a trusted recipient.
    val origin = url.buildUpon().path(null).clearQuery().fragment(null).build()
    val bridge = server?.takeIf { it.pimoteOrigin == origin.toString() }?.let { PhoneBridge(pimoteContainer, it) }
    val connection = BrowserConnection(applicationContext, provider, origin.takeIf { files.isNotEmpty() }, bridge)
    try {
        if (!connection.bind()) return false
        val session = withTimeoutOrNull(10_000) { connection.ready.await() } ?: return false
        lifecycle.withResumed {
            val destination = if (bridge == null) url else url.forPhoneLaunch()
            val builder = TrustedWebActivityIntentBuilder(destination)
            if (files.isNotEmpty()) builder.shareFiles(origin, files)
            builder.build(session).launchTrustedWebActivity(this)
            connection.launched = true
            bridge?.start(session)
        }
        return true
    } catch (_: ActivityNotFoundException) {
        return false
    } catch (_: SecurityException) {
        return false
    } finally {
        connection.unbind()
    }
}

private class BrowserConnection(
    private val context: Context,
    private val provider: String,
    private val shareOrigin: Uri?,
    private val bridge: PhoneBridge?,
) : CustomTabsServiceConnection() {
    val ready = CompletableDeferred<CustomTabsSession?>()
    var launched = false
    private var bound = false
    private var session: CustomTabsSession? = null

    fun bind(): Boolean {
        if (!bound) bound = CustomTabsClient.bindCustomTabsService(context, provider, this)
        return bound
    }

    fun unbind() {
        if (!bound) return
        bound = false
        context.unbindService(this)
    }

    override fun onCustomTabsServiceConnected(name: ComponentName, client: CustomTabsClient) {
        if (ready.isCompleted) return
        client.warmup(0)
        val callback = object : CustomTabsCallback() {
            override fun onNavigationEvent(navigationEvent: Int, extras: Bundle?) {
                if (!launched) return
                when (navigationEvent) {
                    TAB_SHOWN -> {
                        // Watch for browser death only while the tab is visible. The tab's
                        // session can still call back after we unbind on TAB_HIDDEN.
                        val monitoring = try { bind() } catch (_: SecurityException) { false }
                        bridge?.visible(monitoring)
                    }
                    TAB_HIDDEN -> hidden()
                    NAVIGATION_FINISHED -> bridge?.loaded()
                }
            }

            override fun onMessageChannelReady(extras: Bundle?) { bridge?.channelReady() }

            override fun onPostMessage(message: String, extras: Bundle?) { bridge?.receive(message, extras) }

            override fun onRelationshipValidationResult(
                relation: Int, requestedOrigin: Uri, result: Boolean, extras: Bundle?
            ) {
                bridge?.validation(relation, requestedOrigin, result)
                if (relation == CustomTabsService.RELATION_HANDLE_ALL_URLS && requestedOrigin == shareOrigin) {
                    ready.complete(if (result) session else null)
                }
            }
        }
        session = client.newSession(callback)
        if (shareOrigin == null) {
            ready.complete(session)
        } else if (session?.validateRelationship(CustomTabsService.RELATION_HANDLE_ALL_URLS, shareOrigin, null) != true) {
            ready.complete(null)
        }
    }

    private fun hidden() {
        bridge?.visible(false)
        unbind()
    }

    override fun onServiceDisconnected(name: ComponentName) {
        ready.complete(null)
        hidden()
    }

    override fun onBindingDied(name: ComponentName) = onServiceDisconnected(name)

    override fun onNullBinding(name: ComponentName) = onServiceDisconnected(name)
}
