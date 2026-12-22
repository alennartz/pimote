package com.pimote.android.net

import com.pimote.android.settings.Settings
import java.io.IOException
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/** One immutable identity. OkHttp normalizes WSS to HTTPS before interception. */
class AccessAuthInterceptor private constructor(
    private val config: Settings.Config,
    signalUrl: String?,
    private val token: suspend (String?) -> String,
) : Interceptor {
    private val server = config.pimoteOrigin.toHttpUrlOrNull()
    // Only this call's peer receives the exact endpoint from the authenticated call_bind reply.
    private val signal = signalUrl?.let { Request.Builder().url(it).build().url }

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val url = request.url
        val approved = if (signal != null) url == signal
            else server?.isHttps == true && server.host == url.host && server.port == url.port
        if (!approved || !url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty()) {
            throw IOException("Unapproved Pimote destination")
        }

        if (config.oauth) {
            fun authorized(bearer: String) = request.newBuilder().header("Authorization", "Bearer $bearer").build()
            val bearer = runBlocking { token(null) }
            val response = chain.proceed(authorized(bearer))
            // Only retry a rejected read or socket upgrade, never a submitted operation.
            if (response.code != 401 || request.method != "GET") return response
            response.close()
            return chain.proceed(authorized(runBlocking { token(bearer) }))
        }
        return chain.proceed(request)
    }

    companion object {
        fun client(
            config: Settings.Config,
            signalUrl: String? = null,
            token: suspend (String?) -> String = { throw IOException("Sign in on the phone.") },
        ): OkHttpClient =
            OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .addInterceptor(AccessAuthInterceptor(config, signalUrl, token))
                .build()
    }
}
