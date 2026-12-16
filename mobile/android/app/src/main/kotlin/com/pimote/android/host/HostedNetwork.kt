package com.pimote.android.host

import android.webkit.CookieManager
import android.webkit.WebResourceResponse
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.atomic.AtomicBoolean

internal enum class Failure(val explanation: String) {
    Unsupported("A secure connection and an up-to-date Android System WebView are required."),
    Offline("Couldn’t reach this server. Check your connection and try again."),
    Login("Sign in to this server to continue. Some providers require a browser."),
    Incompatible("This server’s web client doesn’t support the Android app."),
    Crashed("The web page stopped working."),
}

/** WebView only offers the first URL in a redirect chain to shouldInterceptRequest.
 * Resolve client documents and assets without following redirects, using only the
 * selected profile's web cookies. WebSocket and POST bodies stay with WebView. */
internal class HostedNetwork(
    private val site: HostedSite,
    private val cookies: CookieManager,
    private val userAgent: String,
    client: OkHttpClient = OkHttpClient(),
) {
    private val http = client.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .build()

    private fun request(url: HttpUrl): Request {
        require(site.owns(url))
        return Request.Builder().url(url).header("User-Agent", userAgent).apply {
            cookies.getCookie(url.toString())?.let { header("Cookie", it) }
        }.build()
    }

    fun intercept(url: HttpUrl?, main: Boolean, method: String, fail: (Failure) -> Unit): WebResourceResponse? {
        if (url == null || !site.owns(url)) return blocked()
        if (!main && method == "POST" && url.encodedPath == "/api/images") return null
        if (!main && method == "HEAD" && site.isClient(url)) return null
        if (method != "GET" || !(if (main) site.isClient(url) else site.isAsset(url))) return blocked()
        return try {
            val response = http.newCall(request(url)).execute()
            if (response.code != 200) {
                response.close()
                if (main) fail(if (response.isRedirect || response.code in setOf(401, 403)) Failure.Login else Failure.Offline)
                return blocked()
            }
            for (cookie in response.headers("Set-Cookie")) cookies.setCookie(url.toString(), cookie)
            if (main) response.use { document(it, fail) } else {
                val mime = response.header("Content-Type")?.substringBefore(';') ?: "application/octet-stream"
                WebResourceResponse(mime, null, 200, "OK", mapOf("X-Content-Type-Options" to "nosniff"), response.body.byteStream())
            }
        } catch (_: IOException) {
            if (main) fail(Failure.Offline)
            blocked()
        }
    }

    private fun document(response: Response, fail: (Failure) -> Unit): WebResourceResponse {
        val source = response.body.source()
        if (response.body.contentType()?.subtype != "html" || source.request(1024L * 1024)) {
            fail(Failure.Incompatible)
            return blocked()
        }
        val html = source.readUtf8()
        if (!html.contains("name=\"pimote-host\" content=\"1\"")) {
            fail(Failure.Incompatible)
            return blocked()
        }
        return WebResourceResponse("text/html", "UTF-8", 200, "OK", mapOf(
            "Content-Security-Policy" to site.contentPolicy(html),
            "Cache-Control" to "no-store",
            "Referrer-Policy" to "no-referrer",
        ), html.byteInputStream())
    }

    /** The destination stream must already be open. Even an HTTP-level retry (e.g.
     * 503 Retry-After: 0) could claim the same offer twice. */
    fun save(url: HttpUrl, destination: OutputStream) {
        require(site.download(url.toString()) == url)
        val sent = AtomicBoolean(false)
        val singleUse = http.newBuilder().addNetworkInterceptor { chain ->
            if (!sent.compareAndSet(false, true)) throw IOException("Download already requested")
            chain.proceed(chain.request())
        }.build()
        singleUse.newCall(request(url)).execute().use { response ->
            if (response.code != 200 || response.body.contentType()?.subtype != "octet-stream") {
                throw IOException("Download unavailable")
            }
            response.body.byteStream().copyTo(destination)
        }
    }
}

internal fun blocked() = WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), null)
