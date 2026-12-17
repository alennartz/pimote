package com.pimote.android.net

import com.pimote.android.settings.Settings
import java.io.IOException
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response

/** One immutable identity. OkHttp normalizes WSS to HTTPS before interception. */
class AccessAuthInterceptor private constructor(
    private val config: Settings.Config,
    signaling: Boolean,
    private val token: suspend (String?) -> String,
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

        if (config.oauth) {
            fun authorized(bearer: String) = request.newBuilder().header("Authorization", "Bearer $bearer").build()
            val bearer = runBlocking { token(null) }
            val response = chain.proceed(authorized(bearer))
            // Only retry a rejected read or socket upgrade, never a submitted operation.
            if (response.code != 401 || request.method != "GET") return response
            response.close()
            return chain.proceed(authorized(runBlocking { token(bearer) }))
        }
        val id = config.accessClientId
        val secret = config.accessClientSecret
        if (config.direct) return chain.proceed(request)
        if (id.isNullOrBlank() || secret.isNullOrBlank()) throw IOException("Re-enter Access credentials on the phone.")
        return chain.proceed(request.newBuilder()
            .header("CF-Access-Client-Id", id)
            .header("CF-Access-Client-Secret", secret)
            .build())
    }

    companion object {
        fun client(
            config: Settings.Config,
            signaling: Boolean = false,
            token: suspend (String?) -> String = { throw IOException("Sign in on the phone.") },
        ): OkHttpClient =
            OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .addInterceptor(AccessAuthInterceptor(config, signaling, token))
                .build()
    }
}
