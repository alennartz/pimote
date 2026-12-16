package com.pimote.android.app

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.util.Base64
import androidx.core.content.IntentCompat
import java.io.ByteArrayOutputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

private const val MAX_FILES = 8
private const val MAX_IMAGE_BYTES = 3 * 1024 * 1024
private const val MAX_SHARE_BYTES = 6 * 1024 * 1024

internal fun Intent.sharedImages(): List<Uri> {
    if (type?.startsWith("image/") != true) return emptyList()
    val images = when (action) {
        Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(this, Intent.EXTRA_STREAM, Uri::class.java))
        Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(this, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        else -> emptyList()
    }
    return images.takeIf { it.size <= MAX_FILES && it.all { uri -> uri.scheme == "content" } }.orEmpty()
}

internal suspend fun ContentResolver.readShare(images: List<Uri>): JSONObject = withContext(Dispatchers.IO) {
    val encoded = JSONArray()
    var remaining = MAX_SHARE_BYTES
    for (uri in images) {
        val mime = getType(uri)
        require(mime in setOf("image/png", "image/jpeg", "image/webp", "image/gif"))
        val bytes = ByteArrayOutputStream()
        checkNotNull(openInputStream(uri)).use { input ->
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                remaining -= count
                require(bytes.size() + count <= MAX_IMAGE_BYTES && remaining >= 0)
                bytes.write(buffer, 0, count)
            }
        }
        require(bytes.size() > 0)
        encoded.put("data:$mime;base64,${Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)}")
    }
    JSONObject().put("type", "share").put("images", encoded)
}
