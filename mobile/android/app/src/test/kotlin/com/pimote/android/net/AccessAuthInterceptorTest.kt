package com.pimote.android.net

import com.pimote.android.settings.Settings
import java.io.IOException
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test

class AccessAuthInterceptorTest {
    @Test
    fun `only scoped native reads retry a rejected bearer with a refreshed grant`() {
        val config = Settings.Config("https://pimote.test", id = "one", oauth = true)
        val attempts = mutableListOf<Pair<String, String?>>()
        val requests = mutableListOf<String?>()
        fun client(signalUrl: String? = null) = AccessAuthInterceptor.client(config, signalUrl) { rejected ->
            requests.add(rejected)
            if (rejected == null) "initial" else "refreshed"
        }.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            val token = request.header("Authorization")
            attempts += request.url.host to token
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                .code(if (token == "Bearer refreshed") 200 else 401).message("test").body("".toResponseBody()).build()
        }.build()
        val push = client()
        val signal = client("wss://voice.test/signal")
        val socket = Request.Builder().url("wss://voice.test/signal").build()
        assertThrows(IOException::class.java) { push.newCall(socket).execute() }
        assertThrows(IOException::class.java) {
            signal.newCall(socket.newBuilder().url("wss://other.test/signal").build()).execute()
        }
        for (bad in listOf("wss://voice.test/other", "wss://voice.test:444/signal", "wss://voice.test/signal?changed")) {
            assertThrows(IOException::class.java) { signal.newCall(socket.newBuilder().url(bad).build()).execute() }
        }
        for (bad in listOf("ws://voice.test/signal", "wss://user@voice.test/signal")) {
            assertThrows(IOException::class.java) { client(bad).newCall(socket.newBuilder().url(bad).build()).execute() }
        }
        assertEquals(emptyList<String?>(), requests)
        signal.newCall(socket).execute().use { assertEquals(200, it.code) }
        val key = Request.Builder().url("https://pimote.test/api/vapid-key").build()
        push.newCall(key).execute().use { assertEquals(200, it.code) }
        push.newCall(key.newBuilder().delete().build()).execute().use { assertEquals(401, it.code) }
        assertEquals(listOf(null, "initial", null, "initial", null), requests)
        assertEquals(listOf("voice.test" to "Bearer initial", "voice.test" to "Bearer refreshed",
            "pimote.test" to "Bearer initial", "pimote.test" to "Bearer refreshed", "pimote.test" to "Bearer initial"), attempts)
    }

    @Test
    fun `direct connections never ask for credentials and never leave trusted origins`() {
        val config = Settings.Config("https://one.test")
        fun request(url: String, signaling: Boolean = false) {
            val client = AccessAuthInterceptor.client(config, url.takeIf { signaling }) { error("Unexpected sign-in") }.newBuilder()
                .addInterceptor { chain ->
                    val request = chain.request()
                    assertEquals(null, request.header("Authorization"))
                    Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                        .code(200).message("OK").body("".toResponseBody()).build()
                }.build()
            client.newCall(Request.Builder().url(url).build()).execute().close()
        }
        request("wss://one.test/ws")
        request("wss://voice.test:444/signal", signaling = true)
        assertThrows(IOException::class.java) { request("ws://one.test/ws") }
        assertThrows(IOException::class.java) { request("https://two.test/ws") }
        assertThrows(IOException::class.java) { request("https://one.test:444/ws") }
        assertThrows(IOException::class.java) { request("wss://voice.test:444/signal") }
    }
}
