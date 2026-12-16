package com.pimote.android.host

import android.content.ActivityNotFoundException
import android.net.Uri
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.CreateDocument
import androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import java.io.IOException

internal class HostFiles(private val ready: () -> Boolean) : WebChromeClient() {
    private var images: ValueCallback<Array<Uri>>? = null
    private var offer: Pair<HostedNetwork, HttpUrl>? = null
    private lateinit var pick: () -> Unit
    private lateinit var create: (String) -> Unit

    override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
        if (!ready() || images != null || params.mode != FileChooserParams.MODE_OPEN_MULTIPLE || "image/*" !in params.acceptTypes) {
            callback.onReceiveValue(null)
            return true
        }
        images = callback
        try { pick() } catch (_: ActivityNotFoundException) { finishPicker(emptyList()) }
        return true
    }

    private fun finishPicker(uris: List<Uri>) {
        val pending = images ?: return
        images = null
        pending.onReceiveValue(uris.filter { it.scheme == "content" }.takeIf { it.isNotEmpty() }?.toTypedArray())
    }

    fun download(network: HostedNetwork, url: HttpUrl, filename: String) {
        if (!ready() || offer != null) return
        offer = network to url
        val name = filename.substringAfterLast('/').substringAfterLast('\\').filterNot(Char::isISOControl)
        try { create(name.take(180).ifBlank { "download" }) } catch (_: ActivityNotFoundException) { offer = null }
    }

    fun clear() {
        finishPicker(emptyList())
        offer = null
    }

    @Composable
    fun RegisterPickers() {
        val context = LocalContext.current
        val scope = rememberCoroutineScope()
        val picker = rememberLauncherForActivityResult(OpenMultipleDocuments(), ::finishPicker)
        val save = rememberLauncherForActivityResult(CreateDocument("application/octet-stream")) { uri ->
            val (network, url) = offer ?: return@rememberLauncherForActivityResult
            offer = null
            if (uri == null || uri.scheme != "content") return@rememberLauncherForActivityResult
            scope.launch {
                val result = withContext(Dispatchers.IO) {
                    try {
                        val destination = context.contentResolver.openOutputStream(uri) ?: throw IOException()
                        destination.use { network.save(url, it) }
                        "File saved"
                    } catch (_: IOException) {
                        "Couldn’t save the file. Ask for a new download if needed."
                    } catch (_: SecurityException) {
                        "Can’t write to this destination."
                    }
                }
                Toast.makeText(context, result, Toast.LENGTH_LONG).show()
            }
        }
        SideEffect {
            pick = { picker.launch(arrayOf("image/*")) }
            create = { save.launch(it) }
        }
    }
}
