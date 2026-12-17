package com.pimote.android.auth

import android.content.Context
import com.pimote.android.protocol.normalizeUserName
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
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

/** Local grant for one saved connection. Never reuse a phone connection ID for another origin or profile. */
class ManagedOAuth internal constructor(
    private val store: GrantStore,
    private val http: OkHttpClient,
    private val now: () -> Long,
) {
    constructor(context: Context, connectionId: String) : this(
        EncryptedGrantStore(context.applicationContext, connectionId), client, System::currentTimeMillis,
    )

    private class Connection {
        val refresh = Mutex()
        @Volatile var revision = Any()
        @Volatile var pendingLogin: Any? = null
    }

    companion object {
        private val connections = ConcurrentHashMap<String, Connection>()
        private val client = OkHttpClient.Builder().followRedirects(false).retryOnConnectionFailure(false)
            .callTimeout(20, TimeUnit.SECONDS).build()

        /** Reconcile both persisted grants and pending sign-ins with the paired phone's account list. */
        suspend fun retain(context: Context, allowed: Set<String>) = withContext(Dispatchers.IO) {
            val known = EncryptedGrantStore.savedIds(context) + connections.keys
            for (id in known - allowed) ManagedOAuth(context, id).signOut()
        }
    }

    init { require(store.connectionId.isNotBlank()) }
    private val connection = connections.computeIfAbsent(store.connectionId) { Connection() }

    /** [authorize] opens the system browser, verifies the redirect and returns its encoded query. */
    suspend fun login(origin: String, redirect: String, clientName: String, authorize: suspend (HttpUrl) -> String) =
        login(origin, redirect, clientName, null, authorize)

    suspend fun login(
        origin: String,
        redirect: String,
        clientName: String,
        profile: String?,
        authorize: suspend (HttpUrl) -> String,
    ) {
        val attempt = Any()
        connection.pendingLogin = attempt
        safely("Could not sign in. Check the server and try again.") {
            val server = origin.toHttpUrl()
            require(server.isHttps && server.encodedPath == "/" && server.query == null && server.fragment == null)
            require(server.username.isEmpty() && server.password.isEmpty() && origin.removeSuffix("/") == server.toString().removeSuffix("/"))
            val metadata = json(server.resolve(".well-known/oauth-authorization-server")!!)
            val registration = endpoint(metadata, "registration_endpoint")
            val authorization = endpoint(metadata, "authorization_endpoint")
            val token = endpoint(metadata, "token_endpoint")
            require(listOf(registration, token).all { it.host == authorization.host && it.port == authorization.port })
            val clientId = register(registration, server, clientName, redirect)
            val proof = pkce()
            currentCoroutineContext().ensureActive()
            check(connection.pendingLogin === attempt)
            val code = requestCode(authorization, clientId, server, redirect, proof.challenge, authorize)
            currentCoroutineContext().ensureActive()
            check(connection.pendingLogin === attempt)
            val form = FormBody.Builder().add("grant_type", "authorization_code")
                .add("code", code).add("client_id", clientId).add("redirect_uri", redirect)
                .add("resource", server.toString()).add("code_verifier", proof.verifier).build()
            val grant = JSONObject().put("resource", server.toString()).put("profile", normalizeUserName(profile))
                .put("client_id", clientId).put("token_endpoint", token.toString())
            val issued = json(token, form)
            val context = currentCoroutineContext()
            synchronized(connection) {
                context.ensureActive()
                check(connection.pendingLogin === attempt)
                saveTokens(grant, issued)
            }
        }
    }

    class CallbackNotAllowed internal constructor(redirect: String) :
        IllegalStateException("The proxy must allow the OAuth callback $redirect")

    private fun register(registration: HttpUrl, server: HttpUrl, clientName: String, redirect: String): String {
        val body = JSONObject()
            .put("client_name", clientName)
            .put("redirect_uris", JSONArray().put(redirect))
            .put("grant_types", JSONArray().put("authorization_code"))
            .put("response_types", JSONArray().put("code"))
            .put("resource", server.toString())
            .put("token_endpoint_auth_method", "none")
        val reply = json(registration, body.toString().toRequestBody("application/json".toMediaType()), redirect = redirect)
        return reply.required("client_id")
    }

    private class Proof(val verifier: String, val challenge: String)

    private fun pkce(): Proof {
        val encoder = Base64.getUrlEncoder().withoutPadding()
        val random = SecureRandom()
        val digest = MessageDigest.getInstance("SHA-256")
        while (true) {
            val verifier = encoder.encodeToString(ByteArray(32).also(random::nextBytes))
            val challenge = encoder.encodeToString(digest.digest(verifier.encodeToByteArray()))
            // Managed OAuth expects the S256 challenge to begin with an alphanumeric character.
            if (challenge.first().isLetterOrDigit()) return Proof(verifier, challenge)
        }
    }

    private suspend fun requestCode(
        authorization: HttpUrl,
        clientId: String,
        server: HttpUrl,
        redirect: String,
        challenge: String,
        authorize: suspend (HttpUrl) -> String,
    ): String {
        val state = UUID.randomUUID().toString()
        val url = authorization.newBuilder()
            .addQueryParameter("client_id", clientId)
            .addQueryParameter("resource", server.toString())
            .addQueryParameter("redirect_uri", redirect)
            .addQueryParameter("response_type", "code")
            .addQueryParameter("state", state)
            .addQueryParameter("code_challenge", challenge)
            .addQueryParameter("code_challenge_method", "S256").build()
        val query = authorize(url)
        require(query.none { it <= ' ' || it == '#' })
        val callback = authorization.newBuilder().encodedQuery(query).build()
        require(callback.queryParameterValues("state").singleOrNull() == state)
        require("error" !in callback.queryParameterNames)
        val code = callback.queryParameterValues("code").singleOrNull()
        require(!code.isNullOrBlank())
        return code
    }

    fun cancelLogin() {
        connection.pendingLogin = null
    }

    suspend fun signOut() {
        cancelLogin()
        safely("Could not sign out.") { synchronized(connection) { replace(null) } }
    }

    suspend fun isSignedIn(): Boolean = safely("Could not read sign-in.") {
        synchronized(connection) {
            val grant = store.read() ?: return@synchronized false
            grant.has("refresh_token") || grant.getLong("expires_at") > now()
        }
    }

    suspend fun accessToken(): String? = credentials()?.token

    /** Retry a rejected bearer once, reusing a concurrent refresh if it already rotated the token. */
    suspend fun refresh(rejectedToken: String): String? = credentials(rejectedToken = rejectedToken)?.token

    class Credentials(val host: String, val profile: String, val token: String?)

    private fun JSONObject.credentials(): Credentials {
        val host = required("resource").removePrefix("https://").removeSuffix("/")
        return Credentials(host, required("profile"), required("access_token"))
    }

    suspend fun credentials(
        force: Boolean = false,
        refreshDeadline: Long? = null,
        rejectedToken: String? = null,
    ): Credentials? {
        val before = connection.revision
        return safely("Could not refresh sign-in. Try again.") {
            connection.refresh.withLock {
                val (grant, revision) = synchronized(connection) {
                    val saved = store.read() ?: return@withLock null
                    saved to connection.revision
                }
                val refreshAt = grant.getLong("expires_at") - if (grant.has("refresh_token")) 30_000 else 0
                if ((force && before === revision) || grant.required("access_token") == rejectedToken || now() >= refreshAt) {
                    val issued = renew(grant, refreshDeadline)
                    // Logout or a new login can finish during I/O. Never overwrite either with a late result.
                    synchronized(connection) {
                        if (revision !== connection.revision) return@withLock store.read()?.credentials()
                        if (issued == null) {
                            replace(null)
                            return@withLock null
                        }
                        // Persist a rotated refresh token even if the requesting coroutine has left.
                        saveTokens(grant, issued)
                    }
                }
                grant.credentials()
            }
        }
    }

    private fun renew(grant: JSONObject, deadline: Long?): JSONObject? {
        val refresh = grant.optString("refresh_token")
        if (refresh.isBlank()) return null
        val form = FormBody.Builder().add("grant_type", "refresh_token")
            .add("refresh_token", refresh).add("client_id", grant.required("client_id"))
            .add("resource", grant.required("resource")).build()
        return try {
            json(endpoint(grant, "token_endpoint"), form, deadline)
        } catch (_: RejectedGrant) {
            null
        }
    }

    private fun saveTokens(grant: JSONObject, issued: JSONObject) {
        require(issued.optString("token_type", "bearer").equals("bearer", ignoreCase = true))
        val token = issued.required("access_token")
        require(token.all { it in '!'..'~' })
        val lifetime = if (issued.has("expires_in")) issued.get("expires_in").toString().toLong() else 900L
        require(lifetime > 0)
        grant.put("access_token", token)
        grant.put("expires_at", Math.addExact(now(), Math.multiplyExact(lifetime, 1000L)))
        if (issued.has("refresh_token")) grant.put("refresh_token", issued.required("refresh_token"))
        replace(grant)
    }

    private fun replace(grant: JSONObject?) {
        store.write(grant)
        connection.revision = Any()
    }

    private fun endpoint(data: JSONObject, key: String) = data.required(key).toHttpUrl().also {
        require(it.isHttps && it.username.isEmpty() && it.password.isEmpty() && it.query == null && it.fragment == null)
    }

    private fun JSONObject.required(key: String) = (get(key) as String).also { require(it.isNotBlank()) }

    private class RejectedGrant : Exception()

    private fun json(url: HttpUrl, body: RequestBody? = null, deadline: Long? = null, redirect: String? = null): JSONObject {
        val request = Request.Builder().url(url).apply { if (body != null) post(body) }.build()
        val call = http.newCall(request)
        if (deadline != null) call.timeout().deadlineNanoTime(deadline)
        return call.execute().use { response ->
            if (response.code == 401 || response.code == 403) throw RejectedGrant()
            check(response.isSuccessful || response.code == 400)
            check(!response.body.source().request(64 * 1024L + 1))
            val data = JSONObject(response.body.string())
            if (response.code == 400 && redirect != null && data.optString("error") == "invalid_redirect_uri") {
                throw CallbackNotAllowed(redirect)
            }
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
    } catch (failure: Exception) {
        if (failure is CallbackNotAllowed) throw failure
        // Parser, HTTP and platform exceptions may contain authorization parameters or tokens.
        throw IllegalStateException(message)
    }
}
