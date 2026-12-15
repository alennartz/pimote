package com.pimote.wear.auth

import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.FormBody
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class WearAuthTest {
    private val redirect = "https://wear.googleapis.com/3p_auth/com.pimote.wear"
    private val server = "https://watch.example/"
    private val issuer = "https://team.cloudflareaccess.com"
    private val metadata = JSONObject()
        .put("registration_endpoint", "$issuer/register")
        .put("authorization_endpoint", "$issuer/authorize")
        .put("token_endpoint", "$issuer/token")
    private val store = object : GrantStore {
        private var saved: String? = null
        override fun read() = saved?.let(::JSONObject)
        override fun write(grant: JSONObject?) { saved = grant?.toString() }
    }
    private val requests = mutableListOf<Request>()
    private val handoffs = mutableListOf<HttpUrl>()
    private var callback: suspend (String) -> String = { "state=$it&code=private-code" }
    private var tokenResponse = { 200 to """{"access_token":"oauth:initial","refresh_token":"r1","expires_in":900}""" }
    private var now = 1_000_000L

    private fun watch() = WearAuth(store, redirect, { url ->
        handoffs.add(url)
        callback(url.queryParameter("state")!!)
    }, OkHttpClient.Builder().addInterceptor { chain ->
        val request = chain.request()
        requests.add(request)
        val (status, body) = when (request.url.toString()) {
            "${server}.well-known/oauth-authorization-server" -> 200 to metadata.toString()
            "$issuer/register" -> 201 to """{"client_id":"watch-id"}"""
            "$issuer/token" -> tokenResponse()
            else -> fail("Unexpected request")
        }
        Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status).message("test")
            .body(body.toResponseBody()).build()
    }.build(), { now })

    private fun Request.form() = (body as FormBody).let { form ->
        (0 until form.size).associate { form.name(it) to form.value(it) }
    }

    @Test fun `phone login binds the registered callback resource and S256 verifier, persists and signs out`() = runBlocking {
        assertNull(watch().credentials())
        watch().login(" Watch.Example ", " ")
        val registration = JSONObject(Buffer().also { requests[1].body!!.writeTo(it) }.readUtf8())
        assertEquals(redirect, registration.getJSONArray("redirect_uris").getString(0))
        assertEquals("none", registration.getString("token_endpoint_auth_method"))
        val url = handoffs.single()
        val exchange = requests.last().form()
        assertEquals("$issuer/authorize", url.newBuilder().query(null).build().toString())
        for ((key, value) in mapOf("redirect_uri" to redirect, "client_id" to "watch-id", "resource" to server)) {
            assertEquals(value, url.queryParameter(key))
            assertEquals(value, exchange[key])
        }
        assertEquals("code", url.queryParameter("response_type"))
        assertEquals("S256", url.queryParameter("code_challenge_method"))
        assertEquals("private-code", exchange["code"])
        assertEquals("authorization_code", exchange["grant_type"])
        val hash = MessageDigest.getInstance("SHA-256").digest(exchange.getValue("code_verifier").toByteArray())
        assertEquals(Base64.getUrlEncoder().withoutPadding().encodeToString(hash), url.queryParameter("code_challenge"))
        val credentials = watch().credentials()!!
        assertEquals("watch.example", credentials.host)
        assertEquals("default", credentials.profile)
        assertEquals("oauth:initial", credentials.token)
        assertFalse(credentials.toString().contains(credentials.token))
        watch().signOut()
        assertNull(watch().credentials())
        assertNull(watch().refresh())
        assertEquals(3, requests.size)
    }

    @Test fun `invalid or ambiguous phone responses never exchange a code`() = runBlocking {
        for (query in listOf("state=wrong&code=c", "state=X&state=X&code=c", "state=X&code=c&code=d", "state=X&error=denied&code=c")) {
            callback = { query.replace("X", it) }
            assertThrows(Exception::class.java) { runBlocking { watch().login("watch.example", "me") } }
        }
        assertTrue(requests.none { it.url.encodedPath == "/token" })
        assertNull(watch().credentials())
    }

    @Test fun `signing out during a phone handoff discards the late code without redeeming it`() = runBlocking {
        callback = { state ->
            watch().signOut()
            "state=$state&code=late"
        }
        assertThrows(Exception::class.java) { runBlocking { watch().login("watch.example", "me") } }
        assertNull(watch().credentials())
        assertTrue(requests.none { it.url.encodedPath == "/token" })
    }

    @Test fun `unsafe endpoints and server errors cannot expose credentials`() {
        for (url in listOf("http://team.cloudflareaccess.com/token", "https://other.example/token")) {
            metadata.put("token_endpoint", url)
            assertThrows(Exception::class.java) { runBlocking { watch().login("watch.example", "me") } }
            assertTrue(handoffs.isEmpty())
        }
        metadata.put("token_endpoint", "$issuer/token")
        tokenResponse = { 400 to "private-code" }
        val error = assertThrows(Exception::class.java) { runBlocking { watch().login("watch.example", "me") } }
        assertFalse(error.stackTraceToString().contains("private-code"))
    }

    @Test fun `tile and foreground share one refresh and persist rotation even when the next response omits the refresh token`() = runBlocking {
        val ui = watch()
        val tile = watch()
        ui.login("watch.example", "me")
        now += 901_000
        val started = CountDownLatch(1)
        val finish = CountDownLatch(1)
        tokenResponse = {
            started.countDown()
            check(finish.await(5, TimeUnit.SECONDS))
            200 to """{"access_token":"new","expires_in":900,"refresh_token":"r2"}"""
        }
        val first = async(start = CoroutineStart.UNDISPATCHED) { tile.credentials() }
        assertTrue(started.await(5, TimeUnit.SECONDS))
        val other = async(start = CoroutineStart.UNDISPATCHED) { ui.refresh() }
        finish.countDown()
        assertEquals("new", first.await()?.token)
        assertEquals("new", other.await()?.token)
        assertEquals(4, requests.size)
        assertEquals(mapOf("grant_type" to "refresh_token", "refresh_token" to "r1", "client_id" to "watch-id", "resource" to server), requests.last().form())
        tokenResponse = { 200 to """{"access_token":"newer","expires_in":900}""" }
        repeat(2) {
            assertEquals("me", watch().refresh()?.profile)
            assertEquals("r2", requests.last().form()["refresh_token"])
        }
        assertEquals(1, handoffs.size)
    }

    @Test fun `transient failures preserve the grant but revocation requires explicit login`() = runBlocking {
        watch().login("watch.example", "me")
        tokenResponse = { 503 to "unavailable" }
        assertThrows(Exception::class.java) { runBlocking { watch().refresh() } }
        tokenResponse = { 400 to """{"error":"invalid_grant"}""" }
        assertNull(watch().refresh())
        assertEquals(5, requests.size)
        assertNull(watch().credentials())
        assertEquals(1, handoffs.size)
    }
}
