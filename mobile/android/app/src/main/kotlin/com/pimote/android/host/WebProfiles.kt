package com.pimote.android.host

import android.annotation.SuppressLint
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

internal fun supportsHost(): Boolean = runCatching {
    listOf(
        WebViewFeature.MULTI_PROFILE, WebViewFeature.WEB_MESSAGE_LISTENER,
        WebViewFeature.DOCUMENT_START_SCRIPT, WebViewFeature.DELETE_BROWSING_DATA,
    ).all { WebViewFeature.isFeatureSupported(it) }
}.getOrDefault(false)

internal fun clientProfile(id: String) = "pimote-$id"
internal fun loginProfile(id: String) = "login-$id"

fun deleteWebProfile(id: String) {
    if (!supportsHost()) return
    for (name in listOf(clientProfile(id), loginProfile(id))) clearProfile(name)
}

internal fun clearProfile(name: String) {
    val store = ProfileStore.getInstance()
    try {
        store.deleteProfile(name)
    } catch (_: IllegalStateException) {
        // AndroidX cannot delete a profile loaded in this process, even after destroy().
        store.getProfile(name)?.let { WebStorageCompat.deleteBrowsingData(it.webStorage) {} }
    }
}

@SuppressLint("SetJavaScriptEnabled")
internal fun WebView.prepare(name: String) {
    WebViewCompat.setProfile(this, name)
    settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        allowFileAccess = false
        allowContentAccess = false
        javaScriptCanOpenWindowsAutomatically = false
        setSupportMultipleWindows(true) // Popups require onCreateWindow, which is denied.
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        setGeolocationEnabled(false)
    }
}
