package com.pimote.android.host

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewCompat
import com.pimote.android.settings.Settings
import kotlinx.coroutines.delay
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject

@Composable
fun HostedClient(
    config: Settings.Config,
    onMessage: (JSONObject) -> Unit,
    onSender: (((JSONObject) -> Unit)?) -> Unit,
    onServers: () -> Unit,
) = key(config.id) {
    val site = remember { HostedSite.from(config.pimoteOrigin) }
    val supported = remember { config.id.isNotBlank() && supportsHost() }
    var failure by remember { mutableStateOf<Failure?>(null) }
    var signingIn by remember { mutableStateOf(false) }
    var route by remember { mutableStateOf(site?.root) }
    val context = LocalContext.current
    Box(Modifier.fillMaxSize().safeDrawingPadding()) {
        when {
            signingIn && site != null -> WebLogin(site, config.id) { success ->
                if (success) failure = null
                signingIn = false
            }
            site == null || !supported || failure != null -> {
                BackHandler(onBack = onServers)
                val problem = failure ?: Failure.Unsupported
                Column(
                    Modifier.fillMaxSize().padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(config.label, style = MaterialTheme.typography.titleLarge)
                    Text(problem.explanation)
                    if (problem == Failure.Login) Button({ signingIn = true }) { Text("Sign in") }
                    if (problem != Failure.Unsupported) Button({ failure = null }) { Text("Try again") }
                    route?.let { url -> TextButton({ context.openBrowser(url) }) { Text("Open in browser") } }
                    TextButton(onServers) { Text("Servers") }
                }
            }
            else -> ClientPage(site, config, route ?: site.root, onMessage, onSender, onServers,
                onRoute = { route = it }, onFailure = { failure = it })
        }
    }
}

@Composable
private fun ClientPage(
    site: HostedSite,
    config: Settings.Config,
    route: HttpUrl,
    onMessage: Sender,
    onSender: (Sender?) -> Unit,
    onServers: () -> Unit,
    onRoute: (HttpUrl) -> Unit,
    onFailure: (Failure) -> Unit,
) {
    val context = LocalContext.current
    val send by rememberUpdatedState(onSender)
    val forward by rememberUpdatedState(onMessage)
    val servers by rememberUpdatedState(onServers)
    var web by remember { mutableStateOf<WebView?>(null) }
    var loading by remember { mutableStateOf(true) }
    var external by remember { mutableStateOf<HttpUrl?>(null) }
    val files = remember { HostFiles { !loading && web != null } }
    files.RegisterPickers()
    BackHandler {
        val view = web
        if (view != null && view.canGoBack()) view.goBack() else servers()
    }
    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
            WebView(ctx).apply {
                prepare(clientProfile(config.id))
                web = this
                val network = HostedNetwork(site, WebViewCompat.getProfile(this).cookieManager, settings.userAgentString)
                fun open(link: String, filename: String = "download") {
                    val offer = site.download(link)
                    if (offer != null) files.download(network, offer, filename)
                    else if (external == null) external = site.external(link)
                }
                val bridge = HostBridge(site, config.user, { send(it) }) { msg ->
                    when (msg.getString("type")) {
                        "servers" -> servers()
                        "openExternal" -> open(msg.getString("url"))
                        "download" -> site.download(msg.getString("href"))?.let { files.download(network, it, msg.getString("filename")) }
                        else -> {
                            if (msg.opt("type") == "ready") loading = false
                            forward(msg)
                        }
                    }
                }
                bridge.install(this)
                webChromeClient = files
                webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                        if (!request.isForMainFrame || request.isRedirect) return true
                        val link = request.url.toString()
                        if (link.toHttpUrlOrNull()?.let(site::isClient) == true) return false
                        if (bridge.ready) open(link)
                        return true
                    }

                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                        val link = request.url.toString()
                        if (!request.isForMainFrame && link.startsWith("data:image/")) return null
                        return network.intercept(link.toHttpUrlOrNull(), request.isForMainFrame, request.method) { problem ->
                            view.post { if (view === web) onFailure(problem) }
                        }
                    }

                    override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                        bridge.detach()
                        files.clear()
                        external = null
                        loading = true
                        if (url.toHttpUrlOrNull()?.let(site::isClient) != true) {
                            view.stopLoading()
                            onFailure(Failure.Incompatible)
                        }
                    }

                    override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                        url.toHttpUrlOrNull()?.takeIf(site::isClient)?.let(onRoute)
                    }

                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                        bridge.close()
                        onFailure(Failure.Crashed)
                        return true
                    }
                }
                tag = bridge
                loadUrl(route.toString())
            }
        },
        onRelease = { view ->
            web = null
            (view.tag as HostBridge).close()
            files.clear()
            view.destroy()
        },
        update = {},
    )
    if (loading) {
        LaunchedEffect(Unit) {
            delay(30_000)
            onFailure(Failure.Incompatible)
        }
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                CircularProgressIndicator()
                Text(config.label, Modifier.padding(16.dp))
                TextButton(onServers) { Text("Servers") }
            }
        }
    }
    external?.let { url ->
        AlertDialog(
            onDismissRequest = { external = null },
            title = { Text("Open in browser?") },
            text = { Text(url.newBuilder().encodedPath("/").query(null).fragment(null).build().toString()) },
            confirmButton = { TextButton({ external = null; context.openBrowser(url) }) { Text("Open") } },
            dismissButton = { TextButton({ external = null }) { Text("Cancel") } },
        )
    }
}

private fun Context.openBrowser(url: HttpUrl) {
    try {
        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url.toString())).addCategory(Intent.CATEGORY_BROWSABLE))
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(this, "No browser available", Toast.LENGTH_LONG).show()
    }
}
