package com.pimote.wear

import android.app.Activity
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.wear.phone.interactions.authentication.*
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class MainActivity : Activity() {
    private val scope = MainScope()
    private val http = OkHttpClient.Builder().followRedirects(false).retryOnConnectionFailure(false).build()
    private lateinit var auth: RemoteAuthClient
    private lateinit var status: TextView
    private var stage = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        auth = RemoteAuthClient.create(this)
        val host = EditText(this).apply {
            hint = "Server hostname"
            setText(getString(R.string.host))
            setSingleLine()
        }
        status = TextView(this).apply { gravity = Gravity.CENTER }
        val start = Button(this).apply { text = "Sign in on phone" }
        start.setOnClickListener {
            start.isEnabled = false
            host.isEnabled = false
            scope.launch {
                try {
                    step("Server address")
                    val server = HttpUrl.Builder().scheme("https").host(host.text.toString().trim()).build()
                    withTimeout(180_000) { testLogin(server) }
                    status.text = "Passed: phone login, PKCE and WebSocket"
                } catch (e: Exception) {
                    val reason = when (e) {
                        is ProbeFailure -> e.message
                        is TimeoutCancellationException -> "timed out"
                        else -> e.javaClass.simpleName
                    }
                    status.text = "$stage: $reason"
                } finally {
                    start.isEnabled = true
                    host.isEnabled = true
                }
            }
        }
        setContentView(ScrollView(this).apply {
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                val inset = resources.displayMetrics.widthPixels / 7
                setPadding(inset, inset, inset, inset)
                addView(status)
                addView(host)
                addView(start)
            })
        })
    }

    private fun step(name: String) {
        stage = name
        status.text = name
    }

    private class ProbeFailure(message: String) : Exception(message)

    private suspend fun json(url: String, body: RequestBody? = null) = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url).apply {
            require(url.toHttpUrl().isHttps)
            if (body != null) post(body)
        }.build()
        http.newCall(request).execute().use {
            if (!it.isSuccessful) throw ProbeFailure("HTTP ${it.code}")
            JSONObject(it.body.string())
        }
    }

    private suspend fun testLogin(server: HttpUrl) {
        step("OAuth discovery")
        val metadata = json("${server}.well-known/oauth-authorization-server")
        step("Register watch")
        val redirect = OAuthRequest.WEAR_REDIRECT_URL_PREFIX + packageName
        val registration = JSONObject()
            .put("client_name", "Pimote Wear Test")
            .put("redirect_uris", JSONArray().put(redirect))
            .put("grant_types", JSONArray().put("authorization_code"))
            .put("token_endpoint_auth_method", "none")
        val client = json(metadata.getString("registration_endpoint"),
            registration.toString().toRequestBody("application/json".toMediaType())).getString("client_id")
        step("Continue on phone")
        val verifier = CodeVerifier()
        val state = UUID.randomUUID().toString()
        val endpoint = metadata.getString("authorization_endpoint").toHttpUrl()
        require(endpoint.isHttps)
        val url = Uri.parse(endpoint.toString()).buildUpon()
            .appendQueryParameter("resource", server.toString())
            .appendQueryParameter("state", state).build()
        val request = OAuthRequest.Builder(this).setAuthProviderUrl(url).setClientId(client)
            .setCodeChallenge(CodeChallenge(verifier)).build()
        require(request.redirectUrl == redirect)
        val response = authorize(request)
        step("Phone callback")
        val expected = Uri.parse(redirect)
        val mismatch = when {
            response.scheme != expected.scheme -> "scheme"
            response.encodedAuthority != expected.encodedAuthority -> "host"
            response.encodedPath != expected.encodedPath -> "path"
            response.buildUpon().clearQuery().fragment(null).build().toString() != redirect -> "format"
            else -> null
        }
        val stateStatus = when (response.getQueryParameter("state")) {
            null -> "missing"
            state -> "matched"
            else -> "mismatch"
        }
        if (mismatch != null || stateStatus != "matched") {
            val hasCode = response.getQueryParameter("code") != null
            throw ProbeFailure("URL: ${mismatch ?: "matched"}, state: $stateStatus, code present: $hasCode")
        }
        val code = response.getQueryParameter("code") ?: throw ProbeFailure("No authorization code")
        step("Exchange PKCE code")
        val form = FormBody.Builder().add("grant_type", "authorization_code")
            .add("code", code).add("client_id", client).add("redirect_uri", redirect)
            .add("resource", server.toString()).add("code_verifier", verifier.value).build()
        val token = json(metadata.getString("token_endpoint"), form).getString("access_token")
        step("Pimote WebSocket")
        val socketRequest = Request.Builder().url("${server}ws?clientId=${UUID.randomUUID()}&user=default")
            .header("Authorization", "Bearer $token").build()
        suspendCancellableCoroutine<Unit> { result ->
            val socket = http.newWebSocket(socketRequest, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.close(1000, null)
                    result.resume(Unit)
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (result.isActive) result.resumeWithException(ProbeFailure(
                        response?.let { "HTTP ${it.code}" } ?: t.javaClass.simpleName))
                }
            })
            result.invokeOnCancellation { socket.cancel() }
        }
    }

    private suspend fun authorize(request: OAuthRequest) = suspendCancellableCoroutine<Uri> { result ->
        auth.sendAuthorizationRequest(request, mainExecutor, object : RemoteAuthClient.Callback() {
            override fun onAuthorizationResponse(request: OAuthRequest, response: OAuthResponse) {
                val url = response.responseUrl
                if (url == null) result.resumeWithException(ProbeFailure("No callback URL"))
                else result.resume(url)
            }
            override fun onAuthorizationError(request: OAuthRequest, errorCode: Int) {
                result.resumeWithException(ProbeFailure("Wear OS error $errorCode"))
            }
        })
    }

    override fun onDestroy() {
        scope.cancel()
        auth.close()
        super.onDestroy()
    }
}
