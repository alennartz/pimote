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
        val config = Settings.Config("https://pimote.test", id = "one", signalingOrigin = "https://voice.test", oauth = true)
        val attempts = mutableListOf<Pair<String, String?>>()
        val requests = mutableListOf<String?>()
        fun client(voice: Boolean) = AccessAuthInterceptor.client(config, voice) { rejected ->
            requests.add(rejected)
            if (rejected == null) "initial" else "refreshed"
        }.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            val token = request.header("Authorization")
            attempts += request.url.host to token
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                .code(if (token == "Bearer refreshed") 200 else 401).message("test").body("".toResponseBody()).build()
        }.build()
        val push = client(false)
        val signal = client(true)
        val socket = Request.Builder().url("wss://voice.test/signal").build()
        assertThrows(IOException::class.java) { push.newCall(socket).execute() }
        assertThrows(IOException::class.java) {
            signal.newCall(socket.newBuilder().url("wss://other.test/signal").build()).execute()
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
    fun `clients send only their own account's credentials to explicitly trusted TLS origins`() {
        val first = Settings.Config("https://one.test", "first", "one", signalingOrigin = "https://voice.test:444")
        val second = Settings.Config("https://two.test", "second", "two")
        val received = mutableListOf<List<String?>>()
        fun request(config: Settings.Config, url: String, signaling: Boolean = false) {
            val client = AccessAuthInterceptor.client(config, signaling).newBuilder()
                .addInterceptor { chain ->
                    val request = chain.request()
                    received += listOf(request.url.host, request.header("CF-Access-Client-Id"),
                        request.header("CF-Access-Client-Secret"))
                    Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                        .code(200).message("OK").body("".toResponseBody()).build()
                }.build()
            client.newCall(Request.Builder().url(url).build()).execute().close()
        }

        request(first, "wss://one.test/ws")
        request(second, "https://two.test/api/vapid-key")
        request(first, "wss://voice.test:444/signal", signaling = true)
        assertThrows(IOException::class.java) { request(first, "ws://one.test/ws") }
        assertThrows(IOException::class.java) { request(first, "https://two.test/ws") }
        assertThrows(IOException::class.java) { request(first, "https://one.test:444/ws") }
        assertThrows(IOException::class.java) { request(first, "wss://voice.test:444/signal") }
        assertThrows(IOException::class.java) { request(second, "wss://voice.test:444/signal", signaling = true) }
        assertEquals(listOf(
            listOf("one.test", "first", "one"),
            listOf("two.test", "second", "two"),
            listOf("voice.test", "first", "one"),
        ), received)
    }
}
