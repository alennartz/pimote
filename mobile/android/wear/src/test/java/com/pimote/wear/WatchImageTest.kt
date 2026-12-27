package com.pimote.wear

import com.pimote.android.auth.ManagedOAuth.Credentials
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class WatchImageTest {
    private val ref = "/i/" + "a".repeat(64)

    private fun images(reply: (Call) -> ResponseBody): WatchImages {
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(200).message("OK").body(reply(chain.call())).build()
        }.build()
        return WatchImages({ Credentials("watch.example:8443", "default", "token") }, { client })
    }

    @Test fun `only image references and server files can issue authenticated requests`() = runBlocking {
        val requests = mutableListOf<HttpUrl>()
        val loader = images { call ->
            requests.add(call.request().url)
            "Not an image".toResponseBody("text/html".toMediaType())
        }
        val file = "file:///tmp/a%20b.png?x=1&url=https://elsewhere.example"
        for (source in listOf(
            ref, file, "https://elsewhere.example$ref", "//elsewhere.example$ref", "$ref/../admin",
            "$ref?other", "/api/images/file?url=$file", "file://elsewhere.example/a.png", "data:image/png;base64,AQ==",
        )) assertNull(loader.load(source))
        assertEquals(2, requests.size)
        assertEquals("https://watch.example:8443$ref", requests[0].toString())
        assertEquals("https://watch.example:8443/api/images/file", requests[1].newBuilder().query(null).build().toString())
        assertEquals(listOf(file), requests[1].queryParameterValues("url"))
    }

    @Test fun `oversized image streams without a content length are rejected before decoding`() = runBlocking {
        val loader = images { Buffer().write(ByteArray(4 * 1024 * 1024)).asResponseBody("image/png".toMediaType()) }
        assertNull(loader.load(ref))
    }

    @Test fun `leaving an image cancels its in-flight HTTP call`() = runBlocking {
        val started = CompletableDeferred<Call>()
        val release = CountDownLatch(1)
        val loader = images { call ->
            started.complete(call)
            release.await(5, TimeUnit.SECONDS)
            "".toResponseBody()
        }
        val load = launch { loader.load(ref) }
        try {
            val call = withTimeout(5_000) { started.await() }
            load.cancel()
            assertTrue(call.isCanceled())
        } finally {
            release.countDown()
        }
    }
}
