package com.pimote.android.auth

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

class ManagedOAuthTest {
    private val redirect = "com.pimote.android:/callback"
    private val server = "https://pimote.example:8443/"
    private val issuer = "https://team.cloudflareaccess.com"
    private val metadata = JSONObject()
        .put("registration_endpoint", "$issuer/register")
        .put("authorization_endpoint", "$issuer/authorize")
        .put("token_endpoint", "$issuer/token")

    private class MemoryStore(override val connectionId: String) : GrantStore {
        private var saved: String? = null
        override fun read() = saved?.let(::JSONObject)
        override fun write(grant: JSONObject?) { saved = grant?.toString() }
    }

    private val store = MemoryStore("one")
    private val requests = mutableListOf<Request>()
    private val handoffs = mutableListOf<HttpUrl>()
    private var tokenResponse = { 200 to """{"access_token":"oauth:initial","refresh_token":"r1","expires_in":900}""" }
    private var registration = 201 to """{"client_id":"app-id"}"""
    private var now = 1_000_000L

    private val client = OkHttpClient.Builder().addInterceptor { chain ->
        val request = chain.request()
        requests.add(request)
        val (status, body) = when (request.url.toString()) {
            "${server}.well-known/oauth-authorization-server" -> 200 to metadata.toString()
            "$issuer/register" -> registration
            "$issuer/token" -> tokenResponse()
            else -> fail("Unexpected request")
        }
        Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status).message("test")
            .body(body.toResponseBody()).build()
    }.build()

    private fun oauth(saved: GrantStore = store) = ManagedOAuth(saved, client) { now }

    private suspend fun login(account: ManagedOAuth = oauth(), callback: suspend (String) -> String = { "state=$it&code=private-code" }) {
        account.login(server.removeSuffix("/"), redirect, "Pimote") { url ->
            handoffs.add(url)
            callback(url.queryParameter("state")!!)
        }
    }

    private fun Request.form() = (body as FormBody).let { form ->
        (0 until form.size).associate { form.name(it) to form.value(it) }
    }

    private suspend fun rejected(block: suspend () -> Unit): IllegalStateException =
        assertInstanceOf(IllegalStateException::class.java, runCatching { block() }.exceptionOrNull())

    @Test fun `registration rejection identifies the callback without echoing provider details`() = runBlocking {
        registration = 400 to """{"error":"invalid_redirect_uri","error_description":"private provider details"}"""
        val error = rejected { login() }
        assertTrue(error.message.orEmpty().contains(redirect))
        assertFalse(error.message.orEmpty().contains("private provider details"))
        assertTrue(handoffs.isEmpty())
        assertFalse(oauth().isSignedIn())
    }

    @Test fun `browser login binds the registered callback resource and S256 verifier, persists and signs out`() = runBlocking {
        assertFalse(oauth().isSignedIn())
        login()
        val registration = JSONObject(Buffer().also { requests[1].body!!.writeTo(it) }.readUtf8())
        assertEquals("Pimote", registration.getString("client_name"))
        assertEquals(redirect, registration.getJSONArray("redirect_uris").getString(0))
        assertEquals("none", registration.getString("token_endpoint_auth_method"))
        val url = handoffs.single()
        val exchange = requests.last().form()
        assertEquals("$issuer/authorize", url.newBuilder().query(null).build().toString())
        for ((key, value) in mapOf("redirect_uri" to redirect, "client_id" to "app-id", "resource" to server)) {
            assertEquals(value, url.queryParameter(key))
            assertEquals(value, exchange[key])
        }
        assertEquals("code", url.queryParameter("response_type"))
        assertEquals("S256", url.queryParameter("code_challenge_method"))
        assertEquals("private-code", exchange["code"])
        assertEquals("authorization_code", exchange["grant_type"])
        val hash = MessageDigest.getInstance("SHA-256").digest(exchange.getValue("code_verifier").toByteArray())
        assertEquals(Base64.getUrlEncoder().withoutPadding().encodeToString(hash), url.queryParameter("code_challenge"))
        assertTrue(oauth().isSignedIn())
        assertEquals("oauth:initial", oauth().accessToken())
        oauth().signOut()
        assertFalse(oauth().isSignedIn())
        assertNull(oauth().accessToken())
        assertNull(oauth().refresh("oauth:initial"))
        assertEquals(3, requests.size)
    }

    @Test fun `invalid or ambiguous browser responses never exchange a code`() = runBlocking {
        for (query in listOf("code=c", "state=wrong&code=c", "state=X&%73tate=X&code=c", "state=X&code=c&code=d", "state=X&error=denied&code=c")) {
            rejected { login { query.replace("X", it) } }
        }
        assertTrue(requests.none { it.url.encodedPath == "/token" })
        assertNull(oauth().credentials())
    }

    @Test fun `signing out or changing selection during a handoff discards the late code without redeeming it`() = runBlocking {
        rejected { login { state -> oauth().signOut(); "state=$state&code=late" } }
        rejected { login { state -> oauth().cancelLogin(); "state=$state&code=late" } }
        assertFalse(oauth().isSignedIn())
        assertTrue(requests.none { it.url.encodedPath == "/token" })
    }

    @Test fun `a newer login supersedes an older handoff but another connection cannot invalidate it`() = runBlocking {
        val other = oauth(MemoryStore("two"))
        rejected {
            login { old ->
                login { current ->
                    login(other)
                    tokenResponse = { 200 to """{"access_token":"new"}""" }
                    "state=$current&code=current"
                }
                "state=$old&code=late"
            }
        }
        assertEquals("new", oauth().accessToken())
        assertEquals("oauth:initial", other.accessToken())
        assertEquals(2, requests.count { it.url.encodedPath == "/token" })
        other.signOut()
        assertTrue(oauth().isSignedIn())
    }

    @Test fun `unsafe endpoints and malformed token responses cannot expose or replace a working grant`() = runBlocking {
        login()
        for (url in listOf("http://team.cloudflareaccess.com/token", "https://other.example/token", "$issuer/token?secret")) {
            metadata.put("token_endpoint", url)
            rejected { login() }
            assertEquals(1, handoffs.size)
        }
        metadata.put("token_endpoint", "$issuer/token")
        tokenResponse = { 400 to "private-code" }
        val error = rejected { login() }
        assertFalse(error.stackTraceToString().contains("private-code"))
        tokenResponse = { 200 to """{"access_token":"bad token"}""" }
        rejected { login() }
        assertEquals("oauth:initial", oauth().accessToken())
    }

    @Test fun `tile and foreground share one refresh and persist rotation even when the next response omits the refresh token`() = runBlocking {
        val ui = oauth()
        val tile = oauth()
        val watchRedirect = "https://wear.googleapis.com/3p_auth/com.pimote.android"
        ui.login(server, watchRedirect, "Pimote Wear", "me") { url ->
            assertEquals(watchRedirect, url.queryParameter("redirect_uri"))
            "state=${url.queryParameter("state")}&code=watch"
        }
        now += 901_000
        assertTrue(ui.isSignedIn())
        val started = CountDownLatch(1)
        val finish = CountDownLatch(1)
        tokenResponse = {
            started.countDown()
            check(finish.await(5, TimeUnit.SECONDS))
            200 to """{"access_token":"new","expires_in":900,"refresh_token":"r2"}"""
        }
        val first = async(start = CoroutineStart.UNDISPATCHED) { tile.credentials() }
        assertTrue(started.await(5, TimeUnit.SECONDS))
        val other = async(start = CoroutineStart.UNDISPATCHED) { ui.credentials(force = true) }
        finish.countDown()
        val credentials = first.await()!!
        assertEquals("pimote.example:8443", credentials.host)
        assertEquals("new", credentials.token)
        assertFalse(credentials.toString().contains("new"))
        assertEquals("new", other.await()?.token)
        assertEquals("new", oauth().refresh("oauth:initial"))
        assertEquals(4, requests.size)
        assertEquals(mapOf("grant_type" to "refresh_token", "refresh_token" to "r1", "client_id" to "app-id", "resource" to server), requests.last().form())
        tokenResponse = { 200 to """{"access_token":"newer","expires_in":900}""" }
        repeat(2) {
            assertEquals("me", oauth().credentials(force = true)?.profile)
            assertEquals("r2", requests.last().form()["refresh_token"])
        }
    }

    @Test fun `logout wins while the authorization code exchange or a refresh is in flight`() = runBlocking {
        val late = {
            runBlocking { oauth().signOut() }
            200 to """{"access_token":"late"}"""
        }
        login()
        tokenResponse = late
        assertNull(oauth().refresh("oauth:initial"))
        assertFalse(oauth().isSignedIn())
        rejected { login() }
        assertFalse(oauth().isSignedIn())
    }

    @Test fun `a late revocation cannot clear a replacement login`() = runBlocking {
        login()
        tokenResponse = {
            tokenResponse = { 200 to """{"access_token":"replacement"}""" }
            runBlocking { login() }
            400 to """{"error":"invalid_grant"}"""
        }
        assertEquals("replacement", oauth().refresh("oauth:initial"))
        assertEquals("replacement", oauth().accessToken())
    }

    @Test fun `transient failures preserve the grant but revocation requires explicit login`() = runBlocking {
        login()
        tokenResponse = { 503 to "unavailable" }
        rejected { oauth().refresh("oauth:initial") }
        assertTrue(oauth().isSignedIn())
        tokenResponse = { 400 to """{"error":"invalid_grant"}""" }
        assertNull(oauth().refresh("oauth:initial"))
        assertEquals(5, requests.size)
        assertNull(oauth().accessToken())
        assertEquals(1, handoffs.size)
    }
}
