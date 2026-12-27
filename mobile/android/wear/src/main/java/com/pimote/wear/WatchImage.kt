package com.pimote.wear

import android.graphics.ImageDecoder
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text
import com.pimote.android.auth.ManagedOAuth.Credentials
import kotlinx.coroutines.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit

internal val LocalWatchImages = compositionLocalOf<WatchImages?> { null }

@Composable
internal fun WatchImage(source: String, alt: String) = key(source) {
    val images = LocalWatchImages.current
    var bitmap by remember { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember { mutableStateOf(false) }
    var expanded by remember { mutableStateOf(false) }
    LaunchedEffect(images) {
        if (images == null || bitmap != null || failed) return@LaunchedEffect
        delay(150) // Skip rows flung past before starting a download.
        bitmap = try {
            images.load(source)
        } catch (_: Exception) {
            ensureActive()
            null
        }
        failed = bitmap == null
    }

    val preview = bitmap
    val toggle = if (preview == null) Modifier else Modifier.clickable(
        onClickLabel = if (expanded) "Collapse image" else "Expand image",
    ) { expanded = !expanded }
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceContainer)
            .then(toggle).padding(vertical = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        if (preview != null) {
            Image(
                bitmap = preview, contentDescription = if (alt.isBlank()) "Image" else null,
                modifier = Modifier.fillMaxWidth(if (expanded) 1f else 0.65f)
                    .heightIn(min = 48.dp, max = if (expanded) 180.dp else 68.dp),
            )
        } else {
            Box(Modifier.height(if (failed) 32.dp else 68.dp), contentAlignment = Alignment.Center) {
                Text(if (failed) "Image unavailable" else "Loading image…", style = MaterialTheme.typography.labelSmall)
            }
        }
        if (alt.isNotBlank()) Text(
            alt, modifier = Modifier.padding(horizontal = 8.dp), color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.labelSmall, textAlign = TextAlign.Center,
            maxLines = if (expanded || failed) 3 else 1, overflow = TextOverflow.Ellipsis,
        )
    }
}

internal val imageRef = Regex("/i/[0-9a-f]{64}")
private const val MAX_BYTES = 3L * 1024 * 1024
private const val MAX_EDGE = 512

internal class WatchImages(
    private val credentials: suspend () -> Credentials?,
    private val authorized: (Credentials) -> OkHttpClient,
) {
    private val worker = Dispatchers.IO.limitedParallelism(1)

    suspend fun load(source: String): ImageBitmap? = withContext(worker) {
        val path = when {
            imageRef.matches(source) -> source
            source.length in 9..4096 && source.startsWith("file:///") && source[8] != '/' ->
                "/api/images/file"
            else -> return@withContext null
        }
        val grant = credentials() ?: return@withContext null
        val url = "https://${grant.host}".toHttpUrl().newBuilder().encodedPath(path)
        if (path == "/api/images/file") url.addQueryParameter("url", source)
        val request = Request.Builder().url(url.build()).build()
        val call = authorized(grant).newCall(request)
        call.timeout().timeout(12, TimeUnit.SECONDS)
        suspendCancellableCoroutine { result ->
            result.invokeOnCancellation { call.cancel() }
            result.resumeWith(runCatching {
                val bytes = call.execute().use { it.imageBytes() }
                if (bytes != null && result.isActive) decode(bytes) else null
            })
        }
    }

    private fun Response.imageBytes(): ByteArray? {
        if (!isSuccessful || body.contentType()?.type != "image" || body.contentLength() > MAX_BYTES) return null
        val source = body.source()
        return if (source.request(MAX_BYTES + 1)) null else source.readByteArray()
    }

    private fun decode(bytes: ByteArray): ImageBitmap {
        val source = ImageDecoder.createSource(ByteBuffer.wrap(bytes))
        return ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            val width = info.size.width
            val height = info.size.height
            val edge = maxOf(width, height)
            require(edge <= 8192 && width.toLong() * height <= 16_000_000)
            if (edge > MAX_EDGE) decoder.setTargetSize(
                (width * MAX_EDGE / edge).coerceAtLeast(1), (height * MAX_EDGE / edge).coerceAtLeast(1),
            )
        }.asImageBitmap()
    }
}
