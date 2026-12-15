package com.pimote.wear.auth

import android.content.Context
import android.net.Uri
import androidx.wear.phone.interactions.authentication.OAuthRequest
import androidx.wear.phone.interactions.authentication.OAuthResponse
import androidx.wear.phone.interactions.authentication.RemoteAuthClient
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl

internal class PhoneAuthorization(private val context: Context) {
    suspend fun request(url: HttpUrl): String = withContext(Dispatchers.Main.immediate) {
        val request = OAuthRequest.Builder(context).setAuthProviderUrl(Uri.parse(url.toString())).build()
        require(request.redirectUrl == url.queryParameter("redirect_uri"))
        RemoteAuthClient.create(context).use { auth ->
            withTimeoutOrNull(180_000) {
                suspendCancellableCoroutine<String?> { result ->
                    auth.sendAuthorizationRequest(request, context.mainExecutor, object : RemoteAuthClient.Callback() {
                        override fun onAuthorizationResponse(request: OAuthRequest, response: OAuthResponse) {
                            if (result.isActive) result.resume(response.responseUrl?.encodedQuery)
                        }

                        override fun onAuthorizationError(request: OAuthRequest, errorCode: Int) {
                            if (result.isActive) result.resume(null)
                        }
                    })
                }
            } ?: error("Phone authorization did not complete")
        }
    }
}
