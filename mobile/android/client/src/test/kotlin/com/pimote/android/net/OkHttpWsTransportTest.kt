package com.pimote.android.net

import java.io.IOException
import kotlinx.coroutines.flow.single
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class OkHttpWsTransportTest {
    @Test
    fun `rejected upgrade reports the HTTP status for authentication recovery`() {
        val failure = failedUpgrade { chain ->
            Response.Builder()
                .request(chain.request())
                .protocol(Protocol.HTTP_1_1)
                .code(401)
                .message("Unauthorized")
                .body("".toResponseBody())
                .build()
        }
        assertEquals(401, failure.status)
    }

    @Test
    fun `network failure without an HTTP response has no status`() {
        val failure = failedUpgrade { throw IOException("offline") }
        assertNull(failure.status)
    }

    private fun failedUpgrade(interceptor: Interceptor): WsTransport.Event.Failed = runBlocking {
        val client = OkHttpClient.Builder().addInterceptor(interceptor).build()
        val connection = OkHttpWsTransport(client).open("wss://example.invalid/ws")
        withTimeout(5_000) { connection.events.single() as WsTransport.Event.Failed }
    }
}
