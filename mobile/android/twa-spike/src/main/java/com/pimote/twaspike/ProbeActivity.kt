package com.pimote.twaspike

import android.app.Activity
import android.content.ComponentName
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.widget.TextView
import androidx.browser.customtabs.CustomTabsCallback
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsService
import androidx.browser.customtabs.CustomTabsServiceConnection
import androidx.browser.customtabs.CustomTabsSession
import androidx.browser.trusted.TrustedWebActivityIntentBuilder

class ProbeActivity : Activity() {
    private lateinit var origin: Uri
    private lateinit var session: CustomTabsSession
    private var bound = false

    private val callback = object : CustomTabsCallback() {
        override fun onRelationshipValidationResult(
            relation: Int, requestedOrigin: Uri, result: Boolean, extras: Bundle?
        ) {
            if (requestedOrigin != origin || relation != CustomTabsService.RELATION_HANDLE_ALL_URLS) return
            report("Verified: $result")
            if (result) launch()
        }
    }

    private val connection = object : CustomTabsServiceConnection() {
        override fun onCustomTabsServiceConnected(name: ComponentName, client: CustomTabsClient) {
            client.warmup(0)
            session = client.newSession(callback) ?: return report("No session")
            if (intent.getBooleanExtra("direct", false)) {
                launch()
            } else if (!session.validateRelationship(CustomTabsService.RELATION_HANDLE_ALL_URLS, origin, null)) {
                report("Validation unavailable")
            }
        }

        override fun onServiceDisconnected(name: ComponentName) = report("Chrome disconnected")
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val uri = intent.data
        if (uri?.scheme != "https" || uri.host.isNullOrBlank() || uri.userInfo != null ||
            !uri.path.isNullOrEmpty() || uri.query != null || uri.fragment != null
        ) return report("Supply an HTTPS origin without a path")
        origin = uri
        report("Connecting to Chrome")
        bound = CustomTabsClient.bindCustomTabsService(this, "com.android.chrome", connection)
        if (!bound) report("Chrome unavailable")
    }

    private fun launch() {
        report("Launching")
        TrustedWebActivityIntentBuilder(origin).build(session).launchTrustedWebActivity(this)
    }

    private fun report(message: String) {
        Log.i("TwaProbe", message)
        setContentView(TextView(this).apply { text = message; gravity = android.view.Gravity.CENTER })
    }

    override fun onDestroy() {
        if (bound) unbindService(connection)
        super.onDestroy()
    }
}
