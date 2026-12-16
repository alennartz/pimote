package com.pimote.android.net

import com.pimote.android.settings.Settings
import java.io.IOException
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response

/** One immutable identity. OkHttp normalizes WSS to HTTPS before interception. */
class AccessAuthInterceptor private constructor(
    private val config: Settings.Config,
    signaling: Boolean,
) : Interceptor {
    private val origins = listOfNotNull(config.pimoteOrigin, config.signalingOrigin?.takeIf { signaling })
        .mapNotNull { it.toHttpUrlOrNull() }
        .filter { it.isHttps && it.username.isEmpty() && it.password.isEmpty() }

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val url = request.url
        if (!url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty() ||
            origins.none { it.host == url.host && it.port == url.port }
        ) throw IOException("Unapproved Pimote destination")

        val id = config.accessClientId
        val secret = config.accessClientSecret
        if (id.isNullOrBlank() || secret.isNullOrBlank()) return chain.proceed(request)
        return chain.proceed(request.newBuilder()
            .header("CF-Access-Client-Id", id)
            .header("CF-Access-Client-Secret", secret)
            .build())
    }

    companion object {
        fun client(config: Settings.Config, signaling: Boolean = false): OkHttpClient =
            OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .addInterceptor(AccessAuthInterceptor(config, signaling))
                .build()
    }
}
