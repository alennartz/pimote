package com.pimote.android.host

import android.app.Application
import android.webkit.CookieManager
import androidx.webkit.JavaScriptReplyProxy
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.IOException

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class HostedClientTest {
    private val site = checkNotNull(HostedSite.from("https://phone.example:8443"))
    private val requests = mutableListOf<Request>()

    private fun network(status: Int, body: String, mime: String = "text/html"): HostedNetwork {
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            requests.add(request)
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                .code(status).message("Test").header("Location", "/s/agent/")
                .body(body.toResponseBody(mime.toMediaType())).build()
        }.build()
        return HostedNetwork(site, CookieManager.getInstance(), "Pimote", client)
    }

    @Test fun `reports can only open outside the client, never as a document or resource`() {
        val server = network(200, "<script>attack()</script>")
        val report = site.root.resolve("/s/~other/report/")!!
        assertEquals(report, site.external("/s/~other/report/"))
        for (link in listOf("/s/local/", "/s/~other/report/", "/%73/report/", "/_app/../s/agent/", "/d/once",
            "https://phone.example/", "https://phone.example.evil/", "https://user@phone.example:8443/", "http://phone.example:8443/")) {
            for (main in listOf(true, false)) {
                val result = server.intercept(site.root.resolve(link), main, "GET") { error(it) }
                assertEquals(403, result?.statusCode)
            }
        }
        for (link in listOf("javascript:alert(1)", "content://private/file", "intent://foo", "file:///etc/passwd", "/d/once")) {
            assertNull(site.external(link))
        }
        assertTrue(requests.isEmpty())
    }

    @Test fun `client bootstrap requires a supported shell and rejects redirects without executing their body`() {
        val failures = mutableListOf<Failure>()
        val route = site.root.resolve("/sessions/hub~123")!!
        val redirected = network(302, "<script>attack()</script>")
        assertEquals(403, redirected.intercept(route, true, "GET", failures::add)?.statusCode)
        assertEquals(403, redirected.intercept(site.root.resolve("/_app/bundle.js"), false, "GET", failures::add)?.statusCode)
        assertEquals(403, network(200, "<html>Old client</html>").intercept(route, true, "GET", failures::add)?.statusCode)
        assertEquals(listOf(Failure.Login, Failure.Incompatible), failures)
        assertFalse(requests.any { it.url.encodedPath.startsWith("/s/") })
        val html = """<meta name="pimote-host" content="1" /><script>start()</script>"""
        val page = network(200, html).intercept(route, true, "GET") { error(it) }!!
        assertTrue(page.responseHeaders.getValue("Content-Security-Policy").contains("frame-src 'none'"))
        assertEquals(html, page.data.reader().readText())
    }

    @Test fun `a save streams an offer once with profile cookies and cannot redirect to another target`() {
        CookieManager.getInstance().setCookie(site.root.toString(), "session=example; Secure; HttpOnly")
        val server = network(200, "payload", "application/octet-stream")
        val file = ByteArrayOutputStream()
        val url = checkNotNull(site.download("/d/~other/abc-123"))
        assertNull(site.download("https://other.example/d/abc"))
        assertNull(site.download("/d/abc?next=other"))
        assertNull(site.download("/d/trick%2Fmore"))
        assertTrue(requests.isEmpty())
        server.save(url, file)
        assertEquals("payload", file.toString())
        assertEquals("GET", requests.single().method)
        assertTrue(requests.single().header("Cookie")?.contains("session=example") == true)
        assertNull(requests.single().header("CF-Access-Client-Secret"))
        assertThrows(IOException::class.java) { network(302, "redirect").save(url, file) }
        assertEquals(listOf(url, url), requests.map { it.url })
        assertEquals("payload", file.toString())
    }

    @Test fun `only negotiated main-frame messages are routed and old senders expire on navigation`() {
        val events = mutableListOf<String>()
        val senders = mutableListOf<Sender?>()
        val bridge = HostBridge(site, "alice", { senders.add(it) }) { events.add(it.getString("type")) }
        val ready = """{"type":"ready","version":1}"""
        val call = """{"type":"callStart","sessionId":"123"}"""
        val first = Reply()
        val next = Reply()
        fun post(message: String, reply: Reply = first) = bridge.receive(true, site.origin, site.origin, message, reply)
        bridge.receive(false, site.origin, site.origin, ready, first)
        bridge.receive(true, "https://other.example", site.origin, ready, first)
        bridge.receive(true, site.origin, "${site.origin}/s/report/", ready, first)
        post("""{"type":"ready","version":2}""")
        post(call)
        assertTrue(senders.isEmpty())
        post(ready)
        val send = checkNotNull(senders.single())
        send(JSONObject())
        post(call, next)
        post("""{"type":"callMute","callId":"123","muted":"false"}""")
        post("""{"type":"notificationState","state":{"type":"notification_state","user":"bob","version":1,"pending":[]}}""")
        post(call)
        bridge.detach()
        assertNull(senders.last())
        post(ready, next)
        send(JSONObject())
        post(call)
        bridge.close()
        post(ready, next)
        assertEquals(listOf("ready", "callStart", "ready"), events)
        assertEquals(1, first.messages.size)
        assertTrue(next.messages.isEmpty())
    }

    private class Reply : JavaScriptReplyProxy() {
        val messages = mutableListOf<String>()
        override fun postMessage(message: String) { messages.add(message) }
        override fun postMessage(message: ByteArray) = error("Unexpected binary message")
    }
}
