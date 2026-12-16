package com.pimote.android.host

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.security.MessageDigest
import java.util.Base64

private const val ID = "[a-zA-Z0-9_.~-]+"
private val clientPath = Regex("/(?:sessions(?:/$ID)?|browser/$ID|change-history/$ID/$ID(?:/transcript/$ID)?)?/?")
private val downloadPath = Regex("/d/(?:~[a-zA-Z0-9_.-]+/)?[a-zA-Z0-9_-]+")
private val assetPath = Regex("/(?:_app|pwa|app-icons|i)/[a-zA-Z0-9_./~-]+|/api/images/file")

/** The server also hosts HTML and scripts controlled by agents. Only the client routes
 * can be documents, and only bundled assets can supply executable code. */
internal class HostedSite private constructor(val root: HttpUrl) {
    val origin = root.toString().removeSuffix("/")
    fun contentPolicy(html: String): String {
        // SvelteKit emits an inline module loader. Authorize only the scripts
        // bundled into this response, never later inline markup.
        val loaders = Regex("<script>([\\s\\S]*?)</script>").findAll(html).joinToString(" ") {
            val script = it.groupValues[1].replace("\r\n", "\n")
            val hash = MessageDigest.getInstance("SHA-256").digest(script.toByteArray())
            "'sha256-${Base64.getEncoder().encodeToString(hash)}'"
        }
        return "default-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; " +
            "form-action 'none'; manifest-src $origin/pwa/manifest.json; worker-src $origin/_app/immutable/; " +
            "style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' blob: data:; " +
            "connect-src 'self' data: blob: wss://${origin.removePrefix("https://")}; " +
            "script-src $origin/_app/ $origin/pwa/theme-bootstrap.js $loaders; script-src-attr 'none'"
    }

    fun owns(url: HttpUrl) = url.isHttps && url.host == root.host && url.port == root.port &&
        url.username.isEmpty() && url.password.isEmpty()

    fun isClient(url: HttpUrl) = owns(url) && clientPath.matches(url.encodedPath)
    fun isAsset(url: HttpUrl) = owns(url) && assetPath.matches(url.encodedPath)

    fun download(link: String): HttpUrl? = resolve(link)?.takeIf {
        owns(it) && it.query == null && it.fragment == null && downloadPath.matches(it.encodedPath)
    }

    fun external(link: String): HttpUrl? = resolve(link)?.takeUnless {
        owns(it) && it.encodedPath.startsWith("/d/")
    }

    private fun resolve(link: String): HttpUrl? {
        if (link.any { it <= ' ' || it == '\\' }) return null
        val url = if (link.startsWith('/') && !link.startsWith("//")) root.resolve(link) else link.toHttpUrlOrNull()
        return url?.takeIf { it.username.isEmpty() && it.password.isEmpty() }
    }

    companion object {
        fun from(origin: String): HostedSite? = origin.toHttpUrlOrNull()?.takeIf {
            it.isHttps && it.username.isEmpty() && it.password.isEmpty() && it.encodedPath == "/" &&
                it.query == null && it.fragment == null
        }?.let(::HostedSite)
    }
}
