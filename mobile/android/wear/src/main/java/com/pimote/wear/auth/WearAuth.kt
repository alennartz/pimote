package com.pimote.wear.auth

import android.content.Context
import androidx.wear.phone.interactions.authentication.CodeChallenge
import androidx.wear.phone.interactions.authentication.CodeVerifier
import androidx.wear.phone.interactions.authentication.OAuthRequest
import com.pimote.android.protocol.normalizeUserName
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.FormBody
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

class Credentials(val host: String, val profile: String, val token: String)

class WearAuth internal constructor(
    private val store: GrantStore,
    private val redirect: String,
    private val authorize: suspend (HttpUrl) -> String,
    client: OkHttpClient,
    private val now: () -> Long,
) {
    constructor(context: Context) : this(
        EncryptedGrantStore(context.applicationContext),
        OAuthRequest.WEAR_REDIRECT_URL_PREFIX + context.packageName,
        PhoneAuthorization(context.applicationContext)::request,
        OkHttpClient(),
        System::currentTimeMillis,
    )

    private val http = client.newBuilder().followRedirects(false).retryOnConnectionFailure(false)
        .callTimeout(20, TimeUnit.SECONDS).build()

    // All entry points share one on-device grant, including independently created tile clients.
    private companion object {
        val lock = Mutex()
        @Volatile var revision = Any()
    }

    suspend fun login(host: String, profile: String) = safely("Could not sign in. Check the server and phone.") {
        val before = revision
        val server = HttpUrl.Builder().scheme("https").host(host.trim()).build()
        val metadata = json(server.resolve(".well-known/oauth-authorization-server")!!)
        val registration = endpoint(metadata, "registration_endpoint")
        val authorization = endpoint(metadata, "authorization_endpoint")
        val token = endpoint(metadata, "token_endpoint")
        require(listOf(registration, token).all { it.host == authorization.host && it.port == authorization.port })
        val clientId = register(registration, server)
        // Managed OAuth expects the S256 challenge to begin with an alphanumeric character.
        val verifier = generateSequence { CodeVerifier() }.first { CodeChallenge(it).value.first().isLetterOrDigit() }
        val code = requestCode(authorization, clientId, server, CodeChallenge(verifier))
        check(before === revision)
        val form = FormBody.Builder().add("grant_type", "authorization_code")
            .add("code", code).add("client_id", clientId).add("redirect_uri", redirect)
            .add("resource", server.toString()).add("code_verifier", verifier.value).build()
        val grant = JSONObject().put("host", server.host).put("profile", normalizeUserName(profile))
            .put("client_id", clientId).put("token_endpoint", token.toString())
        val issued = json(token, form)
        lock.withLock {
            currentCoroutineContext().ensureActive()
            check(before === revision)
            saveTokens(grant, issued)
        }
    }

    private fun register(registration: HttpUrl, server: HttpUrl): String {
        val body = JSONObject()
            .put("client_name", "Pimote Wear")
            .put("redirect_uris", JSONArray().put(redirect))
            .put("grant_types", JSONArray().put("authorization_code"))
            .put("response_types", JSONArray().put("code"))
            .put("resource", server.toString())
            .put("token_endpoint_auth_method", "none")
        return json(registration, body.toString().toRequestBody("application/json".toMediaType()))
            .required("client_id")
    }

    private suspend fun requestCode(
        authorization: HttpUrl,
        clientId: String,
        server: HttpUrl,
        challenge: CodeChallenge,
    ): String {
        val state = UUID.randomUUID().toString()
        val url = authorization.newBuilder()
            .addQueryParameter("client_id", clientId)
            .addQueryParameter("resource", server.toString())
            .addQueryParameter("redirect_uri", redirect)
            .addQueryParameter("response_type", "code")
            .addQueryParameter("state", state)
            .addQueryParameter("code_challenge", challenge.value)
            .addQueryParameter("code_challenge_method", "S256").build()
        // The companion verifies the HTTPS redirect and may relay a different URI to the watch.
        val callback = redirect.toHttpUrl().newBuilder().encodedQuery(authorize(url)).build()
        require(callback.queryParameterValues("state").singleOrNull() == state)
        require("error" !in callback.queryParameterNames)
        val code = callback.queryParameterValues("code").singleOrNull()
        require(!code.isNullOrBlank())
        return code
    }

    suspend fun signOut() = safely("Could not sign out.") { lock.withLock { replace(null) } }

    suspend fun credentials(refreshDeadline: Long? = null): Credentials? = credentials(force = false, refreshDeadline)

    suspend fun refresh(): Credentials? = credentials(force = true)

    private suspend fun credentials(force: Boolean, refreshDeadline: Long? = null): Credentials? {
        val before = revision
        return safely("Could not refresh sign-in. Try again.") {
            lock.withLock {
                val grant = store.read() ?: return@withLock null
                val host = grant.required("host")
                if ((force && before === revision) || grant.getLong("expires_at") <= now() + 30_000) {
                    val refresh = grant.optString("refresh_token")
                    if (refresh.isBlank()) {
                        replace(null)
                        return@withLock null
                    }
                    val form = FormBody.Builder().add("grant_type", "refresh_token")
                        .add("refresh_token", refresh).add("client_id", grant.required("client_id"))
                        .add("resource", "https://$host/").build()
                    val issued = try {
                        json(endpoint(grant, "token_endpoint"), form, refreshDeadline)
                    } catch (_: RejectedGrant) {
                        replace(null)
                        return@withLock null
                    }
                    // Commit a rotated refresh token before yielding, even if the caller has left.
                    saveTokens(grant, issued)
                }
                Credentials(host, grant.required("profile"), grant.required("access_token"))
            }
        }
    }

    private fun saveTokens(grant: JSONObject, issued: JSONObject) {
        require(issued.optString("token_type", "bearer").equals("bearer", ignoreCase = true))
        val token = issued.required("access_token")
        require(token.all { it in '!'..'~' })
        grant.put("access_token", token)
        grant.put("expires_at", now() + issued.optLong("expires_in", 900) * 1000)
        if (issued.has("refresh_token")) grant.put("refresh_token", issued.required("refresh_token"))
        replace(grant)
    }

    private fun replace(grant: JSONObject?) {
        store.write(grant)
        revision = Any()
    }

    private fun endpoint(data: JSONObject, key: String) = data.required(key).toHttpUrl().also {
        require(it.isHttps && it.username.isEmpty() && it.password.isEmpty() && it.query == null && it.fragment == null)
    }

    private fun JSONObject.required(key: String) = (get(key) as String).also { require(it.isNotBlank()) }

    private class RejectedGrant : Exception()

    private fun json(url: HttpUrl, body: RequestBody? = null, deadline: Long? = null): JSONObject {
        val request = Request.Builder().url(url).apply { if (body != null) post(body) }.build()
        val call = http.newCall(request)
        if (deadline != null) call.timeout().deadlineNanoTime(deadline)
        return call.execute().use { response ->
            if (response.code == 401 || response.code == 403) throw RejectedGrant()
            check(response.isSuccessful || response.code == 400)
            check(!response.body.source().request(64 * 1024L + 1))
            val data = JSONObject(response.body.string())
            if (response.code == 400 && data.optString("error") in setOf("invalid_grant", "invalid_client", "access_denied")) {
                throw RejectedGrant()
            }
            check(response.isSuccessful)
            data
        }
    }

    private suspend fun <T> safely(message: String, block: suspend () -> T): T = try {
        withContext(Dispatchers.IO) { block() }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        // Parser, HTTP and platform exceptions may contain authorization parameters or tokens.
        throw IllegalStateException(message)
    }
}
