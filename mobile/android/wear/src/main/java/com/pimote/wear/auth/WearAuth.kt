package com.pimote.wear.auth

import android.content.Context
import androidx.wear.phone.interactions.authentication.OAuthRequest
import com.pimote.android.auth.ManagedOAuth
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

typealias Credentials = ManagedOAuth.Credentials

class WearAuth(context: Context, id: String) {
    companion object {
        suspend fun retain(context: Context, allowed: Set<String>) = ManagedOAuth.retain(context, allowed)
    }

    private val grant = ManagedOAuth(context, id)
    private val redirect = OAuthRequest.WEAR_REDIRECT_URL_PREFIX + context.packageName
    private val phone = PhoneAuthorization(context.applicationContext)

    suspend fun login(host: String, profile: String) {
        val authority = host.trim()
        require(authority.none { it <= ' ' || it in "@/\\?#" }) { "Invalid server address." }
        val server = requireNotNull("https://$authority".toHttpUrlOrNull()) { "Invalid server address." }
        grant.login(server.toString(), redirect, "Pimote Wear", profile, phone::request)
    }

    fun cancelLogin() = grant.cancelLogin()

    suspend fun isSignedIn() = grant.isSignedIn()

    suspend fun signOut() = grant.signOut()

    suspend fun credentials(refreshDeadline: Long? = null): Credentials? =
        grant.credentials(refreshDeadline = refreshDeadline)

    suspend fun refresh(): Credentials? = grant.credentials(force = true)
}
