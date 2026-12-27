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
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

internal data class PhoneTarget(val serverId: String, val url: Uri)

@MainThread
internal class TrustedBrowserVisibility {
    private val visibleTabs = mutableSetOf<Any>()
    val visible: Boolean get() = visibleTabs.isNotEmpty()

    fun setVisible(tab: Any, visible: Boolean) {
        if (visible) visibleTabs.add(tab) else visibleTabs.remove(tab)
    }
}

internal fun ComponentActivity.trustedBrowser(): String? {
    val service = Intent(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION)
        .addCategory(CustomTabsService.TRUSTED_WEB_ACTIVITY_CATEGORY)
    return listOfNotNull(CustomTabsClient.getPackageName(this, null), "com.android.chrome")
        .firstOrNull { packageManager.resolveService(service.setPackage(it), 0) != null }
}

internal fun Uri.isWebDestination() = scheme == "https" && !host.isNullOrEmpty() && userInfo == null

internal suspend fun ComponentActivity.openTrustedWebActivity(url: Uri, files: List<Uri> = emptyList()): Boolean {
    if (!url.isWebDestination()) return false
    val provider = trustedBrowser() ?: return false
    // The browser verifies navigation itself. Only file grants must wait for a trusted recipient.
    val shareOrigin = if (files.isEmpty()) null else url.buildUpon().path(null).clearQuery().fragment(null).build()
    val connection = BrowserConnection(applicationContext, provider, shareOrigin, pimoteContainer.trustedBrowserVisibility)
    try {
        if (!connection.bind()) return false
        val session = withTimeoutOrNull(10_000) { connection.ready.await() } ?: return false
        lifecycle.withResumed {
            val builder = TrustedWebActivityIntentBuilder(url)
            if (shareOrigin != null) builder.shareFiles(shareOrigin, files)
            builder.build(session).launchTrustedWebActivity(this)
            connection.launched = true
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
    private val visibility: TrustedBrowserVisibility,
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
                        visibility.setVisible(this@BrowserConnection, monitoring)
                    }
                    TAB_HIDDEN -> hidden()
                }
            }

            override fun onRelationshipValidationResult(
                relation: Int, requestedOrigin: Uri, result: Boolean, extras: Bundle?
            ) {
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
        visibility.setVisible(this, false)
        unbind()
    }

    override fun onServiceDisconnected(name: ComponentName) {
        ready.complete(null)
        hidden()
    }

    override fun onBindingDied(name: ComponentName) = onServiceDisconnected(name)

    override fun onNullBinding(name: ComponentName) = onServiceDisconnected(name)
}
