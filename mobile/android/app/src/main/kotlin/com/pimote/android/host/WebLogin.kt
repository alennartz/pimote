package com.pimote.android.host

import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** The identity provider gets neither the bridge nor access to the client's DOM
 * storage. Only an Access session cookie for the selected HTTPS origin can cross. */
@Composable
internal fun WebLogin(site: HostedSite, id: String, finish: (Boolean) -> Unit) {
    var login by remember { mutableStateOf<WebView?>(null) }
    var domain by remember { mutableStateOf(site.root.host) }
    var missing by remember { mutableStateOf(false) }
    BackHandler { finish(false) }
    Column(Modifier.fillMaxSize()) {
        Text("Sign in · $domain")
        Row {
            TextButton({ finish(false) }) { Text("Cancel") }
            TextButton({
                val view = login ?: return@TextButton
                val session = WebViewCompat.getProfile(view).cookieManager.getCookie(site.origin)
                    ?.split(';')?.map { it.trim() }?.firstOrNull { it.startsWith("CF_Authorization=") }
                if (session == null || session.substringAfter('=').isBlank()) {
                    missing = true
                } else {
                    val client = ProfileStore.getInstance().getOrCreateProfile(clientProfile(id))
                    client.cookieManager.setCookie(site.origin, "$session; Path=/; Secure; HttpOnly") { saved ->
                        if (login === view) {
                            if (saved) finish(true) else missing = true
                        }
                    }
                }
            }) { Text("Continue") }
        }
        if (missing) Text("No Access session found. Finish signing in or cancel and use your browser.")
        AndroidView(
            modifier = Modifier.fillMaxWidth().weight(1f),
            factory = { ctx -> WebView(ctx).apply {
                prepare(loginProfile(id))
                login = this
                webViewClient = object : WebViewClient() {
                    override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                        val page = url.toHttpUrlOrNull()
                        if (page == null || !page.isHttps) {
                            view.stopLoading()
                            finish(false)
                        } else domain = page.host
                    }

                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                        val url = request.url.toString().toHttpUrlOrNull() ?: return true
                        return !url.isHttps || (site.owns(url) && !url.encodedPath.startsWith("/cdn-cgi/"))
                    }

                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                        finish(false)
                        return true
                    }
                }
                loadUrl(site.root.toString())
            } },
            onRelease = { view ->
                login = null
                view.destroy()
                clearProfile(loginProfile(id))
            },
            update = {},
        )
    }
}
